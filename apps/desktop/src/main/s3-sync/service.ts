import { syncTargetSkipsPath } from '@zennotes/shared-domain/cloud-sync'
import type { S3SyncConflictPreview } from '@zennotes/bridge-contract/s3-sync'
import { createHash, randomUUID } from 'node:crypto'
import { promises as fs } from 'node:fs'
import path from 'node:path'
import type { CloudSyncContent, CloudSyncRunSummary } from '@zennotes/bridge-contract/cloud-sync'
import type { S3SyncRunResult, S3SyncStatus } from '@zennotes/bridge-contract/s3-sync'
import type { S3ObjectStore } from '@zennotes/shared-domain/s3-object-store'
import {
  describeS3SyncError,
  normalizeS3Prefix,
  normalizeS3SyncInput,
  s3KeepBothPath,
  S3SyncHostService,
  s3VaultIdFor,
  type S3SyncConnection,
  type S3SyncSecrets,
  type S3SyncSettingsFile,
  type S3SyncVaultFiles,
  type S3SyncVaultRef
} from '@zennotes/shared-domain/s3-sync-host-service'
import type { ReadableCopyOptions } from '@zennotes/shared-domain/readable-copy-runner'
import { decodeS3SyncContent, S3SyncError } from '@zennotes/shared-domain/s3-sync-remote'
import { createDesktopCloudSyncCoordinator, DesktopCloudSyncStateStore } from '@zennotes/cloud-node/cloud-sync-filesystem'
import { cloudSyncUploadSource } from '@zennotes/cloud-node/cloud-sync-upload-source'

export type { S3SyncConnection, S3SyncSecrets }
export { S3SyncInputError } from '@zennotes/shared-domain/s3-sync-host-service'

/**
 * S3 sync for a local vault: the folder the window already has open syncs
 * straight with a bucket the person owns, through the same engine Cloud and
 * the self-hosted server use. There is no copy folder: the vault is the
 * offline queue, and the engine plans what to send by comparing it with the
 * last state the bucket acknowledged.
 *
 * The rules live in shared-domain's S3SyncHostService, which the phones use
 * too; this file gives it the desktop's storage under userData:
 *
 *   <storage>/settings.json            one entry per vault folder
 *   <storage>/<fingerprint>/state/     the engine's CloudSyncState
 *
 * The secret access key never goes in settings.json: it lives in the system's
 * secure storage, keyed by the vault's fingerprint, and the renderer only
 * hears whether one is saved.
 */

export interface S3SyncServiceDependencies {
  storageDirectory: string
  secrets: S3SyncSecrets
  /** Defaults to signed requests over fetch. Tests pass an in-memory bucket. */
  createStore?(connection: S3SyncConnection): S3ObjectStore
  /** Why this folder already syncs elsewhere (Cloud), or null when it does not. */
  syncsElsewhere?(root: string): Promise<string | null>
  /** Draft saves in other windows on the folder, before a run touches it. */
  withWindowSync?(root: string, run: () => Promise<CloudSyncRunSummary>): Promise<CloudSyncRunSummary>
  now?: () => number
  /** On unless a test turns it off with null. */
  readableCopy?: ReadableCopyOptions | null
}

export class S3SyncService {
  private readonly host: S3SyncHostService

