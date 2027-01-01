import type {
  CloudSyncBootstrapConflict,
  CloudSyncContent,
  CloudSyncRunSummary
} from '@zennotes/bridge-contract/cloud-sync'
import type {
  S3SyncConflictChoice,
  S3SyncConflictPreview,
  S3SyncConflictSummary,
  S3SyncRunResult,
  S3SyncSettingsInput,
  S3SyncStatus
} from '@zennotes/bridge-contract/s3-sync'
import type {
  CloudSyncBootstrapBase,
  CloudSyncCoordinator,
  CloudSyncProgress,
  CloudSyncRemote
} from './cloud-sync-coordinator'
import type { CloudSyncState } from './cloud-sync-engine'
import { cloudSyncPathKey } from './cloud-sync'
import { describeCloudSyncFile } from './cloud-sync-portable-filesystem'
import {
  createS3HttpObjectStore,
  S3PreconditionFailedError,
  S3RequestError,
  type S3Credentials,
  type S3ObjectStore
} from './s3-object-store'
import { createS3SyncRemote, ensureS3SyncVault, S3SyncError, type S3SyncRemote, type S3SyncUploadSource } from './s3-sync-remote'
import { ReadableCopyRunner, type ReadableCopyOptions, type SavedCopyStatus } from './readable-copy-runner'
import type { ReadableCopyInput, ReadableCopyStore } from './readable-copy'
import {
  applyIncoming,
  IncomingChoiceError,
  parseIncomingState,
  type IncomingOpen,
  type IncomingUpdate,
  type IncomingVault,
  type ReadableCopyIncoming
} from './readable-copy-incoming'
import { createS3ReadableCopyStore } from './readable-copy-s3'
import { renameCloud } from './remote-mirror-copy'
import {
  readZotlyLegacyNotes,
  ZOTLY_LEGACY_PREFIX,
  zotlyLegacyFiles
} from './zotly-legacy-import'

/**
 * S3 sync for a local vault, the same on every host: the desktop app keeps
 * its settings in a file and its key in the OS keychain, the phones keep
 * both through the portable host (Capacitor storage and the iOS Keychain or
 * Android Keystore). Each host hands this service its storage, its secret
 * store and a way to build the sync engine over the vault's files; the
 * bucket format, the checks on what a person types, the conflict choices and
 * the error sentences are shared, so a Mac and a phone always agree on what
 * is in the bucket.
 *
 * A vault is named by a key the host derives from where the vault lives (the
 * desktop hashes the folder path, the phones hash the vault's sync key), so
 * settings and engine state follow the vault, not the window.
 */

export interface S3SyncSecrets {
  get(id: string): Promise<string | null>
  /** False when the system has nowhere safe to keep it. */
  set(id: string, secret: string): Promise<boolean>
  delete(id: string): Promise<void>
  canStore(): boolean
}

export interface S3SyncConnection {
  bucket: string
  region: string
  endpoint: string | null
  forcePathStyle: boolean
  credentials: S3Credentials
}

/** The vault a call is about: the host's stable key and how it names the vault. */
export interface S3SyncVaultRef {
  key: string
  /** The folder path on desktop, the vault's sync key on a phone. Kept in
   *  the settings so a person reading the file can tell vaults apart. */
  root: string
}

export interface S3SyncVaultSettings {
  root: string
  bucket: string
  region: string
  endpoint: string | null
  prefix: string
  forcePathStyle: boolean
  accessKeyId: string
  vaultName: string
  vaultId: string
  lastSyncedAt: number | null
  lastError: string | null
  /** First-sync clashes from the last run. The engine reports them per run,
   *  so they are kept here for the settings page between runs. */
  bootstrapConflicts: CloudSyncBootstrapConflict[]
  /** Set once the older Zotly app's notes in this bucket were brought in
   *  (by this device or, when the bucket says so, another). Absent in files
   *  written before the import existed. */
  legacyImport?: S3SyncLegacyImport | null
  /** The vault this folder synced with before `moveToVault`, until the first
   *  run with the new one has used its record to settle what changed where. */
  previousVaultId?: string | null
  /** The `created_at` of the vault.json this device last synced with: one
   *  made again later (the vault emptied or moved by hand) is a new vault. */
  vaultCreatedAt?: string | null
  /** The readable copy as this device last saw it, for Settings. */
  copy?: SavedCopyStatus | null
}

export interface S3SyncLegacyImport {
  at: number
  /** Notes this device wrote into the vault. */
  notes: number
  /** Notes the old app had locked, left in the bucket. */
  locked: number
  /** True when another device had already brought them in. */
  elsewhere: boolean
}

/** The vault's own files, for bringing in the older Zotly app's notes. */
export interface S3SyncVaultFiles {
  /** Whether a file or folder is at this vault-relative path. */
  exists(path: string): Promise<boolean>
  readText(path: string): Promise<string | null>
  /** Creates missing folders. */
  writeText(path: string, content: string): Promise<void>
}

export interface S3SyncSettingsFile {
  version: 1
  vaults: Record<string, S3SyncVaultSettings>
}

export interface S3SyncHostPersistence {
  /** The settings file's contents, or null when there is none yet. */
  loadSettings(): Promise<unknown>
  saveSettings(file: S3SyncSettingsFile): Promise<void>
  /** The engine's saved state for this vault, for its pending conflicts. */
  loadState(vault: S3SyncVaultRef, vaultId: string): Promise<CloudSyncState | null>
  /** Forget the engine state once the vault stops syncing; `vaultId` is
   *  the bucket vault it synced with. */
  clearState(vault: S3SyncVaultRef, vaultId: string | null): Promise<void>
}

/** The words a host uses for itself in sentences: "computer", "iPhone". */
export interface S3SyncHostWords {
  device: string
}

