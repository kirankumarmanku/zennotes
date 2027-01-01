import { createHash } from 'node:crypto'
import { describe, expect, it } from 'vitest'
import type {
  CloudSyncChange,
  CloudSyncContent,
  CloudSyncMutation
} from '@zennotes/bridge-contract/cloud-sync'
import {
  CloudSyncCoordinator,
  type CloudSyncRepository,
  type CloudSyncStateStore
} from './cloud-sync-coordinator'
import { cloudSyncStagedHandle, registerCloudSyncStagedFile } from './cloud-sync-content'
import type { CloudSyncIdSource, CloudSyncLocalItem, CloudSyncState, CloudSyncTrackedItem } from './cloud-sync-engine'
import {
  createMemoryS3ObjectStore,
  createS3HttpObjectStore,
  S3PreconditionFailedError,
  signSigV4,
  type S3ObjectStore
} from './s3-object-store'
import { createS3SyncRemote, ensureS3SyncVault, listS3SyncVaults, type S3SyncUploadSource } from './s3-sync-remote'

const VAULT = 'vault-1'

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

describe('SigV4 signing', () => {
  it('matches the GET object example in the Amazon S3 documentation', async () => {
    const authorization = await signSigV4(
      {
        method: 'GET',
        path: '/test.txt',
        headers: {
          host: 'examplebucket.s3.amazonaws.com',
          range: 'bytes=0-9',
          'x-amz-content-sha256': 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855',
          'x-amz-date': '20130524T000000Z'
        },
        payloadSha256: 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855'
      },
      { accessKeyId: 'AKIAIOSFODNN7EXAMPLE', secretAccessKey: 'wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY' },
      'us-east-1',
      's3',
      '20130524T000000Z'
    )
    expect(authorization).toBe(
      'AWS4-HMAC-SHA256 Credential=AKIAIOSFODNN7EXAMPLE/20130524/us-east-1/s3/aws4_request, ' +
        'SignedHeaders=host;range;x-amz-content-sha256;x-amz-date, ' +
        'Signature=f0e8bdb87c964420e857bd35b5d6ed310bd44f0170aba48dd91039c6036bdb41'
    )
  })

  it('signs a link the way the Amazon S3 documentation\'s presigned URL example does', async () => {
    const store = createS3HttpObjectStore({
      bucket: 'examplebucket',
      region: 'us-east-1',
      endpoint: 'https://s3.amazonaws.com',
      forcePathStyle: false,
      credentials: { accessKeyId: 'AKIAIOSFODNN7EXAMPLE', secretAccessKey: 'wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY' },
      now: () => new Date('2013-05-24T00:00:00Z')
    })
    const signed = await store.presign!('GET', 'test.txt', { expiresSeconds: 86400 })
    expect(signed.url).toBe(
      'https://examplebucket.s3.amazonaws.com/test.txt?X-Amz-Algorithm=AWS4-HMAC-SHA256' +
        '&X-Amz-Credential=AKIAIOSFODNN7EXAMPLE%2F20130524%2Fus-east-1%2Fs3%2Faws4_request' +
        '&X-Amz-Date=20130524T000000Z&X-Amz-Expires=86400&X-Amz-SignedHeaders=host' +
        '&X-Amz-Signature=aeeed9bbccd4d02ee5c0109b86d86835f995330da4c265957d157751f604d404'
    )
    expect(signed.headers).toEqual({})
    expect(signed.expiresAt.toISOString()).toBe('2013-05-25T00:00:00.000Z')
  })

  it('carries a session token in a signed link and never lets one live past seven days', async () => {
    const store = createS3HttpObjectStore({
      bucket: 'notes',
      region: 'eu-west-1',
      credentials: { accessKeyId: 'AKID', secretAccessKey: 'secret', sessionToken: 'tok/en' },
      now: () => new Date('2026-12-08T00:00:00Z')
    })
    const signed = await store.presign!('PUT', 'vaults/a b/blobs/ff', { expiresSeconds: 30 * 24 * 3600 })
    const url = new URL(signed.url)
    expect(url.origin + url.pathname).toBe('https://notes.s3.eu-west-1.amazonaws.com/vaults/a%20b/blobs/ff')
    expect(url.searchParams.get('X-Amz-Security-Token')).toBe('tok/en')
    expect(url.searchParams.get('X-Amz-Expires')).toBe('604800')
  })

  it('sends conditional puts and reads a 412 as a lost race', async () => {
    const seen: Array<{ url: string; headers: Record<string, string> }> = []
    const store = createS3HttpObjectStore({
      bucket: 'notes',
      region: 'us-east-1',
      credentials: { accessKeyId: 'AKID', secretAccessKey: 'secret', sessionToken: 'token' },
      now: () => new Date('2026-11-25T00:00:00Z'),
      fetchImplementation: (async (url: string, init: RequestInit) => {
        seen.push({ url, headers: init.headers as Record<string, string> })
        return new Response('<Error><Code>PreconditionFailed</Code></Error>', { status: 412 })
      }) as unknown as typeof fetch
    })
    await expect(store.put('vaults/a b/log/1.json', new Uint8Array([1]), { ifNoneMatch: '*' })).rejects.toThrow(
      'written by someone else first'
    )
    expect(seen[0].url).toBe('https://notes.s3.us-east-1.amazonaws.com/vaults/a%20b/log/1.json')
    expect(seen[0].headers['if-none-match']).toBe('*')
    expect(seen[0].headers['x-amz-security-token']).toBe('token')
    expect(seen[0].headers.authorization).toMatch(/SignedHeaders=host;if-none-match;x-amz-content-sha256;x-amz-date;x-amz-security-token/)
  })

  it('pages ListObjectsV2 and unescapes keys', async () => {
    const pages = [
      '<ListBucketResult><IsTruncated>true</IsTruncated><NextContinuationToken>t2</NextContinuationToken><Contents><Key>p/a&amp;b</Key></Contents></ListBucketResult>',
      '<ListBucketResult><IsTruncated>false</IsTruncated><Contents><Key>p/c</Key></Contents></ListBucketResult>'
    ]
    const urls: string[] = []
    const store = createS3HttpObjectStore({
      bucket: 'notes',
      region: 'us-west-2',
      endpoint: 'http://127.0.0.1:9000',
      credentials: { accessKeyId: 'AKID', secretAccessKey: 'secret' },
      fetchImplementation: (async (url: string) => {
        urls.push(url)
        return new Response(pages.shift(), { status: 200 })
      }) as unknown as typeof fetch
    })
    expect(await store.list('p/', { startAfter: 'p/0' })).toEqual(['p/a&b', 'p/c'])
    expect(urls[0]).toBe('http://127.0.0.1:9000/notes?list-type=2&prefix=p%2F&start-after=p%2F0')
    expect(urls[1]).toBe('http://127.0.0.1:9000/notes?list-type=2&prefix=p%2F&continuation-token=t2')
  })
})

