/**
 * The few object-store calls S3 sync needs, answered by a folder in the
 * person's Google Drive instead of a bucket. S3 sync's remote
 * (s3-sync-remote.ts) runs over it unchanged, so a Drive folder holds the
 * same change log, blobs and snapshots a bucket holds, and every device that
 * names the folder and the vault shares one set of notes.
 *
 * A key's slashes become folders under the folder the person picked:
 * `zotly/vaults/<id>/log/000000000001.json` is the file
 * `000000000001.json` in `<picked>/zotly/vaults/<id>/log`. Everything sync
 * writes is written once and never changed, so the file id a name was found
 * under is kept for the life of the store.
 *
 * Drive has no "create only if absent". Sync's safety rests on it (two
 * devices must never both claim the same log entry), so a conditional
 * create here is create-then-check: the new file is written, every file of
 * that name in the folder is listed, and the earliest one (by Drive's own
 * creation time, then id) wins. A device that lost deletes its file and
 * throws {@link S3PreconditionFailedError}, exactly as a bucket would have
 * answered, and every reader resolves a name to the same winner, so a loser
 * that has not finished deleting is never read. Drive's listings are
 * consistent for one account within moments, which is what two of one
 * person's devices racing for the same entry need.
 *
 * Listing a folder after a name (the log, after the last batch this device
 * holds) asks Drive only for files created in the last few minutes before
 * the newest one already known, instead of the whole folder each minute, so
 * a long-lived vault's sync costs the same few requests as a new one's.
 *
 * Only `fetch` and an access token: the same code runs in Electron's main
 * process and the phones' WebView (through their native HTTP).
 */

import {
  S3PreconditionFailedError,
  type S3ObjectStore,
  type S3PutOptions,
  type S3StoredObject
} from './s3-object-store'

const API = 'https://www.googleapis.com/drive/v3'
const UPLOAD = 'https://www.googleapis.com/upload/drive/v3'
export const GOOGLE_DRIVE_FOLDER_MIME = 'application/vnd.google-apps.folder'
const PAGE_SIZE = 1000
/** How far before the newest known file an incremental listing looks. */
const CREATED_OVERLAP_MS = 5 * 60 * 1000
/** Retries for a throttled or failed request: exponential, capped, with jitter. */
const MAX_RETRIES = 7
const RETRY_BASE_MS = 1_000
const RETRY_CAP_MS = 32_000
/** Writes (creates, deletes) Drive takes at once. It throttles a burst of them
 *  per account, so the limit halves on each "slow down" and grows back slowly. */
const WRITES_START = 10
const WRITES_MAX = 16

class Gate {
  private active = 0
  private readonly waiting: Array<() => void> = []
  constructor(public limit: number) {}
  async run<T>(work: () => Promise<T>): Promise<T> {
    while (this.active >= this.limit) await new Promise<void>((resolve) => this.waiting.push(resolve))
    this.active += 1
    try {
      return await work()
    } finally {
      this.active -= 1
      this.waiting.shift()?.()
    }
  }
  /** Wake waiters after the limit grew. */
  release(): void {
    while (this.active + 0 < this.limit && this.waiting.length) this.waiting.shift()?.()
  }
}

function retryDelay(attempt: number, retryAfter: string | null): number {
  const seconds = retryAfter ? Number(retryAfter) : NaN
  if (Number.isFinite(seconds) && seconds > 0) return Math.min(RETRY_CAP_MS * 2, seconds * 1000)
  const base = Math.min(RETRY_CAP_MS, RETRY_BASE_MS * 2 ** attempt)
  return base / 2 + Math.random() * (base / 2)
}

/** An access token, refreshed by the caller when it runs out. */
export type GoogleDriveTokenSource = (options?: { forceRefresh?: boolean }) => Promise<string>

export interface GoogleDriveObjectStoreOptions {
  /** The folder the person picked: every key lives under it. */
  rootFolderId: string
  token: GoogleDriveTokenSource
  fetchImplementation?: typeof fetch
  /** For tests: skip the waits between retries. */
  sleep?: (ms: number) => Promise<void>
  /**
   * Keys named by their own content's hash (sync's `blobs/`). Two copies of
   * one are the same file, so a create needs no race check: the folder is
   * listed once, a name already in it is taken as written, and anything
   * else is created with one request.
   */
  contentAddressed?: (key: string) => boolean
  /** Requests in flight at once. Defaults to 16. */
  maxConcurrent?: number
}

