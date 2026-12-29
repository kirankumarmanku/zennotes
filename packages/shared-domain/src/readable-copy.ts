/**
 * The readable copy: the vault's own folders and files (`Inbox/plan.md`,
 * `assets/photo.png`), kept beside the sync data in the person's Google Drive
 * folder or S3 bucket, so their notes can be read and backed up without
 * Zotly. Sync data stays what devices sync through. In a bucket the copy goes
 * one way; in a Drive folder what people add or edit by hand comes back into
 * the vault first (readable-copy-incoming.ts), in the same pass.
 *
 * What the copy should hold is read from the sync log's index, never from a
 * device's disk, so every device would make the same copy and any of them can
 * carry on where another stopped. One does it at a time: `copy.json`, beside
 * the vault's log, holds a short lease and how far the copy has come
 * (`through`, a log sequence). The lease only saves work. What keeps the
 * copy right without it is that each step checks the file it is about to
 * touch, and doing a step twice gives the same copy.
 *
 * Each file carries a mark of its own (Drive file properties, S3 object
 * metadata) saying that Zotly wrote it, for which path, with which bytes:
 *
 * - a file without the mark is never replaced, moved or removed, whatever
 *   its name;
 * - a marked file whose bytes are no longer the ones Zotly wrote was edited
 *   by someone, and is left alone too. Settings says how many there are.
 *
 * It runs after a sync, apart from it: it waits while a sync runs, its
 * failures are its own, and a sync never waits for it. A copy cut short goes
 * on from what is already there.
 */

import { normalizeCloudSyncPath } from './cloud-sync'
import { sha256Hex } from './s3-object-store'
import type { S3SyncIndexFile } from './s3-sync-remote'
import type { IncomingState, IncomingUpdate, IncomingVault, ReadableCopyIncoming } from './readable-copy-incoming'

const RECORD_FORMAT = 1
/** Another device takes over this long after the last sign of life. */
const LEASE_MS = 3 * 60_000
const LEASE_RENEW_MS = 60_000
/** Look at every file in the copy again this often, so one deleted from it by
 *  hand comes back. */
const FULL_CHECK_MS = 24 * 60 * 60_000
/** Try paths that could not be done again this often when nothing changes. */
const OWED_RETRY_MS = 60 * 60_000
/** More unfinished paths than this and the next pass looks at everything. */
const MAX_OWED = 2_000
/** For `index` when only the files matter, not what changed. */
const EVERYTHING = Number.MAX_SAFE_INTEGER
/** Paths named in Settings, per reason. */
const MAX_NAMED = 5

/** A file in the copy that carries Zotly's mark. */
export interface ReadableCopyEntry {
  /** {@link readableCopyKey} of the path it was written for. */
  key: string
  /** Its path, where the store can tell. */
  path: string | null
  /** The hash of the bytes Zotly wrote. */
  sha256: string
  /** The bytes there now are not the ones Zotly wrote. */
  edited: boolean
  /** The store's own handle (a Drive file, an S3 key and ETag). */
  ref: unknown
}

/** Where a readable copy lives. Each step re-checks its file first. */
export interface ReadableCopyStore {
  /** Named in Settings, e.g. "the folder personal notes". */
  readonly location: string
  /** Files worked on at once. */
  readonly concurrency: number
  /** Whether `entries(paths)` answers for everything in the copy anyway. */
  readonly listsEverything: boolean
  /** For a store whose files, added or edited by hand, come into the vault. */
  readonly incoming?: ReadableCopyIncoming
  /** Every marked file, or at least those at `paths`. More than one entry
   *  for a key means two devices wrote it at once; the first one counts. */
  entries(paths: ReadonlySet<string> | null, wanted: ReadonlyMap<string, S3SyncIndexFile>): Promise<ReadableCopyEntry[]>
  /** 'taken' when a file without the mark has this name. */
  create(file: S3SyncIndexFile, key: string, bytes: Uint8Array): Promise<ReadableCopyEntry | 'taken'>
  /** New bytes for a file. 'changed' when it is no longer as `entry` says. */
  replace(entry: ReadableCopyEntry, file: S3SyncIndexFile, bytes: Uint8Array): Promise<ReadableCopyEntry | 'changed'>
  /** The same bytes under another path, for a store that can do it in one step. */
  move?(entry: ReadableCopyEntry, file: S3SyncIndexFile, key: string): Promise<ReadableCopyEntry | 'changed'>
  remove(entry: ReadableCopyEntry): Promise<'removed' | 'changed'>
  /** After removals: folders Zotly made that are now empty. */
  tidy?(): Promise<void>
  /** Forget what earlier calls learned; another device has been at work. */
  forget?(): void
  /** Why this path has no place in the copy, or null. */
  refuses?(path: string): string | null
  /** True for "you may not do that" about one file, false for trouble that
   *  would stop every file (no network, a full Drive). */
  isRefusal(error: unknown): boolean
  readRecord(): Promise<{ value: unknown; tag: string } | null>
  /** Write `copy.json` over the version `tag` names (null: there is none).
   *  Throws {@link ReadableCopyBusyError} when another device wrote it first. */
  writeRecord(value: ReadableCopyRecord, tag: string | null): Promise<string>
}