describe('S3 sync remote', () => {
  it('creates, edits, moves and deletes a note, and serves the changes in order', async () => {
    const remote = createS3SyncRemote({ store: createMemoryS3ObjectStore() })
    const created = await remote.mutate(VAULT, { mutations: [upsert('n1', 'Inbox/a.md', 'one', null)] })
    expect(created.acknowledged).toMatchObject([{ item_id: 'n1', revision: 1, sequence: 1 }])
    const edited = await remote.mutate(VAULT, { mutations: [upsert('n1', 'Inbox/a.md', 'two', 1)] })
    expect(edited.acknowledged[0].revision).toBe(2)
    await remote.mutate(VAULT, {
      mutations: [{ type: 'move', operation_id: `op-${++op}`, item_id: 'n1', base_revision: 2, path: 'Done/a.md' }]
    })
    const deleted = await remote.mutate(VAULT, {
      mutations: [{ type: 'delete', operation_id: `op-${++op}`, item_id: 'n1', base_revision: 3 }]
    })
    expect(deleted.cursor).toBe(4)

    const changes = await remote.changes(VAULT, 0)
    expect(changes.data.map((c) => [c.type, c.path, c.previous_path, c.revision])).toEqual([
      ['upsert', 'Inbox/a.md', null, 1],
      ['upsert', 'Inbox/a.md', null, 2],
      ['move', 'Done/a.md', 'Inbox/a.md', 3],
      ['delete', 'Done/a.md', null, 4]
    ])
    expect(changes.data[1].content?.data).toBe('two')
    expect(changes.has_more).toBe(false)
    expect((await remote.manifest(VAULT, {})).data).toEqual([])
  })

  it('answers the same conflicts the self-hosted server does', async () => {
    const remote = createS3SyncRemote({ store: createMemoryS3ObjectStore() })
    await remote.mutate(VAULT, { mutations: [upsert('n1', 'a.md', 'one', null), upsert('n2', 'b.md', 'b', null)] })
    const result = await remote.mutate(VAULT, {
      mutations: [
        upsert('n1', 'a.md', 'stale', 0),
        upsert('n3', 'A.md', 'same name, other case', null),
        upsert('n1', 'a.md', 'new', null),
        upsert('gone', 'x.md', 'x', 4)
      ]
    })
    expect(result.acknowledged).toEqual([])
    expect(result.conflicts.map((c) => [c.item_id, c.code, c.current_revision, c.current_path])).toEqual([
      ['n1', 'REVISION_CONFLICT', 1, 'a.md'],
      ['n3', 'PATH_CONFLICT', null, null],
      ['n1', 'REVISION_CONFLICT', 1, 'a.md'],
      ['gone', 'ITEM_DELETED', null, null]
    ])
    await remote.mutate(VAULT, {
      mutations: [{ type: 'delete', operation_id: `op-${++op}`, item_id: 'n2', base_revision: 1 }]
    })
    const recreate = await remote.mutate(VAULT, { mutations: [upsert('n2', 'b.md', 'again', null)] })
    expect(recreate.conflicts).toMatchObject([{ code: 'ITEM_DELETED', current_revision: 2 }])
  })

  it('answers a retried operation with its first acknowledgement', async () => {
    const store = createMemoryS3ObjectStore()
    const mutation = upsert('n1', 'a.md', 'one', null)
    const first = await createS3SyncRemote({ store }).mutate(VAULT, { mutations: [mutation] })
    // Another process (the same device after a restart) sends it again.
    const again = await createS3SyncRemote({ store }).mutate(VAULT, { mutations: [mutation] })
    expect(again.acknowledged).toEqual(first.acknowledged)
    expect(again.cursor).toBe(1)
  })

  it('lets two devices append at once without losing either batch', async () => {
    const store = createMemoryS3ObjectStore()
    const a = createS3SyncRemote({ store })
    const b = createS3SyncRemote({ store })
    await a.manifest(VAULT, {})
    await b.manifest(VAULT, {})
    const [ra, rb] = await Promise.all([
      a.mutate(VAULT, { mutations: [upsert('na', 'from-a.md', 'a', null)] }),
      b.mutate(VAULT, { mutations: [upsert('nb', 'from-b.md', 'b', null)] })
    ])
    expect([ra.acknowledged[0].sequence, rb.acknowledged[0].sequence].sort()).toEqual([1, 2])
    expect((await a.manifest(VAULT, {})).data.map((item) => item.path)).toEqual(['from-a.md', 'from-b.md'])
  })

  it('re-checks a batch that lost the race, so a concurrent edit becomes a conflict', async () => {
    const store = createMemoryS3ObjectStore()
    const seed = createS3SyncRemote({ store })
    await seed.mutate(VAULT, { mutations: [upsert('n1', 'a.md', 'base', null)] })
    const a = createS3SyncRemote({ store })
    const b = createS3SyncRemote({ store })
    await a.manifest(VAULT, {})
    await b.manifest(VAULT, {})
    const [ra, rb] = await Promise.all([
      a.mutate(VAULT, { mutations: [upsert('n1', 'a.md', 'edit from a', 1)] }),
      b.mutate(VAULT, { mutations: [upsert('n1', 'a.md', 'edit from b', 1)] })
    ])
    const outcomes = [ra, rb].map((r) => (r.acknowledged.length ? 'ack' : r.conflicts[0].code)).sort()
    expect(outcomes).toEqual(['REVISION_CONFLICT', 'ack'])
  })

  it('gives up with a retryable error when it keeps losing the race', async () => {
    const inner = createMemoryS3ObjectStore()
    const store: S3ObjectStore = {
      ...inner,
      async put(key, body, options) {
        if (key.includes('/log/')) throw new S3PreconditionFailedError(key)
        return inner.put(key, body, options)
      }
    }
    const remote = createS3SyncRemote({ store, mutateAttempts: 3 })
    await expect(remote.mutate(VAULT, { mutations: [upsert('n1', 'a.md', 'x', null)] })).rejects.toThrow(
      'Sync will try again'
    )
  })

  it('starts a new device from a snapshot and still serves older revisions', async () => {
    const store = createMemoryS3ObjectStore()
    const writer = createS3SyncRemote({ store, snapshotEvery: 2 })
    await writer.mutate(VAULT, { mutations: [upsert('n1', 'a.md', 'v1', null)] })
    await writer.mutate(VAULT, { mutations: [upsert('n1', 'a.md', 'v2', 1)] })
    await writer.mutate(VAULT, { mutations: [upsert('n1', 'a.md', 'v3', 2)] })
    expect([...store.objects.keys()].filter((k) => k.includes('/snapshots/'))).toHaveLength(1)

    const reader = createS3SyncRemote({ store })
    const manifest = await reader.manifest(VAULT, { includeContent: true })
    expect(manifest.cursor).toBe(3)
    expect(manifest.data[0].content?.data).toBe('v3')
    expect((await reader.changes(VAULT, 0)).data.map((c) => c.content?.data)).toEqual(['v1', 'v2', 'v3'])
    expect((await reader.revision!(VAULT, 'n1', 1)).data.content?.data).toBe('v1')
    expect((await reader.revision!(VAULT, 'n1', 3)).data.content?.data).toBe('v3')
  })

  it('pages changes and the manifest', async () => {
    const remote = createS3SyncRemote({ store: createMemoryS3ObjectStore() })
    await remote.mutate(VAULT, {
      mutations: ['c', 'a', 'b'].map((name, i) => upsert(`n${i}`, `${name}.md`, name, null))
    })
    const first = await remote.changes(VAULT, 0, 2)
    expect(first.data.map((c) => c.sequence)).toEqual([1, 2])
    expect(first.has_more).toBe(true)
    const rest = await remote.changes(VAULT, first.cursor, 2)
    expect(rest.data.map((c) => c.sequence)).toEqual([3])
    expect(rest.has_more).toBe(false)
    const page1 = await remote.manifest(VAULT, { perPage: 2 })
    expect(page1.data.map((i) => i.path)).toEqual(['a.md', 'b.md'])
    expect(page1.next_page).toBe(2)
    expect((await remote.manifest(VAULT, { perPage: 2, page: 2 })).data.map((i) => i.path)).toEqual(['c.md'])
  })

  it('keeps binary files byte for byte', async () => {
    const remote = createS3SyncRemote({ store: createMemoryS3ObjectStore() })
    const bytes = Buffer.from([0, 255, 1, 254, 128])
    await remote.mutate(VAULT, {
      mutations: [
        {
          type: 'upsert',
          operation_id: `op-${++op}`,
          item_id: 'img',
          base_revision: null,
          path: 'assets/x.png',
          kind: 'binary',
          content: {
            encoding: 'base64',
            data: bytes.toString('base64'),
            sha256: createHash('sha256').update(bytes).digest('hex'),
            byte_length: bytes.length,
            media_type: 'image/png'
          }
        }
      ]
    })
    const own = (await remote.changes(VAULT, 0)).data[0]
    expect(own.content?.encoding).toBe('base64')
    expect(Buffer.from(own.content!.data, 'base64').equals(bytes)).toBe(true)
  })

  it('refuses bytes that do not match their hash', async () => {
    const remote = createS3SyncRemote({ store: createMemoryS3ObjectStore() })
    const bad = upsert('n1', 'a.md', 'one', null) as Extract<CloudSyncMutation, { type: 'upsert' }>
    bad.content = { ...bad.content, sha256: '0'.repeat(64) }
    await expect(remote.mutate(VAULT, { mutations: [bad] })).rejects.toThrow('do not match the hash')
  })

  it('makes one vault record when two devices set up the same vault', async () => {
    const store = createMemoryS3ObjectStore()
    const [a, b] = await Promise.all([
      ensureS3SyncVault(store, { prefix: 'zotly/', vaultId: VAULT, name: 'Notes' }),
      ensureS3SyncVault(store, { prefix: 'zotly/', vaultId: VAULT, name: 'Notes' })
    ])
    expect(a.created_at).toBe(b.created_at)
    expect((await listS3SyncVaults(store, 'zotly/')).map((v) => v.vault_id)).toEqual([VAULT])
  })
})

