import type {
  GoogleDriveFolder,
  GoogleDriveSyncVault,
  GoogleDriveSyncConflictChoice,
  GoogleDriveSyncConflictPreview,
  GoogleDriveSyncConnectInput,
  GoogleDriveSyncRunResult,
  GoogleDriveSyncStatus
} from '@zennotes/bridge-contract/google-drive-sync'
import {
  GoogleDriveSyncHostService,
  unavailableGoogleDriveSyncStatus,
  type GoogleDriveSyncMeta
} from '@zennotes/shared-domain/google-drive-sync-host-service'
import type { S3SyncSettingsFile, S3SyncVaultRef } from '@zennotes/shared-domain/s3-sync-host-service'
import { portableHost } from './host'
import { createHostFetch } from './host-fetch'
import { getMobileCloudVaultLink } from './mobile-cloud-sync'
import { createMobileScanCachedCoordinator, MOBILE_READABLE_COPY, mobileSyncTargetLock, mobileSyncTargetStorage } from './mobile-s3-sync'
import type { PortableVault } from './vault-fs'

/**
 * Google Drive sync on a phone, beside or instead of S3 sync, in the same
 * folder format the desktop app writes, so a Mac and a phone that pick the
 * same Drive folder and vault name share one set of notes.
 *
 * - settings: `zennotes-google-drive-sync/settings.json` and `google.json`
 *   in the host's durable storage, no token in either;
 * - engine state: `zennotes-google-drive-sync/states/<vault>/<vault id>.json`;
 * - the refresh token: the host's SecretStorage, under `google-drive-sync:<vault>`;
 * - sign-in: Google's page in the system browser, which sends the person
 *   back to the app by the iOS client's reversed-id URL scheme;
 * - requests: the host's native HTTP.
 */

const STORAGE_ROOT = 'zennotes-google-drive-sync'
const SETTINGS_PATH = `${STORAGE_ROOT}/settings.json`
const META_PATH = `${STORAGE_ROOT}/google.json`
const SECRET_PREFIX = 'google-drive-sync:'

let service: GoogleDriveSyncHostService | null = null
let listening = false
const vaults = new Map<string, PortableVault>()
const refreshers = new Map<string, () => Promise<void>>()
let lastSignInError: string | null = null

/** For tests: start from a fresh service, as a new device would. */
export function resetMobileGoogleDriveSync(): void {
  service = null
  listening = false
  vaults.clear()
  refreshers.clear()
  lastSignInError = null
}

function device(): string {
  return portableHost().shell.deviceWord ?? 'device'
}

/** `123-abc.apps.googleusercontent.com` → `com.googleusercontent.apps.123-abc:/oauth2redirect`. */
export function googleIosRedirectUri(clientId: string): string {
  const prefix = clientId.replace(/\.apps\.googleusercontent\.com$/, '')
  return `com.googleusercontent.apps.${prefix}:/oauth2redirect`
}

function clientId(): string | null {
  const id = portableHost().shell.googleDriveClientId?.trim()
  return id ? id : null
}

function isGoogleCallback(url: string): boolean {
  const id = clientId()
  if (!id) return false
  const scheme = googleIosRedirectUri(id).split(':')[0]
  return url.trim().toLowerCase().startsWith(`${scheme.toLowerCase()}:`)
}

async function finishSignIn(url: string): Promise<void> {
  try {
    lastSignInError = null
    const vault = await hostService().completeSignIn(url)
    if (vault) await refreshers.get(vault.key)?.().catch(() => undefined)
  } catch (error) {
    lastSignInError = error instanceof Error ? error.message : String(error)
  }
}

async function listen(): Promise<void> {
  if (listening) return
  listening = true
  const lifecycle = portableHost().lifecycle
  await lifecycle.onOpenUrl((url) => {
    if (isGoogleCallback(url)) void finishSignIn(url)
  })
  const launch = await lifecycle.launchUrl().catch(() => null)
  if (launch && isGoogleCallback(launch)) await finishSignIn(launch)
}

