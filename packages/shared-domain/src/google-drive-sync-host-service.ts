import type { CloudSyncContent, CloudSyncRunSummary } from '@zennotes/bridge-contract/cloud-sync'
import type {
  GoogleDriveFolder,
  GoogleDriveSyncConnectInput,
  GoogleDriveSyncRunResult,
  GoogleDriveSyncConflictPreview,
  GoogleDriveSyncStatus,
  GoogleDriveSyncVault
} from '@zennotes/bridge-contract/google-drive-sync'
import type { CloudSyncCoordinator, CloudSyncProgress, CloudSyncRemote } from './cloud-sync-coordinator'
import {
  beginGoogleOAuth,
  createGoogleTokenSource,
  exchangeGoogleOAuthCode,
  googleDriveAccount,
  GoogleOAuthError,
  parseGoogleOAuthCallback,
  revokeGoogleToken,
  GoogleSignInExpiredError,
  type GoogleOAuthClient,
  type GoogleOAuthPending
} from './google-drive-auth'
import {
  createGoogleDriveObjectStore,
  GoogleDriveClient,
  googleDriveFolderName,
  GoogleDriveRequestError,
  listGoogleDriveFolders,
  listGoogleDriveSyncVaults,
  type GoogleDriveTokenSource
} from './google-drive-object-store'
import { GOOGLE_DRIVE_DATA_FOLDER_KEY, settleGoogleDriveDataFolder, findGoogleDriveDataFolder } from './google-drive-data-folder'
import {
  createGoogleDriveReadableCopyStore,
  GOOGLE_DRIVE_COPY_WRITES,
  GoogleDriveCopyUnavailableError
} from './readable-copy-drive'
import type { ReadableCopyOptions } from './readable-copy-runner'
import {
  describeS3SyncError,
  S3SyncHostService,
  S3SyncInputError,
  s3VaultIdFor,
  type S3SyncHostPersistence,
  type S3SyncHostWords,
  type S3SyncSecrets,
  type S3SyncVaultRef,
  type S3SyncVaultSettings
} from './s3-sync-host-service'
import { S3SyncError } from './s3-sync-remote'
import { S3PreconditionFailedError } from './s3-object-store'

/** Tells one Google sign-in from another in saved settings, which never hold
 *  the token itself: Drive's place in its change list is one account's own. */
function signInTag(token: string): string {
  let a = 0x811c9dc5
  let b = 0x1000193
  for (let i = 0; i < token.length; i += 1) {
    a = Math.imul(a ^ token.charCodeAt(i), 0x01000193)
    b = Math.imul(b ^ token.charCodeAt(i), 0x5bd1e995)
  }
  return `${(a >>> 0).toString(36)}-${(b >>> 0).toString(36)}`
}

function safeVaultId(name: string): string | null {
  try {
    return s3VaultIdFor(name)
  } catch {
    return null
  }
}

/**
 * Google Drive sync for a local vault, the same on every host. It is S3
 * sync's host service run over a Drive folder (google-drive-object-store.ts)
 * with Google sign-in in front, so the engine, its conflict choices and its
 * first-sync rules are the ones S3 sync already has, and a vault can sync
 * with a bucket and a Drive folder at once: the host runs one after the
 * other under one lock, and each brings the other's changes along through
 * the vault's files. A note changed in both places since the last run is a
 * conflict in the second run, with the usual choices in Settings.
 *
 * Hosts keep Drive's settings, engine state and refresh tokens apart from
 * S3's (their own file, folder and secret names), so the two never read
 * each other's records.
 *
 * Inside the folder the person picks, Zotly keeps its sync data in one
 * folder, `.zotly`, holding `vaults/<vault>/` exactly as a bucket would, and
 * beside it the readable copy: the vault's own folders and files
 * (readable-copy-drive.ts), where files the person adds or edits come back
 * into the vault (google-drive-incoming.ts). `.zotly` was `zotly` in older builds; the first
 * run here renames it (google-drive-data-folder.ts). In the store's keys and
 * in saved settings it stays `zotly/`.
 *
 * The picked folder is the vault: every device that picks it syncs the same
 * notes, whatever each calls its vault. `.zotly/folder.json` names the one
 * vault the folder syncs; the first device to pick an empty folder writes
 * it. A folder that already held more than one vault (from before this
 * record) gets the one most recently changed, and a device still on another
 * moves to it on its next run, keeping its own edits (`moveToVault`).
 */