// Two devices running the real sync engine against one bucket.

function stateStore(): CloudSyncStateStore {
  let current: CloudSyncState | null = null
  return {
    async load() {
      return current ? structuredClone(current) : null
    },
    async save(state) {
      current = structuredClone(state)
    }
  }
}

function deviceIds(device: string): CloudSyncIdSource {
  let n = 0
  return { itemId: () => `${device}-item-${++n}`, operationId: () => `${device}-op-${++n}` }
}

function folder(): CloudSyncRepository & { files: Map<string, string> } {
  const files = new Map<string, string>()
  return {
    files,
    async scan(): Promise<CloudSyncLocalItem[]> {
      return [...files].map(([path, body]) => ({ path, kind: 'text', content: text(body) }))
    },
    async apply(change: CloudSyncChange, previous: CloudSyncTrackedItem | undefined) {
      const local = previous ? files.get(previous.path) : files.get(change.path)
      if (previous && local !== undefined && text(local).sha256 !== previous.sha256 && change.type !== 'move') {
        const copy = change.path.replace(/(\.[^./]+)?$/, ' (conflict)$1')
        if (change.content) files.set(copy, change.content.data)
        return { code: 'LOCAL_EDIT_CONFLICT', path: change.path, conflict_copy_path: copy }
      }
      if (change.type === 'delete') files.delete(previous?.path ?? change.path)
      else if (change.type === 'move') {
        const body = files.get(previous?.path ?? '')
        if (previous) files.delete(previous.path)
        if (body !== undefined) files.set(change.path, body)
      } else if (change.content) {
        if (previous && previous.path !== change.path) files.delete(previous.path)
        files.set(change.path, change.content.data)
      }
    }
  }
}

function device(store: S3ObjectStore, name: string) {
  const files = folder()
  const coordinator = new CloudSyncCoordinator(VAULT, createS3SyncRemote({ store, prefix: 'zotly/' }), files, stateStore(), deviceIds(name), {
    remoteName: 'S3',
    serviceName: 'your S3 bucket',
    pathFits: () => true
  })
  return { files: files.files, sync: () => coordinator.sync() }
}