export interface S3SyncHostServiceDependencies {
  persistence: S3SyncHostPersistence
  secrets: S3SyncSecrets
  /** Builds the sync engine over this vault's files for a remote. */
  createCoordinator(input: {
    vault: S3SyncVaultRef
    settings: S3SyncVaultSettings
    remote: CloudSyncRemote
    name: string
    /** Pass to the coordinator's `onProgress`, for the settings' "N of M". */
    onProgress: (progress: CloudSyncProgress) => void
    /** Pass to the coordinator's `bootstrapBase`: after a move to another
     *  vault, what each path held at the last sync with the old one. */
    bootstrapBase: () => Promise<CloudSyncBootstrapBase | null>
  }): CloudSyncCoordinator | Promise<CloudSyncCoordinator>
  /** Defaults to signed requests over `fetch` (or `fetchImplementation`).
   *  Tests pass an in-memory bucket. */
  createStore?(connection: S3SyncConnection): S3ObjectStore
  /** The bytes to upload for an upsert, for a host whose scanner keeps large
   *  files out of the content it sends (the desktop). The phones leave it
   *  out and every upload is decoded from its inline data. */
  resolveContent?(content: CloudSyncContent): Promise<Uint8Array>
  /** Offer Cloud's content-reference protocol, so files move by signed link
   *  through the host's native HTTP (the phones). See S3SyncRemoteOptions. */
  contentReferences?: boolean
  /** The native source of a large file the scanner left on disk (the phones). */
  uploadSource?(content: CloudSyncContent): S3SyncUploadSource | null
  /** The phones send S3 requests through their native HTTP, outside CORS. */
  fetchImplementation?: typeof fetch
  /** Why this vault already syncs elsewhere (Cloud, iCloud), or null. */
  syncsElsewhere?(vault: S3SyncVaultRef): Promise<string | null>
  /** Wraps a run, e.g. to save drafts in other windows first. */
  withRun?(vault: S3SyncVaultRef, run: () => Promise<CloudSyncRunSummary>): Promise<CloudSyncRunSummary>
  /** After a run or a conflict choice changed files, so the app reloads them. */
  afterChange?(vault: S3SyncVaultRef): Promise<void>
  /** The vault's files. Without it, notes the older Zotly app left in the
   *  bucket are not brought in. */
  vaultFiles?(vault: S3SyncVaultRef): S3SyncVaultFiles | Promise<S3SyncVaultFiles>
  /** For the days in daily and meeting note names; the device's own zone by default. */
  timeZone?: string
  words?: S3SyncHostWords
  now?: () => number
  /** Keep the readable copy of the vault's files beside its sync data
   *  (readable-copy.ts), after each sync. Left out, this device keeps none. */
  readableCopy?: ReadableCopyOptions
  /**
   * For a sync target other than an S3 bucket that reuses this service over
   * its own object store (Google Drive): its sentences for errors, its name
   * in the engine's conflict copies, and whether to look for the older Zotly
   * app's notes (only ever in a bucket).
   */
  target?: {
    describeError(error: unknown, label: string): string
    remoteName(settings: S3SyncVaultSettings): string
    legacyImport: boolean
    /** Said when the saved secret (the sign-in) is gone. */
    missingSecret: string
    /** Said when this vault has no settings for the target. */
    notConfigured: string
    /** Files the remote moves at once; S3's default (6) when left out. */
    remoteConcurrency?: number
    /** Where the readable copy goes; in the bucket when left out. */
    createCopyStore?(settings: S3SyncVaultSettings, secret: string): ReadableCopyStore
    /** True for a reason there can be no copy at all, not a failure. */
    copyUnavailable?(error: unknown): boolean
  }
}

const DEFAULT_PREFIX = 'zotly/'
/** Starts the id of a conflict between a note and its file in the copy. */
const COPY_CONFLICT = 'copy:'
const PREVIEW_BYTES = 1024 * 1024

/** Files in the copy that changed, as their notes did: the person picks. */
function copyConflicts(settings: S3SyncVaultSettings): IncomingOpen[] {
  return parseIncomingState(settings.copy?.incoming)?.open.filter((open) => open.why === 'conflict') ?? []
}

/** Written beside the vault in the bucket once the older Zotly app's notes
 *  are in it, so a second device does not bring them in again (and bring
 *  back a note someone has since deleted). */
export function s3LegacyImportMarkerKey(prefix: string, vaultId: string): string {
  return `${prefix}vaults/${vaultId}/imports/zotly-app.json`
}

export class S3SyncInputError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'S3SyncInputError'
  }
}

export class S3SyncHostService {
  private readonly runs = new Map<string, Promise<S3SyncRunResult>>()
  private readonly progress = new Map<string, CloudSyncProgress>()
  private readonly started = new Map<string, number>()
  private readonly imported = new Map<string, S3SyncLegacyImport>()
  /** Vaults whose remote vault was made again since this device's last run. */
  private readonly replaced = new Set<string>()
  /** The running (or waiting) run of each vault, so Disconnect can stop it. */
  private readonly runAborts = new Map<string, AbortController>()
  /**
   * Each vault's remote, kept between runs while its bucket settings and key
   * stay the same. A new remote reads the bucket's latest snapshot (the whole
   * vault's index) before anything else, and automatic sync runs every
   * minute: a phone fetched and parsed that index each time. A kept remote
   * only lists the log entries after the ones it already holds.
   */
  private readonly remotes = new Map<string, { fingerprint: string; remote: S3SyncRemote }>()
  private readonly operations = new Map<string, Promise<unknown>>()
  private settingsWrite: Promise<unknown> = Promise.resolve()
  private settingsCache: S3SyncSettingsFile | null = null
  private readonly now: () => number
  private readonly device: string
  private readonly copies: ReadableCopyRunner | null

  constructor(private readonly dependencies: S3SyncHostServiceDependencies) {
    this.now = dependencies.now ?? Date.now
    this.copies = dependencies.readableCopy ? new ReadableCopyRunner(dependencies.readableCopy, this.now) : null
    this.device = dependencies.words?.device ?? 'computer'
  }

  // --- Status ------------------------------------------------------------

  async status(vault: S3SyncVaultRef): Promise<S3SyncStatus> {
    const elsewhere = await this.dependencies.syncsElsewhere?.(vault).catch(() => null)
    const settings = elsewhere ? null : await this.vaultSettings(vault)
    const hasSecretKey = settings
      ? !!(await this.dependencies.secrets.get(vault.key).catch(() => null))
      : false
    let conflicts: S3SyncConflictSummary[] = []
    if (settings) {
      conflicts = [
        ...settings.bootstrapConflicts.map((conflict) => ({
          id: `first-sync:${conflict.item_id}`,
          path: conflict.path,
          kind: 'first-sync' as const
        })),
        ...(await this.pendingConflicts(vault, settings).catch(() => [])),
        ...copyConflicts(settings).map((open) => ({ id: COPY_CONFLICT + open.id, path: open.path, kind: 'edit' as const }))
      ]
    }
    return {
      available: !elsewhere,
      unavailableReason: elsewhere ?? null,
      configured: !!settings,
      bucket: settings?.bucket ?? null,
      region: settings?.region ?? null,
      endpoint: settings?.endpoint ?? null,
      prefix: settings?.prefix ?? null,
      forcePathStyle: settings?.forcePathStyle ?? false,
      accessKeyId: settings?.accessKeyId ?? null,
      vaultName: settings?.vaultName ?? null,
      hasSecretKey,
      canStoreSecurely: this.dependencies.secrets.canStore(),
      device: this.device,
      lastSyncedAt: settings?.lastSyncedAt ?? null,
      lastError: settings?.lastError ?? null,
      syncing: this.runs.has(vault.key),
      progress: this.runs.has(vault.key) ? (this.progress.get(vault.key) ?? null) : null,
      syncingSince: this.runs.has(vault.key) ? (this.started.get(vault.key) ?? null) : null,
      conflicts,
      ...(this.copies && settings ? { copy: this.copies.status(vault.key, settings.copy) } : {}),
      legacyImport: settings?.legacyImport
        ? {
            at: settings.legacyImport.at,
            notes: settings.legacyImport.notes,
            locked: settings.legacyImport.locked,
            elsewhere: settings.legacyImport.elsewhere
          }
        : null
    }
  }