  constructor(private readonly dependencies: S3SyncServiceDependencies) {
    const storage = dependencies.storageDirectory
    const stateDirectory = (vault: S3SyncVaultRef) => path.join(storage, vault.key, 'state')
    this.host = new S3SyncHostService({
      secrets: dependencies.secrets,
      ...(dependencies.createStore ? { createStore: dependencies.createStore } : {}),
      ...(dependencies.syncsElsewhere
        ? { syncsElsewhere: (vault: S3SyncVaultRef) => dependencies.syncsElsewhere!(vault.root) }
        : {}),
      ...(dependencies.withWindowSync
        ? {
            withRun: (vault: S3SyncVaultRef, run: () => Promise<CloudSyncRunSummary>) =>
              dependencies.withWindowSync!(vault.root, run)
          }
        : {}),
      ...(dependencies.now ? { now: dependencies.now } : {}),
      words: { device: 'computer' },
      ...(dependencies.readableCopy === null ? {} : { readableCopy: dependencies.readableCopy ?? {} }),
      resolveContent: resolveS3SyncUploadBytes,
      vaultFiles: (vault: S3SyncVaultRef) => desktopVaultFiles(vault.root),
      persistence: {
        async loadSettings() {
          try {
            return JSON.parse(await fs.readFile(path.join(storage, 'settings.json'), 'utf8')) as unknown
          } catch {
            return null
          }
        },
        async saveSettings(file: S3SyncSettingsFile) {
          const target = path.join(storage, 'settings.json')
          const temporary = `${target}.${process.pid}.${randomUUID()}.tmp`
          await fs.mkdir(storage, { recursive: true })
          await fs.writeFile(temporary, JSON.stringify(file, null, 2), { encoding: 'utf8', mode: 0o600 })
          await fs.rename(temporary, target)
        },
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

  status(root: string): Promise<S3SyncStatus> {
    return this.host.status(ref(root))
  }

  save(root: string, raw: unknown): Promise<S3SyncRunResult> {
    return this.host.save(ref(root), raw)
  }

  disconnect(root: string): Promise<void> {
    return this.host.disconnect(ref(root))
  }

  isConfigured(root: string): Promise<boolean> {
    return this.host.isConfigured(ref(root))
  }

  sync(root: string): Promise<S3SyncRunResult> {
    return this.host.sync(ref(root))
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

export const S3_SYNC_SOURCE_CHANGED_MESSAGE =
  'This file changed while ZenNotes was preparing it for S3 sync. Sync again to use the latest version.'

/**
 * The bytes S3 uploads for an upsert. The scanner keeps files over 5 MiB out
 * of `data` and remembers the file they were read from; those are read here
 * and must still have the length and SHA-256 the scan sent, or the upload is
 * refused before anything reaches the bucket. Inline content is decoded as
 * the phones decode it. The file's path stays on this computer: it is never
 * part of the content or the bucket.
 */
export async function resolveS3SyncUploadBytes(content: CloudSyncContent): Promise<Uint8Array> {
  const source = cloudSyncUploadSource(content)
  if (!source) return decodeS3SyncContent(content)
  if (content.encoding !== 'utf8' && content.encoding !== 'base64') return decodeS3SyncContent(content)
  let bytes: Buffer
  try {
    bytes = await fs.readFile(source)
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code
    if (code === 'ENOENT') throw sourceChanged()
    // Node's own message names the file's absolute path; keep it out.
    throw new S3SyncError(`ZenNotes could not read a file for S3 sync (${code ?? 'read failed'}).`, 500, 'SOURCE_UNREADABLE')
  }
  if (bytes.byteLength !== content.byte_length) throw sourceChanged()
  if (createHash('sha256').update(bytes).digest('hex') !== content.sha256) throw sourceChanged()
  return new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength)
}

function sourceChanged(): S3SyncError {
  return new S3SyncError(S3_SYNC_SOURCE_CHANGED_MESSAGE, 409, 'SOURCE_CHANGED')
}

/** The open folder's files, for bringing in the older Zotly app's notes. */
export function desktopVaultFiles(root: string): S3SyncVaultFiles {
  const resolve = (relative: string): string => {
    const target = path.resolve(root, ...relative.split('/'))
    if (target !== root && !target.startsWith(root + path.sep)) {
      throw new Error(`${relative} is outside the vault.`)
    }
    return target
  }
  return {
    async exists(relative) {
      try {
        await fs.stat(resolve(relative))
        return true
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false
        throw error
      }
    },
    async readText(relative) {
      try {
        return await fs.readFile(resolve(relative), 'utf8')
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null
        throw error
      }
    },
    async writeText(relative, content) {
      const target = resolve(relative)
      await fs.mkdir(path.dirname(target), { recursive: true })
      // `wx`: never replace a file that appeared since the check.
      await fs.writeFile(target, content, { encoding: 'utf8', flag: 'wx' })
    }
  }
}

function ref(root: string): S3SyncVaultRef {
  const resolved = path.resolve(root)
  return { key: fingerprint(resolved), root: resolved }
}

function fingerprint(root: string): string {
  return createHash('sha256').update(root).digest('hex').slice(0, 32)
}

export const normalizeInput = normalizeS3SyncInput
export const normalizePrefix = normalizeS3Prefix
export const vaultIdFor = s3VaultIdFor
export const describeS3Error = describeS3SyncError

/** `Inbox/plan.md` becomes `Inbox/plan (this computer).md`. */
export function keepBothPath(relativePath: string): string {
  return s3KeepBothPath(relativePath, 'computer')
}
