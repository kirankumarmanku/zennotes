/**
 * The phones' S3 sync scan, reading only files that changed.
 *
 * The shared portable scan reads every file's whole bytes as base64 across
 * the native bridge and hashes them, and holds every file's content at once.
 * S3 auto sync runs that scan on open, a few seconds after each save and
 * every minute while the app is on screen, so on a phone the web view did a
 * whole-vault read once a minute: the phone ran hot, and on a large vault
 * iOS ended the web view's process for its memory, which reloads the app.
 *
 * Cloud sync on the phones avoids this with CachedCloudSyncRepository; this
 * is the same skip rule, kept apart from that class because its native read
 * hands out files over 5 MiB by reference for Cloud's signed uploads, which a
 * bucket of our own does not have:
 *
 *   skip ⇔ (mtime AND size unchanged since the last real read)
 *          AND (that read's hash equals the synced state's hash)
 *          AND (the file is in no pending conflict)
 *
 * A skipped file's `content.data` throws if anything reads it, so a file
 * never goes up from bytes nobody read. A changed, new or conflicted file,
 * and every file on a vault's first sync, is read in full as before. A lost
 * or unreadable cache only makes the next scan a full one.
 */
import {
  cloudSyncPathKey,
  normalizeCloudSyncPath,
  shouldSyncVaultPath,
  shouldTraverseCloudSyncDirectory
} from '@zennotes/shared-domain/cloud-sync'
import type { CloudSyncLocalItem, CloudSyncState } from '@zennotes/shared-domain/cloud-sync-engine'
import {
  PortableCloudSyncRepository,
  type PortableCloudSyncFileSystem
} from '@zennotes/shared-domain/cloud-sync-portable-filesystem'
import {
  itemFromCache,
  normalizeScanCache,
  trackedShaByPath,
  validFingerprint,
  type ScanCache
} from './cloud-sync-repository'
import { cloudSyncWorkBudget } from './cloud-sync-work'
import type { VaultFileSystem } from './host'

export interface S3ScanCacheStore {
  /** The engine state this vault last saved: what each file's hash was agreed as. */
  loadTracked(): Promise<CloudSyncState | null>
  loadCache(): Promise<unknown>
  saveCache(cache: ScanCache): Promise<void>
}

export class S3ScanCachedRepository extends PortableCloudSyncRepository {
  constructor(
    fs: PortableCloudSyncFileSystem,
    private readonly native: Pick<VaultFileSystem, 'readdirStrict' | 'statOrNull'>,
    private readonly store: S3ScanCacheStore
  ) {
    super(fs)
  }

  override async scan(): Promise<CloudSyncLocalItem[]> {
    const trackedSha = trackedShaByPath(await this.store.loadTracked().catch(() => null))
    const cache = normalizeScanCache(await this.store.loadCache().catch(() => null))
    const nextCache: ScanCache = {}
    const items: CloudSyncLocalItem[] = []
    await this.walkCached('', trackedSha, cache, nextCache, items)
    await this.store.saveCache(nextCache).catch(() => {})
    return items.sort((left, right) => left.path.localeCompare(right.path))
  }

  private async walkCached(
    directory: string,
    trackedSha: Map<string, string>,
    cache: ScanCache,
    nextCache: ScanCache,
    items: CloudSyncLocalItem[]
  ): Promise<void> {
    // Strict: a failed listing must fail the run, never read as an empty
    // folder whose tracked files would go up as deletions.
    const entries = await this.native.readdirStrict(directory)
    const checkpoint = cloudSyncWorkBudget()
    for (const entry of entries) {
      await checkpoint()
      const relPath = directory ? `${directory}/${entry.name}` : entry.name
      if (entry.type === 'directory') {
        if (shouldTraverseCloudSyncDirectory(relPath)) {
          await this.walkCached(relPath, trackedSha, cache, nextCache, items)
        }
        continue
      }
      if (!shouldSyncVaultPath(relPath)) continue

      const path = normalizeCloudSyncPath(relPath)
      const cached = cache[path]
      if (
        cached &&
        validFingerprint(entry) &&
        cached.mtime === entry.mtime &&
        cached.size === entry.size &&
        trackedSha.get(cloudSyncPathKey(path)) === cached.sha256
      ) {
        nextCache[path] = cached
        items.push(itemFromCache(path, cached))
        continue
      }

      const item = await this.readItem(path)
      // Only a read the file did not change under can vouch for later scans.
      const after = await this.native.statOrNull(relPath).catch(() => null)
      if (
        validFingerprint(entry) &&
        after?.type === 'file' &&
        after.mtime === entry.mtime &&
        after.size === entry.size &&
        item.content.byte_length === entry.size
      ) {
        nextCache[path] = {
          mtime: entry.mtime,
          size: entry.size,
          sha256: item.content.sha256,
          kind: item.kind,
          byte_length: item.content.byte_length,
          media_type: item.content.media_type
        }
      }
      items.push(item)
    }
  }
}
