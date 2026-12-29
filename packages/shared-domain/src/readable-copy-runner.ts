import type { SyncCopyStatus } from '@zennotes/bridge-contract/s3-sync'
import {
  createReadableCopyMemory,
  ReadableCopyStoppedError,
  updateReadableCopy,
  type ReadableCopyMemory,
  type ReadableCopyRecord,
  type ReadableCopyStore
} from './readable-copy'
import type { S3SyncRemote } from './s3-sync-remote'
import type { IncomingState } from './readable-copy-incoming'
import type { ReadableCopyInput } from './readable-copy'

/**
 * Runs the readable copy after syncs, for S3SyncHostService: at most one pass
 * at a time per vault, no more often than once a minute while someone types,
 * and further apart after failures. Nothing here is awaited by a sync.
 */

/** How a device takes part in keeping the readable copy. */
export interface ReadableCopyOptions {
  /** See ReadableCopyInput: a phone copies in parts and leaves large files. */
  maxItems?: number
  maxBytes?: number
  /** The least time between two passes. Tests pass 0. */
  minIntervalMs?: number
}

const MIN_INTERVAL_MS = 60_000
const BACKOFF_MS = [60_000, 5 * 60_000, 15 * 60_000, 60 * 60_000]

/** What a device remembers of the copy for Settings between app starts. */
export interface SavedCopyStatus {
  location: string | null
  files: number
  finishedAt: number | null
  error: string | null
  problems: SyncCopyStatus['problems']
  unavailable?: boolean
  /** What this device has seen of the files people changed there. */
  incoming?: IncomingState | null
}

interface CopyRun {
  /** The settings and secret `store` was made for. */
  fingerprint: string
  store: ReadableCopyStore
  memory: ReadableCopyMemory
  abort: AbortController
  running: Promise<void> | null
  timer: ReturnType<typeof setTimeout> | null
  /** A sync ended while a pass ran: look again after it. */
  again: (() => void) | null
  lastEnd: number
  failures: number
  progress: { done: number; total: number } | null
  state: SyncCopyStatus['state']
  /** The version of `copy.json` Settings last heard of. */
  savedNonce: string | null
}

export interface CopyAfterSync {
  key: string
  fingerprint: string
  createStore(): ReadableCopyStore
  remote: S3SyncRemote
  vaultId: string
  vaultCreatedAt: string | null
  /** Resolves when this vault has no sync running. */
  whileIdle(): Promise<void>
  describeError(error: unknown): { message: string; unavailable?: boolean }
  save(status: SavedCopyStatus): Promise<void>
  /** For a copy that takes in what people change there. */
  incoming?: ReadableCopyInput['incoming']
}

