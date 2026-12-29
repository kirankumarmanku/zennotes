/**
 * Sync a local vault with an S3 bucket the person owns (Amazon S3, or an
 * S3-compatible store such as Cloudflare R2 or MinIO). There is no ZenNotes
 * server in between: each device reads and writes the bucket directly, and
 * the shared sync engine keeps them in step (shared-domain s3-sync-remote.ts).
 *
 * The secret access key goes to the host once and stays in the system's
 * secure storage. The renderer hears only whether one is saved.
 */

export interface S3SyncSettingsInput {
  bucket: string
  region: string
  /** Base URL of an S3-compatible service, or null for Amazon S3. */
  endpoint: string | null
  /** Folder inside the bucket, e.g. `zotly/`. Empty for the bucket root. */
  prefix: string
  forcePathStyle: boolean
  accessKeyId: string
  /** A new secret, or null to keep the one already saved. */
  secretAccessKey: string | null
  /** The vault's name in the bucket. Devices that use the same name share it. */
  vaultName: string
}

export type S3SyncConflictKind = 'first-sync' | 'edit'

export interface S3SyncConflictSummary {
  id: string
  path: string
  kind: S3SyncConflictKind
}

/** One side of a conflicted note, for the preview before a pick. */
export interface S3SyncConflictVersionPreview {
  /** The note's text, or null for a file too large or not text to show. */
  text: string | null
  /** True when this side deleted the note. */
  deleted: boolean
  byteLength: number
}

/** What each side of a conflicted note holds. */
export interface S3SyncConflictPreview {
  id: string
  path: string
  local: S3SyncConflictVersionPreview
  remote: S3SyncConflictVersionPreview
}

/** `remote` takes the bucket's version, `both` keeps this computer's beside it. */
export type S3SyncConflictChoice = 'local' | 'remote' | 'both'

export interface S3SyncStatus {
  /** False when this window cannot use S3 sync, with the reason. */
  available: boolean
  unavailableReason: string | null
  configured: boolean
  bucket: string | null
  region: string | null
  endpoint: string | null
  prefix: string | null
  forcePathStyle: boolean
  accessKeyId: string | null
  vaultName: string | null
  hasSecretKey: boolean
  canStoreSecurely: boolean
  lastSyncedAt: number | null
  lastError: string | null
  syncing: boolean
  conflicts: S3SyncConflictSummary[]
  /** What the person calls this machine ("computer", "iPhone"), for the
   *  settings' words and the "(this …)" name Keep both gives. */
  device?: string
  /** Once notes the older Zotly app left in the bucket were brought in. */
  legacyImport?: S3SyncLegacyImportStatus | null
  /** While a run moves files: how many of how many, so far. */
  progress?: S3SyncProgress | null
  /** When the run going now started (ms since the epoch), null when none is.
   *  A run that has gone on for a long time shows it, rather than the
   *  last good sync's time alone. */
  syncingSince?: number | null
  /** The readable copy of the vault's files kept beside the sync data. */
  copy?: SyncCopyStatus | null
}

/** Files of one kind the readable copy leaves alone or could not do. */
export interface SyncCopyProblem {
  count: number
  /** The first few, by name. */
  paths: string[]
}

/**
 * The readable copy: the vault's own folders and files, kept in the bucket or
 * Drive folder for reading outside Zotly. It follows each sync on its own and
 * never holds one up, so its state and its errors are apart from the sync's.
 */
export interface SyncCopyStatus {
  /** `waiting`: not started, or another device is on it. */
  state: 'waiting' | 'copying' | 'ready' | 'partial' | 'error' | 'unavailable'
  /** Where it is, as in "the folder personal notes". */
  location: string | null
  done: number
  total: number
  files: number
  /** When it last caught up with the vault (ms since the epoch). */
  finishedAt: number | null
  /** Why the last try failed, or why there is no copy. */
  error: string | null
  problems: {
    /** Changed there by hand, so left as they are. */
    edited: SyncCopyProblem
    /** A file Zotly did not write has the name. */
    taken: SyncCopyProblem
    /** The name or the file was not accepted there. */
    refused: SyncCopyProblem
    /** Old files Zotly may not remove. */
    undeletable: SyncCopyProblem
    /** Left for a computer: too large for this phone. */
    large: SyncCopyProblem
  } | null
  /** Only where files people add there come into the vault (Google Drive):
   *  the ones that did not. */
  incoming?: {
    /** A name Zotly can't use, or a file this account may not change. */
    refused: SyncCopyProblem
    /** Google Docs and the like, which have no file to bring in. */
    native: SyncCopyProblem
    /** Too large for this device. */
    large: SyncCopyProblem
  }
}

/** A running sync's file count: `receiving` from the bucket, `sending` to it,
 *  `reading` this device's own files first. */
export interface S3SyncProgress {
  stage: 'receiving' | 'sending' | 'reading'
  done: number
  total: number
}

export interface S3SyncLegacyImportStatus {
  at: number
  /** Notes this device wrote into the vault. */
  notes: number
  /** Notes the old app had locked, left in the bucket. */
  locked: number
  /** Another device had already brought them in. */
  elsewhere: boolean
}

export interface S3SyncRunResult {
  pulled: number
  pushed: number
  conflicts: number
  /** Notes from the older Zotly app this run wrote into the vault. */
  imported?: number
  /** Notes the older Zotly app had locked, left in the bucket. */
  importedLocked?: number
}