export const GOOGLE_DRIVE_SYNC_PREFIX = 'zotly/'
/** Blobs a Drive sync hands the store at once: a whole batch, so they share
 *  one pack. The store's own gates keep Drive requests to 16 at a time. */
export const GOOGLE_DRIVE_SYNC_CONCURRENCY = 128
/** Names the vault a picked folder syncs (see the class's notes). */
const FOLDER_RECORD_KEY = 'zotly/folder.json'
const PENDING_LIFETIME_MS = 10 * 60 * 1000

export interface GoogleDriveSyncMeta {
  version: 1
  /** The sign-in waiting for Google to send the person back. */
  pending: (GoogleOAuthPending & { vaultKey: string; root: string }) | null
  vaults: Record<string, { account: string; folderName: string | null }>
}

export interface GoogleDriveSyncHostDependencies {
  /** The build's Google client, or null when this build has none. */
  oauth: Pick<GoogleOAuthClient, 'clientId' | 'clientSecret'> | null
  /** Said in Settings when `oauth` is null. */
  unavailableReason?: string
  persistence: S3SyncHostPersistence
  meta: { load(): Promise<unknown>; save(meta: GoogleDriveSyncMeta): Promise<void> }
  /** The refresh token, per vault. */
  secrets: S3SyncSecrets
  createCoordinator(input: {
    vault: S3SyncVaultRef
    settings: S3SyncVaultSettings
    remote: CloudSyncRemote
    name: string
    onProgress: (progress: CloudSyncProgress) => void
    bootstrapBase: () => Promise<Map<string, string> | null>
  }): CloudSyncCoordinator | Promise<CloudSyncCoordinator>
  resolveContent?(content: CloudSyncContent): Promise<Uint8Array>
  fetchImplementation?: typeof fetch
  syncsElsewhere?(vault: S3SyncVaultRef): Promise<string | null>
  /** Wraps a run: the host's lock shared with S3 sync goes here. */
  withRun?(vault: S3SyncVaultRef, run: () => Promise<CloudSyncRunSummary>): Promise<CloudSyncRunSummary>
  afterChange?(vault: S3SyncVaultRef): Promise<void>
  words?: S3SyncHostWords
  now?: () => number
  /** Keep the vault's files readable in the picked folder too. */
  readableCopy?: ReadableCopyOptions
  /** For tests: skip the waits between Drive requests. */
  sleep?: (ms: number) => Promise<void>
}

export class GoogleDriveSyncHostService {
  private readonly inner: S3SyncHostService
  private readonly tokens = new Map<string, GoogleDriveTokenSource>()
  private readonly folderNames = new Map<string, string>()
  /** Picked folder id -> the id of the "zotly" folder in it at the last look. */
  private readonly dataFolders = new Map<string, string | null>()
  private metaCache: GoogleDriveSyncMeta | null = null
  private metaWrite: Promise<unknown> = Promise.resolve()
  private readonly now: () => number
  private readonly device: string