/** Another device holds the copy right now. */
export class ReadableCopyBusyError extends Error {
  constructor() {
    super('Another device is updating the readable copy.')
    this.name = 'ReadableCopyBusyError'
  }
}

export class ReadableCopyStoppedError extends Error {
  constructor() {
    super('The readable copy was stopped.')
    this.name = 'ReadableCopyStoppedError'
  }
}

export interface ReadableCopyProblems {
  /** Edited in the copy by hand, so left as they are. */
  edited: { count: number; paths: string[] }
  /** A file Zotly did not write has the name. */
  taken: { count: number; paths: string[] }
  /** The name or the file was not accepted. */
  refused: { count: number; paths: string[] }
  /** Old files the store would not let Zotly remove. */
  undeletable: { count: number; paths: string[] }
  /** Too large for this phone; a computer will copy them. */
  large: { count: number; paths: string[] }
}

export interface ReadableCopyRecord {
  format: number
  /** The `created_at` of the vault the copy was made from. */
  vault_created_at: string | null
  /** Changes up to this one in the vault's log are in the copy. */
  through: number
  /** False until every file has been copied once. */
  complete: boolean
  /** When every file in the copy was last looked at (ms). */
  checked_at: number | null
  /** When the copy last caught up (ms). */
  finished_at: number | null
  files: number
  /** Paths to look at again: see {@link ReadableCopyProblems}. */
  owed: string[]
  problems: ReadableCopyProblems
  lease: { holder: string; until: number } | null
  /** Changes with every write, so a device can tell its own last write. */
  nonce: string
}

/** What a device keeps between passes, while it was the last to write. */
export interface ReadableCopyMemory {
  nonce: string | null
  /** Everything in the copy, or null when only part of it was looked at. */
  entries: Map<string, ReadableCopyEntry> | null
  /** When `entries` was read from the store (ms). */
  listedAt: number | null
  /** The last `copy.json` this device read or wrote. */
  record: ReadableCopyRecord | null
}

export function createReadableCopyMemory(): ReadableCopyMemory {
  return { nonce: null, entries: null, listedAt: null, record: null }
}

export interface ReadableCopyInput {
  store: ReadableCopyStore
  memory: ReadableCopyMemory
  /** This device, for the lease. */
  holder: string
  vaultCreatedAt: string | null
  /** S3SyncRemote.index for this vault. */
  index(after: number): { sequence: number; files: S3SyncIndexFile[]; changed: string[] | null } | null
  read(sha256: string): Promise<Uint8Array>
  /** With a store that has `incoming`: this device's place in what people
   *  changed there, and the way into the vault's log. */
  incoming?: Pick<IncomingVault, 'append' | 'refresh'> & {
    load(): Promise<IncomingState | null>
    save(update: IncomingUpdate): Promise<void>
  }
  /** Resolves when no sync runs. */
  whileIdle?(): Promise<void>
  signal?: AbortSignal
  onProgress?(done: number, total: number): void
  /** A phone does a large copy in parts, so it stays cool and a computer can
   *  take over between them. */
  maxItems?: number
  /** Leave files larger than this to a device without the limit. */
  maxBytes?: number
  now?: () => number
}

