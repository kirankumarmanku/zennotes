import { syncTargetSkipsPath } from '@zennotes/shared-domain/cloud-sync'
import type { S3SyncConflictPreview } from '@zennotes/bridge-contract/s3-sync'
import { createHash, randomUUID } from 'node:crypto'
import { promises as fs } from 'node:fs'
import { createServer, type Server } from 'node:http'
import path from 'node:path'
import type { CloudSyncRunSummary } from '@zennotes/bridge-contract/cloud-sync'
import type {
  GoogleDriveFolder,
  GoogleDriveSyncVault,
  GoogleDriveSyncRunResult,
  GoogleDriveSyncStatus
} from '@zennotes/bridge-contract/google-drive-sync'
import {
  GoogleDriveSyncHostService,
  type GoogleDriveSyncMeta
} from '@zennotes/shared-domain/google-drive-sync-host-service'
import type { ReadableCopyOptions } from '@zennotes/shared-domain/readable-copy-runner'
import type { S3SyncSecrets, S3SyncSettingsFile, S3SyncVaultRef } from '@zennotes/shared-domain/s3-sync-host-service'
import { createDesktopCloudSyncCoordinator, DesktopCloudSyncStateStore } from '@zennotes/cloud-node/cloud-sync-filesystem'
import { resolveS3SyncUploadBytes } from '../s3-sync/service'

/**
 * Google Drive sync for a local vault, beside S3 sync: shared-domain's
 * GoogleDriveSyncHostService with the desktop's storage under userData:
 *
 *   <storage>/settings.json      one entry per vault folder (folder id, vault name)
 *   <storage>/google.json        which Google account each vault signed in with
 *   <storage>/<fingerprint>/state/   the engine's CloudSyncState
 *
 * The refresh token lives in the system's secure storage. Sign-in opens
 * Google in the default browser, which sends the person back to a one-time
 * server on 127.0.0.1 (Google's loopback flow for desktop apps); the server
 * stops as soon as it has the answer, or after ten minutes.
 */

export interface GoogleDriveSyncServiceDependencies {
  storageDirectory: string
  secrets: S3SyncSecrets
  /** The build's "Desktop app" OAuth client, or null when this build has none. */
  oauth: { clientId: string; clientSecret: string | null } | null
  openExternal(url: string): Promise<void>
  syncsElsewhere?(root: string): Promise<string | null>
  /** The lock shared with S3 sync, and the draft saves in other windows. */
  withRun?(root: string, run: () => Promise<CloudSyncRunSummary>): Promise<CloudSyncRunSummary>
  fetchImplementation?: typeof fetch
  now?: () => number
  /** On unless a test turns it off with null. */
  readableCopy?: ReadableCopyOptions | null
}

const SIGN_IN_TIMEOUT_MS = 10 * 60 * 1000

export class GoogleDriveSyncService {
  private readonly host: GoogleDriveSyncHostService
  private signIn: { server: Server; done: Promise<void> } | null = null

  constructor(private readonly dependencies: GoogleDriveSyncServiceDependencies) {
    const storage = dependencies.storageDirectory
    const stateDirectory = (vault: S3SyncVaultRef) => path.join(storage, vault.key, 'state')
    const writeJson = async (name: string, value: unknown) => {
      const target = path.join(storage, name)
      const temporary = `${target}.${process.pid}.${randomUUID()}.tmp`
      await fs.mkdir(storage, { recursive: true })
      await fs.writeFile(temporary, JSON.stringify(value, null, 2), { encoding: 'utf8', mode: 0o600 })
      await fs.rename(temporary, target)
    }
    const readJson = async (name: string): Promise<unknown> => {
      try {
        return JSON.parse(await fs.readFile(path.join(storage, name), 'utf8')) as unknown
      } catch {
        return null
      }
    }
    this.host = new GoogleDriveSyncHostService({
      oauth: dependencies.oauth,
      unavailableReason: 'Google Drive sync needs a Google client id in this build of Zotly.',
      secrets: dependencies.secrets,
      words: { device: 'computer' },
      ...(dependencies.readableCopy === null ? {} : { readableCopy: dependencies.readableCopy ?? {} }),
      resolveContent: resolveS3SyncUploadBytes,
      ...(dependencies.fetchImplementation ? { fetchImplementation: dependencies.fetchImplementation } : {}),
      ...(dependencies.now ? { now: dependencies.now } : {}),
      ...(dependencies.syncsElsewhere
        ? { syncsElsewhere: (vault: S3SyncVaultRef) => dependencies.syncsElsewhere!(vault.root) }
        : {}),
      ...(dependencies.withRun
        ? { withRun: (vault: S3SyncVaultRef, run: () => Promise<CloudSyncRunSummary>) => dependencies.withRun!(vault.root, run) }
        : {}),
      meta: {
        load: () => readJson('google.json'),
        save: (meta: GoogleDriveSyncMeta) => writeJson('google.json', meta)
      },
      persistence: {
        loadSettings: () => readJson('settings.json'),
        saveSettings: (file: S3SyncSettingsFile) => writeJson('settings.json', file),
        loadState: (vault, vaultId) => new DesktopCloudSyncStateStore(stateDirectory(vault)).load(vaultId),
        async clearState(vault) {
          await fs.rm(path.join(storage, vault.key), { recursive: true, force: true })
        }
      },
      createCoordinator: ({ vault, settings, remote, name, onProgress, bootstrapBase }) =>
        createDesktopCloudSyncCoordinator({
          root: vault.root,
          stateDirectory: stateDirectory(vault),
          vaultId: settings.vaultId,
          remote,
          // Only changed files are read, several at once; Settings shows the count.
          scanCache: { onProgress: (done, total) => onProgress({ stage: 'reading', done, total }) },
          coordinator: { remoteName: name, serviceName: name, pathFits: () => true, skipsPath: syncTargetSkipsPath, onProgress, bootstrapBase }
        })
    })
  }