const DEFAULT_MAX_CONCURRENT = 16
const DEFAULT_CONTENT_ADDRESSED = (key: string) => /\/blobs\/[^/]+$/.test(key)

/** Any answer Drive gave that was not a success. */
export class GoogleDriveRequestError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly reason: string | null
  ) {
    super(message)
    this.name = 'GoogleDriveRequestError'
  }
}

export interface GoogleDriveFile {
  id: string
  name: string
  mimeType: string
  createdTime: string
}

export interface GoogleDriveFolderEntry {
  id: string
  name: string
}

const FILE_FIELDS = 'id,name,mimeType,createdTime'

/** A Drive query string literal: backslashes and quotes escaped. */
export function googleDriveQueryLiteral(value: string): string {
  return `'${value.replace(/\\/g, '\\\\').replace(/'/g, "\\'")}'`
}

/** Earliest created first, then by id: the same order on every device. */
function byCreation(a: GoogleDriveFile, b: GoogleDriveFile): number {
  if (a.createdTime !== b.createdTime) return a.createdTime < b.createdTime ? -1 : 1
  return a.id < b.id ? -1 : a.id > b.id ? 1 : 0
}

/**
 * Talks to the Drive API: at most `maxConcurrent` requests at once, writes
 * through a gate that backs off when Drive says to slow down, retries on
 * 429/5xx and rate-limit 403s with exponential backoff, and one token
 * refresh on 401.
 */
export class GoogleDriveClient {
  private readonly fetcher: typeof fetch
  private readonly sleep: (ms: number) => Promise<void>
  private readonly all: Gate
  private readonly writes = new Gate(WRITES_START)
  private writeStreak = 0