describe('S3 sync remote with a content resolver', () => {
  /** Bytes made in the test: binary, a little over the desktop's 5 MiB inline limit. */
  function largeBytes(seed: number): Buffer {
    const bytes = Buffer.alloc(5 * 1024 * 1024 + 777)
    let x = seed >>> 0
    for (let i = 0; i < bytes.length; i++) {
      x = (Math.imul(x, 1103515245) + 12345) >>> 0
      bytes[i] = x >>> 16
    }
    return bytes
  }
  const sha = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex')

  /** Content as the desktop scanner sends a large file: no data, the real hash and length. */
  function pathBacked(bytes: Buffer): CloudSyncContent {
    return { encoding: 'base64', data: '', sha256: sha(bytes), byte_length: bytes.length, media_type: 'application/pdf' }
  }

  function largeUpsert(itemId: string, path: string, content: CloudSyncContent): CloudSyncMutation {
    return { type: 'upsert', operation_id: `op-${++op}`, item_id: itemId, base_revision: null, path, kind: 'binary', content }
  }

  function resolverFor(sources: Map<CloudSyncContent, Uint8Array>) {
    const calls: string[] = []
    return {
      calls,
      async resolve(content: CloudSyncContent): Promise<Uint8Array> {
        calls.push(content.sha256)
        const bytes = sources.get(content)
        if (!bytes) throw new Error('no source')
        return bytes
      }
    }
  }

  it('uploads the resolved bytes under their hash, once per hash, and a second device reads them back', async () => {
    const store = createMemoryS3ObjectStore()
    const bytes = largeBytes(3)
    const first = pathBacked(bytes)
    const copy = pathBacked(bytes)
    const resolver = resolverFor(new Map([[first, bytes], [copy, bytes]]))
    const remote = createS3SyncRemote({ store, resolveContent: resolver.resolve })

    const result = await remote.mutate(VAULT, {
      mutations: [largeUpsert('pdf', 'files/a.pdf', first), largeUpsert('pdf-copy', 'files/b.pdf', copy)]
    })
    expect(result.conflicts).toEqual([])
    expect(resolver.calls).toEqual([sha(bytes)])
    const blobs = [...store.objects.keys()].filter((key) => key.includes('/blobs/'))
    expect(blobs).toEqual([`vaults/${VAULT}/blobs/${sha(bytes)}`])
    expect(Buffer.from(store.objects.get(blobs[0])!.body).equals(bytes)).toBe(true)

    const other = createS3SyncRemote({ store })
    const [change] = (await other.changes(VAULT, 0)).data
    expect(change.content).toMatchObject({ sha256: sha(bytes), byte_length: bytes.length, encoding: 'base64' })
    expect(Buffer.from(change.content!.data, 'base64').equals(bytes)).toBe(true)
  })

  it('writes no blob or log entry when the resolved bytes do not match the hash', async () => {
    const store = createMemoryS3ObjectStore()
    const bytes = largeBytes(4)
    const content = pathBacked(bytes)
    const resolver = resolverFor(new Map([[content, largeBytes(5)]]))
    const remote = createS3SyncRemote({
      store,
      resolveContent: async (c) => (c === content ? resolver.resolve(c) : Buffer.from(c.data, 'utf8'))
    })
    await expect(
      remote.mutate(VAULT, { mutations: [upsert('n1', 'a.md', 'small note', null), largeUpsert('pdf', 'files/a.pdf', content)] })
    ).rejects.toMatchObject({ status: 422, code: 'VALIDATION_FAILED' })
    expect(store.objects.size).toBe(0)
  })

  it('fails before writing when the resolver refuses the content', async () => {
    const store = createMemoryS3ObjectStore()
    const remote = createS3SyncRemote({
      store,
      resolveContent: async () => {
        throw new Error('This file changed while ZenNotes was preparing it for S3 sync.')
      }
    })
    await expect(remote.mutate(VAULT, { mutations: [largeUpsert('pdf', 'a.pdf', pathBacked(largeBytes(6)))] })).rejects.toThrow(
      'changed while ZenNotes was preparing it'
    )
    expect(store.objects.size).toBe(0)
  })

  it('reuses the verified bytes when a conditional log write loses the race', async () => {
    const raw = createMemoryS3ObjectStore()
    const bytes = largeBytes(8)
    const content = pathBacked(bytes)
    const resolver = resolverFor(new Map([[content, bytes]]))
    const blobPuts: string[] = []
    let raced = false
    const store: S3ObjectStore = {
      get: (key) => raw.get(key),
      list: (prefix, options) => raw.list(prefix, options),
      async put(key, body, options) {
        if (key.includes('/blobs/')) blobPuts.push(key)
        if (key.includes('/log/') && !raced) {
          raced = true
          // Another device claims the same log slot first.
          await createS3SyncRemote({ store: raw }).mutate(VAULT, { mutations: [upsert('other', 'other.md', 'other', null)] })
        }
        return raw.put(key, body, options)
      }
    }
    const remote = createS3SyncRemote({ store, resolveContent: resolver.resolve })
    const result = await remote.mutate(VAULT, { mutations: [largeUpsert('pdf', 'a.pdf', content)] })

    expect(raced).toBe(true)
    expect(result.acknowledged).toMatchObject([{ item_id: 'pdf', sequence: 2 }])
    expect(resolver.calls).toEqual([sha(bytes)])
    expect(blobPuts).toEqual([`vaults/${VAULT}/blobs/${sha(bytes)}`])
    // Every put of a log entry or blob stayed conditional.
    expect([...raw.objects.keys()].filter((key) => key.includes('/log/'))).toEqual([
      `vaults/${VAULT}/log/000000000001.json`,
      `vaults/${VAULT}/log/000000000002.json`
    ])
  })

  it('still decodes small UTF-8 and base64 uploads without a resolver, and never stores empty bytes for a large file', async () => {
    const store = createMemoryS3ObjectStore()
    const remote = createS3SyncRemote({ store })
    const binary = Buffer.from([0, 255, 7, 128])
    await remote.mutate(VAULT, {
      mutations: [
        upsert('n1', 'a.md', 'hello', null),
        largeUpsert('img', 'x.png', {
          encoding: 'base64',
          data: binary.toString('base64'),
          sha256: sha(binary),
          byte_length: binary.length,
          media_type: 'image/png'
        })
      ]
    })
    expect(Buffer.from(store.objects.get(`vaults/${VAULT}/blobs/${sha(Buffer.from('hello'))}`)!.body).toString()).toBe('hello')
    expect(Buffer.from(store.objects.get(`vaults/${VAULT}/blobs/${sha(binary)}`)!.body).equals(binary)).toBe(true)

    const before = store.objects.size
    await expect(
      remote.mutate(VAULT, { mutations: [largeUpsert('pdf', 'a.pdf', pathBacked(largeBytes(9)))] })
    ).rejects.toMatchObject({ code: 'VALIDATION_FAILED' })
    expect(store.objects.size).toBe(before)
  })
})

/**
 * A phone as ZenNotes Cloud drives it: files above the inline limit are
 * fetched by signed link into a staging file (here: read from the memory
 * bucket by the link's key), and a large file the scan left on disk goes up
 * through `uploadSource`.
 */