  constructor(private readonly dependencies: GoogleDriveSyncHostDependencies) {
    this.now = dependencies.now ?? Date.now
    this.device = dependencies.words?.device ?? 'computer'
    this.inner = new S3SyncHostService({
      persistence: dependencies.persistence,
      secrets: dependencies.secrets,
      createCoordinator: dependencies.createCoordinator,
      createStore: (connection) =>
        createGoogleDriveObjectStore({
          rootFolderId: connection.bucket,
          dataFolderKey: GOOGLE_DRIVE_DATA_FOLDER_KEY,
          token: this.tokenSource(connection.credentials.secretAccessKey),
          ...(dependencies.fetchImplementation ? { fetchImplementation: dependencies.fetchImplementation } : {})
        }),
      ...(dependencies.resolveContent ? { resolveContent: dependencies.resolveContent } : {}),
      ...(dependencies.syncsElsewhere ? { syncsElsewhere: dependencies.syncsElsewhere } : {}),
      ...(dependencies.withRun ? { withRun: dependencies.withRun } : {}),
      ...(dependencies.afterChange ? { afterChange: dependencies.afterChange } : {}),
      ...(dependencies.words ? { words: dependencies.words } : {}),
      ...(dependencies.now ? { now: dependencies.now } : {}),
      ...(dependencies.readableCopy ? { readableCopy: dependencies.readableCopy } : {}),
      target: {
        createCopyStore: (settings, token) =>
          createGoogleDriveReadableCopyStore({
            // Its own client, so its writes queue behind none of the sync's.
            client: new GoogleDriveClient(this.tokenSource(token), {
              ...(dependencies.fetchImplementation ? { fetchImplementation: dependencies.fetchImplementation } : {}),
              ...(dependencies.sleep ? { sleep: dependencies.sleep } : {}),
              maxWrites: GOOGLE_DRIVE_COPY_WRITES
            }),
            pickedFolderId: settings.bucket,
            folderName: this.folderNames.get(settings.bucket) ?? null,
            vaultId: settings.vaultId,
            source: signInTag(token),
            ...(dependencies.sleep ? { sleep: dependencies.sleep } : {})
          }),
        copyUnavailable: (error) => error instanceof GoogleDriveCopyUnavailableError,
        describeError: (error, folderId) => describeGoogleDriveSyncError(error, this.folderNames.get(folderId) ?? null),
        remoteName: (settings) => `Google Drive (${this.folderNames.get(settings.bucket) ?? 'folder'})`,
        legacyImport: false,
        missingSecret: `The Google sign-in is missing from this ${this.device}. Sign in to Google again in Settings.`,
        notConfigured: 'This vault does not sync with Google Drive.',
        // A batch's blobs go to the store together, so they share a pack;
        // the store's own gates keep requests under Drive's limits.
        remoteConcurrency: GOOGLE_DRIVE_SYNC_CONCURRENCY
      }
    })
  }

  private client(): Pick<GoogleOAuthClient, 'clientId' | 'clientSecret'> {
    const oauth = this.dependencies.oauth
    if (!oauth) throw new S3SyncInputError(this.unavailable())
    return oauth
  }

  private unavailable(): string {
    return this.dependencies.unavailableReason ?? 'Google Drive sync is not set up in this build of Zotly.'
  }

  private tokenSource(refreshToken: string): GoogleDriveTokenSource {
    let source = this.tokens.get(refreshToken)
    if (!source) {
      source = createGoogleTokenSource(this.client(), refreshToken, {
        ...(this.dependencies.fetchImplementation ? { fetchImplementation: this.dependencies.fetchImplementation } : {})
      })
      this.tokens.set(refreshToken, source)
    }
    return source
  }

  private fetcher(): typeof fetch {
    return this.dependencies.fetchImplementation ?? ((input, init) => fetch(input, init))
  }

  // --- Status ------------------------------------------------------------

  async status(vault: S3SyncVaultRef): Promise<GoogleDriveSyncStatus> {
    const meta = await this.readMeta()
    const record = meta.vaults[vault.key] ?? null
    const signedIn = !!record && !!(await this.dependencies.secrets.get(vault.key).catch(() => null))
    if (!this.dependencies.oauth) {
      return {
        ...emptyStatus(this.device, this.dependencies.secrets.canStore()),
        available: false,
        unavailableReason: this.unavailable()
      }
    }
    const s3 = await this.inner.status(vault)
    if (s3.bucket && record?.folderName) this.folderNames.set(s3.bucket, record.folderName)
    return {
      available: s3.available,
      unavailableReason: s3.unavailableReason,
      signedIn,
      account: record?.account ?? null,
      configured: s3.configured,
      folderId: s3.bucket,
      folderName: record?.folderName ?? null,
      vaultName: s3.vaultName,
      signInPending: !!meta.pending && meta.pending.vaultKey === vault.key && meta.pending.expiresAt > this.now(),
      canStoreSecurely: s3.canStoreSecurely,
      device: this.device,
      lastSyncedAt: s3.lastSyncedAt,
      lastError: s3.lastError,
      syncing: s3.syncing,
      progress: s3.progress ?? null,
      syncingSince: s3.syncingSince ?? null,
      ...(s3.copy ? { copy: s3.copy } : {}),
      conflicts: s3.conflicts
    }
  }

