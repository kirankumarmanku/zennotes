import { syncTargetSkipsPath } from '@zennotes/shared-domain/cloud-sync'
import type { S3SyncConflictChoice, S3SyncConflictPreview, S3SyncRunResult, S3SyncSettingsInput, S3SyncStatus } from '@zennotes/bridge-contract/s3-sync'
import { CloudSyncCoordinator, type CloudSyncBootstrapBase, type CloudSyncProgress, type CloudSyncRemote, type CloudSyncStateStore } from '@zennotes/shared-domain/cloud-sync-coordinator'
import type { CloudSyncState } from '@zennotes/shared-domain/cloud-sync-engine'
import type { PortableCloudSyncFileSystem } from '@zennotes/shared-domain/cloud-sync-portable-filesystem'
import type { S3ObjectStore, S3PresignedRequest } from '@zennotes/shared-domain/s3-object-store'
import type { S3SyncUploadSource } from '@zennotes/shared-domain/s3-sync-remote'
import type { CloudSyncContent } from '@zennotes/bridge-contract/cloud-sync'
import {
  S3SyncHostService,
  type S3SyncConnection,
  type S3SyncSettingsFile,
  type S3SyncVaultFiles,
  type S3SyncVaultRef
} from '@zennotes/shared-domain/s3-sync-host-service'
import type { ReadableCopyOptions } from '@zennotes/shared-domain/readable-copy-runner'
import { hasSyncFastPath, portableHost } from './host'
import { createHostFetch } from './host-fetch'
import { trackCloudSyncChanges } from './cloud-sync-refresh'
import { S3ScanCachedRepository } from './mobile-s3-scan-cache'
import { CachedCloudSyncRepository } from './cloud-sync-repository'
import { mobileUploadSourceUri } from './mobile-direct-upload'
import { getMobileCloudVaultLink } from './mobile-cloud-sync'
import type { PortableVault } from './vault-fs'
import { randomUUID } from './uuid'
import { SyncTargetLock } from '@zennotes/shared-domain/sync-target-lock'

/** S3 and Google Drive runs on one vault go one after the other. */
export const mobileSyncTargetLock = new SyncTargetLock()

/**
 * S3 sync on a phone: the open on-device vault syncs straight with a bucket
 * the person owns, in exactly the format the desktop app writes
 * (shared-domain s3-sync-remote.ts), so a Mac and a phone that name the same
 * bucket, folder and vault share one set of notes.
 *
 * The rules are shared-domain's S3SyncHostService, the same object the desktop
 * app runs. What differs is where things live:
 *
 * - settings: `zennotes-s3-sync/settings.json` in the host's durable storage
 *   (Capacitor's Directory.Data on the phones), no secret in it;
 * - engine state: `zennotes-s3-sync/states/<vault>/<bucket vault>.json`;
 * - the secret access key: the host's SecretStorage (the iOS Keychain,
 *   Android's Keystore), under `s3-sync:<vault>`;
 * - requests: the host's native HTTP, so the bucket needs no CORS rule.
 *
 * Files move the way ZenNotes Cloud moves them on the phones
 * (CachedCloudSyncRepository): the native side hashes each changed file, and
 * a scan cache skips the files that have not changed since their last read,
 * because auto sync scans the vault every minute. The bucket signs links
 * (SigV4 query signing), so a file above 256 KiB comes down by native
 * download into a staging file checked against its hash, and a file above
 * 5 MiB goes up by native PUT, as Cloud's own signed links do: neither passes
 * through the web view. A host with no native sync path (the browser) reads
 * files as base64 through the shared repository (mobile-s3-scan-cache.ts).
 */

const STORAGE_ROOT = 'zennotes-s3-sync'
const SETTINGS_PATH = `${STORAGE_ROOT}/settings.json`
const SECRET_PREFIX = 's3-sync:'

export interface MobileS3SyncOverrides {
  /** Tests pass an in-memory bucket. */
  createStore?(connection: S3SyncConnection): S3ObjectStore
  /** null: no readable copy in this test. */
  readableCopy?: ReadableCopyOptions | null
}

/**
 * A phone's part in the readable copy (shared-domain readable-copy.ts): a
 * hundred files a minute at most, so a first copy of a large vault neither
 * warms the phone nor keeps a computer from taking it over, and nothing so
 * large that it would crowd the web view's memory.
 */
export const MOBILE_READABLE_COPY: ReadableCopyOptions = { maxItems: 100, maxBytes: 20 * 1024 * 1024 }

let overrides: MobileS3SyncOverrides = {}
let service: S3SyncHostService | null = null
const vaults = new Map<string, PortableVault>()