  status(root: string): Promise<GoogleDriveSyncStatus> {
    return this.host.status(ref(root))
  }

  isConfigured(root: string): Promise<boolean> {
    return this.host.isConfigured(ref(root))
  }

  /**
   * Open Google's sign-in in the browser and wait for it to come back. A
   * second press while one is open starts over, so a closed tab never
   * leaves the button stuck.
   */
  async signInWithGoogle(root: string): Promise<void> {
    this.stopSignIn()
    let finish!: (error?: unknown) => void
    const done = new Promise<void>((resolve, reject) => {
      finish = (error?: unknown) => (error ? reject(error) : resolve())
    })
    const server = createServer((request, response) => {
      const url = new URL(request.url ?? '/', 'http://127.0.0.1')
      if (url.pathname !== '/' || (!url.searchParams.has('code') && !url.searchParams.has('error'))) {
        response.writeHead(404).end()
        return
      }
      const callback = `http://127.0.0.1:${(server.address() as { port: number }).port}${request.url}`
      this.host
        .completeSignIn(callback)
        .then((vault) => {
          if (!vault) throw new Error('That Google sign-in was not the one Zotly was waiting for. Sign in again.')
          response.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' }).end(page('Signed in to Google', 'You can close this tab and go back to Zotly.'))
          finish()
        })
        .catch((error: unknown) => {
          const message = error instanceof Error ? error.message : String(error)
          response.writeHead(400, { 'Content-Type': 'text/html; charset=utf-8' }).end(page('Google sign-in did not finish', message))
          finish(error)
        })
    })
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject)
      server.listen(0, '127.0.0.1', () => resolve())
    })
    this.signIn = { server, done }
    const timer = setTimeout(() => finish(new Error('Google sign-in took too long. Sign in again.')), SIGN_IN_TIMEOUT_MS)
    try {
      const port = (server.address() as { port: number }).port
      const url = await this.host.beginSignIn(ref(root), `http://127.0.0.1:${port}/`)
      await this.dependencies.openExternal(url)
      await done
    } finally {
      clearTimeout(timer)
      if (this.signIn?.server === server) this.stopSignIn()
    }
  }

  private stopSignIn(): void {
    if (!this.signIn) return
    this.signIn.server.close()
    this.signIn = null
  }

  listFolders(root: string, parentId: unknown): Promise<GoogleDriveFolder[]> {
    return this.host.listFolders(ref(root), parentId)
  }

  listVaults(root: string, folderId: unknown): Promise<GoogleDriveSyncVault[]> {
    return this.host.listVaults(ref(root), folderId)
  }

  connect(root: string, input: unknown): Promise<GoogleDriveSyncRunResult> {
    return this.host.connect(ref(root), input)
  }

  sync(root: string): Promise<GoogleDriveSyncRunResult> {
    return this.host.sync(ref(root))
  }

  disconnect(root: string): Promise<void> {
    this.stopSignIn()
    return this.host.disconnect(ref(root))
  }

  resolveConflict(root: string, conflictId: unknown, choice: unknown): Promise<void> {
    return this.host.resolveConflict(ref(root), conflictId, choice)
  }

  /** For tests: resolves when the readable copy has nothing left to do now. */
  copySettled(root: string): Promise<void> {
    return this.host.copySettled(ref(root))
  }

  conflictPreview(root: string, conflictId: unknown): Promise<S3SyncConflictPreview> {
    return this.host.conflictPreview(ref(root), conflictId)
  }
}

function page(title: string, body: string): string {
  const escape = (value: string) =>
    value.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;')
  return `<!doctype html><meta charset="utf-8"><title>${escape(title)}</title>` +
    `<body style="font-family:-apple-system,system-ui,sans-serif;max-width:32rem;margin:4rem auto;padding:0 1rem">` +
    `<h1 style="font-size:1.4rem">${escape(title)}</h1><p>${escape(body)}</p></body>`
}

function ref(root: string): S3SyncVaultRef {
  const resolved = path.resolve(root)
  return { key: createHash('sha256').update(resolved).digest('hex').slice(0, 32), root: resolved }
}
