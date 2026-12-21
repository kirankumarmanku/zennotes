import { createHash } from 'node:crypto'
import { describe, expect, it } from 'vitest'
import type { CloudSyncContent, CloudSyncMutation } from '@zennotes/bridge-contract/cloud-sync'
import { createGoogleDriveObjectStore, GoogleDriveClient, listGoogleDriveFolders, listGoogleDriveSyncVaults } from './google-drive-object-store'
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

  it('packs blobs sent together into one Drive file, and a reader gets each back', async () => {
    const drive = createFakeDrive()
    const store = storeOn(drive)
    // A loose blob, as builds before packs wrote them.
    await store.put('zotly/vaults/v/blobs/seed', bytes('seed'))
    const fresh = storeOn(drive)
    drive.requests.length = 0
    await Promise.all(
      Array.from({ length: 20 }, (_, i) => fresh.put(`zotly/vaults/v/blobs/b${i}`, bytes(`blob ${i}`), { ifNoneMatch: '*' }))
    )
    expect(drive.requests.filter((request) => request.startsWith('POST /upload/'))).toHaveLength(1)
    expect(drive.named('b0')).toHaveLength(0)
    await expect(fresh.put('zotly/vaults/v/blobs/seed', bytes('seed'), { ifNoneMatch: '*' })).rejects.toBeInstanceOf(
      S3PreconditionFailedError
    )
    await expect(fresh.put('zotly/vaults/v/blobs/b3', bytes('blob 3'), { ifNoneMatch: '*' })).rejects.toBeInstanceOf(
      S3PreconditionFailedError
    )

    const reader = storeOn(drive)
    drive.requests.length = 0
    const read = await Promise.all(Array.from({ length: 20 }, (_, i) => reader.get(`zotly/vaults/v/blobs/b${i}`)))
    expect(read.map((found) => new TextDecoder().decode(found!.body))).toEqual(Array.from({ length: 20 }, (_, i) => `blob ${i}`))
    expect(new TextDecoder().decode((await reader.get('zotly/vaults/v/blobs/seed'))!.body)).toBe('seed')
    expect(await reader.get('zotly/vaults/v/blobs/missing')).toBeNull()
    // Listings and one read of the pack, not one request per blob.
    expect(drive.requests.filter((request) => request.startsWith('GET /drive/v3/files/')).length).toBeLessThan(4)
  })

  it('still reads Zotly’s own files when Drive’s scan flags them', async () => {
    const drive = createFakeDrive()
    const writer = storeOn(drive)
    await Promise.all([
      writer.put('zotly/vaults/v/blobs/aa', bytes('first note')),
      writer.put('zotly/vaults/v/blobs/bb', bytes('second note'))
    ])
    await writer.put('zotly/vaults/v/log/000000000001.json', bytes('{"seq":1}'))
    for (const file of drive.files.values()) if (file.mimeType !== 'application/vnd.google-apps.folder') drive.flagged.add(file.name)
    expect(drive.flagged.size).toBeGreaterThan(1)
    const reader = storeOn(drive)
    expect(read((await reader.get('zotly/vaults/v/blobs/aa'))?.body)).toBe('first note')
    expect(read((await reader.get('zotly/vaults/v/blobs/bb'))?.body)).toBe('second note')
    expect(read((await reader.get('zotly/vaults/v/log/000000000001.json'))?.body)).toBe('{"seq":1}')
  })

  it('reads a blob from a large pack by range', async () => {
    const drive = createFakeDrive()
    const writer = storeOn(drive)
    const big = new Uint8Array(900 * 1024).fill(7)
    await Promise.all(
      Array.from({ length: 10 }, (_, i) => writer.put(`zotly/blobs/big${i}`, big.map((value) => value + i), { ifNoneMatch: '*' }))
    )
    const packs = [...drive.files.values()].filter((file) => file.name.endsWith('.zpack'))
    expect(packs).toHaveLength(1)
    expect(packs[0].body.byteLength).toBeGreaterThan(8 * 1024 * 1024)
    const reader = storeOn(drive)
    const found = await reader.get('zotly/blobs/big9')
    expect(found!.body.byteLength).toBe(900 * 1024)
    expect(found!.body[0]).toBe(16)
    expect((await reader.get('zotly/blobs/big2'))!.body[5]).toBe(9)

    // A server that ignores ranges sends the whole pack; the bytes still come out right.
    const plain = createFakeDrive({ ranges: false })
    const writer2 = createGoogleDriveObjectStore({ rootFolderId: plain.root, token: async () => 't', fetchImplementation: plain.fetchImplementation, sleep: async () => undefined })
    await Promise.all(Array.from({ length: 10 }, (_, i) => writer2.put(`zotly/blobs/big${i}`, big.map((value) => value + i), { ifNoneMatch: '*' })))
    const reader2 = createGoogleDriveObjectStore({ rootFolderId: plain.root, token: async () => 't', fetchImplementation: plain.fetchImplementation, sleep: async () => undefined })
    expect((await reader2.get('zotly/blobs/big4'))!.body[0]).toBe(11)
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
    expect(new TextDecoder().decode((await storeOn(drive).get('zotly/blobs/b9'))!.body)).toBe('9')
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

  it('finds the sync vaults other devices made in a folder', async () => {
    const drive = createFakeDrive()
    const client = new GoogleDriveClient(async () => 'token', { fetchImplementation: drive.fetchImplementation })
    expect(await listGoogleDriveSyncVaults(client, drive.root)).toEqual([])
    await ensureS3SyncVault(storeOn(drive), { prefix: 'zotly/', vaultId: 'personal-zen', name: 'Personal-Zen' })
    await ensureS3SyncVault(storeOn(drive), { prefix: 'zotly/', vaultId: 'personal-2', name: 'personal 2' })
    await storeOn(drive).put('zotly/vaults/stray/notes.txt', bytes('not a vault'))
    const vaults = await listGoogleDriveSyncVaults(client, drive.root)
    expect(vaults.map((vault) => [vault.id, vault.name]).sort()).toEqual([
      ['personal-2', 'personal 2'],
      ['personal-zen', 'Personal-Zen']
    ])
    expect(vaults.every((vault) => typeof vault.createdAt === 'string')).toBe(true)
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