/** For tests: swap the bucket and start from a fresh service. */
export function configureMobileS3Sync(next: MobileS3SyncOverrides): void {
  overrides = next
  service = null
  vaults.clear()
}

function device(): string {
  return portableHost().shell.deviceWord ?? 'device'
}

function hostService(): S3SyncHostService {
  if (service) return service
  service = new S3SyncHostService({
    words: { device: device() },
    fetchImplementation: createHostFetch(),
    withRun: (vault, run) => mobileSyncTargetLock.run(vault.key, run),
    contentReferences: true,
    ...(overrides.readableCopy === null ? {} : { readableCopy: overrides.readableCopy ?? MOBILE_READABLE_COPY }),
    uploadSource: nativeUploadSource,
    ...(overrides.createStore ? { createStore: overrides.createStore } : {}),
    secrets: {
      async get(id) {
        const secrets = portableHost().secrets
        if (!secrets.available()) return null
        await secrets.prepare?.()
        return secrets.get(SECRET_PREFIX + id)
      },
      async set(id, secret) {
        const secrets = portableHost().secrets
        if (!secrets.available()) return false
        await secrets.prepare?.()
        await secrets.set(SECRET_PREFIX + id, secret)
        return true
      },
      async delete(id) {
        const secrets = portableHost().secrets
        if (!secrets.available()) return
        await secrets.prepare?.()
        await secrets.remove(SECRET_PREFIX + id)
      },
      canStore: () => portableHost().secrets.available()
    },
    persistence: {
      async loadSettings() {
        const raw = await portableHost().storage.read(SETTINGS_PATH)
        return raw === null ? null : (JSON.parse(raw) as unknown)
      },
      async saveSettings(file: S3SyncSettingsFile) {
        await portableHost().storage.write(SETTINGS_PATH, JSON.stringify(file))
      },
      loadState: (vault, vaultId) => stateStore(vault).load(vaultId),
      async clearState(vault, vaultId) {
        // A vault points at one bucket vault at a time (save refuses a change).
        if (!vaultId) return
        await portableHost().storage.remove(statePath(vault, vaultId))
        await portableHost().storage.remove(scanCachePath(vault, vaultId))
      }
    },
    async syncsElsewhere(vault) {
      const local = vaults.get(vault.key)
      if (!local) return null
      const other = await portableHost().vaults.syncsElsewhere?.(local)
      if (other) return other
      if (await getMobileCloudVaultLink(local).catch(() => null)) {
        return 'This vault already syncs with ZenNotes Cloud. Unlink it there before syncing it with S3.'
      }
      return null
    },
    async afterChange(vault) {
      await refreshers.get(vault.key)?.()
    },
    vaultFiles(vault) {
      const local = vaults.get(vault.key)
      if (!local) throw new Error('Open the vault again to sync it with S3.')
      return mobileVaultFiles(local)
    },
    createCoordinator({ vault, settings, remote, name, onProgress, bootstrapBase }) {
      const local = vaults.get(vault.key)
      if (!local) throw new Error('Open the vault again to sync it with S3.')
      const changes = trackCloudSyncChanges(syncFileSystem(local), () => local.rescan())
      refreshers.set(vault.key, changes.refresh)
      const states = stateStore(vault)
      const cache = {
        loadTracked: () => states.load(settings.vaultId),
        loadCache: async () => {
          const raw = await portableHost().storage.read(scanCachePath(vault, settings.vaultId))
          return raw === null ? null : (JSON.parse(raw) as unknown)
        },
        saveCache: (next: Record<string, unknown>) =>
          portableHost().storage.write(scanCachePath(vault, settings.vaultId), JSON.stringify(next))
      }
      const files = local.fs
      const repository =
        hasSyncFastPath(files) && portableHost().http.putFile
          ? new CachedCloudSyncRepository(changes.fs, files, {
              ...cache,
              // A Welcome note nobody touched waits for the bucket's copy on a
              // vault's first sync, as it does for Cloud.
              isFirstSync: async () => (await states.load(settings.vaultId)) === null
            }, changes.markChanged, {
              // The notes a scan finds changed are the ones the app just
              // saved: re-reading the whole vault for them after every pause
              // in typing kept the phone busy and warm.
              refreshAfterLocalEdits: false
            })
          : new S3ScanCachedRepository(changes.fs, files, cache)
      return new CloudSyncCoordinator(
        settings.vaultId,
        remote,
        repository,
        states,
        { itemId: randomUUID, operationId: randomUUID },
        { remoteName: name, serviceName: name, pathFits: () => true, skipsPath: syncTargetSkipsPath, onProgress, bootstrapBase }
      )
    }
  })
  return service
}