export class ReadableCopyRunner {
  private readonly runs = new Map<string, CopyRun>()
  private readonly holder = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 12)}`

  constructor(
    private readonly options: ReadableCopyOptions,
    private readonly now: () => number
  ) {}

  /** A sync just finished: bring the copy up to it, now or soon. */
  after(input: CopyAfterSync): void {
    let run = this.runs.get(input.key)
    if (run && run.fingerprint !== input.fingerprint) {
      this.stop(input.key)
      run = undefined
    }
    if (!run) {
      let store: ReadableCopyStore
      try {
        store = input.createStore()
      } catch {
        return // A store that cannot hold a copy.
      }
      run = {
        fingerprint: input.fingerprint,
        store,
        memory: createReadableCopyMemory(),
        abort: new AbortController(),
        running: null,
        timer: null,
        again: null,
        lastEnd: -Infinity,
        failures: 0,
        progress: null,
        state: 'waiting',
        savedNonce: null
      }
      this.runs.set(input.key, run)
    }
    this.schedule(run, input)
  }

  private schedule(run: CopyRun, input: CopyAfterSync): void {
    if (run.abort.signal.aborted) return
    if (run.running) {
      run.again = () => this.schedule(run, input)
      return
    }
    if (run.timer) clearTimeout(run.timer)
    run.timer = null
    const wait = Math.max(
      this.options.minIntervalMs ?? MIN_INTERVAL_MS,
      run.failures ? BACKOFF_MS[Math.min(run.failures, BACKOFF_MS.length) - 1] : 0
    )
    const due = run.lastEnd + (this.options.minIntervalMs === 0 ? 0 : wait)
    if (due > this.now()) {
      run.timer = setTimeout(() => {
        run.timer = null
        this.schedule(run, input)
      }, due - this.now())
      // Never keep the app open for it (Node's timers only).
      ;(run.timer as { unref?: () => void }).unref?.()
      return
    }
    run.running = this.pass(run, input).finally(() => {
      run.running = null
      run.lastEnd = this.now()
      run.progress = null
      const again = run.again
      run.again = null
      again?.()
    })
  }

  private async pass(run: CopyRun, input: CopyAfterSync): Promise<void> {
    try {
      const outcome = await updateReadableCopy({
        store: run.store,
        memory: run.memory,
        holder: this.holder,
        vaultCreatedAt: input.vaultCreatedAt,
        index: (after) => input.remote.index(input.vaultId, after),
        read: (sha256) => input.remote.blob(input.vaultId, sha256),
        ...(input.incoming ? { incoming: input.incoming } : {}),
        whileIdle: () => input.whileIdle(),
        signal: run.abort.signal,
        onProgress: (done, total) => {
          run.progress = { done, total }
          run.state = 'copying'
        },
        ...(this.options.maxItems !== undefined ? { maxItems: this.options.maxItems } : {}),
        ...(this.options.maxBytes !== undefined ? { maxBytes: this.options.maxBytes } : {}),
        now: this.now
      })
      run.failures = 0
      run.state = outcome.state === 'busy' ? 'waiting' : outcome.record && !outcome.record.complete ? 'partial' : 'ready'
      if (outcome.record && outcome.record.nonce !== run.savedNonce) {
        run.savedNonce = outcome.record.nonce
        await input.save(savedFrom(run.store.location, outcome.record)).catch(() => undefined)
      }
      // The rest of a large first copy, without waiting for another sync.
      if (outcome.state === 'partial') run.again ??= () => this.schedule(run, input)
    } catch (error) {
      if (error instanceof ReadableCopyStoppedError || run.abort.signal.aborted) return
      const { message, unavailable } = input.describeError(error)
      run.failures = unavailable ? BACKOFF_MS.length : run.failures + 1
      run.state = unavailable ? 'unavailable' : 'error'
      const record = run.memory.record
      run.savedNonce = null
      await input
        .save({
          ...(record ? savedFrom(run.store.location, record) : { location: run.store.location, files: 0, finishedAt: null, problems: null }),
          error: message,
          ...(unavailable ? { unavailable: true } : {})
        })
        .catch(() => undefined)
    }
  }

  /** Stop for good: the vault no longer syncs here, or syncs elsewhere. */
  stop(key: string): void {
    const run = this.runs.get(key)
    if (!run) return
    this.runs.delete(key)
    run.abort.abort()
    if (run.timer) clearTimeout(run.timer)
  }

  /** A choice changed files there: look at the copy afresh next time. */
  forget(key: string): void {
    const run = this.runs.get(key)
    if (!run) return
    run.memory.entries = null
    run.store.forget?.()
  }

  /** Resolves when no pass is running or due to follow at once. For tests. */
  async settled(key: string): Promise<void> {
    for (let run = this.runs.get(key); run?.running; run = this.runs.get(key)) await run.running
  }

  status(key: string, saved: SavedCopyStatus | null | undefined): SyncCopyStatus {
    const run = this.runs.get(key)
    const state = run?.running && run.progress ? 'copying' : run && run.state !== 'copying' && run.state !== 'waiting' ? run.state : null
    return {
      state: state ?? (saved?.unavailable ? 'unavailable' : saved?.error ? 'error' : saved?.finishedAt ? 'ready' : 'waiting'),
      location: run?.store.location ?? saved?.location ?? null,
      done: run?.progress?.done ?? 0,
      total: run?.progress?.total ?? 0,
      files: saved?.files ?? 0,
      finishedAt: saved?.finishedAt ?? null,
      error: saved?.error ?? null,
      problems: saved?.problems ?? null,
      ...(saved?.incoming ? { incoming: incomingProblems(saved.incoming) } : {})
    }
  }
}

/** Files people put there that are not in the vault, for Settings. The ones
 *  that wait for a pick are in the conflict list instead. */
function incomingProblems(state: IncomingState): NonNullable<SyncCopyStatus['incoming']> {
  const named = (why: IncomingState['open'][number]['why']) => {
    const paths = state.open.filter((open) => open.why === why).map((open) => open.path)
    return { count: paths.length, paths: paths.sort().slice(0, 5) }
  }
  return { refused: named('refused'), native: named('native'), large: named('large') }
}

function savedFrom(location: string, record: ReadableCopyRecord): SavedCopyStatus {
  return { location, files: record.files, finishedAt: record.finished_at, error: null, problems: record.problems }
}