function referenceDevice(store: ReturnType<typeof createMemoryS3ObjectStore>, name: string) {
  const files = new Map<string, string>()
  const onDisk = new Map<string, string>()
  const staged: string[] = []
  const linkedUploads: string[] = []
  const keyOf = (url: string) => decodeURIComponent(new URL(url).pathname.slice(1))
  const conflictCopy = (path: string) => path.replace(/\.md$/, ' (conflict).md')
  const repository: CloudSyncRepository = {
    async scan(): Promise<CloudSyncLocalItem[]> {
      const items: CloudSyncLocalItem[] = [...files].map(([path, body]) => ({ path, kind: 'text', content: text(body) }))
      for (const [path, body] of onDisk) {
        // As the phone's scanner hands out a file over 5 MiB: hash and length, no data.
        const { data: _data, ...rest } = text(body)
        const content: CloudSyncContent = { ...rest, data: '' }
        sources.set(content, body)
        items.push({ path, kind: 'text', content })
      }
      return items
    },
    async apply(change, previous) {
      const local = previous ? files.get(previous.path) : files.get(change.path)
      if (previous && local !== undefined && text(local).sha256 !== previous.sha256 && change.type !== 'move') {
        if (change.content) files.set(conflictCopy(change.path), change.content.data)
        return { code: 'LOCAL_EDIT_CONFLICT', path: change.path, conflict_copy_path: conflictCopy(change.path) }
      }
      if (change.type === 'delete') files.delete(previous?.path ?? change.path)
      else if (change.type === 'move') {
        const body = files.get(previous?.path ?? '')
        if (previous) files.delete(previous.path)
        if (body !== undefined) files.set(change.path, body)
      } else if (change.content) {
        if (previous && previous.path !== change.path) files.delete(previous.path)
        files.set(change.path, change.content.data)
      }
    },
    async stageCloudContent(source) {
      const instruction = await source.getInstruction()
      const found = store.objects.get(keyOf(instruction.download.url))
      if (!found) throw new Error('The signed link names no object.')
      const body = Buffer.from(found.body)
      if (createHash('sha256').update(body).digest('hex') !== source.reference.sha256) throw new Error('Bytes do not match.')
      staged.push(source.reference.item_id)
      const preview =
        source.reference.encoding === 'utf8' && body.length <= source.previewLimitBytes
          ? { ...text(body.toString('utf8')), media_type: source.reference.media_type }
          : undefined
      return registerCloudSyncStagedFile(source.reference, { body: body.toString('utf8') }, async () => {}, preview)
    },
    async applyStagedCloudContent(change, previous, file) {
      const { body } = cloudSyncStagedHandle<{ body: string }>(file)
      const local = previous ? files.get(previous.path) : files.get(change.path)
      if (previous && local !== undefined && text(local).sha256 !== previous.sha256) {
        files.set(conflictCopy(change.path), body)
        return { code: 'LOCAL_EDIT_CONFLICT', path: change.path, conflict_copy_path: conflictCopy(change.path) }
      }
      if (previous && previous.path !== change.path) files.delete(previous.path)
      files.set(change.path, body)
    },
    async resolveStagedCloudConflict(input) {
      const { body } = cloudSyncStagedHandle<{ body: string }>(input.file)
      if (input.expected_path) files.delete(input.expected_path)
      files.set(input.cloud_path, body)
    }
  }
  const sources = new WeakMap<CloudSyncContent, string>()
  const uploadSource = (content: CloudSyncContent): S3SyncUploadSource | null => {
    const body = sources.get(content)
    if (body === undefined) return null
    return {
      async put(target) {
        linkedUploads.push(keyOf(target.url))
        await store.put(keyOf(target.url), Buffer.from(body, 'utf8'))
      }
    }
  }
  const remote = createS3SyncRemote({ store, prefix: 'zotly/', contentReferences: true, uploadSource })
  const coordinator = new CloudSyncCoordinator(VAULT, remote, repository, stateStore(), deviceIds(name), {
    remoteName: 'S3',
    serviceName: 'your S3 bucket',
    pathFits: () => true
  })
  return { files, onDisk, staged, linkedUploads, remote, sync: () => coordinator.sync() }
}

/** Counts the GETs of file bytes the remote itself makes. */
function countingStore() {
  const store = createMemoryS3ObjectStore()
  const blobReads: string[] = []
  const get = store.get.bind(store)
  store.get = async (key) => {
    if (key.includes('/blobs/')) blobReads.push(key)
    return get(key)
  }
  return { store, blobReads }
}