  // --- Turning it on and off --------------------------------------------

  /**
   * Check the bucket with the given keys, keep them, then run the first sync.
   * Nothing is saved when the bucket refuses, so a typo never leaves a
   * half-set-up vault behind.
   */
  async save(vault: S3SyncVaultRef, raw: unknown): Promise<S3SyncRunResult> {
    return await this.connect(vault, normalizeS3SyncInput(raw))
  }

  /**
   * `save` for input already checked: a target that is not a bucket fills
   * the fields with its own values (Drive: the folder id as the bucket, the
   * account as the key id, the refresh token as the saved secret).
   */
  async connect(vault: S3SyncVaultRef, input: NormalizedS3SyncInput): Promise<S3SyncRunResult> {
    const elsewhere = await this.dependencies.syncsElsewhere?.(vault)
    if (elsewhere) throw new S3SyncInputError(elsewhere)
    const current = await this.vaultSettings(vault)
    const secretAccessKey = input.secretAccessKey ?? (await this.dependencies.secrets.get(vault.key))
    if (!secretAccessKey) throw new S3SyncInputError('Paste the secret access key for this access key ID.')
    if (current && current.accessKeyId !== input.accessKeyId && !input.secretAccessKey) {
      throw new S3SyncInputError('A new access key ID needs its own secret access key.')
    }
    const vaultId = s3VaultIdFor(input.vaultName)
    if (current && current.vaultId !== vaultId) {
      // Pointing a vault that has synced at another bucket vault would read
      // every file there as a change against this one.
      throw new S3SyncInputError(
        'Disconnect S3 sync first to point this vault at a different vault in the bucket.'
      )
    }
    if (input.secretAccessKey && !this.dependencies.secrets.canStore()) {
      // Say so before touching the bucket, not after writing vault.json.
      throw new S3SyncInputError(
        `This ${this.device} has no secure place to keep the secret key, so it was not saved.`
      )
    }
    const store = this.store({ ...input, credentials: { accessKeyId: input.accessKeyId, secretAccessKey } })
    try {
      await ensureS3SyncVault(store, { prefix: input.prefix, vaultId, name: input.vaultName })
    } catch (error) {
      throw new Error(this.describe(error, input.bucket))
    }
    if (input.secretAccessKey) {
      const stored = await this.dependencies.secrets.set(vault.key, input.secretAccessKey)
      if (!stored) {
        throw new S3SyncInputError(
          `This ${this.device} has no secure place to keep the secret key, so it was not saved.`
        )
      }
    }
    this.remotes.delete(vault.key)
    await this.updateSettings(vault, () => ({
      root: vault.root,
      bucket: input.bucket,
      region: input.region,
      endpoint: input.endpoint,
      prefix: input.prefix,
      forcePathStyle: input.forcePathStyle,
      accessKeyId: input.accessKeyId,
      vaultName: input.vaultName,
      vaultId,
      lastSyncedAt: current?.lastSyncedAt ?? null,
      lastError: null,
      bootstrapConflicts: current?.bootstrapConflicts ?? [],
      legacyImport: current?.legacyImport ?? null,
      copy: current?.copy ?? null
    }))
    return await this.sync(vault)
  }

  /**
   * Point a vault that syncs at another vault in the same bucket or folder,
   * keeping the record of the old one so the first run with the new one
   * takes in what changed there and sends what changed here, and asks only
   * about a file changed on both sides. The old vault stays as it is.
   */
  async moveToVault(vault: S3SyncVaultRef, vaultName: string): Promise<void> {
    const vaultId = s3VaultIdFor(vaultName)
    await this.exclusive(vault.key, async () => {
      const current = await this.vaultSettings(vault)
      if (!current || current.vaultId === vaultId) return
      const store = await this.storeFor(vault, current)
      try {
        await ensureS3SyncVault(store, { prefix: current.prefix, vaultId, name: vaultName })
      } catch (error) {
        throw new Error(this.describe(error, current.bucket))
      }
      // Keep the oldest record: a move before the first run finished still
      // settles against the vault this folder last synced in full.
      const kept = (await this.dependencies.persistence.loadState(vault, current.vaultId).catch(() => null))
        ? current.vaultId
        : current.previousVaultId ?? null
      this.remotes.delete(vault.key)
      await this.updateSettings(vault, (settings) =>
        settings
          ? {
              ...settings,
              vaultId,
              vaultName,
              previousVaultId: kept,
              vaultCreatedAt: null,
              bootstrapConflicts: [],
              lastError: null,
              // Seen against the other vault's notes: look afresh.
              ...(settings.copy ? { copy: { ...settings.copy, incoming: null } } : {})
            }
          : null
      )
    })
  }

  /**
   * Stop this vault's run, if one is going or waiting: its next request to
   * the bucket fails and the engine stops as it does when the network drops,
   * keeping what already landed and deleting nothing.
   */
  cancelRun(vault: S3SyncVaultRef): void {
    this.runAborts.get(vault.key)?.abort(new S3SyncCancelledError())
  }

  /** Stop syncing this vault. The bucket and the notes here both stay as they are. */
  async disconnect(vault: S3SyncVaultRef): Promise<void> {
    // A run can take minutes on a large vault: stop it rather than wait.
    this.cancelRun(vault)
    this.copies?.stop(vault.key)
    await this.exclusive(vault.key, async () => {
      this.remotes.delete(vault.key)
      this.copies?.stop(vault.key)
      const vaultId = (await this.vaultSettings(vault))?.vaultId ?? null
      await this.updateSettings(vault, () => null)
      await this.dependencies.secrets.delete(vault.key)
      await this.dependencies.persistence.clearState(vault, vaultId)
    })
  }

  async isConfigured(vault: S3SyncVaultRef): Promise<boolean> {
    return !!(await this.vaultSettings(vault))
  }

  // --- Sync --------------------------------------------------------------