  /** The sync vaults already in a folder, for joining one another device made. */
  async listVaults(vault: S3SyncVaultRef, folderId: unknown): Promise<GoogleDriveSyncVault[]> {
    const id = typeof folderId === 'string' && /^[A-Za-z0-9_-]{1,200}$/.test(folderId) ? folderId : null
    if (!id || id === 'root') return []
    try {
      const vaults = await listGoogleDriveSyncVaults(await this.driveClient(vault), id, GOOGLE_DRIVE_SYNC_PREFIX)
      return vaults
    } catch (error) {
      throw new Error(describeGoogleDriveSyncError(error, null))
    }
  }

  async isConfigured(vault: S3SyncVaultRef): Promise<boolean> {
    return this.dependencies.oauth ? await this.inner.isConfigured(vault) : false
  }

  // --- Google sign-in ------------------------------------------------------

  /** The Google page to open. The host opens it and hands back what Google sends to `redirectUri`. */
  async beginSignIn(vault: S3SyncVaultRef, redirectUri: string): Promise<string> {
    if (!this.dependencies.secrets.canStore()) {
      throw new S3SyncInputError(`This ${this.device} has no secure place to keep a Google sign-in.`)
    }
    const elsewhere = await this.dependencies.syncsElsewhere?.(vault)
    if (elsewhere) throw new S3SyncInputError(elsewhere)
    const account = (await this.readMeta()).vaults[vault.key]?.account ?? null
    const { url, pending } = await beginGoogleOAuth(
      { ...this.client(), redirectUri },
      { now: this.now(), lifetimeMs: PENDING_LIFETIME_MS, loginHint: account }
    )
    await this.updateMeta((meta) => ({ ...meta, pending: { ...pending, vaultKey: vault.key, root: vault.root } }))
    return url
  }

  /**
   * Finish the sign-in Google sent the person back from. Returns the vault
   * it was for, or null when the address is not a Drive sign-in this host
   * is waiting for (another link the app received).
   */
  async completeSignIn(callbackUrl: string): Promise<S3SyncVaultRef | null> {
    const meta = await this.readMeta()
    const pending = meta.pending
    let parsedState: string | null = null
    try {
      parsedState = new URL(callbackUrl).searchParams.get('state')
    } catch {
      return null
    }
    if (!pending || !parsedState || parsedState !== pending.state) return null
    await this.updateMeta((current) => ({ ...current, pending: null }))
    if (pending.expiresAt <= this.now()) throw new GoogleOAuthError('That Google sign-in took too long. Sign in again.', 'expired')
    const { code } = parseGoogleOAuthCallback(callbackUrl)
    const tokens = await exchangeGoogleOAuthCode({ ...this.client(), redirectUri: pending.redirectUri }, pending, code, this.fetcher())
    const account = await googleDriveAccount(tokens.accessToken, this.fetcher())
    const vault: S3SyncVaultRef = { key: pending.vaultKey, root: pending.root }
    const previous = await this.dependencies.secrets.get(vault.key).catch(() => null)
    const stored = await this.dependencies.secrets.set(vault.key, tokens.refreshToken)
    if (!stored) throw new S3SyncInputError(`This ${this.device} has no secure place to keep a Google sign-in.`)
    if (previous && previous !== tokens.refreshToken) {
      this.tokens.delete(previous)
      void revokeGoogleToken(previous, this.fetcher())
    }
    this.tokens.set(
      tokens.refreshToken,
      createGoogleTokenSource(this.client(), tokens.refreshToken, {
        initial: { accessToken: tokens.accessToken, expiresAt: tokens.expiresAt },
        ...(this.dependencies.fetchImplementation ? { fetchImplementation: this.dependencies.fetchImplementation } : {})
      })
    )
    this.inner.forgetRemote(vault)
    await this.updateMeta((current) => ({
      ...current,
      vaults: {
        ...current.vaults,
        [vault.key]: { account: account.email, folderName: current.vaults[vault.key]?.folderName ?? null }
      }
    }))
    return vault
  }

  /** Forget a sign-in that never came back (the person closed the page). */
  async cancelSignIn(): Promise<void> {
    await this.updateMeta((meta) => ({ ...meta, pending: null }))
  }