describe('S3 sync with file references, as the phones run it', () => {
  const big = (letter: string) => `# Big\n${letter.repeat(300 * 1024)}\n`

  it('fetches large files by signed link and small ones inline, on a first sync and on catch-up', async () => {
    const { store, blobReads } = countingStore()
    const mac = device(store, 'mac')
    mac.files.set('small.md', 'hello\n')
    mac.files.set('big.md', big('a'))
    await mac.sync()

    const phone = referenceDevice(store, 'phone')
    blobReads.length = 0
    await phone.sync()
    expect(phone.files.get('small.md')).toBe('hello\n')
    expect(phone.files.get('big.md')).toBe(big('a'))
    // The large note came through a staging file; the remote read only the small one.
    expect(phone.staged).toHaveLength(1)
    expect(blobReads.every((key) => !key.endsWith(text(big('a')).sha256))).toBe(true)

    mac.files.set('big.md', big('b'))
    mac.files.set('small.md', 'hello again\n')
    await mac.sync()
    blobReads.length = 0
    await phone.sync()
    expect(phone.files.get('big.md')).toBe(big('b'))
    expect(phone.files.get('small.md')).toBe('hello again\n')
    expect(phone.staged).toHaveLength(2)
    expect(blobReads).toEqual([`zotly/vaults/${VAULT}/blobs/${text('hello again\n').sha256}`])
  })

  it('sends a large file the scan left on disk through a signed link, and the Mac gets it', async () => {
    const store = createMemoryS3ObjectStore()
    const phone = referenceDevice(store, 'phone')
    phone.onDisk.set('scan.md', big('z'))
    phone.files.set('note.md', 'typed on the phone\n')
    await phone.sync()
    expect(phone.linkedUploads).toEqual([`zotly/vaults/${VAULT}/blobs/${text(big('z')).sha256}`])

    const mac = device(store, 'mac')
    await mac.sync()
    expect(mac.files.get('scan.md')).toBe(big('z'))
    expect(mac.files.get('note.md')).toBe('typed on the phone\n')
  })

  it('keeps a conflict on a large note instead of losing either side', async () => {
    const store = createMemoryS3ObjectStore()
    const mac = device(store, 'mac')
    const phone = referenceDevice(store, 'phone')
    mac.files.set('big.md', big('a'))
    await mac.sync()
    await phone.sync()

    mac.files.set('big.md', big('m'))
    phone.files.set('big.md', big('p'))
    await mac.sync()
    const result = await phone.sync()
    const seen = [...phone.files.values()]
    expect(seen).toContain(big('p'))
    expect(result.conflicts.length + result.localConflicts.length + result.pendingConflicts.length).toBeGreaterThan(0)
  })

  it('offers references only over https, with a store that signs links, when asked', async () => {
    const credentials = { accessKeyId: 'AKID', secretAccessKey: 'secret' }
    const local = createS3HttpObjectStore({ bucket: 'b', region: 'us-east-1', endpoint: 'http://127.0.0.1:9000', credentials })
    const aws = createS3HttpObjectStore({ bucket: 'b', region: 'us-east-1', credentials })
    expect(await createS3SyncRemote({ store: local, contentReferences: true }).negotiateContentReferences!()).toBe(false)
    expect(await createS3SyncRemote({ store: aws }).negotiateContentReferences!()).toBe(false)
    expect(await createS3SyncRemote({ store: aws, contentReferences: true }).negotiateContentReferences!()).toBe(true)
    const { presign: _presign, ...unsigned } = createMemoryS3ObjectStore()
    expect(await createS3SyncRemote({ store: unsigned, contentReferences: true }).negotiateContentReferences!()).toBe(false)
  })

  it('answers a signed download link for an older revision too', async () => {
    const store = createMemoryS3ObjectStore()
    const remote = createS3SyncRemote({ store, contentReferences: true })
    await remote.negotiateContentReferences!()
    await remote.mutate(VAULT, { mutations: [upsert('n1', 'a.md', 'one', null)] })
    await remote.mutate(VAULT, { mutations: [upsert('n1', 'a.md', 'two', 1)] })
    const old = await remote.download!(VAULT, 'n1', 1)
    expect(old.data.content.sha256).toBe(text('one').sha256)
    expect(decodeURIComponent(new URL(old.data.download.url).pathname.slice(1))).toBe(
      `vaults/${VAULT}/blobs/${text('one').sha256}`
    )
    expect(Date.parse(old.data.download.expires_at)).toBeGreaterThan(Date.now())
    await expect(remote.download!(VAULT, 'n1', 9)).rejects.toMatchObject({ code: 'REVISION_NOT_RETAINED' })
  })
})

describe('S3 sync with the sync engine', () => {
  it('carries notes, edits, renames and deletes between two devices', async () => {
    const store = createMemoryS3ObjectStore()
    const laptop = device(store, 'laptop')
    const phone = device(store, 'phone')

    laptop.files.set('Meetings/standup.md', '# Standup\n')
    await laptop.sync()
    await phone.sync()
    expect(phone.files.get('Meetings/standup.md')).toBe('# Standup\n')

    phone.files.set('Meetings/standup.md', '# Standup\n\n- shipped S3 sync\n')
    await phone.sync()
    await laptop.sync()
    expect(laptop.files.get('Meetings/standup.md')).toBe('# Standup\n\n- shipped S3 sync\n')

    const body = laptop.files.get('Meetings/standup.md')!
    laptop.files.delete('Meetings/standup.md')
    laptop.files.set('Archive/standup.md', body)
    await laptop.sync()
    await phone.sync()
    expect([...phone.files.keys()]).toEqual(['Archive/standup.md'])

    phone.files.delete('Archive/standup.md')
    await phone.sync()
    await laptop.sync()
    expect([...laptop.files.keys()]).toEqual([])
  })

  it('reports a conflict instead of losing an edit when both devices change one note', async () => {
    const store = createMemoryS3ObjectStore()
    const laptop = device(store, 'laptop')
    const phone = device(store, 'phone')
    laptop.files.set('todo.md', 'base\n')
    await laptop.sync()
    await phone.sync()

    laptop.files.set('todo.md', 'base\nlaptop line\n')
    phone.files.set('todo.md', 'base\nphone line\n')
    await laptop.sync()
    const result = await phone.sync()

    const seen = [...phone.files.values()].join('\n')
    expect(seen).toContain('laptop line')
    expect(seen).toContain('phone line')
    expect(result.conflicts.length + result.localConflicts.length + result.pendingConflicts.length).toBeGreaterThan(0)
  })
})

describe('S3 sync leaving a file out', () => {
  const LAYOUT = '.obsidian/workspace.json'
  function host(store: S3ObjectStore, name: string, skips: boolean, files = folder(), states = stateStore(), ids = deviceIds(name)) {
    const make = (skipping: boolean) => new CloudSyncCoordinator(VAULT, createS3SyncRemote({ store, prefix: 'zotly/' }), files, states, ids, {
      remoteName: 'S3', serviceName: 'your S3 bucket', pathFits: () => true,
      ...(skipping ? { skipsPath: (path: string) => path === LAYOUT } : {})
    })
    return { files: files.files, states, repository: files, coordinator: make(skips), sync: () => make(skips).sync(), upgraded: () => host(store, name, true, files, states, ids) }
  }

  it('keeps each device’s own copy and never deletes one, beside a device on an older build', async () => {
    const store = createMemoryS3ObjectStore()
    const older = host(store, 'older', false)
    const newer = host(store, 'newer', true)
    older.files.set(LAYOUT, 'older layout 1')
    older.files.set('note.md', 'note\n')
    await older.sync()
    await newer.sync()
    expect(newer.files.get('note.md')).toBe('note\n')
    expect(newer.files.has(LAYOUT)).toBe(false)

    newer.files.set(LAYOUT, 'newer layout')
    newer.files.set('note.md', 'note, edited on the newer device\n')
    await newer.sync()
    older.files.set(LAYOUT, 'older layout 2')
    await older.sync()
    await newer.sync()
    await older.sync()
    expect(older.files.get(LAYOUT)).toBe('older layout 2')
    expect(older.files.get('note.md')).toBe('note, edited on the newer device\n')
    expect(newer.files.get(LAYOUT)).toBe('newer layout')

    // Gone from the newer device: still nothing leaves the older one.
    newer.files.delete(LAYOUT)
    await newer.sync()
    await older.sync()
    expect(older.files.get(LAYOUT)).toBe('older layout 2')

    // A device joining with a layout of its own keeps it, with nothing to pick.
    const joining = host(store, 'joining', true)
    joining.files.set(LAYOUT, 'joining layout')
    const first = await joining.sync()
    expect(joining.files.get(LAYOUT)).toBe('joining layout')
    expect(first.conflicts.length + first.localConflicts.length + first.pendingConflicts.length).toBe(0)
    expect(joining.files.get('note.md')).toBe('note, edited on the newer device\n')
  })

  it('drops a decision already waiting for the file, leaving the file as it is', async () => {
    const store = createMemoryS3ObjectStore()
    const mac = host(store, 'mac', false)
    const phone = host(store, 'phone', false)
    mac.files.set(LAYOUT, 'base')
    mac.files.set('plan.md', 'base\n')
    await mac.sync()
    await phone.sync()
    mac.files.set(LAYOUT, 'mac layout')
    mac.files.set('plan.md', 'mac\n')
    phone.files.set(LAYOUT, 'phone layout')
    phone.files.set('plan.md', 'phone\n')
    await mac.sync()
    await phone.sync()
    const waiting = Object.values((await phone.states.load(VAULT))!.pending_conflicts ?? {})
    expect(waiting.map((conflict) => conflict.local.path).sort()).toEqual([LAYOUT, 'plan.md'])

    const upgraded = phone.upgraded()
    await upgraded.sync()
    const left = Object.values((await upgraded.states.load(VAULT))!.pending_conflicts ?? {})
    expect(left.map((conflict) => conflict.local.path)).toEqual(['plan.md'])
    expect(upgraded.files.get(LAYOUT)).toBe('phone layout')
    await mac.sync()
    expect(mac.files.get(LAYOUT)).toBe('mac layout')
  })
})