  sync(vault: S3SyncVaultRef): Promise<S3SyncRunResult> {
    const existing = this.runs.get(vault.key)
    if (existing) return existing
    const run = async (): Promise<CloudSyncRunSummary> => {
      // Checked on every run, not only on save: a vault can start syncing
      // another way later, and two syncs on one folder fight over every file.
      const elsewhere = await this.dependencies.syncsElsewhere?.(vault)
      if (elsewhere) {
        // Settings shows the reason in place of the form; the run's own
        // record says it too, so an automatic run never fails unseen.
        await this.recordError(vault, elsewhere)
        throw new S3SyncInputError(elsewhere)
      }
      await this.requireSettings(vault)
      const abort = new AbortController()
      this.runAborts.set(vault.key, abort)
      try {
        return await this.exclusive(vault.key, async () => {
          if (abort.signal.aborted) throw new S3SyncCancelledError()
          // Read again: a disconnect may have run while this run waited.
          return await this.runOnce(vault, await this.requireSettings(vault))
        })
      } finally {
        if (this.runAborts.get(vault.key) === abort) this.runAborts.delete(vault.key)
      }
    }
    const running = (this.dependencies.withRun ? this.dependencies.withRun(vault, run) : run())
      .then(async (summary): Promise<S3SyncRunResult> => {
        const imported = this.imported.get(vault.key)
        const settings = await this.vaultSettings(vault)
        return {
          pulled: summary.pulled,
          pushed: summary.pushed,
          conflicts:
            (summary.pending_conflicts?.length ?? 0) +
            summary.bootstrap_conflicts.length +
            (settings ? copyConflicts(settings).length : 0),
          ...(imported ? { imported: imported.notes, importedLocked: imported.locked } : {})
        }
      })
      .finally(() => {
        this.runs.delete(vault.key)
        this.progress.delete(vault.key)
        this.started.delete(vault.key)
        this.imported.delete(vault.key)
      })
    this.started.set(vault.key, this.now())
    this.runs.set(vault.key, running)
    return running
  }

  private async runOnce(vault: S3SyncVaultRef, settings: S3SyncVaultSettings): Promise<CloudSyncRunSummary> {
    try {
      // Inside the try: a missing secret key or a vault that cannot be read
      // fails the run like a bucket error does, so its reason replaces the
      // last good sync's time in Settings instead of leaving that time up
      // as if nothing were wrong.
      // A vault emptied or moved away by hand gets its vault.json back, so
      // other devices find it again; the engine itself then sends this
      // device's notes back up rather than reading the empty vault as deletes.
      const fresh = await this.storeFor(vault, settings)
      const found = await fresh.get(`${settings.prefix}vaults/${settings.vaultId}/vault.json`)
      let createdAt: string | null = null
      if (found) {
        try {
          createdAt = (JSON.parse(new TextDecoder().decode(found.body)) as { created_at?: unknown }).created_at as string
        } catch {
          createdAt = null
        }
      }
      const madeAgain =
        !found ||
        (typeof createdAt === 'string' &&
          (settings.vaultCreatedAt
            ? settings.vaultCreatedAt !== createdAt
            : settings.lastSyncedAt !== null && Date.parse(createdAt) > settings.lastSyncedAt))
      if (madeAgain) {
        // The kept remote may still point at where the vault was (a Drive
        // folder moved elsewhere): start this run from the bucket as it is,
        // and join it as a first sync that deletes nothing here.
        this.remotes.delete(vault.key)
        this.replaced.add(vault.key)
        if (!found) {
          createdAt = (
            await ensureS3SyncVault(fresh, { prefix: settings.prefix, vaultId: settings.vaultId, name: settings.vaultName })
          ).created_at
        }
      }
      if (typeof createdAt === 'string' && createdAt !== settings.vaultCreatedAt) {
        const seen = createdAt
        await this.updateSettings(vault, (current) => (current ? { ...current, vaultCreatedAt: seen } : null))
      }
      const coordinator = await this.coordinator(vault, settings)
      let result: Awaited<ReturnType<CloudSyncCoordinator['sync']>>
      try {
        result = await coordinator.sync()
      } finally {
        this.replaced.delete(vault.key)
      }
      // Never let the old app's notes stop a sync: a bucket key that may not
      // read them, or a damaged log, leaves it to try again next run.
      const brought = await this.bringInLegacyNotes(vault, settings).catch(() => null)
      if (brought && brought.notes > 0) {
        // Send what was just written, so the bucket's vault has it too.
        const second = await (await this.coordinator(vault, settings)).sync()
        result = {
          ...second,
          pulled: result.pulled + second.pulled,
          pushed: result.pushed + second.pushed,
          conflicts: [...result.conflicts, ...second.conflicts],
          bootstrapConflicts: [...result.bootstrapConflicts, ...second.bootstrapConflicts],
          localConflicts: [...result.localConflicts, ...second.localConflicts],
          legacyConflictCopies: [...result.legacyConflictCopies, ...second.legacyConflictCopies],
          refusedPaths: [...result.refusedPaths, ...second.refusedPaths]
        }
      }
      if (brought) {
        const { found, ...record } = brought
        // Only a bucket the old app used gets the marker.
        if (found && !record.elsewhere) await this.markLegacyImported(vault, settings)
        this.imported.set(vault.key, record)
        await this.updateSettings(vault, (current) => (current ? { ...current, legacyImport: record } : null))
      }
      await this.updateSettings(vault, (current) =>
        current
          ? {
              ...current,
              lastSyncedAt: this.now(),
              lastError: null,
              bootstrapConflicts: result.bootstrapConflicts,
              previousVaultId: null
            }
          : null
      )
      await this.copyAfterRun(vault).catch(() => undefined)
      return {
        cursor: result.state.cursor,
        pulled: result.pulled,
        pushed: result.pushed,
        conflicts: result.conflicts,
        bootstrap_conflicts: result.bootstrapConflicts,
        local_conflicts: result.localConflicts,
        pending_conflicts: result.pendingConflicts,
        legacy_conflict_copies: result.legacyConflictCopies,
        refused_paths: result.refusedPaths
      }
    } catch (error) {
      // Start the next run from the bucket itself, not from what this run
      // had read before it failed.
      this.remotes.delete(vault.key)
      if (this.runAborts.get(vault.key)?.signal.aborted || error instanceof S3SyncCancelledError) {
        throw new S3SyncCancelledError()
      }
      const message = this.describe(error, settings.bucket)
      await this.recordError(vault, message)
      throw new Error(message)
    } finally {
      await this.dependencies.afterChange?.(vault).catch(() => undefined)
    }
  }

  // --- The readable copy -----------------------------------------------------

  /** Start the copy's next pass. It waits for this run to end, and nothing
   *  waits for it. */
  private async copyAfterRun(vault: S3SyncVaultRef): Promise<void> {
    const remote = this.remotes.get(vault.key)
    const settings = await this.vaultSettings(vault)
    if (!this.copies || !remote || !settings) return
    const secret = await this.dependencies.secrets.get(vault.key)
    if (!secret) return
    const target = this.dependencies.target
    this.copies.after({
      key: vault.key,
      fingerprint: remote.fingerprint,
      createStore: () =>
        target?.createCopyStore
          ? target.createCopyStore(settings, secret)
          : createS3ReadableCopyStore({
              store: this.store({
                bucket: settings.bucket,
                region: settings.region,
                endpoint: settings.endpoint,
                forcePathStyle: settings.forcePathStyle,
                credentials: { accessKeyId: settings.accessKeyId, secretAccessKey: secret }
              }),
              prefix: settings.prefix,
              vaultId: settings.vaultId,
              bucket: settings.bucket
            }),
      remote: remote.remote,
      vaultId: settings.vaultId,
      vaultCreatedAt: settings.vaultCreatedAt ?? null,
      whileIdle: async () => {
        for (let run = this.runs.get(vault.key); run; run = this.runs.get(vault.key)) await run.catch(() => undefined)
      },
      describeError: (error) =>
        target?.copyUnavailable?.(error)
          ? { message: error instanceof Error ? error.message : String(error), unavailable: true }
          : { message: this.describe(error, settings.bucket) },
      save: async (copy) => {
        await this.updateSettings(vault, (current) =>
          current && current.vaultId === settings.vaultId && current.bucket === settings.bucket
            ? { ...current, copy: { ...copy, ...(current.copy?.incoming ? { incoming: current.copy.incoming } : {}) } }
            : current
        )
      },
      incoming: this.incomingHooks(vault, settings, remote.remote)
    })
  }

