import type { CloudSyncMutationRequest, CloudSyncMutationResponse } from '@zennotes/bridge-contract/cloud-sync'
import type { S3SyncIndexFile } from './s3-sync-remote'

/**
 * What people add or edit by hand in a readable copy, on its way back into
 * the vault. Only a Drive folder can take it (google-drive-incoming.ts); an
 * S3 bucket's copy stays one-way.
 *
 * A file that comes in is appended to the vault's sync log, as if another
 * device had made the change, and never written to a device's disk from
 * here. Every device, this one included, then takes it in on its next sync,
 * with the engine's own care for notes that have unsent edits there.
 *
 * Which side changed is told from three hashes: H, the bytes Zotly last
 * wrote to the file (its mark); D, the bytes there now; S, the note in the
 * vault's log.
 *
 * - D = H: nobody touched it. Zotly may be ahead or behind; the copy's own
 *   pass sees to that.
 * - S = H: only the file changed, so the note takes its text.
 * - otherwise both did, and the person picks, in the list Settings already
 *   has for notes changed in two places.
 *
 * Nothing here deletes. A file deleted there is put back by the copy, and a
 * note is never removed because its file went.
 */

/** Why a file someone changed there is not in the vault (yet). */
export type IncomingWhy =
  /** The note changed too: the person picks. */
  | 'conflict'
  /** Found, and still to bring in. */
  | 'work'
  /** Just written: looked at again on the next pass. */
  | 'wait'
  /** Too large for this device. */
  | 'large'
  /** A name no device could keep, or a file this account may not change. */
  | 'refused'
  /** A Google Doc or the like, which has no file to bring in. */
  | 'native'

export interface IncomingOpen {
  /** The store's own id for the file. */
  id: string
  /** The note's path, or as much of a path as the file has. */
  path: string
  why: IncomingWhy
  /** D when it was looked at. */
  sha256: string | null
  /** S when it was looked at; null when there was no note. */
  note: string | null
  at: number
}

/** What this device has seen of the changes there, kept between app starts. */
export interface IncomingState {
  /** The sign-in the token belongs to. */
  source: string
  /** The store's own mark for "changes up to here are seen". */
  token: string
  /** When every file was last looked at (ms). */
  walkedAt: number
  open: IncomingOpen[]
}

/** What one look or pass learned. */
export interface IncomingUpdate {
  source: string
  token: string
  walkedAt: number
  /** Every file was looked at, so anything not in `seen` is settled. */
  whole: boolean
  /** By file id; null for one that is settled or gone. */
  seen: Map<string, IncomingOpen | null>
}

/** More unfinished files than this and the next pass looks at all of them. */
const MAX_OPEN = 3_000

export function applyIncoming(state: IncomingState | null | undefined, update: IncomingUpdate): IncomingState {
  const kept = update.whole || state?.source !== update.source ? [] : state.open.filter((open) => !update.seen.has(open.id))
  const open = [...kept, ...[...update.seen.values()].filter((found): found is IncomingOpen => found !== null)]
  // What the person must decide stays; the rest the next look finds again.
  open.sort((a, b) => Number(b.why === 'conflict') - Number(a.why === 'conflict'))
  return {
    source: update.source,
    token: update.token,
    walkedAt: open.length > MAX_OPEN ? 0 : update.walkedAt,
    open: open.slice(0, MAX_OPEN)
  }
}

export function parseIncomingState(value: unknown): IncomingState | null {
  const raw = value as Partial<IncomingState> | null | undefined
  if (!raw || typeof raw !== 'object' || typeof raw.source !== 'string' || typeof raw.token !== 'string' || !Array.isArray(raw.open)) return null
  return {
    source: raw.source,
    token: raw.token,
    walkedAt: typeof raw.walkedAt === 'number' ? raw.walkedAt : 0,
    open: raw.open.filter(
      (open): open is IncomingOpen => !!open && typeof open.id === 'string' && typeof open.path === 'string' && typeof open.why === 'string'
    )
  }
}

/** The vault's side, for a look or a choice. */
export interface IncomingVault {
  /** The vault's files as of the last change read. */
  files(): S3SyncIndexFile[]
  /** Read the log's newest changes first. */
  refresh(): Promise<void>
  append(body: CloudSyncMutationRequest, bytes: ReadonlyMap<string, Uint8Array>): Promise<CloudSyncMutationResponse>
  read(sha256: string): Promise<Uint8Array>
}

export interface IncomingLook {
  update: IncomingUpdate
  /** Whether there is anything to bring in or mark. */
  work: number
  /**
   * Bring in what this look found, at most `limit` files. `ready` is awaited
   * before each step (the copy's lease). Resolves with what is settled and
   * what is left.
   */
  act(input: { ready(): Promise<void>; limit: number; onProgress?(done: number, total: number): void }): Promise<{
    seen: IncomingUpdate['seen']
    brought: number
    left: number
  }>
}

export interface ReadableCopyIncoming {
  /** Find what people changed since `state`. Writes nothing. */
  look(input: { state: IncomingState | null; vault: IncomingVault; now: () => number; maxBytes?: number }): Promise<IncomingLook>
  /** The file's side of a conflict, for the preview before a pick. */
  preview(open: IncomingOpen): Promise<{ text: string | null; byteLength: number }>
  /** Carry out the person's pick. */
  settle(input: {
    open: IncomingOpen
    choice: 'local' | 'remote' | 'both'
    vault: IncomingVault
    /** The name Keep both gives the note's own version. */
    besidePath(path: string): string
    maxBytes?: number
  }): Promise<void>
}

/** Said to the person when their pick no longer fits what is there. */
export class IncomingChoiceError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'IncomingChoiceError'
  }
}