/**
 * A bucket behind a fake `fetch`, keyed like S3 (virtual-hosted paths,
 * ListObjectsV2, If-None-Match), so the HTTP client's retries run against
 * real request shapes. `fault` may drop a request before or after the
 * bucket handles it.
 */
function bucketFetch(fault: (request: { method: string; key: string | null; attempt: number }) => 'before' | 'after' | 503 | null) {
  const objects = new Map<string, Uint8Array>()
  const attempts = new Map<string, number>()
  let inFlight = 0
  let maxInFlight = 0
  const fetchImplementation = (async (url: string, init: RequestInit) => {
    inFlight++
    maxInFlight = Math.max(maxInFlight, inFlight)
    try {
      await new Promise((resolve) => setTimeout(resolve, 1))
      const parsed = new URL(url)
      const method = (init.method ?? 'GET').toUpperCase()
      const key = parsed.pathname.length > 1 ? decodeURIComponent(parsed.pathname.slice(1)) : null
      const id = `${method} ${key ?? parsed.search}`
      const attempt = attempts.get(id) ?? 0
      attempts.set(id, attempt + 1)
      const failure = fault({ method, key, attempt })
      if (failure === 'before') throw new Error('The request timed out.')
      if (failure === 503) return new Response('<Error><Code>SlowDown</Code></Error>', { status: 503 })
      let response: Response
      if (method === 'PUT' && key) {
        const headers = init.headers as Record<string, string>
        if (headers['if-none-match'] === '*' && objects.has(key)) {
          response = new Response('<Error><Code>PreconditionFailed</Code></Error>', { status: 412 })
        } else {
          objects.set(key, new Uint8Array(init.body as ArrayBuffer))
          response = new Response(null, { status: 200, headers: { etag: '"1"' } })
        }
      } else if (key) {
        const found = objects.get(key)
        response = found ? new Response(found.slice(), { status: 200 }) : new Response('', { status: 404 })
      } else {
        const prefix = parsed.searchParams.get('prefix') ?? ''
        const startAfter = parsed.searchParams.get('start-after') ?? ''
        const keys = [...objects.keys()].filter((k) => k.startsWith(prefix) && k > startAfter).sort()
        response = new Response(
          `<ListBucketResult><IsTruncated>false</IsTruncated>${keys.map((k) => `<Contents><Key>${k}</Key></Contents>`).join('')}</ListBucketResult>`,
          { status: 200 }
        )
      }
      if (failure === 'after') throw new Error('The network connection was lost.')
      return response
    } finally {
      inFlight--
    }
  }) as unknown as typeof fetch
  return { objects, fetchImplementation, maxInFlight: () => maxInFlight }
}

function httpStore(fetchImplementation: typeof fetch, retryDelaysMs: readonly number[] = [0, 0, 0]) {
  return createS3HttpObjectStore({
    bucket: 'notes',
    region: 'us-east-1',
    credentials: { accessKeyId: 'AKID', secretAccessKey: 'secret' },
    fetchImplementation,
    retryDelaysMs
  })
}

describe('S3 sync over an unsteady connection', () => {
  it('sends a request again when no answer came or S3 said to slow down', async () => {
    const bucket = bucketFetch(({ attempt, method }) => (attempt === 0 ? 'before' : attempt === 1 && method === 'GET' ? 503 : null))
    const remote = createS3SyncRemote({ store: httpStore(bucket.fetchImplementation) })
    await remote.mutate(VAULT, { mutations: [upsert('n1', 'a.md', 'one', null)] })
    const changes = await remote.changes(VAULT, 0)
    expect(changes.data.map((c) => c.content?.data)).toEqual(['one'])
  })

  it('gives up once the retries run out', async () => {
    const bucket = bucketFetch(() => 'before')
    const store = httpStore(bucket.fetchImplementation, [0, 0])
    await expect(store.get('a')).rejects.toThrow('The request timed out.')
  })

  it('acknowledges a batch whose answer was lost after it landed, without writing it twice', async () => {
    let dropped = false
    const bucket = bucketFetch(({ method, key }) => {
      if (method === 'PUT' && key?.includes('/log/') && !dropped) {
        dropped = true
        return 'after'
      }
      return null
    })
    const remote = createS3SyncRemote({ store: httpStore(bucket.fetchImplementation) })
    const result = await remote.mutate(VAULT, { mutations: [upsert('n1', 'a.md', 'one', null)] })
    expect(dropped).toBe(true)
    expect(result.conflicts).toEqual([])
    expect(result.acknowledged).toMatchObject([{ item_id: 'n1', revision: 1, sequence: 1 }])
    expect([...bucket.objects.keys()].filter((k) => k.includes('/log/'))).toHaveLength(1)
    const fresh = createS3SyncRemote({ store: httpStore(bucket.fetchImplementation) })
    expect((await fresh.changes(VAULT, 0)).data).toHaveLength(1)
  })

  it('fetches and uploads many files a few at a time, keeping their order', async () => {
    const bucket = bucketFetch(() => null)
    const remote = createS3SyncRemote({ store: httpStore(bucket.fetchImplementation), concurrency: 4 })
    const mutations = Array.from({ length: 30 }, (_, i) => upsert(`n${i}`, `n${String(i).padStart(2, '0')}.md`, `body ${i}`, null))
    await remote.mutate(VAULT, { mutations })
    expect(bucket.maxInFlight()).toBe(4)

    const reader = createS3SyncRemote({ store: httpStore(bucket.fetchImplementation), concurrency: 4 })
    const changes = await reader.changes(VAULT, 0)
    expect(changes.data.map((c) => c.content?.data)).toEqual(mutations.map((_, i) => `body ${i}`))
    const manifest = await reader.manifest(VAULT, { includeContent: true })
    expect(manifest.data.map((item) => item.content?.data)).toEqual(mutations.map((_, i) => `body ${i}`))
  })

  it('still ends a page of changes at the byte budget', async () => {
    const remote = createS3SyncRemote({ store: createMemoryS3ObjectStore() })
    const big = 'x'.repeat(5 * 1024 * 1024)
    await remote.mutate(VAULT, { mutations: [upsert('a', 'a.md', big, null)] })
    await remote.mutate(VAULT, { mutations: [upsert('b', 'b.md', big + 'y', null)] })
    await remote.mutate(VAULT, { mutations: [upsert('c', 'c.md', 'small', null)] })
    const first = await remote.changes(VAULT, 0)
    expect(first.data.map((c) => c.item_id)).toEqual(['a'])
    expect(first.has_more).toBe(true)
    const second = await remote.changes(VAULT, first.cursor)
    expect(second.data.map((c) => c.item_id)).toEqual(['b', 'c'])
    expect(second.has_more).toBe(false)
  })
})