function hostService(): GoogleDriveSyncHostService {
  if (service) return service
  const storage = () => portableHost().storage
  const id = clientId()
  service = new GoogleDriveSyncHostService({
    oauth: id ? { clientId: id, clientSecret: null } : null,
    unavailableReason: 'Google Drive sync needs a Google client id in this build of Zotly.',
    words: { device: device() },
    fetchImplementation: createHostFetch(),
    readableCopy: MOBILE_READABLE_COPY,
    withRun: (vault, run) => mobileSyncTargetLock.run(vault.key, run),
    secrets: {
      async get(key) {
        const secrets = portableHost().secrets
        if (!secrets.available()) return null
        await secrets.prepare?.()
        return secrets.get(SECRET_PREFIX + key)
      },
      async set(key, secret) {
        const secrets = portableHost().secrets
        if (!secrets.available()) return false
        await secrets.prepare?.()
        await secrets.set(SECRET_PREFIX + key, secret)
        return true
      },
      async delete(key) {
        const secrets = portableHost().secrets
        if (!secrets.available()) return
        await secrets.prepare?.()
        await secrets.remove(SECRET_PREFIX + key)
      },
      canStore: () => portableHost().secrets.available()
    },
    meta: {
      async load() {
        const raw = await storage().read(META_PATH)
        return raw === null ? null : (JSON.parse(raw) as unknown)
      },
      async save(meta: GoogleDriveSyncMeta) {
        await storage().write(META_PATH, JSON.stringify(meta))
      }
    },
    persistence: {
      async loadSettings() {
        const raw = await storage().read(SETTINGS_PATH)
        return raw === null ? null : (JSON.parse(raw) as unknown)
      },
      async saveSettings(file: S3SyncSettingsFile) {
        await storage().write(SETTINGS_PATH, JSON.stringify(file))
      },
      loadState: (vault, vaultId) => mobileSyncTargetStorage.stateStore(vault, STORAGE_ROOT).load(vaultId),
      async clearState(vault, vaultId) {
        if (!vaultId) return
        await storage().remove(mobileSyncTargetStorage.statePath(vault, vaultId, STORAGE_ROOT))
        await storage().remove(mobileSyncTargetStorage.scanCachePath(vault, vaultId, STORAGE_ROOT))
      }
    },
    async syncsElsewhere(vault) {
      const local = vaults.get(vault.key)
      if (!local) return null
      const other = await portableHost().vaults.syncsElsewhere?.(local)
      if (other) return other
      if (await getMobileCloudVaultLink(local).catch(() => null)) {
        return 'This vault already syncs with ZenNotes Cloud. Unlink it there before syncing it with Google Drive.'
      }
      return null
    },
    async afterChange(vault) {
      await refreshers.get(vault.key)?.()
    },
    createCoordinator({ vault, settings, remote, name, onProgress, bootstrapBase }) {
      const local = vaults.get(vault.key)
      if (!local) throw new Error('Open the vault again to sync it with Google Drive.')
      return createMobileScanCachedCoordinator({
        storageRoot: STORAGE_ROOT,
        vault,
        local,
        vaultId: settings.vaultId,
        remote,
        name,
        onProgress,
        bootstrapBase,
        onRefresher: (refresh) => refreshers.set(vault.key, refresh)
      })
    }
  })
  return service
}

async function vaultRef(vault: PortableVault): Promise<S3SyncVaultRef> {
  void listen().catch(() => undefined)
  const key = await mobileSyncTargetStorage.fingerprint(vault.fs.syncKey)
  vaults.set(key, vault)
  return { key, root: vault.fs.syncKey }
}

/** Start listening for Google's answer as the app boots, so a sign-in that
 *  sent the person back while the app was closed still finishes. */
export function startMobileGoogleDriveSignInListener(): void {
  if (clientId()) void listen().catch(() => undefined)
}

export async function getMobileGoogleDriveSyncStatus(vault: PortableVault): Promise<GoogleDriveSyncStatus> {
  const status = await hostService().status(await vaultRef(vault))
  if (lastSignInError && !status.signedIn && !status.signInPending) {
    return { ...status, lastError: lastSignInError }
  }
  return status
}

export async function signInMobileGoogleDrive(vault: PortableVault): Promise<void> {
  const id = clientId()
  if (!id) throw new Error('Google Drive sync needs a Google client id in this build of Zotly.')
  lastSignInError = null
  const url = await hostService().beginSignIn(await vaultRef(vault), googleIosRedirectUri(id))
  const shell = portableHost().shell
  // Resolves once the page is open: Google's answer arrives as a link later,
  // and Settings watches the status until it has.
  if (shell.openExternal) await shell.openExternal(url)
  else window.open(url, '_blank', 'noopener,noreferrer')
}

export async function listMobileGoogleDriveFolders(vault: PortableVault, parentId: string): Promise<GoogleDriveFolder[]> {
  return hostService().listFolders(await vaultRef(vault), parentId)
}

export async function listMobileGoogleDriveVaults(vault: PortableVault, folderId: string): Promise<GoogleDriveSyncVault[]> {
  return hostService().listVaults(await vaultRef(vault), folderId)
}

export async function connectMobileGoogleDrive(
  vault: PortableVault,
  input: GoogleDriveSyncConnectInput
): Promise<GoogleDriveSyncRunResult> {
  return hostService().connect(await vaultRef(vault), input)
}

export async function syncMobileGoogleDriveVault(vault: PortableVault): Promise<GoogleDriveSyncRunResult> {
  return hostService().sync(await vaultRef(vault))
}

export async function disconnectMobileGoogleDrive(vault: PortableVault): Promise<void> {
  await hostService().disconnect(await vaultRef(vault))
}

export async function resolveMobileGoogleDriveConflict(
  vault: PortableVault,
  conflictId: string,
  choice: GoogleDriveSyncConflictChoice
): Promise<void> {
  await hostService().resolveConflict(await vaultRef(vault), conflictId, choice)
}

export async function previewMobileGoogleDriveConflict(
  vault: PortableVault,
  conflictId: string
): Promise<GoogleDriveSyncConflictPreview> {
  return hostService().conflictPreview(await vaultRef(vault), conflictId)
}

export async function isMobileGoogleDriveSyncConfigured(vault: PortableVault): Promise<boolean> {
  return hostService().isConfigured(await vaultRef(vault))
}

export function unavailableMobileGoogleDriveSyncStatus(reason: string): GoogleDriveSyncStatus {
  return unavailableGoogleDriveSyncStatus(reason, device(), portableHost().secrets.available())
}
