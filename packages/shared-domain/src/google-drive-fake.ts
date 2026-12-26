/**
 * For tests: enough of Google's Drive v3 API and OAuth endpoints, in memory,
 * for the Drive object store and Drive sync's host service.
 */
import { GOOGLE_DRIVE_FOLDER_MIME } from './google-drive-object-store'
import { sha256Hex } from './s3-object-store'

interface FakeFile {
  id: string
  name: string
  mimeType: string
  parents: string[]
  createdTime: string
  body: Uint8Array
  trashed: boolean
  properties: Record<string, string>
}

/**
 * Enough of the Drive v3 API for the store: list with the queries it sends,
 * get metadata and media, multipart create, folder create and delete. `hold`
 * pauses every create until released, so two devices' creates can both land
 * before either checks.
 */
export function createFakeDrive(options: { rootId?: string; ranges?: boolean } = {}) {
  const honourRanges = options.ranges ?? true
  const files = new Map<string, FakeFile>()
  const root = options.rootId ?? 'picked'
  files.set(root, { id: root, name: 'Picked', mimeType: GOOGLE_DRIVE_FOLDER_MIME, parents: ['root'], createdTime: new Date(0).toISOString(), body: new Uint8Array(), trashed: false, properties: {} })
  let clock = Date.parse('2026-12-20T00:00:00Z')
  let counter = 0
  let holding: { release: () => void; promise: Promise<void> } | null = null
  const requests: string[] = []
  const tokenRequests: Array<Record<string, string>> = []
  const revoked = new Set<string>()
  /** Names of files Drive's scan flagged: media reads need acknowledgeAbuse. */
  const flagged = new Set<string>()
  /** Ids of files this account may not change. */
  const locked = new Set<string>()

  function matches(file: FakeFile, query: string): boolean {
    // `properties has { key='k' and value='v' }` holds an "and" of its own.
    for (const clause of query.split(/ and (?!value=)/)) {
      let m: RegExpMatchArray | null
      if ((m = clause.match(/^'(.+)' in parents$/))) {
        if (!file.parents.includes(m[1])) return false
      } else if ((m = clause.match(/^name = '(.+)'$/))) {
        // Drive compares names without case.
        if (file.name.toLowerCase() !== m[1].replace(/\\'/g, "'").replace(/\\\\/g, '\\').toLowerCase()) return false
      } else if ((m = clause.match(/^properties has \{ key='(.+)' and value='(.*)' \}$/))) {
        if (file.properties[m[1]] !== m[2]) return false
      } else if (clause === 'trashed = false') {
        // A file in a trashed folder is trashed with it.
        for (let at: FakeFile | undefined = file; at; at = files.get(at.parents[0])) if (at.trashed) return false
      } else if ((m = clause.match(/^mimeType (=|!=) '(.+)'$/))) {
        if ((file.mimeType === m[2]) !== (m[1] === '=')) return false
      } else if ((m = clause.match(/^createdTime > '(.+)'$/))) {
        if (!(file.createdTime > m[1])) return false
      } else {
        throw new Error(`fake drive: unknown clause ${clause}`)
      }
    }
    return true
  }

  async function meta(file: FakeFile, fields = '') {
    const marked = fields.includes('properties')
      ? {
          parents: file.parents,
          properties: file.properties,
          trashed: file.trashed,
          ...(file.mimeType === GOOGLE_DRIVE_FOLDER_MIME ? {} : { sha256Checksum: await sha256Hex(file.body) })
        }
      : {}
    return { ...marked, id: file.id, name: file.name, mimeType: file.mimeType, createdTime: file.createdTime, ...(file.mimeType === GOOGLE_DRIVE_FOLDER_MIME ? {} : { size: String(file.body.byteLength) }) }
  }

  async function create(name: string, mimeType: string, parents: string[], body: Uint8Array, properties: Record<string, string> = {}, fields = '') {
    if (holding) await holding.promise
    clock += 1
    const id = `f${++counter}`
    const file: FakeFile = { id, name, mimeType, parents, createdTime: new Date(clock).toISOString(), body, trashed: false, properties: { ...properties } }
    files.set(id, file)
    return new Response(JSON.stringify(await meta(file, fields)), { status: 200 })
  }

  /** The JSON and the bytes of a multipart/related upload. */
  function parts(init: RequestInit): { metadata: Partial<FakeFile>; body: Uint8Array } {
    const boundary = String((init.headers as Record<string, string>)['Content-Type']).split('boundary=')[1]
    const raw = new Uint8Array(init.body as Uint8Array)
    // One character per byte, so offsets in the text are offsets in the bytes.
    let text = ''
    for (const byte of raw) text += String.fromCharCode(byte)
    const marker = `--${boundary}\r\n`
    const first = text.indexOf(marker)
    const second = text.indexOf(`\r\n${marker}`, first + marker.length)
    const headerEnd = text.indexOf('\r\n\r\n', first) + 4
    const contentStart = text.indexOf('\r\n\r\n', second + 2) + 4
    const contentEnd = text.lastIndexOf(`\r\n--${boundary}--`)
    return {
      metadata: JSON.parse(new TextDecoder().decode(raw.slice(headerEnd, second))) as Partial<FakeFile>,
      body: raw.slice(contentStart, contentEnd)
    }
  }

  function change(file: FakeFile, metadata: Partial<FakeFile>, url: URL): void {
    if (metadata.name !== undefined) file.name = metadata.name
    if (metadata.trashed !== undefined) file.trashed = metadata.trashed
    if (metadata.properties) file.properties = { ...file.properties, ...metadata.properties }
    const to = url.searchParams.get('addParents')
    if (to) file.parents = [to]
  }

  const fetchImplementation: typeof fetch = async (input, init) => {
    const url = new URL(String(input))
    const method = init?.method ?? 'GET'
    requests.push(`${method} ${url.pathname}${url.searchParams.get('q') ? ` q=${url.searchParams.get('q')}` : ''}`)
    if (url.pathname === '/drive/v3/files' && method === 'GET') {
      const q = url.searchParams.get('q') ?? ''
      let found = [...files.values()].filter((file) => matches(file, q))
      if (url.searchParams.get('orderBy')?.startsWith('name')) found = found.sort((a, b) => (a.name < b.name ? -1 : 1))
      return new Response(JSON.stringify({ files: await Promise.all(found.map((file) => meta(file, url.searchParams.get('fields') ?? ''))) }), { status: 200 })
    }
    if (url.pathname === '/drive/v3/files' && method === 'POST') {
      const body = JSON.parse(String(init!.body)) as { name: string; mimeType: string; parents: string[]; properties?: Record<string, string> }
      return create(body.name, body.mimeType, body.parents, new Uint8Array(), body.properties, url.searchParams.get('fields') ?? '')
    }
    if (url.pathname === '/upload/drive/v3/files' && method === 'POST') {
      const { metadata, body } = parts(init!)
      return create(metadata.name!, metadata.mimeType!, metadata.parents!, body, metadata.properties, url.searchParams.get('fields') ?? '')
    }
    const upload = url.pathname.match(/^\/upload\/drive\/v3\/files\/([^/]+)$/)
    if (upload && method === 'PATCH') {
      const file = files.get(decodeURIComponent(upload[1]))
      if (!file) return new Response('{}', { status: 404 })
      const { metadata, body } = parts(init!)
      change(file, metadata, url)
      file.body = body
      return new Response(JSON.stringify(await meta(file, url.searchParams.get('fields') ?? '')), { status: 200 })
    }
    const one = url.pathname.match(/^\/drive\/v3\/files\/([^/]+)$/)
    if (one) {
      const file = files.get(decodeURIComponent(one[1]))
      if (method === 'DELETE') {
        if (!file) return new Response('{}', { status: 404 })
        files.delete(file.id)
        return new Response(null, { status: 204 })
      }
      if (file && method === 'PATCH') {
        if (locked.has(file.id)) return new Response(JSON.stringify({ error: { message: 'No.', errors: [{ reason: 'insufficientFilePermissions' }] } }), { status: 403 })
        change(file, JSON.parse(String(init!.body)) as Partial<FakeFile>, url)
        return new Response(JSON.stringify(await meta(file, url.searchParams.get('fields') ?? '')), { status: 200 })
      }
      if (!file || file.trashed) return new Response(JSON.stringify({ error: { message: 'File not found', errors: [{ reason: 'notFound' }] } }), { status: 404 })
      if (url.searchParams.get('alt') === 'media') {
        if (flagged.has(file.name) && url.searchParams.get('acknowledgeAbuse') !== 'true') {
          return new Response(
            JSON.stringify({ error: { message: 'This file has been identified as malware or spam and cannot be downloaded.', errors: [{ reason: 'cannotDownloadAbusiveFile' }] } }),
            { status: 403 }
          )
        }
        const range = (init?.headers as Record<string, string> | undefined)?.Range
        const m = range?.match(/^bytes=(\d+)-(\d+)$/)
        if (m && honourRanges) {
          const part = file.body.slice(Number(m[1]), Number(m[2]) + 1)
          return new Response(part as unknown as ConstructorParameters<typeof Response>[0], { status: 206 })
        }
        return new Response(file.body as unknown as ConstructorParameters<typeof Response>[0], { status: 200 })
      }
      return new Response(JSON.stringify(await meta(file, url.searchParams.get('fields') ?? '')), { status: 200 })
    }
    if (url.host === 'oauth2.googleapis.com' && url.pathname === '/token') {
      const body = new URLSearchParams(String(init!.body))
      const record: Record<string, string> = {}
      body.forEach((value, key) => {
        record[key] = value
      })
      tokenRequests.push(record)
      if (body.get('grant_type') === 'refresh_token' && revoked.has(body.get('refresh_token') ?? '')) {
        return new Response(JSON.stringify({ error: 'invalid_grant' }), { status: 400 })
      }
      return new Response(
        JSON.stringify({
          access_token: `access-${++counter}`,
          expires_in: 3600,
          scope: 'https://www.googleapis.com/auth/drive',
          ...(body.get('grant_type') === 'authorization_code' ? { refresh_token: `refresh-${body.get('code')}` } : {})
        }),
        { status: 200 }
      )
    }
    if (url.host === 'oauth2.googleapis.com' && url.pathname === '/revoke') {
      revoked.add(url.searchParams.get('token') ?? '')
      return new Response('{}', { status: 200 })
    }
    if (url.pathname === '/drive/v3/about') {
      return new Response(JSON.stringify({ user: { emailAddress: 'kiran@example.com', displayName: 'Kiran' } }), { status: 200 })
    }
    throw new Error(`fake drive: unhandled ${method} ${url}`)
  }

  return {
    root,
    files,
    requests,
    tokenRequests,
    revoked,
    flagged,
    locked,
    fetchImplementation,
    hold() {
      let release!: () => void
      const promise = new Promise<void>((resolve) => (release = resolve))
      holding = { release, promise }
      return () => {
        holding = null
        release()
      }
    },
    /** `folder/file.md` -> text, for what a person sees in the picked folder. */
    tree(): Record<string, string> {
      const out: Record<string, string> = {}
      const walk = (parent: string, prefix: string): void => {
        for (const file of files.values()) {
          if (file.trashed || file.parents[0] !== parent) continue
          if (file.mimeType === GOOGLE_DRIVE_FOLDER_MIME) walk(file.id, `${prefix}${file.name}/`)
          else out[`${prefix}${file.name}`] = new TextDecoder().decode(file.body)
        }
      }
      walk(root, '')
      return out
    },
    named(name: string) {
      return [...files.values()].filter((file) => file.name === name)
    }
  }
}