  // --- The folder ----------------------------------------------------------

  async listFolders(vault: S3SyncVaultRef, parentId: unknown): Promise<GoogleDriveFolder[]> {
    const parent = typeof parentId === 'string' && /^[A-Za-z0-9_-]{1,200}$/.test(parentId) ? parentId : 'root'
    try {
      return await listGoogleDriveFolders(await this.driveClient(vault), parent)
    } catch (error) {
      throw new Error(describeGoogleDriveSyncError(error, null))
    }
  }

  async connect(vault: S3SyncVaultRef, raw: unknown): Promise<GoogleDriveSyncRunResult> {
    const input = (raw && typeof raw === 'object' ? raw : {}) as Partial<Record<keyof GoogleDriveSyncConnectInput, unknown>>
    const folderId = typeof input.folderId === 'string' ? input.folderId.trim() : ''
    if (!/^[A-Za-z0-9_-]{1,200}$/.test(folderId)) throw new S3SyncInputError('Pick a folder in your Google Drive.')
    // Only a name for a vault this device starts in an empty folder; a folder
    // that already syncs keeps its own vault, whatever this one is called.
    const localName = typeof input.vaultName === 'string' ? input.vaultName.trim().slice(0, 80) : ''
    const record = (await this.readMeta()).vaults[vault.key]
    if (!record) throw new S3SyncInputError('Sign in to Google first.')
    const current = await this.inner.status(vault)
    if (current.configured && current.bucket !== folderId) {
      // The engine's record is of the old folder: every file in a new one
      // would read as a change against it.
      throw new S3SyncInputError('Disconnect Google Drive sync first to pick a different folder.')
    }
    let folderName: string | null
    try {
      folderName = await googleDriveFolderName(await this.driveClient(vault), folderId)
    } catch (error) {
      throw new Error(describeGoogleDriveSyncError(error, null))
    }
    if (!folderName) throw new S3SyncInputError('That folder is gone, or this Google account cannot open it.')
    this.folderNames.set(folderId, folderName)
    let vaultName: string
    try {
      vaultName = await this.folderVaultName(vault, folderId, localName || folderName)
    } catch (error) {
      throw new Error(describeGoogleDriveSyncError(error, folderName))
    }
    await this.updateMeta((meta) => ({
      ...meta,
      vaults: { ...meta.vaults, [vault.key]: { account: record.account, folderName } }
    }))
    if (current.configured && current.vaultName !== null && s3VaultIdFor(current.vaultName) !== s3VaultIdFor(vaultName)) {
      await this.inner.moveToVault(vault, vaultName)
      return await this.inner.sync(vault)
    }
    return await this.inner.connect(vault, {
      bucket: folderId,
      region: 'google-drive',
      endpoint: null,
      prefix: GOOGLE_DRIVE_SYNC_PREFIX,
      forcePathStyle: false,
      accessKeyId: record.account,
      secretAccessKey: null,
      vaultName
    })
  }

  // --- Sync ----------------------------------------------------------------

  async sync(vault: S3SyncVaultRef): Promise<GoogleDriveSyncRunResult> {
    this.client()
    const record = (await this.readMeta()).vaults[vault.key]
    const status = await this.inner.status(vault)
    if (status.bucket && record?.folderName) this.folderNames.set(status.bucket, record.folderName)
    if (status.configured && status.bucket && status.vaultName) {
      // A device set up before the folder named its vault, or on another
      // vault in it, moves to the folder's own before this run.
      let vaultName: string | null = null
      try {
        vaultName = await this.folderVaultName(vault, status.bucket, status.vaultName)
      } catch {
        vaultName = null // Drive unreachable: the run itself says why.
      }
      if (vaultName && s3VaultIdFor(vaultName) !== s3VaultIdFor(status.vaultName)) {
        await this.inner.moveToVault(vault, vaultName)
      }
    }
    return await this.inner.sync(vault)
  }

