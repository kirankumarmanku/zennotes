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
import {
  ensureGoogleDriveDataFolder,
  findGoogleDriveDataFolder,
  GOOGLE_DRIVE_DATA_FOLDER,
  GOOGLE_DRIVE_DATA_FOLDER_KEY
} from './google-drive-data-folder'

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
/** Writes (creates, deletes) at once. Google asks for no more than about 3
 *  sustained writes a second per account, so sync packs many files into one
 *  write (below) and keeps few in flight; the limit halves on each "slow
 *  down" and grows back slowly. */
const WRITES_START = 3
const WRITES_MAX = 6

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
  /**
   * The key's first folder that stands for Zotly's own folder in the picked
   * one, whatever that is called on Drive now (google-drive-data-folder.ts):
   * `zotly` in every key, `.zotly` on Drive. Left out, folders are named
   * exactly as in the key.
   */
  dataFolderKey?: string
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
  /** Bytes, as Drive reports it (a string); absent for folders. */
  size?: string
  /** Only when asked for ({@link GOOGLE_DRIVE_MARKED_FIELDS}). */
  parents?: string[]
  /** Custom properties any app can read; Zotly keeps its marks in them. */
  properties?: Record<string, string>
  sha256Checksum?: string
  trashed?: boolean
  /** Only with {@link GOOGLE_DRIVE_INCOMING_FIELDS}. */
  modifiedTime?: string
  capabilities?: { canEdit?: boolean }
}

/** One entry of Drive's change list: a file or folder as it is now. */
export interface GoogleDriveChange {
  fileId: string
  /** Deleted for good, or no longer visible to this account. */
  removed: boolean
  file: GoogleDriveFile | null
}

export interface GoogleDriveFolderEntry {
  id: string
  name: string
}

const FILE_FIELDS = 'id,name,mimeType,createdTime,size'
/** With where a file is, Zotly's marks on it and its bytes' hash. */
export const GOOGLE_DRIVE_MARKED_FIELDS = `${FILE_FIELDS},parents,properties,sha256Checksum,trashed`
/** With what tells whether a file someone put there can come into the vault. */
export const GOOGLE_DRIVE_INCOMING_FIELDS = `${GOOGLE_DRIVE_MARKED_FIELDS},modifiedTime,capabilities(canEdit)`

/** A Drive query string literal: backslashes and quotes escaped. */
export function googleDriveQueryLiteral(value: string): string {
  return `'${value.replace(/\\/g, '\\\\').replace(/'/g, "\\'")}'`
}

