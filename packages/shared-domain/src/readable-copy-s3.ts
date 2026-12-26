/**
 * The readable copy in an S3 bucket: `<prefix>notes/<vault>/Inbox/plan.md`,
 * beside the sync data in `<prefix>vaults/<vault>/`. It stays inside the
 * folder the bucket's key is already allowed to use, so the one permission
 * it can need on top is `s3:DeleteObject`, for old names of renamed and
 * deleted notes.
 *
 * Every object Zotly writes here carries two pieces of metadata, the vault it
 * is for and its bytes' SHA-256. An object without them is someone else's. A
 * new object is written with `If-None-Match: *` and a changed one with
 * `If-Match`, so neither can land on something Zotly has not just looked at.
 */

import {
  ReadableCopyBusyError,
  readableCopyKey,
  type ReadableCopyEntry,
  type ReadableCopyRecord,
  type ReadableCopyStore
} from './readable-copy'
import { S3PreconditionFailedError, S3RequestError, type S3ObjectStore } from './s3-object-store'
import type { S3SyncIndexFile } from './s3-sync-remote'

const VAULT_MARK = 'zotly-copy'
const HASH_MARK = 'zotly-sha256'
const CONCURRENCY = 6
/** More paths than this and one listing of the copy beats asking for each. */
const LIST_ABOVE = 50
/** S3's own limit on a key, in bytes. */
const MAX_KEY_BYTES = 1024

export function s3ReadableCopyPrefix(prefix: string, vaultId: string): string {
  return `${prefix}notes/${vaultId}/`
}

interface S3CopyRef {
  objectKey: string
  etag: string
}