  /** The way from the copy into the vault: this device's place in what
   *  people changed there, and the log their changes go into. */
  private incomingHooks(
    vault: S3SyncVaultRef,
    settings: S3SyncVaultSettings,
    remote: S3SyncRemote
  ): NonNullable<ReadableCopyInput['incoming']> {
    return {
      load: async () => parseIncomingState((await this.vaultSettings(vault))?.copy?.incoming),
      save: async (update) => {
        await this.saveIncoming(vault, settings, update)
      },
      // A sync uses the same remote, so neither runs during one.
      refresh: () => this.exclusiveStep(vault, () => remote.refresh(settings.vaultId)),
      append: (body, bytes) => this.exclusiveStep(vault, () => remote.append(settings.vaultId, body, bytes))
    }
  }

  private async saveIncoming(vault: S3SyncVaultRef, settings: S3SyncVaultSettings, update: IncomingUpdate): Promise<void> {
    const before = parseIncomingState((await this.vaultSettings(vault))?.copy?.incoming)
    if (before && before.source === update.source && before.token === update.token && !update.whole && !update.seen.size) return
    await this.updateSettings(vault, (current) => {
      if (!current || current.vaultId !== settings.vaultId || current.bucket !== settings.bucket) return current
      const copy: SavedCopyStatus = current.copy ?? { location: null, files: 0, finishedAt: null, error: null, problems: null }
      return { ...current, copy: { ...copy, incoming: applyIncoming(parseIncomingState(copy.incoming), update) } }
    })
  }

  /** `exclusive`, with Disconnect able to stop it as it stops a run. */
  private exclusiveStep<T>(vault: S3SyncVaultRef, step: () => Promise<T>): Promise<T> {
    return this.exclusive(vault.key, async () => {
      const own = this.runAborts.has(vault.key) ? null : new AbortController()
      if (own) this.runAborts.set(vault.key, own)
      try {
        return await step()
      } finally {
        if (own && this.runAborts.get(vault.key) === own) this.runAborts.delete(vault.key)
      }
    })
  }

  /** A conflict between a note and its file in the copy, with what settles it. */
  private async copyConflict(
    vault: S3SyncVaultRef,
    settings: S3SyncVaultSettings,
    conflictId: string
  ): Promise<{ open: IncomingOpen; incoming: ReadableCopyIncoming; files: IncomingVault }> {
    const open = copyConflicts(settings).find((candidate) => COPY_CONFLICT + candidate.id === conflictId)
    const secret = await this.dependencies.secrets.get(vault.key)
    const incoming = open && secret ? this.dependencies.target?.createCopyStore?.(settings, secret).incoming : undefined
    if (!open || !incoming) throw new S3SyncInputError('That conflict was already settled.')
    const remote = await this.remoteFor(vault, settings)
    // An app just opened has not read the log yet.
    if (!remote.index(settings.vaultId, 0)) await this.exclusiveStep(vault, () => remote.refresh(settings.vaultId))
    return {
      open,
      incoming,
      files: {
        files: () => remote.index(settings.vaultId, 0)?.files ?? [],
        read: (sha256) => remote.blob(settings.vaultId, sha256),
        refresh: () => remote.refresh(settings.vaultId),
        append: (body, bytes) => remote.append(settings.vaultId, body, bytes)
      }
    }
  }

  private async resolveCopyConflict(
    vault: S3SyncVaultRef,
    settings: S3SyncVaultSettings,
    conflictId: string,
    choice: S3SyncConflictChoice
  ): Promise<void> {
    try {
      const { open, incoming, files } = await this.copyConflict(vault, settings, conflictId)
      await this.exclusiveStep(vault, () =>
        incoming.settle({
          open,
          choice,
          vault: files,
          besidePath: (path) => s3KeepBothPath(path, this.device),
          ...(this.dependencies.readableCopy?.maxBytes !== undefined ? { maxBytes: this.dependencies.readableCopy.maxBytes } : {})
        })
      )
      await this.updateSettings(vault, (current) => {
        const state = parseIncomingState(current?.copy?.incoming)
        return current?.copy && state
          ? { ...current, copy: { ...current.copy, incoming: { ...state, open: state.open.filter((other) => other.id !== open.id) } } }
          : current
      })
      this.copies?.forget(vault.key)
    } catch (error) {
      if (error instanceof S3SyncInputError) throw error
      if (error instanceof IncomingChoiceError) throw new S3SyncInputError(error.message)
      throw new Error(this.describe(error, settings.bucket))
    }
  }

  private async copyConflictPreview(
    vault: S3SyncVaultRef,
    settings: S3SyncVaultSettings,
    conflictId: string
  ): Promise<S3SyncConflictPreview> {
    const { open, incoming, files } = await this.copyConflict(vault, settings, conflictId)
    const note = files.files().find((file) => cloudSyncPathKey(file.path) === cloudSyncPathKey(open.path))
    if (!note) throw new IncomingChoiceError('That conflict was already settled.')
    const [there, bytes] = await Promise.all([
      incoming.preview(open),
      note.byteLength <= PREVIEW_BYTES ? files.read(note.sha256) : Promise.resolve(null)
    ])
    const text = bytes && describeCloudSyncFile(note.path, bytes).encoding === 'utf8' ? new TextDecoder().decode(bytes) : null
    return {
      id: conflictId,
      path: note.path,
      local: { text, deleted: false, byteLength: note.byteLength },
      remote: { text: there.text, deleted: false, byteLength: there.byteLength }
    }
  }

  /** For tests: resolves when the readable copy has nothing left to do now. */
  async copySettled(vault: S3SyncVaultRef): Promise<void> {
    await this.copies?.settled(vault.key)
  }

  // --- Conflicts ----------------------------------------------------------