/** Earliest created first, then by id: the same order on every device. */
export function byCreation(a: GoogleDriveFile, b: GoogleDriveFile): number {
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
  private readonly writes: Gate
  private readonly writesMax: number
  private writeStreak = 0

  constructor(
    private readonly token: GoogleDriveTokenSource,
    options: { fetchImplementation?: typeof fetch; sleep?: (ms: number) => Promise<void>; maxConcurrent?: number; maxWrites?: number } = {}
  ) {
    this.fetcher = options.fetchImplementation ?? ((input, init) => fetch(input, init))
    this.sleep = options.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)))
    this.all = new Gate(Math.max(1, options.maxConcurrent ?? DEFAULT_MAX_CONCURRENT))
    this.writesMax = Math.max(1, options.maxWrites ?? WRITES_MAX)
    this.writes = new Gate(Math.min(WRITES_START, this.writesMax))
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
    if (this.writeStreak >= 20 && this.writes.limit < this.writesMax) {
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

  /** The first file the query finds in `orderBy` order, or null. */
  async first(query: string, orderBy: string): Promise<GoogleDriveFile | null> {
    const params = new URLSearchParams({
      q: query,
      fields: `files(${FILE_FIELDS})`,
      pageSize: '1',
      orderBy,
      spaces: 'drive',
      supportsAllDrives: 'true',
      includeItemsFromAllDrives: 'true'
    })
    const page = await this.json<{ files?: GoogleDriveFile[] }>(`${API}/files?${params}`)
    const files = page.files ?? []
    // Newest first; a server that ignores the order still gives the newest.
    return files.length ? files.reduce((a, b) => (b.createdTime > a.createdTime ? b : a)) : null
  }

  /** Every file the query finds, across pages. */
  async listAll(query: string, orderBy?: string, fields = FILE_FIELDS): Promise<GoogleDriveFile[]> {
    const out: GoogleDriveFile[] = []
    let pageToken: string | undefined
    do {
      const params = new URLSearchParams({
        q: query,
        fields: `nextPageToken,files(${fields})`,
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

  async file(id: string, fields = FILE_FIELDS): Promise<GoogleDriveFile | null> {
    const params = new URLSearchParams({ fields, supportsAllDrives: 'true' })
    const response = await this.request(`${API}/files/${encodeURIComponent(id)}?${params}`, {}, true)
    return response ? ((await response.json()) as GoogleDriveFile) : null
  }

  /** Where Drive's list of changes stands now, for {@link changes} later. */
  async changesToken(): Promise<string> {
    const params = new URLSearchParams({ supportsAllDrives: 'true' })
    return (await this.json<{ startPageToken: string }>(`${API}/changes/startPageToken?${params}`)).startPageToken
  }

  /**
   * Every file and folder this account can see that changed since `token`,
   * each as it is now, and the token for next time. One small request when
   * nothing did.
   */
  async changes(token: string): Promise<{ changes: GoogleDriveChange[]; token: string }> {
    const out = new Map<string, GoogleDriveChange>()
    let pageToken = token
    for (;;) {
      const params = new URLSearchParams({
        pageToken,
        fields: `nextPageToken,newStartPageToken,changes(changeType,removed,fileId,file(${GOOGLE_DRIVE_INCOMING_FIELDS}))`,
        pageSize: String(PAGE_SIZE),
        spaces: 'drive',
        includeRemoved: 'true',
        supportsAllDrives: 'true',
        includeItemsFromAllDrives: 'true'
      })
      const page = await this.json<{
        nextPageToken?: string
        newStartPageToken?: string
        changes?: Array<{ changeType?: string; removed?: boolean; fileId?: string; file?: GoogleDriveFile }>
      }>(`${API}/changes?${params}`)
      for (const change of page.changes ?? []) {
        if (!change.fileId || (change.changeType && change.changeType !== 'file')) continue
        out.set(change.fileId, { fileId: change.fileId, removed: change.removed === true, file: change.file ?? null })
      }
      if (!page.nextPageToken) return { changes: [...out.values()], token: page.newStartPageToken ?? pageToken }
      pageToken = page.nextPageToken
    }
  }

  /** `trustFlagged: false` for a file Zotly did not write: one Google's scan
   *  flagged is then refused rather than fetched anyway. */
  async download(id: string, options: { trustFlagged?: boolean } = {}): Promise<Uint8Array | null> {
    const response = await this.media(id, {}, options.trustFlagged ?? true)
    return response ? new Uint8Array(await response.arrayBuffer()) : null
  }

  /** Bytes `start` to `end` (inclusive) of a file; the whole file when Drive ignores the range. */
  async downloadRange(id: string, start: number, end: number): Promise<{ bytes: Uint8Array; whole: boolean } | null> {
    const response = await this.media(id, { headers: { Range: `bytes=${start}-${end}` } })
    if (!response) return null
    return { bytes: new Uint8Array(await response.arrayBuffer()), whole: response.status !== 206 }
  }

  /**
   * A file's bytes. Drive's malware scan sometimes flags Zotly's own sync
   * files (packed notes are an unknown binary to it) and then refuses them
   * with cannotDownloadAbusiveFile until the owner acknowledges the risk.
   * The person owns every file in the folder Zotly writes, and Zotly wrote
   * them, so it asks again with acknowledgeAbuse rather than stall the sync.
   */
  private async media(id: string, init: RequestInit, trustFlagged = true): Promise<Response | null> {
    const url = (acknowledge: boolean) => {
      const params = new URLSearchParams({ alt: 'media', supportsAllDrives: 'true' })
      if (acknowledge) params.set('acknowledgeAbuse', 'true')
      return `${API}/files/${encodeURIComponent(id)}?${params}`
    }
    try {
      return await this.request(url(false), init, true)
    } catch (error) {
      if (!trustFlagged || !(error instanceof GoogleDriveRequestError) || error.reason !== 'cannotDownloadAbusiveFile') throw error
      return await this.request(url(true), init, true)
    }
  }

  async createFolder(name: string, parent: string, properties?: Record<string, string>): Promise<GoogleDriveFile> {
    const params = new URLSearchParams({ fields: properties ? GOOGLE_DRIVE_MARKED_FIELDS : FILE_FIELDS, supportsAllDrives: 'true' })
    return await this.json<GoogleDriveFile>(`${API}/files?${params}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json; charset=UTF-8' },
      body: JSON.stringify({ name, mimeType: GOOGLE_DRIVE_FOLDER_MIME, parents: [parent], ...(properties ? { properties } : {}) })
    })
  }

  async createFile(
    name: string,
    parent: string,
    body: Uint8Array,
    contentType: string,
    properties?: Record<string, string>
  ): Promise<GoogleDriveFile> {
    return await this.upload(
      'POST',
      '',
      { name, parents: [parent], mimeType: contentType, ...(properties ? { properties } : {}) },
      body,
      contentType,
      properties ? GOOGLE_DRIVE_MARKED_FIELDS : FILE_FIELDS
    )
  }

  /** New bytes for a file, and with them any new metadata, in one request. */
  async replaceFile(
    id: string,
    body: Uint8Array,
    contentType: string,
    metadata: { properties?: Record<string, string> } = {}
  ): Promise<GoogleDriveFile> {
    return await this.upload('PATCH', `/${encodeURIComponent(id)}`, metadata, body, contentType, GOOGLE_DRIVE_MARKED_FIELDS)
  }

  /** Rename, move, mark or trash a file or folder. Its id stays the same. */
  async updateFile(
    id: string,
    metadata: { name?: string; properties?: Record<string, string>; trashed?: boolean },
    move?: { from: string; to: string }
  ): Promise<GoogleDriveFile> {
    const params = new URLSearchParams({ fields: GOOGLE_DRIVE_MARKED_FIELDS, supportsAllDrives: 'true' })
    if (move && move.from !== move.to) {
      params.set('addParents', move.to)
      params.set('removeParents', move.from)
    }
    return await this.json<GoogleDriveFile>(`${API}/files/${encodeURIComponent(id)}?${params}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json; charset=UTF-8' },
      body: JSON.stringify(metadata)
    })
  }

  private async upload(
    method: 'POST' | 'PATCH',
    path: string,
    metadata: object,
    body: Uint8Array,
    contentType: string,
    fields: string
  ): Promise<GoogleDriveFile> {
    const boundary = `zotly-${Math.random().toString(36).slice(2)}${Date.now().toString(36)}`
    const encoder = new TextEncoder()
    const head = encoder.encode(
      `--${boundary}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n${JSON.stringify(metadata)}\r\n` +
        `--${boundary}\r\nContent-Type: ${contentType}\r\n\r\n`
    )
    const tail = encoder.encode(`\r\n--${boundary}--\r\n`)
    const payload = new Uint8Array(head.byteLength + body.byteLength + tail.byteLength)
    payload.set(head, 0)
    payload.set(body, head.byteLength)
    payload.set(tail, head.byteLength + body.byteLength)
    const params = new URLSearchParams({ uploadType: 'multipart', fields, supportsAllDrives: 'true' })
    return await this.json<GoogleDriveFile>(`${UPLOAD}/files${path}?${params}`, {
      method,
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

/**
 * Packs: Google takes about 3 new files a second per account, so a first
 * sync of thousands of notes as one Drive file each took most of an hour.
 * New blobs up to PACK_MAX_ITEM go into a pack instead: one Drive file in
 * `packs/` beside `blobs/`, holding many blobs and a header naming them,
 * written once like everything else. Puts that arrive together (the remote
 * sends a batch's blobs at once) share one pack. A reader finds a blob in
 * `blobs/` (larger files, and what older builds wrote) or in a pack, by the
 * pack headers it has read.
 *
 * Pack layout: `ZPACK001`, a 4-byte big-endian header length, the header as
 * JSON `{ format: 1, entries: [{ name, offset, length }] }` (offsets from the
 * end of the header), then the blobs' bytes.
 */
const PACK_MAGIC = 'ZPACK001'
const PACK_MAX_ITEM = 1024 * 1024
const PACK_MAX_COUNT = 250
const PACK_MAX_BYTES = 8 * 1024 * 1024
const PACK_FLUSH_MS = 40
/** A pack up to this size is read whole once rather than blob by blob. */
const WHOLE_PACK_MAX = 8 * 1024 * 1024
const PACK_CACHE_BYTES = 32 * 1024 * 1024
const PACK_HEADER_PROBE = 64 * 1024

interface PackEntry {
  packId: string
  packSize: number
  offset: number
  length: number
}

interface PendingBlob {
  name: string
  body: Uint8Array
  resolve: (etag: { etag: string }) => void
  reject: (error: unknown) => void
}

export function encodeGoogleDrivePack(blobs: Array<{ name: string; body: Uint8Array }>): Uint8Array {
  const entries: Array<{ name: string; offset: number; length: number }> = []
  let offset = 0
  for (const blob of blobs) {
    entries.push({ name: blob.name, offset, length: blob.body.byteLength })
    offset += blob.body.byteLength
  }
  const header = new TextEncoder().encode(JSON.stringify({ format: 1, entries }))
  const out = new Uint8Array(PACK_MAGIC.length + 4 + header.byteLength + offset)
  out.set(new TextEncoder().encode(PACK_MAGIC), 0)
  new DataView(out.buffer).setUint32(PACK_MAGIC.length, header.byteLength)
  out.set(header, PACK_MAGIC.length + 4)
  let at = PACK_MAGIC.length + 4 + header.byteLength
  for (const blob of blobs) {
    out.set(blob.body, at)
    at += blob.body.byteLength
  }
  return out
}

/** The header of a pack whose first bytes are `head`, or how many bytes it needs. */
export function decodeGoogleDrivePackHeader(
  head: Uint8Array
): { entries: Array<{ name: string; offset: number; length: number }>; dataStart: number } | { needs: number } {
  const prefix = PACK_MAGIC.length + 4
  if (head.byteLength < prefix) return { needs: prefix }
  if (new TextDecoder().decode(head.subarray(0, PACK_MAGIC.length)) !== PACK_MAGIC) {
    throw new Error('A Zotly pack in Google Drive is damaged (no pack header).')
  }
  const length = new DataView(head.buffer, head.byteOffset, head.byteLength).getUint32(PACK_MAGIC.length)
  if (head.byteLength < prefix + length) return { needs: prefix + length }
  const header = JSON.parse(new TextDecoder().decode(head.subarray(prefix, prefix + length))) as {
    format?: number
    entries?: Array<{ name: string; offset: number; length: number }>
  }
  if (header.format !== 1 || !Array.isArray(header.entries)) throw new Error('A Zotly pack in Google Drive has an unknown format.')
  return { entries: header.entries, dataStart: prefix + length }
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

  // --- Packs ---------------------------------------------------------------

  /** Pack folder path -> what its packs hold, by blob name. */
  const packIndexes = new Map<string, Map<string, PackEntry>>()
  /** Pack ids whose header has been read. */
  const packsRead = new Set<string>()
  const packRefreshes = new Map<string, Promise<void>>()
  const packBytes = new Map<string, Promise<Uint8Array | null>>()
  const packCacheOrder: Array<{ id: string; size: number }> = []
  let packCacheSize = 0
  const queues = new Map<string, { blobs: PendingBlob[]; bytes: number; timer: ReturnType<typeof setTimeout> | null }>()

  function packFolderOf(blobFolder: string): string {
    return blobFolder.replace(/(^|\/)blobs$/, '$1packs')
  }

  function packIndex(packFolder: string): Map<string, PackEntry> {
    let found = packIndexes.get(packFolder)
    if (!found) {
      found = new Map()
      packIndexes.set(packFolder, found)
    }
    return found
  }

  async function readPackHeader(file: GoogleDriveFile, into: Map<string, PackEntry>): Promise<void> {
    if (packsRead.has(file.id)) return
    const size = Number(file.size ?? 0)
    let probe = await client.downloadRange(file.id, 0, PACK_HEADER_PROBE - 1)
    if (!probe) return
    let decoded = decodeGoogleDrivePackHeader(probe.bytes)
    if ('needs' in decoded) {
      probe = await client.downloadRange(file.id, 0, decoded.needs - 1)
      if (!probe) return
      decoded = decodeGoogleDrivePackHeader(probe.bytes)
      if ('needs' in decoded) throw new Error('A Zotly pack in Google Drive is cut short.')
    }
    if (probe.whole) rememberPack(file.id, probe.bytes)
    for (const entry of decoded.entries) {
      if (!into.has(entry.name)) {
        into.set(entry.name, { packId: file.id, packSize: size, offset: decoded.dataStart + entry.offset, length: entry.length })
      }
    }
    packsRead.add(file.id)
  }

  /** Read the headers of packs this store has not seen yet. */
  async function refreshPacks(packFolder: string): Promise<void> {
    let pending = packRefreshes.get(packFolder)
    if (pending) return pending
    pending = (async () => {
      const id = await folderId(packFolder, false)
      if (!id) return
      const entry = index(id)
      const base = [`${googleDriveQueryLiteral(id)} in parents`, 'trashed = false']
      const files =
        entry.complete && entry.newest
          ? await client.listAll(
              [...base, `createdTime > ${googleDriveQueryLiteral(new Date(Date.parse(entry.newest) - CREATED_OVERLAP_MS).toISOString())}`].join(' and ')
            )
          : await client.listAll(base.join(' and '))
      remember(id, files)
      entry.complete = true
      const into = packIndex(packFolder)
      const unread = files.filter((file) => file.mimeType !== GOOGLE_DRIVE_FOLDER_MIME && !packsRead.has(file.id))
      let next = 0
      await Promise.all(
        Array.from({ length: Math.min(8, unread.length) }, async () => {
          while (next < unread.length) await readPackHeader(unread[next++], into)
        })
      )
    })().finally(() => packRefreshes.delete(packFolder))
    packRefreshes.set(packFolder, pending)
    return pending
  }

  function rememberPack(id: string, bytes: Uint8Array): void {
    if (bytes.byteLength > WHOLE_PACK_MAX) return
    packBytes.set(id, Promise.resolve(bytes))
    packCacheOrder.push({ id, size: bytes.byteLength })
    packCacheSize += bytes.byteLength
    while (packCacheSize > PACK_CACHE_BYTES && packCacheOrder.length > 1) {
      const old = packCacheOrder.shift()!
      packBytes.delete(old.id)
      packCacheSize -= old.size
    }
  }

  async function readFromPack(entry: PackEntry): Promise<Uint8Array | null> {
    if (entry.packSize > 0 && entry.packSize <= WHOLE_PACK_MAX) {
      let whole = packBytes.get(entry.packId)
      if (!whole) {
        whole = client.download(entry.packId).then((bytes) => {
          if (bytes) rememberPack(entry.packId, bytes)
          else packBytes.delete(entry.packId)
          return bytes
        })
        packBytes.set(entry.packId, whole)
      }
      const bytes = await whole
      return bytes ? bytes.slice(entry.offset, entry.offset + entry.length) : null
    }
    const part = await client.downloadRange(entry.packId, entry.offset, entry.offset + entry.length - 1)
    if (!part) return null
    return part.whole ? part.bytes.slice(entry.offset, entry.offset + entry.length) : part.bytes
  }

  async function flushPack(packFolder: string): Promise<void> {
    const queue = queues.get(packFolder)
    if (!queue || !queue.blobs.length) return
    if (queue.timer) clearTimeout(queue.timer)
    queues.delete(packFolder)
    const blobs = queue.blobs
    try {
      const parent = (await folderId(packFolder, true))!
      const bytes = encodeGoogleDrivePack(blobs)
      const name = `${String(Date.now()).padStart(15, '0')}-${Math.random().toString(36).slice(2, 10)}.zpack`
      const made = await client.createFile(name, parent, bytes, 'application/octet-stream')
      remember(parent, [made])
      packsRead.add(made.id)
      rememberPack(made.id, bytes)
      const decoded = decodeGoogleDrivePackHeader(bytes) as { entries: Array<{ name: string; offset: number; length: number }>; dataStart: number }
      const into = packIndex(packFolder)
      for (const entry of decoded.entries) {
        into.set(entry.name, { packId: made.id, packSize: bytes.byteLength, offset: decoded.dataStart + entry.offset, length: entry.length })
      }
      for (const blob of blobs) blob.resolve({ etag: made.id })
    } catch (error) {
      for (const blob of blobs) blob.reject(error)
    }
  }

  function enqueue(packFolder: string, name: string, body: Uint8Array): Promise<{ etag: string }> {
    return new Promise((resolve, reject) => {
      let queue = queues.get(packFolder)
      if (!queue) {
        queue = { blobs: [], bytes: 0, timer: null }
        queues.set(packFolder, queue)
      }
      if (queue.blobs.some((blob) => blob.name === name)) {
        // The same bytes twice in one batch: one copy in the pack serves both.
        const twin = queue.blobs.find((blob) => blob.name === name)!
        const { resolve: first, reject: firstReject } = twin
        twin.resolve = (etag) => {
          first(etag)
          resolve(etag)
        }
        twin.reject = (error) => {
          firstReject(error)
          reject(error)
        }
        return
      }
      queue.blobs.push({ name, body, resolve, reject })
      queue.bytes += body.byteLength
      if (queue.blobs.length >= PACK_MAX_COUNT || queue.bytes >= PACK_MAX_BYTES) {
        void flushPack(packFolder)
      } else if (!queue.timer) {
        queue.timer = setTimeout(() => void flushPack(packFolder), PACK_FLUSH_MS)
      }
    })
  }

  /** Blob folders whose loose files and packs this store has read once. */
  const blobFoldersRead = new Map<string, Promise<void>>()

  /**
   * Whether a blob is already in Drive, loose or in a pack this store knows
   * of. Drive is read once per folder; after that only what this store saw
   * or wrote counts, so a blob another device sent meanwhile may go up a
   * second time, which is harmless (same name, same bytes).
   */
  async function blobKnown(folder: string, name: string): Promise<boolean> {
    let first = blobFoldersRead.get(folder)
    if (!first) {
      first = (async () => {
        const loose = await folderId(folder, false)
        if (loose) await indexed(loose)
        await refreshPacks(packFolderOf(folder))
      })()
      blobFoldersRead.set(folder, first)
      first.catch(() => blobFoldersRead.delete(folder))
    }
    await first
    const loose = folders.get(folder)
    if (loose && index(loose).files.has(name)) return true
    return packIndex(packFolderOf(folder)).has(name)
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
      if (path === options.dataFolderKey) {
        const own = create
          ? await ensureGoogleDriveDataFolder(client, parent)
          : (await findGoogleDriveDataFolder(client, parent))?.id ?? null
        if (own) folders.set(path, own)
        return own
      }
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
      packIndexes.clear()
      packsRead.clear()
      packBytes.clear()
      packCacheOrder.length = 0
      packCacheSize = 0
      blobFoldersRead.clear()
    },

    async get(key: string): Promise<S3StoredObject | null> {
      const { folder, name } = split(key)
      if (contentAddressed(key)) {
        // A first sync reads thousands of these: one listing names the loose
        // ones, and the pack headers name the rest.
        const loose = await folderId(folder, false)
        if (loose && (await indexed(loose)).files.has(name)) {
          // Below, as any file.
        } else {
          const packFolder = packFolderOf(folder)
          let entry = packIndex(packFolder).get(name)
          if (!entry) {
            await refreshPacks(packFolder)
            entry = packIndex(packFolder).get(name)
          }
          if (entry) {
            const bytes = await readFromPack(entry)
            if (bytes) return { body: bytes, etag: entry.packId }
          }
          if (!loose) return null
        }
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
      const contentType = putOptions.contentType ?? 'application/octet-stream'
      if (putOptions.ifNoneMatch === '*' && contentAddressed(key)) {
        if (await blobKnown(folder, name)) throw new S3PreconditionFailedError(key)
        if (body.byteLength <= PACK_MAX_ITEM) return await enqueue(packFolderOf(folder), name, body)
        // The same name holds the same bytes, so a copy another device just
        // wrote costs a duplicate at most, never a wrong one: no race check.
        // Small blobs share a pack; a large one is its own file.
        const parent = (await folderId(folder, true))!
        const made = await client.createFile(name, parent, body, contentType)
        remember(parent, [made])
        return { etag: made.id }
      }
      const parent = (await folderId(folder, true))!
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

/** The folders directly inside a Drive folder ('root' for My Drive), by name,
 *  for the folder picker, without Zotly's own: a vault picked inside it would
 *  mix its files with another's sync data. */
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
  return files.filter((file) => file.name !== GOOGLE_DRIVE_DATA_FOLDER).map((file) => ({ id: file.id, name: file.name }))
}

/** A folder's own name, or null when this account cannot see it. */
export async function googleDriveFolderName(client: GoogleDriveClient, id: string): Promise<string | null> {
  const file = await client.file(id)
  if (!file || file.mimeType !== GOOGLE_DRIVE_FOLDER_MIME) return null
  return file.name
}

export interface GoogleDriveSyncVaultEntry {
  /** The vault's id in the folder (`vaults/<id>/`). */
  id: string
  /** The name the device that made it gave it. */
  name: string
  createdAt: string | null
  /** When a device last sent changes to it (its newest log entry). */
  lastChangeAt: string
}

async function lastChangeIn(client: GoogleDriveClient, vaultFolderId: string, fallback: string): Promise<string> {
  const logs = await client.listAll(
    [`${googleDriveQueryLiteral(vaultFolderId)} in parents`, "name = 'log'", 'trashed = false', `mimeType = '${GOOGLE_DRIVE_FOLDER_MIME}'`].join(' and ')
  )
  let newest = fallback
  for (const log of logs) {
    const entry = await client.first(`${googleDriveQueryLiteral(log.id)} in parents and trashed = false`, 'createdTime desc')
    if (entry && entry.createdTime > newest) newest = entry.createdTime
  }
  return newest
}

/**
 * The sync vaults already in a Drive folder (`<folder>/.zotly/vaults/*`), by
 * their vault.json, for "join a vault already here". Folders with no
 * readable vault.json are left out.
 */
export async function listGoogleDriveSyncVaults(
  client: GoogleDriveClient,
  folderId: string,
  prefix = 'zotly/'
): Promise<GoogleDriveSyncVaultEntry[]> {
  let parent = folderId
  const parts = `${prefix}vaults`.split('/').filter(Boolean)
  if (parts[0] === GOOGLE_DRIVE_DATA_FOLDER_KEY) {
    const own = await findGoogleDriveDataFolder(client, folderId)
    if (!own) return []
    parent = own.id
    parts.shift()
  }
  for (const part of parts) {
    const found = await client.listAll(
      [`${googleDriveQueryLiteral(parent)} in parents`, `name = ${googleDriveQueryLiteral(part)}`, 'trashed = false', `mimeType = '${GOOGLE_DRIVE_FOLDER_MIME}'`].join(' and ')
    )
    if (!found.length) return []
    parent = found.sort(byCreation)[0].id
  }
  const vaultFolders = await client.listAll(
    [`${googleDriveQueryLiteral(parent)} in parents`, 'trashed = false', `mimeType = '${GOOGLE_DRIVE_FOLDER_MIME}'`].join(' and ')
  )
  const out: GoogleDriveSyncVaultEntry[] = []
  for (const folder of vaultFolders.sort(byCreation)) {
    const records = await client.listAll(
      [`${googleDriveQueryLiteral(folder.id)} in parents`, "name = 'vault.json'", 'trashed = false'].join(' and ')
    )
    const record = records.sort(byCreation)[0]
    if (!record) continue
    const body = await client.download(record.id)
    if (!body) continue
    try {
      const info = JSON.parse(new TextDecoder().decode(body)) as { vault_id?: string; name?: string; created_at?: string }
      if (typeof info.vault_id !== 'string' || info.vault_id !== folder.name) continue
      out.push({
        id: info.vault_id,
        name: typeof info.name === 'string' && info.name ? info.name : info.vault_id,
        createdAt: info.created_at ?? null,
        lastChangeAt: await lastChangeIn(client, folder.id, record.createdTime)
      })
    } catch {
      // Not a vault Zotly wrote.
    }
  }
  return out
}