export function createS3ReadableCopyStore(options: {
  store: S3ObjectStore
  prefix: string
  vaultId: string
  bucket: string
}): ReadableCopyStore {
  const { store, vaultId } = options
  if (!store.head || !store.delete) throw new Error('This store cannot hold a readable copy.')
  const head = store.head.bind(store)
  const remove = store.delete.bind(store)
  const root = s3ReadableCopyPrefix(options.prefix, vaultId)
  const recordKey = `${options.prefix}vaults/${vaultId}/copy.json`

  async function look(path: string, objectKey: string, wanted?: S3SyncIndexFile): Promise<ReadableCopyEntry | null> {
    const found = await head(objectKey)
    if (!found || found.metadata[VAULT_MARK] !== vaultId || !found.metadata[HASH_MARK]) return null
    const sha256 = found.metadata[HASH_MARK]
    return {
      key: await readableCopyKey(path),
      path,
      sha256,
      // A tool that replaced the bytes and kept the metadata.
      edited: wanted?.sha256 === sha256 && found.byteLength !== null && found.byteLength !== wanted.byteLength,
      ref: { objectKey, etag: found.etag } satisfies S3CopyRef
    }
  }

  async function mapAll<T, R>(items: readonly T[], work: (item: T) => Promise<R>): Promise<R[]> {
    const out = new Array<R>(items.length)
    let next = 0
    await Promise.all(
      Array.from({ length: Math.min(CONCURRENCY, items.length) }, async () => {
        while (next < items.length) {
          const at = next++
          out[at] = await work(items[at])
        }
      })
    )
    return out
  }

  async function write(
    file: S3SyncIndexFile,
    key: string,
    bytes: Uint8Array,
    condition: { ifNoneMatch: '*' } | { ifMatch: string }
  ): Promise<ReadableCopyEntry> {
    const objectKey = root + file.path
    const { etag } = await store.put(objectKey, bytes, {
      ...condition,
      contentType: contentTypeFor(file),
      metadata: { [VAULT_MARK]: vaultId, [HASH_MARK]: file.sha256 }
    })
    return { key, path: file.path, sha256: file.sha256, edited: false, ref: { objectKey, etag } satisfies S3CopyRef }
  }

  const copy: ReadableCopyStore = {
    location: `${options.bucket}/${root}`,
    concurrency: CONCURRENCY,
    listsEverything: false,

    async entries(paths, wanted) {
      // A listing names what exists: asking for a missing key is refused, not
      // answered "not found", under a policy that allows listing by prefix.
      const existing =
        paths === null || paths.size > LIST_ABOVE
          ? (await store.list(root)).filter((key) => paths === null || paths.has(key.slice(root.length)))
          : (
              await mapAll([...paths], async (path) => {
                const objectKey = root + path
                return (await store.list(objectKey)).includes(objectKey) ? objectKey : null
              })
            ).filter((key): key is string => key !== null)
      const found = await mapAll(existing, (objectKey) => {
        const path = objectKey.slice(root.length)
        return path && !path.endsWith('/') ? look(path, objectKey, wanted.get(path)) : Promise.resolve(null)
      })
      return found.filter((entry): entry is ReadableCopyEntry => entry !== null)
    },

    async create(file, key, bytes) {
      try {
        return await write(file, key, bytes, { ifNoneMatch: '*' })
      } catch (error) {
        if (!(error instanceof S3PreconditionFailedError)) throw error
        // There already: ours from a pass that was cut short, or not ours.
        const there = await look(file.path, root + file.path, file)
        if (!there || there.edited) return 'taken'
        if (there.sha256 === file.sha256) return there
        const next = await copy.replace(there, file, bytes)
        return next === 'changed' ? 'taken' : next
      }
    },

    async replace(entry, file, bytes) {
      try {
        return await write(file, entry.key, bytes, { ifMatch: (entry.ref as S3CopyRef).etag })
      } catch (error) {
        if (error instanceof S3PreconditionFailedError) return 'changed'
        if (error instanceof S3RequestError && error.status === 404) return await write(file, entry.key, bytes, { ifNoneMatch: '*' })
        throw error
      }
    },

    async remove(entry) {
      const { objectKey, etag } = entry.ref as S3CopyRef
      if (!(await store.list(objectKey)).includes(objectKey)) return 'removed'
      const found = await head(objectKey)
      if (!found) return 'removed'
      if (found.etag !== etag || found.metadata[VAULT_MARK] !== vaultId) return 'changed'
      await remove(objectKey)
      return 'removed'
    },

    refuses(path) {
      return new TextEncoder().encode(root + path).byteLength > MAX_KEY_BYTES ? 'The path is too long for a bucket.' : null
    },

    isRefusal(error) {
      return error instanceof S3RequestError && error.status >= 400 && error.status < 500 && error.status !== 404 && error.status !== 429
    },

    async readRecord() {
      if (!(await store.list(recordKey)).includes(recordKey)) return null
      const found = await store.get(recordKey)
      if (!found) return null
      let value: unknown = null
      try {
        value = JSON.parse(new TextDecoder().decode(found.body))
      } catch {
        // Unreadable: write a new one over it.
      }
      return { value, tag: found.etag }
    },

    async writeRecord(value: ReadableCopyRecord, tag) {
      try {
        const { etag } = await store.put(recordKey, new TextEncoder().encode(JSON.stringify(value)), {
          contentType: 'application/json',
          ...(tag === null ? { ifNoneMatch: '*' as const } : { ifMatch: tag })
        })
        return etag
      } catch (error) {
        if (error instanceof S3PreconditionFailedError) throw new ReadableCopyBusyError()
        throw error
      }
    }
  }
  return copy
}

/** So a browser or Drive's preview shows the file rather than saves it. */
export function contentTypeFor(file: Pick<S3SyncIndexFile, 'path' | 'mediaType'>): string {
  const type = /\.(md|markdown)$/i.test(file.path) ? 'text/markdown' : file.mediaType
  if (/^text\/[a-z0-9.+-]+$/i.test(type)) return `${type}; charset=utf-8`
  return /^[a-z0-9.+-]+\/[a-z0-9.+-]+$/i.test(type) ? type : 'application/octet-stream'
}
