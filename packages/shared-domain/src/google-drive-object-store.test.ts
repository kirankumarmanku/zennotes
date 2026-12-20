import { createHash } from 'node:crypto'
import { describe, expect, it } from 'vitest'
import type { CloudSyncContent, CloudSyncMutation } from '@zennotes/bridge-contract/cloud-sync'
import { createGoogleDriveObjectStore, GoogleDriveClient, listGoogleDriveFolders } from './google-drive-object-store'
import { createFakeDrive } from './google-drive-fake'
import { S3PreconditionFailedError } from './s3-object-store'
import { createS3SyncRemote, ensureS3SyncVault } from './s3-sync-remote'

function storeOn(drive: ReturnType<typeof createFakeDrive>) {
  return createGoogleDriveObjectStore({
    rootFolderId: drive.root,
    token: async () => 'token',
    fetchImplementation: drive.fetchImplementation,
    sleep: async () => undefined
  })
}

const bytes = (value: string) => new TextEncoder().encode(value)
const read = (value: Uint8Array | undefined) => new TextDecoder().decode(value)

describe('Google Drive object store', () => {
  it('keeps keys as folders and files under the picked folder', async () => {
    const drive = createFakeDrive()
    const store = storeOn(drive)
    await store.put('zotly/vaults/v/log/000000000001.json', bytes('one'))
    await store.put('zotly/vaults/v/log/000000000002.json', bytes('two'))
    await store.put('zotly/vaults/v/blobs/abc', bytes('blob'))
    expect(read((await store.get('zotly/vaults/v/log/000000000002.json'))?.body)).toBe('two')
    expect(await store.get('zotly/vaults/v/log/000000000003.json')).toBeNull()
    expect(await store.get('elsewhere/missing.json')).toBeNull()
    expect(await store.list('zotly/vaults/v/log/')).toEqual([
      'zotly/vaults/v/log/000000000001.json',
      'zotly/vaults/v/log/000000000002.json'
    ])
    expect(await store.list('zotly/vaults/')).toEqual([
      'zotly/vaults/v/blobs/abc',
      'zotly/vaults/v/log/000000000001.json',
      'zotly/vaults/v/log/000000000002.json'
    ])
    // One "zotly" folder in the picked one, one "vaults" in it.
    expect(drive.named('zotly')).toHaveLength(1)
    expect(drive.named('zotly')[0].parents).toEqual([drive.root])
  })

  it('lists after a key with a short query, and still sees what another device wrote', async () => {
    const drive = createFakeDrive()
    const a = storeOn(drive)
    const b = storeOn(drive)
    await a.put('zotly/log/000000000001.json', bytes('1'), { ifNoneMatch: '*' })
    expect(await b.list('zotly/log/')).toEqual(['zotly/log/000000000001.json'])
    await a.put('zotly/log/000000000002.json', bytes('2'), { ifNoneMatch: '*' })
    drive.requests.length = 0
    expect(await b.list('zotly/log/', { startAfter: 'zotly/log/000000000001.json' })).toEqual(['zotly/log/000000000002.json'])
    expect(drive.requests.some((request) => request.includes('createdTime >'))).toBe(true)
    expect(read((await b.get('zotly/log/000000000002.json'))?.body)).toBe('2')
  })

  it('refuses a conditional create when the name is taken', async () => {
    const drive = createFakeDrive()
    const store = storeOn(drive)
    await store.put('zotly/vault.json', bytes('first'), { ifNoneMatch: '*' })
    await expect(store.put('zotly/vault.json', bytes('second'), { ifNoneMatch: '*' })).rejects.toBeInstanceOf(
      S3PreconditionFailedError
    )
    expect(read((await store.get('zotly/vault.json'))?.body)).toBe('first')
  })

  it('lets exactly one of two devices win a claim made at the same moment', async () => {
    const drive = createFakeDrive()
    const a = storeOn(drive)
    const b = storeOn(drive)
    await a.put('zotly/log/000000000000.json', bytes('seed'))
    await b.list('zotly/log/')
    const release = drive.hold()
    const racing = Promise.allSettled([
      a.put('zotly/log/000000000001.json', bytes('from a'), { ifNoneMatch: '*' }),
      b.put('zotly/log/000000000001.json', bytes('from b'), { ifNoneMatch: '*' })
    ])
    await new Promise((resolve) => setTimeout(resolve, 10))
    release()
    const results = await racing
    expect(results.filter((result) => result.status === 'fulfilled')).toHaveLength(1)
    const lost = results.find((result) => result.status === 'rejected') as PromiseRejectedResult
    expect(lost.reason).toBeInstanceOf(S3PreconditionFailedError)
    expect(drive.named('000000000001.json')).toHaveLength(1)
    const winner = read(drive.named('000000000001.json')[0].body)
    expect(read((await a.get('zotly/log/000000000001.json'))?.body)).toBe(winner)
    expect(read((await b.get('zotly/log/000000000001.json'))?.body)).toBe(winner)
  })

  it('sends a new blob with one request after one listing, and reads blobs from that listing', async () => {
    const drive = createFakeDrive()
    const store = storeOn(drive)
    await store.put('zotly/vaults/v/blobs/seed', bytes('seed'))
    const fresh = storeOn(drive)
    drive.requests.length = 0
    await Promise.all(
      Array.from({ length: 20 }, (_, i) => fresh.put(`zotly/vaults/v/blobs/b${i}`, bytes(`blob ${i}`), { ifNoneMatch: '*' }))
    )
    const creates = drive.requests.filter((request) => request.startsWith('POST /upload/'))
    const lists = drive.requests.filter((request) => request.startsWith('GET /drive/v3/files q=') && request.includes("in parents and trashed = false") && !request.includes('name ='))
    expect(creates).toHaveLength(20)
    expect(lists).toHaveLength(1)
    await expect(fresh.put('zotly/vaults/v/blobs/seed', bytes('seed'), { ifNoneMatch: '*' })).rejects.toBeInstanceOf(
      S3PreconditionFailedError
    )
    const reader = storeOn(drive)
    await reader.get('zotly/vaults/v/blobs/b0')
    drive.requests.length = 0
    const read = await Promise.all(Array.from({ length: 20 }, (_, i) => reader.get(`zotly/vaults/v/blobs/b${i}`)))
    expect(read.map((found) => read && new TextDecoder().decode(found!.body))).toEqual(Array.from({ length: 20 }, (_, i) => `blob ${i}`))
    expect(drive.requests.every((request) => request.startsWith('GET /drive/v3/files/'))).toBe(true)
  })

  it('backs off when Drive says to slow down, and finishes the writes', async () => {
    const drive = createFakeDrive()
    let throttled = 0
    const waits: number[] = []
    const fetchImplementation: typeof fetch = async (input, init) => {
      if ((init?.method ?? 'GET') === 'POST' && throttled < 5) {
        throttled += 1
        return new Response(JSON.stringify({ error: { message: 'Rate limit', errors: [{ reason: 'userRateLimitExceeded' }] } }), { status: 403 })
      }
      return drive.fetchImplementation(input, init)
    }
    const store = createGoogleDriveObjectStore({
      rootFolderId: drive.root,
      token: async () => 'token',
      fetchImplementation,
      sleep: async (ms) => {
        waits.push(ms)
      }
    })
    await Promise.all(Array.from({ length: 10 }, (_, i) => store.put(`zotly/blobs/b${i}`, bytes(`${i}`), { ifNoneMatch: '*' })))
    expect(drive.named('b9')).toHaveLength(1)
    expect(waits.length).toBeGreaterThanOrEqual(5)
    expect(waits.every((ms) => ms > 0)).toBe(true)
  })

  it('lists folders for the picker', async () => {
    const drive = createFakeDrive()
    const store = storeOn(drive)
    await store.put('Notes/x', bytes('x'))
    await store.put('Archive/y', bytes('y'))
    const client = new GoogleDriveClient(async () => 'token', { fetchImplementation: drive.fetchImplementation })
    expect((await listGoogleDriveFolders(client, drive.root)).map((folder) => folder.name)).toEqual(['Archive', 'Notes'])
  })

  it('refreshes the token once on a 401 and retries a 503', async () => {
    const drive = createFakeDrive()
    let calls = 0
    const tokens: string[] = []
    const flaky: typeof fetch = async (input, init) => {
      calls += 1
      if (calls === 1) return new Response('{}', { status: 401 })
      if (calls === 2) return new Response('{}', { status: 503 })
      return drive.fetchImplementation(input, init)
    }
    const store = createGoogleDriveObjectStore({
      rootFolderId: drive.root,
      token: async (request) => {
        tokens.push(request?.forceRefresh ? 'refreshed' : 'cached')
        return 't'
      },
      fetchImplementation: flaky,
      sleep: async () => undefined
    })
    expect(await store.get('none.json')).toBeNull()
    expect(tokens.slice(0, 2)).toEqual(['cached', 'refreshed'])
  })
})