const refreshers = new Map<string, () => Promise<void>>()

/**
 * A large file the native scan left on disk, sent to the bucket by the
 * host's native PUT, which checks the bytes against the hash as it reads
 * them. Null for content the scan read into memory: the remote sends that.
 */
function nativeUploadSource(content: CloudSyncContent): S3SyncUploadSource | null {
  const uri = mobileUploadSourceUri(content)
  const http = portableHost().http
  if (uri === undefined || !http.putFile) return null
  return {
    async put(target: S3PresignedRequest) {
      const response = await http.putFile!({
        url: target.url,
        // Only `host` is signed. The iPhone attaches a file body only when
        // a Content-Type is set.
        headers: { 'Content-Type': 'application/octet-stream', ...target.headers },
        uri,
        sha256: content.sha256,
        byteLength: content.byte_length
      })
      if (response.status < 200 || response.status >= 300) {
        throw new Error(`The S3 bucket refused a file upload (${response.status}).`)
      }
    }
  }
}

async function vaultRef(vault: PortableVault): Promise<S3SyncVaultRef> {
  const key = await fingerprint(vault.fs.syncKey)
  vaults.set(key, vault)
  return { key, root: vault.fs.syncKey }
}

export async function getMobileS3SyncStatus(vault: PortableVault): Promise<S3SyncStatus> {
  return hostService().status(await vaultRef(vault))
}

export async function saveMobileS3Sync(vault: PortableVault, input: S3SyncSettingsInput): Promise<S3SyncRunResult> {
  return hostService().save(await vaultRef(vault), input)
}

export async function syncMobileS3Vault(vault: PortableVault): Promise<S3SyncRunResult> {
  return hostService().sync(await vaultRef(vault))
}

export async function disconnectMobileS3Sync(vault: PortableVault): Promise<void> {
  await hostService().disconnect(await vaultRef(vault))
}

export async function resolveMobileS3SyncConflict(
  vault: PortableVault,
  conflictId: string,
  choice: S3SyncConflictChoice
): Promise<void> {
  await hostService().resolveConflict(await vaultRef(vault), conflictId, choice)
}

export async function previewMobileS3SyncConflict(vault: PortableVault, conflictId: string): Promise<S3SyncConflictPreview> {
  return hostService().conflictPreview(await vaultRef(vault), conflictId)
}

/** Whether this vault syncs with S3: Cloud linking refuses such a vault. */
export async function isMobileS3SyncConfigured(vault: PortableVault): Promise<boolean> {
  return hostService().isConfigured(await vaultRef(vault))
}

/** What S3 sync says when the open vault is not an on-device one. */
export function unavailableMobileS3SyncStatus(reason: string): S3SyncStatus {
  return {
    available: false,
    unavailableReason: reason,
    configured: false,
    bucket: null,
    region: null,
    endpoint: null,
    prefix: null,
    forcePathStyle: false,
    accessKeyId: null,
    vaultName: null,
    hasSecretKey: false,
    canStoreSecurely: portableHost().secrets.available(),
    lastSyncedAt: null,
    lastError: null,
    syncing: false,
    conflicts: [],
    device: device()
  }
}

// --- Plumbing --------------------------------------------------------------

function statePath(vault: S3SyncVaultRef, vaultId: string, root = STORAGE_ROOT): string {
  return `${root}/states/${vault.key}/${encodeURIComponent(vaultId)}.json`
}

/** Each file's size, time and hash at its last full read, so a run reads
 *  only files that changed since (mobile-s3-scan-cache.ts). */
function scanCachePath(vault: S3SyncVaultRef, vaultId: string, root = STORAGE_ROOT): string {
  return `${root}/scan-cache/${vault.key}/${encodeURIComponent(vaultId)}.json`
}

function stateStore(vault: S3SyncVaultRef, root = STORAGE_ROOT): CloudSyncStateStore {
  return {
    async load(vaultId: string): Promise<CloudSyncState | null> {
      // Only a verified absence reads as "no state": HostStorage throws on
      // anything else, so a flaky read never re-runs the first sync and
      // forgets deletions the bucket already acknowledged.
      const raw = await portableHost().storage.read(statePath(vault, vaultId, root))
      if (raw === null) return null
      return JSON.parse(raw) as CloudSyncState
    },
    async save(state: CloudSyncState): Promise<void> {
      await portableHost().storage.write(statePath(vault, state.vault_id, root), JSON.stringify(state))
    }
  }
}