  async resolveConflict(vault: S3SyncVaultRef, conflictId: unknown, choice: unknown): Promise<void> {
    if (typeof conflictId !== 'string' || !conflictId || conflictId.length > 200) {
      throw new S3SyncInputError('That conflict is not one this vault has.')
    }
    if (choice !== 'local' && choice !== 'remote' && choice !== 'both') {
      throw new S3SyncInputError(`Choose this ${this.device}’s version, the bucket’s, or both.`)
    }
    const settings = await this.requireSettings(vault)
    if (conflictId.startsWith(COPY_CONFLICT)) return await this.resolveCopyConflict(vault, settings, conflictId, choice)
    await this.exclusive(vault.key, async () => {
      const coordinator = await this.coordinator(vault, settings)
      try {
        if (conflictId.startsWith('first-sync:')) {
          const itemId = conflictId.slice('first-sync:'.length)
          const conflict = settings.bootstrapConflicts.find((candidate) => candidate.item_id === itemId)
          if (!conflict) throw new S3SyncInputError('That conflict was already settled.')
          await coordinator.resolveBootstrapConflict({
            conflict,
            choice: choice === 'remote' ? 'cloud' : choice,
            ...(choice === 'both' ? { keep_both_path: s3KeepBothPath(conflict.path, this.device) } : {})
          })
          await this.updateSettings(vault, (current) =>
            current
              ? {
                  ...current,
                  bootstrapConflicts: current.bootstrapConflicts.filter((candidate) => candidate.item_id !== itemId)
                }
              : null
          )
          return
        }
        const details = await coordinator.getConflict(conflictId)
        await coordinator.resolveConflict({
          conflict_id: conflictId,
          choice: choice === 'remote' ? 'cloud' : choice,
          expected_local_sha256: details.local.sha256,
          expected_cloud_revision: details.cloud.revision,
          ...(choice === 'both'
            ? { keep_both_path: s3KeepBothPath(details.local.path ?? details.conflict.path, this.device) }
            : {})
        })
      } catch (error) {
        if (error instanceof S3SyncInputError) throw error
        throw new Error(this.describe(error, settings.bucket))
      } finally {
        await this.dependencies.afterChange?.(vault).catch(() => undefined)
      }
    })
  }

  /**
   * What each version of a conflicted note says, for the preview before a
   * pick. It reads only, so it never waits behind a run.
   */
  async conflictPreview(vault: S3SyncVaultRef, conflictId: unknown): Promise<S3SyncConflictPreview> {
    if (typeof conflictId !== 'string' || !conflictId || conflictId.length > 200) {
      throw new S3SyncInputError('That conflict is not one this vault has.')
    }
    const settings = await this.requireSettings(vault)
    try {
      if (conflictId.startsWith(COPY_CONFLICT)) return await this.copyConflictPreview(vault, settings, conflictId)
      const coordinator = await this.coordinator(vault, settings)
      if (conflictId.startsWith('first-sync:')) {
        const itemId = conflictId.slice('first-sync:'.length)
        const conflict = settings.bootstrapConflicts.find((candidate) => candidate.item_id === itemId)
        if (!conflict) throw new S3SyncInputError('That conflict was already settled.')
        const details = await coordinator.getBootstrapConflict(conflict)
        return {
          id: conflictId,
          path: conflict.path,
          local: { text: details.local.text, deleted: false, byteLength: details.local.byte_length },
          remote: { text: details.cloud.text, deleted: false, byteLength: details.cloud.byte_length }
        }
      }
      const details = await coordinator.getConflict(conflictId)
      return {
        id: conflictId,
        path: details.local.path ?? details.cloud.path ?? details.conflict.path,
        local: { text: details.local.text, deleted: details.local.deleted, byteLength: details.local.byte_length },
        remote: { text: details.cloud.text, deleted: details.cloud.deleted, byteLength: details.cloud.byte_length }
      }
    } catch (error) {
      if (error instanceof S3SyncInputError) throw error
      throw new Error(this.describe(error, settings.bucket))
    }
  }

  private async pendingConflicts(
    vault: S3SyncVaultRef,
    settings: S3SyncVaultSettings
  ): Promise<S3SyncConflictSummary[]> {
    const state = await this.dependencies.persistence.loadState(vault, settings.vaultId)
    return Object.values(state?.pending_conflicts ?? {}).map((conflict) => ({
      id: conflict.id,
      path: conflict.local.path ?? conflict.cloud.path ?? conflict.base.path ?? '',
      kind: 'edit' as const
    }))
  }

  // --- Plumbing ----------------------------------------------------------

  private describe(error: unknown, label: string): string {
    const text = this.dependencies.target ? this.dependencies.target.describeError(error, label) : describeS3SyncError(error, label)
    // The engine's own sentences name ZenNotes Cloud; on this page they speak
    // of the place this vault actually syncs with.
    if (error instanceof S3SyncInputError || !(error instanceof Error) || text !== error.message) return text
    return renameCloud(text, this.dependencies.target ? 'Google Drive' : 'S3')
  }

  /** Drop the kept remote, e.g. after a new sign-in, so the next run reads afresh. */
  forgetRemote(vault: S3SyncVaultRef): void {
    this.remotes.delete(vault.key)
  }

  private store(connection: S3SyncConnection): S3ObjectStore {
    if (this.dependencies.createStore) return this.dependencies.createStore(connection)
    return createS3HttpObjectStore({
      bucket: connection.bucket,
      region: connection.region,
      credentials: connection.credentials,
      ...(connection.endpoint ? { endpoint: connection.endpoint } : {}),
      forcePathStyle: connection.forcePathStyle,
      ...(this.dependencies.fetchImplementation ? { fetchImplementation: this.dependencies.fetchImplementation } : {})
    })
  }

  // --- The older Zotly app's notes ------------------------------------------

  /**
   * Bring the notes the older Zotly app left in this bucket into the vault,
   * once. Runs after the first pull, so a note another device already
   * brought in (and sent through the bucket) is on disk and is not written
   * twice; a file that is there with other text keeps its text, and the old
   * note goes beside it. Returns null when there is nothing to do this run.
   */
  private async bringInLegacyNotes(
    vault: S3SyncVaultRef,
    settings: S3SyncVaultSettings
  ): Promise<(S3SyncLegacyImport & { found: boolean }) | null> {
    if (settings.legacyImport || !this.dependencies.vaultFiles) return null
    if (this.dependencies.target && !this.dependencies.target.legacyImport) return null
    const store = await this.storeFor(vault, settings)
    const at = this.now()
    if (await store.get(s3LegacyImportMarkerKey(settings.prefix, settings.vaultId))) {
      return { at, notes: 0, locked: 0, elsewhere: true, found: true }
    }
    const legacy = await readZotlyLegacyNotes(store, {
      prefix: ZOTLY_LEGACY_PREFIX,
      ...(this.dependencies.timeZone ? { timeZone: this.dependencies.timeZone } : {})
    })
    if (legacy.source === 'none') return { at, notes: 0, locked: 0, elsewhere: false, found: false }
    const files = await this.dependencies.vaultFiles(vault)
    const base = (await files.exists('inbox')) ? 'inbox' : ''
    let written = 0
    for (const file of zotlyLegacyFiles(legacy.notes, base, {
      ...(this.dependencies.timeZone ? { timeZone: this.dependencies.timeZone } : {})
    })) {
      let path = file.path
      if (await files.exists(path)) {
        const existing = await files.readText(path)
        if (existing === file.content) continue
        path = path.replace(/\.md$/, ' (old Zotly).md')
        if (await files.exists(path)) continue
      }
      await files.writeText(path, file.content)
      written += 1
    }
    return { at, notes: written, locked: legacy.locked, elsewhere: false, found: true }
  }