  constructor(
    private readonly token: GoogleDriveTokenSource,
    options: { fetchImplementation?: typeof fetch; sleep?: (ms: number) => Promise<void>; maxConcurrent?: number } = {}
  ) {
    this.fetcher = options.fetchImplementation ?? ((input, init) => fetch(input, init))
    this.sleep = options.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)))
    this.all = new Gate(Math.max(1, options.maxConcurrent ?? DEFAULT_MAX_CONCURRENT))
  }

  async request(url: string, init: RequestInit = {}, allowNotFound = false): Promise<Response | null> {
    const write = (init.method ?? 'GET') !== 'GET'
    let refreshed = false
    for (let attempt = 0; ; attempt += 1) {
      const outcome = await (write ? this.writes : this.all).run(() =>
        (write ? this.all.run(() => this.once(url, init, refreshed)) : this.once(url, init, refreshed))
      )
      if (outcome.kind === 'ok') {
        if (write) this.wroteOk()
        return outcome.response
      }
      if (outcome.kind === 'missing' && allowNotFound) return null
      if (outcome.kind === 'unauthorized' && !refreshed) {
        refreshed = true
        continue
      }
      if (outcome.kind === 'throttled' && write) this.slowDown()
      if ((outcome.kind === 'throttled' || outcome.kind === 'network') && attempt < MAX_RETRIES) {
        await this.sleep(retryDelay(attempt, outcome.retryAfter))
        continue
      }
      if (outcome.kind === 'network') throw outcome.error
      throw outcome.error ?? new GoogleDriveRequestError(`Google Drive answered ${outcome.status}.`, outcome.status, null)
    }
  }

  private wroteOk(): void {
    this.writeStreak += 1
    if (this.writeStreak >= 20 && this.writes.limit < WRITES_MAX) {
      this.writeStreak = 0
      this.writes.limit += 1
      this.writes.release()
    }
  }

  private slowDown(): void {
    this.writeStreak = 0
    this.writes.limit = Math.max(1, Math.floor(this.writes.limit / 2))
  }

  private async once(
    url: string,
    init: RequestInit,
    refreshed: boolean
  ): Promise<
    | { kind: 'ok'; response: Response }
    | { kind: 'missing' | 'unauthorized'; status: number; error?: GoogleDriveRequestError }
    | { kind: 'throttled'; status: number; retryAfter: string | null; error: GoogleDriveRequestError }
    | { kind: 'failed'; status: number; error: GoogleDriveRequestError }
    | { kind: 'network'; status: 0; retryAfter: null; error: unknown }
  > {
    const token = await this.token(refreshed ? { forceRefresh: true } : {})
    let response: Response
    try {
      response = await this.fetcher(url, {
        ...init,
        headers: { ...(init.headers as Record<string, string> | undefined), Authorization: `Bearer ${token}` }
      })
    } catch (error) {
      return { kind: 'network', status: 0, retryAfter: null, error }
    }
    if (response.ok) return { kind: 'ok', response }
    if (response.status === 404) return { kind: 'missing', status: 404, error: new GoogleDriveRequestError('Not found on Google Drive.', 404, 'notFound') }
    if (response.status === 401) return { kind: 'unauthorized', status: 401, error: new GoogleDriveRequestError('Google refused the sign-in.', 401, null) }
    const { message, reason } = await readGoogleError(response)
    const error = new GoogleDriveRequestError(message, response.status, reason)
    const throttled =
      response.status === 429 ||
      response.status >= 500 ||
      (response.status === 403 && (reason === 'rateLimitExceeded' || reason === 'userRateLimitExceeded'))
    if (throttled) return { kind: 'throttled', status: response.status, retryAfter: response.headers.get('retry-after'), error }
    return { kind: 'failed', status: response.status, error }
  }

  async json<T>(url: string, init: RequestInit = {}): Promise<T> {
    const response = await this.request(url, init)
    return (await response!.json()) as T
  }

  /** Every file the query finds, across pages. */
  async listAll(query: string, orderBy?: string): Promise<GoogleDriveFile[]> {
    const out: GoogleDriveFile[] = []
    let pageToken: string | undefined
    do {
      const params = new URLSearchParams({
        q: query,
        fields: `nextPageToken,files(${FILE_FIELDS})`,
        pageSize: String(PAGE_SIZE),
        spaces: 'drive',
        supportsAllDrives: 'true',
        includeItemsFromAllDrives: 'true'
      })
      if (orderBy) params.set('orderBy', orderBy)
      if (pageToken) params.set('pageToken', pageToken)
      const page = await this.json<{ files?: GoogleDriveFile[]; nextPageToken?: string }>(`${API}/files?${params}`)
      out.push(...(page.files ?? []))
      pageToken = page.nextPageToken
    } while (pageToken)
    return out
  }

  async file(id: string): Promise<GoogleDriveFile | null> {
    const params = new URLSearchParams({ fields: FILE_FIELDS, supportsAllDrives: 'true' })
    const response = await this.request(`${API}/files/${encodeURIComponent(id)}?${params}`, {}, true)
    return response ? ((await response.json()) as GoogleDriveFile) : null
  }

  async download(id: string): Promise<Uint8Array | null> {
    const params = new URLSearchParams({ alt: 'media', supportsAllDrives: 'true' })
    const response = await this.request(`${API}/files/${encodeURIComponent(id)}?${params}`, {}, true)
    return response ? new Uint8Array(await response.arrayBuffer()) : null
  }

  async createFolder(name: string, parent: string): Promise<GoogleDriveFile> {
    const params = new URLSearchParams({ fields: FILE_FIELDS, supportsAllDrives: 'true' })
    return await this.json<GoogleDriveFile>(`${API}/files?${params}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json; charset=UTF-8' },
      body: JSON.stringify({ name, mimeType: GOOGLE_DRIVE_FOLDER_MIME, parents: [parent] })
    })
  }

  async createFile(name: string, parent: string, body: Uint8Array, contentType: string): Promise<GoogleDriveFile> {
    const boundary = `zotly-${Math.random().toString(36).slice(2)}${Date.now().toString(36)}`
    const metadata = JSON.stringify({ name, parents: [parent], mimeType: contentType })
    const encoder = new TextEncoder()
    const head = encoder.encode(
      `--${boundary}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n${metadata}\r\n` +
        `--${boundary}\r\nContent-Type: ${contentType}\r\n\r\n`
    )
    const tail = encoder.encode(`\r\n--${boundary}--\r\n`)
    const payload = new Uint8Array(head.byteLength + body.byteLength + tail.byteLength)
    payload.set(head, 0)
    payload.set(body, head.byteLength)
    payload.set(tail, head.byteLength + body.byteLength)
    const params = new URLSearchParams({ uploadType: 'multipart', fields: FILE_FIELDS, supportsAllDrives: 'true' })
    return await this.json<GoogleDriveFile>(`${UPLOAD}/files?${params}`, {
      method: 'POST',
      headers: { 'Content-Type': `multipart/related; boundary=${boundary}` },
      body: payload
    })
  }

  async delete(id: string): Promise<void> {
    await this.request(
      `${API}/files/${encodeURIComponent(id)}?supportsAllDrives=true`,
      { method: 'DELETE' },
      true
    )
  }
}

async function readGoogleError(response: Response): Promise<{ message: string; reason: string | null }> {
  try {
    const body = (await response.json()) as {
      error?: { message?: string; errors?: Array<{ reason?: string }>; status?: string } | string
      error_description?: string
    }
    if (typeof body.error === 'string') {
      return { message: body.error_description ?? body.error, reason: body.error }
    }
    return {
      message: body.error?.message ?? `Google Drive answered ${response.status}.`,
      reason: body.error?.errors?.[0]?.reason ?? body.error?.status ?? null
    }
  } catch {
    return { message: `Google Drive answered ${response.status}.`, reason: null }
  }
}

interface FolderIndex {
  /** Name -> the winning file, for names this store has seen. */
  files: Map<string, GoogleDriveFile>
  /** True once the whole folder was listed. */
  complete: boolean
  /** The newest creation time seen in a listing, for the next incremental one. */
  newest: string | null
}

export function createGoogleDriveObjectStore(options: GoogleDriveObjectStoreOptions): S3ObjectStore & {
  /** Forget cached ids, e.g. after the person picks another folder. */
  reset(): void
} {
  const client = new GoogleDriveClient(options.token, {
    ...(options.fetchImplementation ? { fetchImplementation: options.fetchImplementation } : {}),
    ...(options.sleep ? { sleep: options.sleep } : {}),
    ...(options.maxConcurrent ? { maxConcurrent: options.maxConcurrent } : {})
  })
  const contentAddressed = options.contentAddressed ?? DEFAULT_CONTENT_ADDRESSED
  const listings = new Map<string, Promise<void>>()

  /** List the whole folder once, so names in it need no request each. */
  async function indexed(folderId: string): Promise<FolderIndex> {
    const entry = index(folderId)
    if (entry.complete) return entry
    let pending = listings.get(folderId)
    if (!pending) {
      pending = (async () => {
        remember(folderId, await client.listAll(`${googleDriveQueryLiteral(folderId)} in parents and trashed = false`))
        entry.complete = true
      })().finally(() => listings.delete(folderId))
      listings.set(folderId, pending)
    }
    await pending
    return entry
  }
  /** Folder path (no trailing slash, '' for the root) -> folder id. */
  const folders = new Map<string, string>([['', options.rootFolderId]])
  const folderLookups = new Map<string, Promise<string | null>>()
  const indexes = new Map<string, FolderIndex>()

  function split(key: string): { folder: string; name: string } {
    const at = key.lastIndexOf('/')
    return at < 0 ? { folder: '', name: key } : { folder: key.slice(0, at), name: key.slice(at + 1) }
  }

  function index(folderId: string): FolderIndex {
    let found = indexes.get(folderId)
    if (!found) {
      found = { files: new Map(), complete: false, newest: null }
      indexes.set(folderId, found)
    }
    return found
  }

  function remember(folderId: string, files: GoogleDriveFile[]): void {
    const entry = index(folderId)
    const byName = new Map<string, GoogleDriveFile[]>()
    for (const file of files) {
      if (file.mimeType === GOOGLE_DRIVE_FOLDER_MIME) continue
      const list = byName.get(file.name) ?? []
      list.push(file)
      byName.set(file.name, list)
      if (!entry.newest || file.createdTime > entry.newest) entry.newest = file.createdTime
    }
    for (const [name, list] of byName) {
      const known = entry.files.get(name)
      const candidates = known ? [known, ...list] : list
      entry.files.set(name, candidates.sort(byCreation)[0])
    }
  }

  async function childrenNamed(parent: string, name: string, folder: boolean): Promise<GoogleDriveFile[]> {
    const query = [
      `${googleDriveQueryLiteral(parent)} in parents`,
      `name = ${googleDriveQueryLiteral(name)}`,
      'trashed = false',
      folder ? `mimeType = '${GOOGLE_DRIVE_FOLDER_MIME}'` : `mimeType != '${GOOGLE_DRIVE_FOLDER_MIME}'`
    ].join(' and ')
    return (await client.listAll(query)).sort(byCreation)
  }

  /** The folder at this path, made when `create` is set; null when absent. */
  async function folderId(path: string, create: boolean): Promise<string | null> {
    const known = folders.get(path)
    if (known) return known
    const lookupKey = `${create ? 'c' : 'r'}:${path}`
    const pending = folderLookups.get(lookupKey)
    if (pending) return pending
    const lookup = (async (): Promise<string | null> => {
      const at = path.lastIndexOf('/')
      const parentPath = at < 0 ? '' : path.slice(0, at)
      const name = at < 0 ? path : path.slice(at + 1)
      const parent = await folderId(parentPath, create)
      if (!parent) return null
      let found = await childrenNamed(parent, name, true)
      if (!found.length) {
        if (!create) return null
        const made = await client.createFolder(name, parent)
        found = await childrenNamed(parent, name, true)
        if (!found.some((folder) => folder.id === made.id)) found = [...found, made].sort(byCreation)
        // Another device made the same folder at the same moment: both use
        // the earlier one, and the later, still empty one goes.
        if (found[0].id !== made.id) await client.delete(made.id).catch(() => undefined)
      }
      folders.set(path, found[0].id)
      return found[0].id
    })().finally(() => folderLookups.delete(lookupKey))
    folderLookups.set(lookupKey, lookup)
    return lookup
  }

  async function findFile(folder: string, name: string): Promise<GoogleDriveFile | null> {
    const id = await folderId(folder, false)
    if (!id) return null
    const entry = index(id)
    const cached = entry.files.get(name)
    if (cached) return cached
    // Even after a full listing: it is a moment old at best, so ask for this one name.
    const found = await childrenNamed(id, name, false)
    if (!found.length) return null
    remember(id, found)
    return entry.files.get(name) ?? null
  }

  async function listFolder(folderId: string, startAfter?: string): Promise<string[]> {
    const entry = index(folderId)
    const base = [`${googleDriveQueryLiteral(folderId)} in parents`, 'trashed = false']
    if (!entry.complete || !startAfter || !entry.newest) {
      remember(folderId, await client.listAll(base.join(' and '), 'name'))
      entry.complete = true
    } else {
      const since = new Date(Date.parse(entry.newest) - CREATED_OVERLAP_MS).toISOString()
      remember(folderId, await client.listAll([...base, `createdTime > ${googleDriveQueryLiteral(since)}`].join(' and ')))
    }
    const names = [...entry.files.keys()].sort()
    return startAfter ? names.filter((name) => name > startAfter) : names
  }

  async function listTree(path: string, startAfterName?: string): Promise<string[]> {
    const id = await folderId(path, false)
    if (!id) return []
    const out = (await listFolder(id, startAfterName)).map((name) => (path ? `${path}/${name}` : name))
    // Subfolders: only when someone lists above a leaf folder (rare; a
    // "which vaults are here" list).
    const subfolders = await client.listAll(
      [`${googleDriveQueryLiteral(id)} in parents`, 'trashed = false', `mimeType = '${GOOGLE_DRIVE_FOLDER_MIME}'`].join(
        ' and '
      )
    )
    for (const sub of subfolders) {
      const subPath = path ? `${path}/${sub.name}` : sub.name
      if (!folders.has(subPath)) folders.set(subPath, sub.id)
      out.push(...(await listTree(subPath)))
    }
    return out.sort()
  }

  return {
    reset() {
      folders.clear()
      folders.set('', options.rootFolderId)
      indexes.clear()
    },

    async get(key: string): Promise<S3StoredObject | null> {
      const { folder, name } = split(key)
      if (contentAddressed(key)) {
        // A first sync reads thousands of these: one listing names them all.
        const id = await folderId(folder, false)
        if (!id) return null
        await indexed(id)
      }
      const file = await findFile(folder, name)
      if (!file) return null
      const body = await client.download(file.id)
      if (!body) {
        // Deleted since it was listed (a lost claim): look again.
        const id = folders.get(folder)
        if (id) index(id).files.delete(name)
        const again = await findFile(folder, name)
        if (!again || again.id === file.id) return null
        const retried = await client.download(again.id)
        return retried ? { body: retried, etag: again.id } : null
      }
      return { body, etag: file.id }
    },

    async put(key: string, body: Uint8Array, putOptions: S3PutOptions = {}): Promise<{ etag: string }> {
      if (putOptions.ifMatch) {
        throw new Error('Google Drive sync writes each file once; it cannot replace one in place.')
      }
      const { folder, name } = split(key)
      const parent = (await folderId(folder, true))!
      const contentType = putOptions.contentType ?? 'application/octet-stream'
      if (putOptions.ifNoneMatch === '*' && contentAddressed(key)) {
        // The same name holds the same bytes, so a copy another device just
        // wrote costs a duplicate file at most, never a wrong one: no race
        // check, one request per new file.
        const entry = await indexed(parent)
        if (entry.files.has(name)) throw new S3PreconditionFailedError(key)
        const made = await client.createFile(name, parent, body, contentType)
        remember(parent, [made])
        return { etag: made.id }
      }
      if (putOptions.ifNoneMatch === '*') {
        const existing = await childrenNamed(parent, name, false)
        if (existing.length) {
          remember(parent, existing)
          throw new S3PreconditionFailedError(key)
        }
      }
      const made = await client.createFile(name, parent, body, contentType)
      if (putOptions.ifNoneMatch === '*') {
        let all = await childrenNamed(parent, name, false)
        if (!all.some((file) => file.id === made.id)) all = [...all, made].sort(byCreation)
        remember(parent, all)
        if (all[0].id !== made.id) {
          await client.delete(made.id).catch(() => undefined)
          throw new S3PreconditionFailedError(key)
        }
      } else {
        remember(parent, [made])
      }
      return { etag: made.id }
    },

    async list(prefix: string, listOptions: { startAfter?: string } = {}): Promise<string[]> {
      const folder = prefix.endsWith('/') ? prefix.slice(0, -1) : prefix
      const startAfterName =
        listOptions.startAfter && listOptions.startAfter.startsWith(prefix)
          ? listOptions.startAfter.slice(prefix.length)
          : undefined
      if (startAfterName && !startAfterName.includes('/')) {
        const id = await folderId(folder, false)
        if (!id) return []
        return (await listFolder(id, startAfterName)).map((name) => `${prefix}${name}`)
      }
      const keys = await listTree(folder)
      return listOptions.startAfter ? keys.filter((key) => key > listOptions.startAfter!) : keys
    }
  }
}

/** The folders directly inside a Drive folder ('root' for My Drive), by name, for the folder picker. */
export async function listGoogleDriveFolders(
  client: GoogleDriveClient,
  parentId: string
): Promise<GoogleDriveFolderEntry[]> {
  const files = await client.listAll(
    [`${googleDriveQueryLiteral(parentId)} in parents`, 'trashed = false', `mimeType = '${GOOGLE_DRIVE_FOLDER_MIME}'`].join(
      ' and '
    ),
    'name_natural'
  )
  return files.map((file) => ({ id: file.id, name: file.name }))
}

/** A folder's own name, or null when this account cannot see it. */
export async function googleDriveFolderName(client: GoogleDriveClient, id: string): Promise<string | null> {
  const file = await client.file(id)
  if (!file || file.mimeType !== GOOGLE_DRIVE_FOLDER_MIME) return null
  return file.name
}