  /**
   * The name of the vault the folder syncs: the one `.zotly/folder.json`
   * names, or (first time) the vault already there that changed last, or a
   * new one named `fallback`, written down so every device agrees.
   */
  private async folderVaultName(vault: S3SyncVaultRef, folderId: string, fallback: string): Promise<string> {
    const token = await this.dependencies.secrets.get(vault.key)
    if (!token) throw new S3SyncInputError('Sign in to Google first.')
    const store = createGoogleDriveObjectStore({
      rootFolderId: folderId,
      dataFolderKey: GOOGLE_DRIVE_DATA_FOLDER_KEY,
      token: this.tokenSource(token),
      ...(this.dependencies.fetchImplementation ? { fetchImplementation: this.dependencies.fetchImplementation } : {})
    })
    const read = async (): Promise<string | null> => {
      const found = await store.get(FOLDER_RECORD_KEY)
      if (!found) return null
      try {
        const record = JSON.parse(new TextDecoder().decode(found.body)) as { vault_id?: unknown; name?: unknown }
        if (typeof record.vault_id !== 'string') return null
        const name = typeof record.name === 'string' ? record.name : record.vault_id
        return safeVaultId(name) === record.vault_id ? name : safeVaultId(record.vault_id) === record.vault_id ? record.vault_id : null
      } catch {
        return null
      }
    }
    // Read on every run, not kept: a run is the time to notice that the
    // folder's record names another vault than this device syncs.
    const remember = (name: string): string => name
    // Zotly's folder moved away or made again (a backup moved by hand): the
    // kept remote still knows the old folder's ids, so read afresh.
    // Give it its new name on the way; sync works under either, so a rename
    // Drive refuses, or one cut short, only waits for the next run.
    const client = await this.driveClient(vault)
    const dataFolder =
      (await settleGoogleDriveDataFolder(client, folderId, this.now).catch(() => findGoogleDriveDataFolder(client, folderId)))?.id ?? null
    if (this.dataFolders.has(folderId) && this.dataFolders.get(folderId) !== dataFolder) this.inner.forgetRemote(vault)
    this.dataFolders.set(folderId, dataFolder)
    const named = await read()
    if (named) return remember(named)
    const existing = await listGoogleDriveSyncVaults(await this.driveClient(vault), folderId, GOOGLE_DRIVE_SYNC_PREFIX)
    const newest = existing.reduce<(typeof existing)[number] | null>(
      (best, entry) => (!best || entry.lastChangeAt > best.lastChangeAt ? entry : best),
      null
    )
    const name = newest
      ? safeVaultId(newest.name) === newest.id ? newest.name : newest.id
      : safeVaultId(fallback) ? fallback : 'Notes'
    const body = new TextEncoder().encode(
      JSON.stringify({ format: 1, vault_id: s3VaultIdFor(name), name, created_at: new Date(this.now()).toISOString() })
    )
    try {
      await store.put(FOLDER_RECORD_KEY, body, { ifNoneMatch: '*' })
    } catch (error) {
      // Another device wrote it first: go by its choice.
      if (!(error instanceof S3PreconditionFailedError)) throw error
      const theirs = await read()
      if (theirs) return remember(theirs)
      return name
    }
    return remember(name)
  }

  /** For tests: resolves when the readable copy has nothing left to do now. */
  copySettled(vault: S3SyncVaultRef): Promise<void> {
    return this.inner.copySettled(vault)
  }

  async resolveConflict(vault: S3SyncVaultRef, conflictId: unknown, choice: unknown): Promise<void> {
    await this.inner.resolveConflict(vault, conflictId, choice)
  }

  conflictPreview(vault: S3SyncVaultRef, conflictId: unknown): Promise<GoogleDriveSyncConflictPreview> {
    return this.inner.conflictPreview(vault, conflictId)
  }

  /** Stop syncing with Drive and sign out here. The folder and the notes here stay as they are. */
  async disconnect(vault: S3SyncVaultRef): Promise<void> {
    const token = await this.dependencies.secrets.get(vault.key).catch(() => null)
    await this.inner.disconnect(vault)
    await this.dependencies.secrets.delete(vault.key).catch(() => undefined)
    await this.updateMeta((meta) => {
      const vaults = { ...meta.vaults }
      delete vaults[vault.key]
      return { ...meta, vaults, pending: meta.pending?.vaultKey === vault.key ? null : meta.pending }
    })
    if (token) {
      this.tokens.delete(token)
      await revokeGoogleToken(token, this.fetcher())
    }
  }