/** The vault's files as the shared repository reads them (as Cloud's
 *  browser path does): strict listings, verified absence, base64 bytes. */
function syncFileSystem(vault: PortableVault): PortableCloudSyncFileSystem {
  const files = vault.fs
  const folders = new Set<string>()
  return {
    // Strict on purpose: readdir maps failure to [], which a scan would read
    // as an empty vault and plan a delete for every tracked item.
    readdir: async (directory) =>
      (await files.readdirStrict(directory)).map((entry) => ({
        name: entry.name,
        type: entry.type === 'directory' ? 'directory' : 'file'
      })),
    // Null only for a verified absence: an evicted iCloud file must never
    // read as deleted.
    stat: (path) => files.statVerified(path),
    readBase64: (path) => files.readBase64(path),
    writeText: async (path, value) => {
      await ensureParent(path)
      await files.writeText(path, value)
    },
    writeBase64: async (path, value) => {
      await ensureParent(path)
      await files.writeBase64(path, value)
    },
    deleteFile: (path) => files.deleteFile(path),
    rename: async (from, to) => {
      await ensureParent(to)
      try {
        await files.rename(from, to)
      } catch (error) {
        folders.clear()
        throw error
      }
    }
  }

  async function ensureParent(path: string): Promise<void> {
    // A pulled file or move may land in a folder this phone does not have
    // yet, and Capacitor's rename fails on a missing parent.
    const parent = path.includes('/') ? path.slice(0, path.lastIndexOf('/')) : ''
    if (!parent || folders.has(parent)) return
    await files.mkdir(parent)
    folders.add(parent)
  }
}

/** The vault's files, for bringing in the older Zotly app's notes. */
export function mobileVaultFiles(vault: PortableVault): S3SyncVaultFiles {
  const files = vault.fs
  return {
    // Only a verified absence reads as missing, so an unreadable note is
    // never written over.
    exists: async (path) => (await files.statVerified(path)) !== null,
    readText: async (path) => ((await files.statVerified(path)) === null ? null : files.readText(path)),
    writeText: async (path, content) => {
      const parent = path.includes('/') ? path.slice(0, path.lastIndexOf('/')) : ''
      if (parent) await files.mkdir(parent)
      await files.writeText(path, content)
    }
  }
}

async function fingerprint(value: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(value))
  return [...new Uint8Array(digest)]
    .slice(0, 16)
    .map((byte) => byte.toString(16).padStart(2, '0'))
    .join('')
}

/**
 * The pieces Google Drive sync (mobile-google-drive-sync.ts) shares with S3
 * sync, under its own storage root so the two never read each other's
 * engine state. Drive's folder signs no links, so files go through the web
 * view as base64 (S3ScanCachedRepository) rather than by native transfer.
 */
export const mobileSyncTargetStorage = {
  statePath,
  scanCachePath,
  stateStore,
  syncFileSystem,
  fingerprint,
  vaultFiles: mobileVaultFiles
}

export function createMobileScanCachedCoordinator(input: {
  storageRoot: string
  vault: S3SyncVaultRef
  local: PortableVault
  vaultId: string
  remote: CloudSyncRemote
  name: string
  onProgress: (progress: CloudSyncProgress) => void
  bootstrapBase?: () => Promise<CloudSyncBootstrapBase | null>
  onRefresher(refresh: () => Promise<void>): void
}): CloudSyncCoordinator {
  const { storageRoot, vault, local, vaultId } = input
  const changes = trackCloudSyncChanges(syncFileSystem(local), () => local.rescan())
  input.onRefresher(changes.refresh)
  const states = stateStore(vault, storageRoot)
  const cache = {
    loadTracked: () => states.load(vaultId),
    loadCache: async () => {
      const raw = await portableHost().storage.read(scanCachePath(vault, vaultId, storageRoot))
      return raw === null ? null : (JSON.parse(raw) as unknown)
    },
    saveCache: (next: Record<string, unknown>) =>
      portableHost().storage.write(scanCachePath(vault, vaultId, storageRoot), JSON.stringify(next))
  }
  return new CloudSyncCoordinator(
    vaultId,
    input.remote,
    new S3ScanCachedRepository(changes.fs, local.fs, cache),
    states,
    { itemId: randomUUID, operationId: randomUUID },
    {
      remoteName: input.name,
      serviceName: input.name,
      pathFits: () => true,
      skipsPath: syncTargetSkipsPath,
      onProgress: input.onProgress,
      ...(input.bootstrapBase ? { bootstrapBase: input.bootstrapBase } : {})
    }
  )
}