export interface ReadableCopyOutcome {
  state: 'done' | 'partial' | 'busy' | 'nothing'
  record: ReadableCopyRecord | null
  written: number
  removed: number
  /** Files people added or edited there that went into the vault. */
  brought?: number
}

/** The mark's name for a path: short enough for a Drive file property. */
export async function readableCopyKey(path: string): Promise<string> {
  return (await sha256Hex(path.normalize('NFC'))).slice(0, 32)
}

/** Notes and attachments, not the app's own settings under `.zennotes/`. */
export function belongsInReadableCopy(path: string): boolean {
  try {
    return !normalizeCloudSyncPath(path).toLowerCase().startsWith('.zennotes/')
  } catch {
    return false
  }
}

function emptyProblems(): ReadableCopyProblems {
  const none = () => ({ count: 0, paths: [] as string[] })
  return { edited: none(), taken: none(), refused: none(), undeletable: none(), large: none() }
}

export function parseReadableCopyRecord(value: unknown): ReadableCopyRecord | null {
  const raw = value as Partial<ReadableCopyRecord> | null
  if (!raw || typeof raw !== 'object' || raw.format !== RECORD_FORMAT || !Number.isSafeInteger(raw.through)) return null
  const time = (at: unknown): number | null => (typeof at === 'number' && Number.isFinite(at) ? at : null)
  const lease = raw.lease
  const problems = emptyProblems()
  for (const kind of Object.keys(problems) as Array<keyof ReadableCopyProblems>) {
    const found = raw.problems?.[kind]
    if (found && Number.isSafeInteger(found.count) && Array.isArray(found.paths)) {
      problems[kind] = { count: found.count, paths: found.paths.filter((path) => typeof path === 'string').slice(0, MAX_NAMED) }
    }
  }
  return {
    format: RECORD_FORMAT,
    vault_created_at: typeof raw.vault_created_at === 'string' ? raw.vault_created_at : null,
    through: raw.through as number,
    complete: raw.complete === true,
    checked_at: time(raw.checked_at),
    finished_at: time(raw.finished_at),
    files: Number.isSafeInteger(raw.files) ? (raw.files as number) : 0,
    owed: Array.isArray(raw.owed) ? raw.owed.filter((path): path is string => typeof path === 'string') : [],
    problems,
    lease:
      lease && typeof lease.holder === 'string' && typeof lease.until === 'number'
        ? { holder: lease.holder, until: lease.until }
        : null,
    nonce: typeof raw.nonce === 'string' ? raw.nonce : ''
  }
}