  private async markLegacyImported(vault: S3SyncVaultRef, settings: S3SyncVaultSettings): Promise<void> {
    const key = s3LegacyImportMarkerKey(settings.prefix, settings.vaultId)
    const store = await this.storeFor(vault, settings)
    const body = new TextEncoder().encode(
      JSON.stringify({ format: 1, from: 'zotly-app', imported_at: new Date(this.now()).toISOString() })
    )
    try {
      await store.put(key, body, { ifNoneMatch: '*', contentType: 'application/json' })
    } catch (error) {
      // Another device wrote it first: the same fact.
      if (!(error instanceof S3PreconditionFailedError)) throw error
    }
  }

  private async remoteFor(vault: S3SyncVaultRef, settings: S3SyncVaultSettings): Promise<S3SyncRemote> {
    const secretAccessKey = await this.dependencies.secrets.get(vault.key)
    const fingerprint = JSON.stringify([
      settings.vaultId,
      settings.bucket,
      settings.region,
      settings.endpoint,
      settings.forcePathStyle,
      settings.prefix,
      settings.accessKeyId,
      secretAccessKey
    ])
    const kept = this.remotes.get(vault.key)
    if (kept && kept.fingerprint === fingerprint) return kept.remote
    const store = await this.storeFor(vault, settings)
    const remote = createS3SyncRemote({
      store,
      prefix: settings.prefix,
      ...(this.dependencies.target?.remoteConcurrency ? { concurrency: this.dependencies.target.remoteConcurrency } : {}),
      ...(this.dependencies.resolveContent ? { resolveContent: this.dependencies.resolveContent } : {}),
      ...(this.dependencies.contentReferences ? { contentReferences: true } : {}),
      ...(this.dependencies.uploadSource ? { uploadSource: this.dependencies.uploadSource } : {})
    })
    // The engine checks this between steps, so a stopped run ends there too.
    Object.defineProperty(remote, 'downloadSignal', {
      get: () => this.runAborts.get(vault.key)?.signal,
      configurable: true
    })
    this.remotes.set(vault.key, { fingerprint, remote })
    return remote
  }

  private async storeFor(vault: S3SyncVaultRef, settings: S3SyncVaultSettings): Promise<S3ObjectStore> {
    const secretAccessKey = await this.dependencies.secrets.get(vault.key)
    if (!secretAccessKey) {
      throw new S3SyncInputError(
        this.dependencies.target?.missingSecret ??
          `The secret access key is missing from this ${this.device}. Paste it again in Settings.`
      )
    }
    return cancellableStore(
      this.store({
        bucket: settings.bucket,
        region: settings.region,
        endpoint: settings.endpoint,
        forcePathStyle: settings.forcePathStyle,
        credentials: { accessKeyId: settings.accessKeyId, secretAccessKey }
      }),
      () => this.runAborts.get(vault.key)?.signal
    )
  }

  private async coordinator(vault: S3SyncVaultRef, settings: S3SyncVaultSettings): Promise<CloudSyncCoordinator> {
    const remote = await this.remoteFor(vault, settings)
    return await this.dependencies.createCoordinator({
      vault,
      settings,
      remote,
      name: this.dependencies.target?.remoteName(settings) ?? `S3 (${settings.bucket})`,
      onProgress: (progress) => this.progress.set(vault.key, { ...progress }),
      bootstrapBase: async () => {
        // A move to another vault settles against the old vault's record; a
        // vault made again, against this one's own record.
        const replaced = this.replaced.has(vault.key) ? ('replaced' as const) : null
        if (!settings.previousVaultId) return replaced
        const old = await this.dependencies.persistence.loadState(vault, settings.previousVaultId)
        if (!old) return replaced
        const base = new Map<string, string>()
        for (const item of Object.values(old.items)) base.set(cloudSyncPathKey(item.path), item.sha256)
        return base
      }
    })
  }

  /** Keep a failed run's reason for Settings. Never throws: the run's own
   *  error is the one to report. */
  private async recordError(vault: S3SyncVaultRef, message: string): Promise<void> {
    await this.updateSettings(vault, (current) => (current ? { ...current, lastError: message } : null)).catch(
      () => undefined
    )
  }

  private async requireSettings(vault: S3SyncVaultRef): Promise<S3SyncVaultSettings> {
    const settings = await this.vaultSettings(vault)
    if (!settings) throw new S3SyncInputError(this.dependencies.target?.notConfigured ?? 'This vault does not sync with S3.')
    return settings
  }

  private async vaultSettings(vault: S3SyncVaultRef): Promise<S3SyncVaultSettings | null> {
    return (await this.readSettings()).vaults[vault.key] ?? null
  }

  private async readSettings(): Promise<S3SyncSettingsFile> {
    if (this.settingsCache) return this.settingsCache
    let parsed: unknown = null
    try {
      parsed = await this.dependencies.persistence.loadSettings()
    } catch {
      // Damaged: no vault syncs with S3.
    }
    const file = parsed as Partial<S3SyncSettingsFile> | null
    if (file && file.version === 1 && file.vaults && typeof file.vaults === 'object') {
      this.settingsCache = file as S3SyncSettingsFile
      return this.settingsCache
    }
    this.settingsCache = { version: 1, vaults: {} }
    return this.settingsCache
  }

  private updateSettings(
    vault: S3SyncVaultRef,
    update: (current: S3SyncVaultSettings | null) => S3SyncVaultSettings | null
  ): Promise<S3SyncVaultSettings | null> {
    const write = this.settingsWrite.catch(() => undefined).then(async () => {
      const settings = await this.readSettings()
      const next = update(settings.vaults[vault.key] ?? null)
      const vaults = { ...settings.vaults }
      if (next) vaults[vault.key] = next
      else delete vaults[vault.key]
      const file: S3SyncSettingsFile = { version: 1, vaults }
      await this.dependencies.persistence.saveSettings(file)
      this.settingsCache = file
      return next
    })
    this.settingsWrite = write
    return write
  }

  private exclusive<T>(key: string, operation: () => Promise<T>): Promise<T> {
    const previous = this.operations.get(key)
    let current!: Promise<T>
    current = (previous ? previous.catch(() => undefined) : Promise.resolve())
      .then(operation)
      .finally(() => {
        if (this.operations.get(key) === current) this.operations.delete(key)
      })
    this.operations.set(key, current)
    return current
  }
}

// --- Stopping a run ----------------------------------------------------------

/** A run stopped by Disconnect. */
export class S3SyncCancelledError extends Error {
  constructor() {
    super('Sync stopped.')
    this.name = 'S3SyncCancelledError'
  }
}