  // --- Plumbing ------------------------------------------------------------

  private async driveClient(vault: S3SyncVaultRef): Promise<GoogleDriveClient> {
    const token = await this.dependencies.secrets.get(vault.key)
    if (!token) throw new S3SyncInputError('Sign in to Google first.')
    return new GoogleDriveClient(this.tokenSource(token), {
      ...(this.dependencies.fetchImplementation ? { fetchImplementation: this.dependencies.fetchImplementation } : {})
    })
  }

  private async readMeta(): Promise<GoogleDriveSyncMeta> {
    if (this.metaCache) return this.metaCache
    let parsed: unknown = null
    try {
      parsed = await this.dependencies.meta.load()
    } catch {
      // Damaged: no vault is signed in.
    }
    const file = parsed as Partial<GoogleDriveSyncMeta> | null
    this.metaCache =
      file && file.version === 1 && file.vaults && typeof file.vaults === 'object'
        ? { version: 1, pending: file.pending ?? null, vaults: file.vaults }
        : { version: 1, pending: null, vaults: {} }
    return this.metaCache
  }

  private updateMeta(update: (meta: GoogleDriveSyncMeta) => GoogleDriveSyncMeta): Promise<GoogleDriveSyncMeta> {
    const write = this.metaWrite.catch(() => undefined).then(async () => {
      const next = update(await this.readMeta())
      await this.dependencies.meta.save(next)
      this.metaCache = next
      return next
    })
    this.metaWrite = write
    return write
  }
}

function emptyStatus(device: string, canStoreSecurely: boolean): GoogleDriveSyncStatus {
  return {
    available: true,
    unavailableReason: null,
    signedIn: false,
    account: null,
    configured: false,
    folderId: null,
    folderName: null,
    vaultName: null,
    signInPending: false,
    canStoreSecurely,
    device,
    lastSyncedAt: null,
    lastError: null,
    syncing: false,
    conflicts: []
  }
}

/** What a host shows when it has no Drive sync at all (no vault open, no client). */
export function unavailableGoogleDriveSyncStatus(reason: string, device = 'device', canStoreSecurely = false): GoogleDriveSyncStatus {
  return { ...emptyStatus(device, canStoreSecurely), available: false, unavailableReason: reason }
}

/** Words for the settings page. Never includes tokens. */
export function describeGoogleDriveSyncError(error: unknown, folderName: string | null): string {
  const folder = folderName ? `the Drive folder ${folderName}` : 'Google Drive'
  if (error instanceof S3SyncInputError) return error.message
  if (error instanceof GoogleSignInExpiredError || error instanceof GoogleOAuthError) return error.message
  if (error instanceof GoogleDriveRequestError) {
    if (error.status === 401) return 'Google ended the sign-in for Drive sync. Sign in to Google again in Settings.'
    if (error.reason === 'storageQuotaExceeded') return 'Your Google Drive is full, so Zotly could not save notes to it.'
    if (error.reason === 'insufficientPermissions' || error.reason === 'insufficientFilePermissions') {
      return `This Google account cannot write to ${folder}. Pick a folder you own or can edit.`
    }
    if (error.reason === 'cannotDownloadAbusiveFile' || error.reason === 'cannotAcknowledgeAbuse') {
      return 'Google Drive flagged one of Zotly’s sync files and won’t hand it over to this Google account. Sign in with the account that owns the folder.'
    }
    if (error.status === 403) return `Google Drive refused the request (${error.reason ?? 'forbidden'}). Sync will try again.`
    if (error.status === 404) return `${folderName ? `The Drive folder ${folderName}` : 'That Drive folder'} is gone, or this Google account can no longer open it.`
    return `Google Drive answered with an error (${error.reason ?? error.status}).`
  }
  if (error instanceof S3SyncError) return describeS3SyncError(error, folder).replace('with S3', 'with Google Drive')
  if (error instanceof TypeError) return 'ZenNotes could not reach Google Drive. Check the connection.'
  if (error instanceof Error && /timed out|connection was lost|network connection/i.test(error.message)) {
    return 'The connection to Google Drive kept timing out. Sync will try again; a stronger signal or Wi-Fi helps.'
  }
  return error instanceof Error ? error.message : String(error)
}