function nonce(): string {
  return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 12)}`
}

/** What a pass would have to do, from a record alone. */
function workFrom(
  record: ReadableCopyRecord | null,
  input: Pick<ReadableCopyInput, 'index' | 'vaultCreatedAt' | 'maxBytes'>,
  now: number
): { index: NonNullable<ReturnType<ReadableCopyInput['index']>>; full: boolean; scope: Set<string> | null; recheck: boolean } | null {
  const same = record !== null && record.vault_created_at === input.vaultCreatedAt
  const index = input.index(same ? record.through : 0)
  // A vault with nothing in its log yet says nothing about what to keep.
  if (!index || index.sequence === 0) return null
  const dailyCheck = !same || record.checked_at === null || now - record.checked_at >= FULL_CHECK_MS
  if (!same || !record.complete || dailyCheck || index.changed === null || record.owed.length > MAX_OWED) {
    // A first copy done in parts goes on from what this device already knows.
    return { index, full: true, scope: null, recheck: !same || (record.complete && dailyCheck) }
  }
  const scope = new Set(index.changed.filter(belongsInReadableCopy))
  const owedDue =
    record.owed.length > 0 &&
    (record.finished_at === null ||
      now - record.finished_at >= OWED_RETRY_MS ||
      // A phone left its large files for a device like this one.
      (record.problems.large.count > 0 && input.maxBytes === undefined))
  if (!scope.size && !owedDue) return null
  for (const path of record.owed) scope.add(path)
  return { index, full: false, scope, recheck: owedDue }
}

/**
 * One pass: bring the copy up to the last change `index` knows. Cheap when
 * there is nothing to do (no request at all once this device has seen a
 * record that covers the log).
 */
export async function updateReadableCopy(input: ReadableCopyInput): Promise<ReadableCopyOutcome> {
  const { store, memory } = input
  const now = input.now ?? Date.now
  const stop = (): void => {
    if (input.signal?.aborted) throw new ReadableCopyStoppedError()
  }
  stop()

  // --- What people changed there -------------------------------------------
  const incoming = store.incoming && input.incoming && input.index(EVERYTHING) ? input.incoming : null
  const look = incoming
    ? await store.incoming!.look({
        state: await incoming.load(),
        vault: {
          files: () => input.index(EVERYTHING)?.files ?? [],
          refresh: () => incoming.refresh(),
          append: (body, bytes) => incoming.append(body, bytes),
          read: (sha256) => input.read(sha256)
        },
        now,
        ...(input.maxBytes !== undefined ? { maxBytes: input.maxBytes } : {})
      })
    : null
  stop()
  if (look) await incoming!.save(look.update)
  const toBring = look?.work ?? 0

  if (!toBring && memory.record && !workFrom(memory.record, input, now())) {
    return { state: 'nothing', record: memory.record, written: 0, removed: 0 }
  }

  const found = await store.readRecord()
  stop()
  const record = parseReadableCopyRecord(found?.value ?? null)
  memory.record = record
  let work = workFrom(record, input, now())
  if (!work && !toBring) return { state: 'nothing', record, written: 0, removed: 0 }
  if (record?.lease && record.lease.holder !== input.holder && record.lease.until > now()) {
    return { state: 'busy', record, written: 0, removed: 0 }
  }
  const ownLast = memory.nonce !== null && record?.nonce === memory.nonce
  if (!ownLast) {
    memory.entries = null
    store.forget?.()
  }

  // --- The lease -----------------------------------------------------------
  const same = record !== null && record.vault_created_at === input.vaultCreatedAt
  let current: ReadableCopyRecord = {
    ...(same
      ? record
      : { format: RECORD_FORMAT, through: 0, complete: false, checked_at: null, finished_at: null, files: 0, owed: [], problems: emptyProblems() }),
    vault_created_at: input.vaultCreatedAt,
    lease: { holder: input.holder, until: now() + LEASE_MS },
    nonce: nonce()
  }
  let tag: string | null = found?.tag ?? null
  let renewing: Promise<void> | null = null
  const write = async (next: ReadableCopyRecord): Promise<void> => {
    memory.nonce = null
    tag = await store.writeRecord(next, tag)
    current = next
    memory.record = next
    memory.nonce = next.nonce
  }
  try {
    await write(current)
  } catch (error) {
    if (error instanceof ReadableCopyBusyError) return { state: 'busy', record, written: 0, removed: 0 }
    throw error
  }
  /** Before each step: still wanted, no sync running, the lease still ours. */
  const ready = async (): Promise<void> => {
    stop()
    await input.whileIdle?.()
    stop()
    const until = current.lease?.until ?? 0
    // An app that was asleep past its lease starts over on its next pass.
    if (now() >= until) throw new ReadableCopyBusyError()
    if (until - now() < LEASE_MS - LEASE_RENEW_MS) {
      renewing ??= write({ ...current, lease: { holder: input.holder, until: now() + LEASE_MS }, nonce: nonce() }).finally(() => {
        renewing = null
      })
      await renewing
      stop()
    }
  }

  let written = 0
  let removed = 0
  let brought = 0
  let leftToBring = 0
  try {
    if (toBring) {
      const outcome = await look!.act({
        ready,
        limit: input.maxItems ?? Infinity,
        ...(input.onProgress ? { onProgress: input.onProgress } : {})
      })
      await incoming!.save({ ...look!.update, whole: false, seen: outcome.seen })
      brought = outcome.brought
      leftToBring = outcome.left
      // Files have new marks, and the log has new changes that are already
      // in the copy.
      memory.entries = null
      store.forget?.()
      work = workFrom(current, input, now())
    }
    if (!work) {
      await (renewing as Promise<void> | null)
      await write({ ...current, lease: null, nonce: nonce() })
      return { state: leftToBring ? 'partial' : 'done', record: current, written, removed, brought }
    }

    // --- What should be there ----------------------------------------------
    const wanted = new Map<string, S3SyncIndexFile>()
    const refusedPaths = new Set<string>()
    for (const file of work.index.files) {
      if (!belongsInReadableCopy(file.path)) continue
      if (store.refuses?.(file.path)) refusedPaths.add(file.path)
      else wanted.set(file.path, file)
    }
    const scope = work.full ? new Set([...wanted.keys(), ...refusedPaths]) : work.scope!
    const keys = new Map<string, string>()
    await Promise.all([...new Set([...scope, ...wanted.keys()])].map(async (path) => keys.set(path, await readableCopyKey(path))))
    const pathOf = new Map([...keys].map(([path, key]) => [key, path]))

    // --- What is there ------------------------------------------------------
    const useMemory = memory.entries !== null && !work.recheck
    const listed = useMemory ? [...memory.entries!.values()] : await store.entries(work.full ? null : scope, wanted)
    stop()
    const entries = new Map<string, ReadableCopyEntry>()
    const doubles: ReadableCopyEntry[] = []
    for (const entry of listed) {
      if (entries.has(entry.key)) doubles.push(entry)
      else entries.set(entry.key, entry)
    }
    memory.entries = work.full || useMemory || store.listsEverything ? entries : null
    if (!useMemory) memory.listedAt = memory.entries ? now() : null

    // --- The difference -----------------------------------------------------
    const edited = new Set<string>()
    const taken = new Set<string>()
    const undeletable = new Set<string>()
    const large = new Set<string>()
    const creates: S3SyncIndexFile[] = []
    const replaces: Array<{ entry: ReadableCopyEntry; file: S3SyncIndexFile }> = []
    for (const path of scope) {
      const file = wanted.get(path)
      if (!file) continue
      const entry = entries.get(keys.get(path)!)
      if (entry?.edited) edited.add(path)
      else if (entry?.sha256 === file.sha256) continue
      else if (input.maxBytes !== undefined && file.byteLength > input.maxBytes) large.add(path)
      else if (entry) replaces.push({ entry, file })
      else creates.push(file)
    }
    const wantedKeys = new Set([...wanted.keys()].map((path) => keys.get(path)!))
    const scopeKeys = work.full ? null : new Set([...scope].map((path) => keys.get(path)!))
    const stale: ReadableCopyEntry[] = []
    for (const entry of entries.values()) {
      if (wantedKeys.has(entry.key) || (scopeKeys && !scopeKeys.has(entry.key))) continue
      const name = entry.path ?? pathOf.get(entry.key) ?? null
      if (entry.edited) {
        // No longer Zotly's to remove: it holds someone's own words.
        if (name) edited.add(name)
        continue
      }
      stale.push(entry)
    }
    // A renamed or moved note is one step where the store has one.
    const moves: Array<{ entry: ReadableCopyEntry; file: S3SyncIndexFile }> = []
    if (store.move && stale.length && creates.length) {
      const byHash = new Map<string, ReadableCopyEntry[]>()
      for (const entry of stale) byHash.set(entry.sha256, [...(byHash.get(entry.sha256) ?? []), entry])
      for (let i = creates.length - 1; i >= 0; i -= 1) {
        const entry = byHash.get(creates[i].sha256)?.shift()
        if (!entry) continue
        moves.push({ entry, file: creates[i] })
        creates.splice(i, 1)
        stale.splice(stale.indexOf(entry), 1)
      }
    }

    // --- The steps ----------------------------------------------------------
    let budget = input.maxItems ?? Infinity
    let cut = false
    let refusalsInARow = 0
    let done = 0
    const total = moves.length + replaces.length + creates.length + stale.length + doubles.length
    if (total) input.onProgress?.(0, total)
    const forgetEntry = (entry: ReadableCopyEntry): void => {
      if (entries.get(entry.key) === entry) entries.delete(entry.key)
    }
    const step = async (path: string | null, work: () => Promise<void>): Promise<void> => {
      if (budget <= 0) {
        cut = true
        return
      }
      budget -= 1
      await ready()
      try {
        await work()
        refusalsInARow = 0
      } catch (error) {
        if (!store.isRefusal(error)) throw error
        refusalsInARow += 1
        // Nothing is accepted: that is the key or the folder, not the names.
        if (refusalsInARow >= 5 && written === 0) throw error
        if (path) refusedPaths.add(path)
      }
      done += 1
      input.onProgress?.(done, total)
    }
    const each = <T>(items: readonly T[], work: (item: T) => Promise<void>): Promise<void> =>
      inParallel(items, store.concurrency, work)

    const create = async (file: S3SyncIndexFile): Promise<void> => {
      const made = await store.create(file, keys.get(file.path)!, await input.read(file.sha256))
      if (made === 'taken') taken.add(file.path)
      else {
        entries.set(made.key, made)
        written += 1
      }
    }
    await each(moves, ({ entry, file }) =>
      step(file.path, async () => {
        const moved = await store.move!(entry, file, keys.get(file.path)!)
        forgetEntry(entry)
        if (moved === 'changed') await create(file)
        else {
          entries.set(moved.key, moved)
          written += 1
        }
      })
    )
    await each(replaces, ({ entry, file }) =>
      step(file.path, async () => {
        const next = await store.replace(entry, file, await input.read(file.sha256))
        if (next === 'changed') {
          entry.edited = true
          edited.add(file.path)
        } else {
          entries.set(next.key, next)
          written += 1
        }
      })
    )
    await each(creates, (file) => step(file.path, () => create(file)))
    // Last, so the copy never lacks a note that only moved.
    let deletesRefused = false
    const remove = async (entry: ReadableCopyEntry, double: boolean): Promise<void> => {
      const name = entry.path ?? pathOf.get(entry.key) ?? null
      if (deletesRefused) {
        if (name && !double) undeletable.add(name)
        return
      }
      await step(null, async () => {
        try {
          const result = await store.remove(entry)
          if (!double) forgetEntry(entry)
          if (result === 'removed') removed += 1
        } catch (error) {
          if (!store.isRefusal(error)) throw error
          deletesRefused = true
          if (name && !double) undeletable.add(name)
        }
      })
    }
    await each(stale, (entry) => remove(entry, false))
    await each(doubles.filter((entry) => !entry.edited), (entry) => remove(entry, true))
    if (removed || moves.length) await store.tidy?.()

    // --- Written down -------------------------------------------------------
    stop()
    await (renewing as Promise<void> | null)
    const owed = [...new Set([...edited, ...taken, ...refusedPaths, ...undeletable, ...large])].sort()
    const named = (paths: Set<string>) => ({ count: paths.size, paths: [...paths].sort().slice(0, MAX_NAMED) })
    const complete = !cut
    await write({
      ...current,
      through: complete ? work.index.sequence : current.through,
      complete,
      checked_at: complete && work.full ? (memory.listedAt ?? now()) : current.checked_at,
      finished_at: complete ? now() : current.finished_at,
      files: memory.entries
        ? [...wantedKeys].filter((key) => entries.has(key)).length
        : wanted.size - taken.size - large.size - [...refusedPaths].filter((path) => wanted.has(path)).length,
      owed: owed.slice(0, MAX_OWED + 1),
      problems: {
        edited: named(edited),
        taken: named(taken),
        refused: named(refusedPaths),
        undeletable: named(undeletable),
        large: named(large)
      },
      lease: null,
      nonce: nonce()
    })
    return { state: complete && !leftToBring ? 'done' : 'partial', record: current, written, removed, brought }
  } catch (error) {
    // Start the next pass from what is really there, and let another device
    // have a turn now rather than when the lease runs out.
    memory.entries = null
    store.forget?.()
    if (!(error instanceof ReadableCopyBusyError) && current.lease) {
      await (renewing as Promise<void> | null)?.catch(() => undefined)
      await write({ ...current, lease: null, nonce: nonce() }).catch(() => undefined)
    }
    memory.nonce = null
    if (error instanceof ReadableCopyBusyError) return { state: 'busy', record: current, written, removed, brought }
    throw error
  }
}

async function inParallel<T>(items: readonly T[], limit: number, work: (item: T) => Promise<void>): Promise<void> {
  let next = 0
  let failure: { error: unknown } | null = null
  const runner = async (): Promise<void> => {
    while (!failure && next < items.length) {
      try {
        await work(items[next++])
      } catch (error) {
        failure ??= { error }
      }
    }
  }
  await Promise.all(Array.from({ length: Math.min(Math.max(1, limit), items.length) }, runner))
  if (failure) throw (failure as { error: unknown }).error
}