/**
 * The store, with every call failing as soon as `signal()` aborts: a request
 * already on the wire is left to finish, but the run stops waiting for it.
 */
function cancellableStore(store: S3ObjectStore, signal: () => AbortSignal | undefined): S3ObjectStore {
  const guard = <T>(call: () => Promise<T>): Promise<T> => {
    const current = signal()
    if (!current) return call()
    if (current.aborted) return Promise.reject(new S3SyncCancelledError())
    const pending = call()
    pending.catch(() => undefined)
    return new Promise<T>((resolve, reject) => {
      const stop = () => reject(new S3SyncCancelledError())
      current.addEventListener('abort', stop, { once: true })
      pending.then(
        (value) => {
          current.removeEventListener('abort', stop)
          resolve(value)
        },
        (error: unknown) => {
          current.removeEventListener('abort', stop)
          reject(error)
        }
      )
    })
  }
  return {
    get: (key) => guard(() => store.get(key)),
    put: (key, body, options) => guard(() => store.put(key, body, options)),
    list: (prefix, options) => guard(() => store.list(prefix, options)),
    ...(store.presign
      ? { presign: (method: 'GET' | 'PUT', key: string, options: { expiresSeconds: number }) => guard(() => store.presign!(method, key, options)) }
      : {})
  }
}

// --- Input ---------------------------------------------------------------

export interface NormalizedS3SyncInput {
  bucket: string
  region: string
  endpoint: string | null
  prefix: string
  forcePathStyle: boolean
  accessKeyId: string
  secretAccessKey: string | null
  vaultName: string
}

function text(value: unknown, max: number): string {
  return typeof value === 'string' ? value.trim().slice(0, max) : ''
}

export function normalizeS3SyncInput(raw: unknown): NormalizedS3SyncInput {
  const input = (raw && typeof raw === 'object' ? raw : {}) as Partial<Record<keyof S3SyncSettingsInput, unknown>>
  const bucket = text(input.bucket, 100)
  if (!/^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$/.test(bucket)) {
    throw new S3SyncInputError('Bucket names are 3 to 63 lowercase letters, numbers, dots and hyphens.')
  }
  const region = text(input.region, 40) || 'us-east-1'
  if (!/^[a-z0-9-]{2,32}$/.test(region)) throw new S3SyncInputError('That region does not look right, e.g. us-east-1.')
  const endpoint = normalizeEndpoint(text(input.endpoint, 300))
  const accessKeyId = text(input.accessKeyId, 128)
  if (!/^[A-Za-z0-9._-]{8,128}$/.test(accessKeyId)) throw new S3SyncInputError('Paste the access key ID.')
  const secretAccessKey = text(input.secretAccessKey, 256) || null
  const vaultName = text(input.vaultName, 80)
  if (!vaultName) throw new S3SyncInputError('Name the vault in the bucket, e.g. Notes.')
  s3VaultIdFor(vaultName)
  return {
    bucket,
    region,
    endpoint,
    prefix: normalizeS3Prefix(typeof input.prefix === 'string' ? input.prefix : DEFAULT_PREFIX),
    forcePathStyle: input.forcePathStyle === true || endpoint !== null,
    accessKeyId,
    secretAccessKey,
    vaultName
  }
}

function normalizeEndpoint(value: string): string | null {
  if (!value) return null
  let url: URL
  try {
    url = new URL(value)
  } catch {
    throw new S3SyncInputError('The endpoint must be a full address, e.g. https://example.r2.cloudflarestorage.com.')
  }
  const local = url.hostname === 'localhost' || url.hostname === '127.0.0.1' || url.hostname === '[::1]'
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && local)) {
    throw new S3SyncInputError('The endpoint must use https, except for a store on this computer.')
  }
  if (url.username || url.password || url.search || url.hash) {
    throw new S3SyncInputError('The endpoint is just the service address, without a query or sign-in.')
  }
  return url.toString().replace(/\/+$/, '')
}

export function normalizeS3Prefix(value: string): string {
  const trimmed = value.trim().replace(/^\/+/, '').replace(/\/{2,}/g, '/')
  if (!trimmed) return ''
  if (!/^[A-Za-z0-9!_.*'()\/-]{1,200}$/.test(trimmed) || trimmed.split('/').includes('..')) {
    throw new S3SyncInputError('The folder in the bucket can use letters, numbers and - _ . / only.')
  }
  return trimmed.endsWith('/') ? trimmed : `${trimmed}/`
}

/** The vault's folder name in the bucket: the same name on every device. */
export function s3VaultIdFor(name: string): string {
  const id = name
    .normalize('NFKD')
    .replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 64)
  if (!id) throw new S3SyncInputError('Use at least one letter or number in the vault name.')
  return id
}

/** `Inbox/plan.md` becomes `Inbox/plan (this computer).md`. */
export function s3KeepBothPath(relativePath: string, device = 'computer'): string {
  const slash = relativePath.lastIndexOf('/')
  const dot = relativePath.lastIndexOf('.')
  const extension = dot > slash + 1 ? relativePath.slice(dot) : ''
  const base = extension ? relativePath.slice(0, -extension.length) : relativePath
  return `${base} (this ${device})${extension}`
}

/** Words for the settings page. Never includes keys: S3 errors name only the bucket. */
export function describeS3SyncError(error: unknown, bucket: string): string {
  if (error instanceof S3SyncInputError) return error.message
  if (error instanceof S3RequestError) {
    if (error.status === 403 || error.code === 'AccessDenied' || error.code === 'SignatureDoesNotMatch' ||
      error.code === 'InvalidAccessKeyId') {
      return `The bucket ${bucket} refused these keys. Check the access key, the secret and the bucket policy.`
    }
    if (error.status === 404 || error.code === 'NoSuchBucket') return `There is no bucket named ${bucket} in that region.`
    if (error.code === 'PermanentRedirect' || error.code === 'AuthorizationHeaderMalformed') {
      return `The bucket ${bucket} is in a different region. Check the region.`
    }
    return `The bucket ${bucket} answered with an error (${error.code ?? error.status}).`
  }
  if (error instanceof S3SyncError) {
    if (error.code === 'SYNC_BUSY') return 'Another device is syncing this vault right now. Try again in a moment.'
    if (error.code === 'SYNC_ENCRYPTION_UNSUPPORTED') return 'End-to-end encrypted vaults cannot sync with S3 yet.'
    return error.message
  }
  if (error instanceof TypeError) return `ZenNotes could not reach the bucket ${bucket}. Check the connection and the endpoint.`
  // A phone's native request that never got an answer, after its retries.
  if (error instanceof Error && /timed out|connection was lost|network connection/i.test(error.message)) {
    return `The connection to the bucket ${bucket} kept timing out. Sync will try again; a stronger signal or Wi-Fi helps.`
  }
  return error instanceof Error ? error.message : String(error)
}