function text(data: string): CloudSyncContent {
  return {
    encoding: 'utf8',
    data,
    sha256: createHash('sha256').update(data, 'utf8').digest('hex'),
    byte_length: Buffer.byteLength(data),
    media_type: 'text/markdown'
  }
}

let op = 0
function upsert(itemId: string, path: string, body: string, base: number | null): CloudSyncMutation {
  return { type: 'upsert', operation_id: `op-${++op}`, item_id: itemId, base_revision: base, path, kind: 'text', content: text(body) }
}

describe('S3 sync remote over a Google Drive folder', () => {
  it('carries notes between two devices and keeps both batches when they append at once', async () => {
    const drive = createFakeDrive()
    await ensureS3SyncVault(storeOn(drive), { prefix: 'zotly/', vaultId: 'notes', name: 'Notes' })
    const a = createS3SyncRemote({ store: storeOn(drive), prefix: 'zotly/' })
    const b = createS3SyncRemote({ store: storeOn(drive), prefix: 'zotly/' })
    await a.mutate('notes', { mutations: [upsert('n1', 'first.md', 'hello', null)] })
    const seen = await b.changes('notes', 0)
    expect(seen.data.map((change) => change.path)).toEqual(['first.md'])
    const [ra, rb] = await Promise.all([
      a.mutate('notes', { mutations: [upsert('na', 'from-a.md', 'a', null)] }),
      b.mutate('notes', { mutations: [upsert('nb', 'from-b.md', 'b', null)] })
    ])
    expect([ra.acknowledged[0].sequence, rb.acknowledged[0].sequence].sort()).toEqual([2, 3])
    const third = createS3SyncRemote({ store: storeOn(drive), prefix: 'zotly/' })
    expect((await third.manifest('notes', {})).data.map((item) => item.path).sort()).toEqual([
      'first.md',
      'from-a.md',
      'from-b.md'
    ])
    const change = (await third.changes('notes', 0)).data.find((entry) => entry.path === 'first.md')
    expect(change?.content?.data).toBe('hello')
  })

  it('turns a same-moment edit on two devices into a conflict, not a lost edit', async () => {
    const drive = createFakeDrive()
    const seed = createS3SyncRemote({ store: storeOn(drive), prefix: 'zotly/' })
    await seed.mutate('notes', { mutations: [upsert('n1', 'a.md', 'base', null)] })
    const a = createS3SyncRemote({ store: storeOn(drive), prefix: 'zotly/' })
    const b = createS3SyncRemote({ store: storeOn(drive), prefix: 'zotly/' })
    await a.manifest('notes', {})
    await b.manifest('notes', {})
    const [ra, rb] = await Promise.all([
      a.mutate('notes', { mutations: [upsert('n1', 'a.md', 'edit from a', 1)] }),
      b.mutate('notes', { mutations: [upsert('n1', 'a.md', 'edit from b', 1)] })
    ])
    const outcomes = [ra, rb].map((r) => (r.acknowledged.length ? 'ack' : r.conflicts[0].code)).sort()
    expect(outcomes).toEqual(['REVISION_CONFLICT', 'ack'])
  })
})