describe('S3 sync progress', () => {
  /** A memory bucket that counts reads in flight at once. */
  function countingStore() {
    const inner = createMemoryS3ObjectStore()
    let inFlight = 0
    let maxReads = 0
    let reads = 0
    const store: S3ObjectStore = {
      async get(key) {
        reads++
        inFlight++
        maxReads = Math.max(maxReads, inFlight)
        await new Promise((resolve) => setTimeout(resolve, 1))
        try {
          return await inner.get(key)
        } finally {
          inFlight--
        }
      },
      put: (key, body, options) => inner.put(key, body, options),
      list: (prefix, options) => inner.list(prefix, options)
    }
    return { store, maxReads: () => maxReads, reads: () => reads }
  }

  function progressDevice(store: S3ObjectStore, name: string) {
    const files = folder()
    const seen: Array<{ stage: string; done: number; total: number }> = []
    const coordinator = new CloudSyncCoordinator(VAULT, createS3SyncRemote({ store, concurrency: 4 }), files, stateStore(), deviceIds(name), {
      remoteName: 'S3',
      serviceName: 'your S3 bucket',
      pathFits: () => true,
      onProgress: (progress) => seen.push({ ...progress })
    })
    return { files: files.files, seen, sync: () => coordinator.sync() }
  }

  it('counts files sent and received, and fetches a first sync a few at a time', async () => {
    const bucket = countingStore()
    const laptop = progressDevice(bucket.store, 'laptop')
    for (let i = 0; i < 40; i++) laptop.files.set(`n${String(i).padStart(2, '0')}.md`, `note ${i}`)
    await laptop.sync()
    const sent = laptop.seen.filter((p) => p.stage === 'sending')
    expect(sent.at(0)).toEqual({ stage: 'sending', done: 0, total: 40 })
    expect(sent.at(-1)).toEqual({ stage: 'sending', done: 40, total: 40 })

    const phone = progressDevice(bucket.store, 'phone')
    phone.files.set('n00.md', 'note 0')
    phone.files.set('n01.md', 'note 1')
    const readsBefore = bucket.reads()
    await phone.sync()
    expect(phone.files.size).toBe(40)
    expect(phone.files.get('n39.md')).toBe('note 39')
    const received = phone.seen.filter((p) => p.stage === 'receiving')
    expect(received.at(0)).toEqual({ stage: 'receiving', done: 0, total: 38 })
    expect(received.at(-1)).toEqual({ stage: 'receiving', done: 38, total: 38 })
    expect(bucket.maxReads()).toBe(4)
    // One read per missing file, not the files the phone already had.
    expect(bucket.reads() - readsBefore).toBeLessThan(38 + 10)

    for (let i = 40; i < 43; i++) laptop.files.set(`n${i}.md`, `note ${i}`)
    await laptop.sync()
    phone.seen.length = 0
    await phone.sync()
    expect(phone.files.get('n42.md')).toBe('note 42')
    const later = phone.seen.filter((p) => p.stage === 'receiving')
    expect(later.at(0)).toEqual({ stage: 'receiving', done: 0, total: 3 })
    expect(later.at(-1)).toEqual({ stage: 'receiving', done: 3, total: 3 })
  })

  it('catches up a page at a time, reading each file once and writing a page before fetching the next', async () => {
    const inner = createMemoryS3ObjectStore()
    let phoneFiles: Map<string, string> | null = null
    // How many files the phone had written when each file's bytes were read.
    const writtenAtRead: number[] = []
    const store: S3ObjectStore = {
      async get(key) {
        if (phoneFiles && key.includes('/blobs/')) writtenAtRead.push(phoneFiles.size)
        return await inner.get(key)
      },
      put: (key, body, options) => inner.put(key, body, options),
      list: (prefix, options) => inner.list(prefix, options)
    }
    const laptop = progressDevice(store, 'laptop')
    laptop.files.set('first.md', 'first')
    await laptop.sync()
    const phone = progressDevice(store, 'phone')
    await phone.sync()
    expect(phone.files.size).toBe(1)

    for (let i = 0; i < 600; i++) laptop.files.set(`n${String(i).padStart(3, '0')}.md`, `note ${i}`)
    await laptop.sync()
    phoneFiles = phone.files
    await phone.sync()

    expect(phone.files.size).toBe(601)
    expect(phone.files.get('n599.md')).toBe('note 599')
    // Each file's bytes once, not once to list and again to write.
    expect(writtenAtRead.length).toBe(600)
    // Three pages of at most 250: the last page's bytes are read only after
    // the first two pages are on disk, so no more than a page is held.
    expect(writtenAtRead.at(-1)).toBeGreaterThanOrEqual(501)
    const received = phone.seen.filter((p) => p.stage === 'receiving')
    expect(received.at(-1)).toEqual({ stage: 'receiving', done: 600, total: 600 })
  })
})
