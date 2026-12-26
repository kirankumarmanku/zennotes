import { createHash } from 'node:crypto'
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { createMemoryS3ObjectStore, S3RequestError, type S3ObjectStore } from '@zennotes/shared-domain/s3-object-store'
import { createS3SyncRemote } from '@zennotes/shared-domain/s3-sync-remote'
import { rememberCloudSyncUploadSource } from '@zennotes/cloud-node/cloud-sync-upload-source'
import { DesktopCloudSyncRepository } from '@zennotes/cloud-node/cloud-sync-filesystem'
import type { CloudSyncContent } from '@zennotes/bridge-contract/cloud-sync'
import {
  keepBothPath,
  normalizePrefix,
  resolveS3SyncUploadBytes,
  S3_SYNC_SOURCE_CHANGED_MESSAGE,
  S3SyncService,
  vaultIdFor,
  type S3SyncSecrets
} from './service'

const dirs: string[] = []
async function tempDir(): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'zn-s3-'))
  dirs.push(dir)
  return dir
}
afterEach(async () => {
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })))
})

function memorySecrets(): S3SyncSecrets & { values: Map<string, string> } {
  const values = new Map<string, string>()
  return {
    values,
    get: async (id) => values.get(id) ?? null,
    set: async (id, secret) => {
      values.set(id, secret)
      return true
    },
    delete: async (id) => {
      values.delete(id)
    },
    canStore: () => true
  }
}

const input = {
  bucket: 'kiran-notes',
  region: 'us-east-1',
  endpoint: null,
  prefix: 'zotly/',
  forcePathStyle: false,
  accessKeyId: 'AKIAEXAMPLEKEY',
  secretAccessKey: 'secret-for-tests',
  vaultName: 'Notes'
}

async function device(store: S3ObjectStore, extra: Partial<ConstructorParameters<typeof S3SyncService>[0]> = {}) {
  const root = await tempDir()
  const secrets = memorySecrets()
  const service = new S3SyncService({
    storageDirectory: await tempDir(),
    secrets,
    createStore: () => store,
    ...extra
  })
  return { root, secrets, service }
}

describe('S3SyncService', () => {
  it('brings in notes the older Zotly app left in the bucket', async () => {
    const store = createMemoryS3ObjectStore()
    const entry = {
      timestamp: 1_763_000_000,
      operation: 'create',
      sectionID: '0B1C2D3E-4F50-4A6B-8C7D-8E9FA0B1C2D3',
      title: 'Groceries',
      content: 'milk',
      hlc: { millis: 1_763_000_000_000, counter: 0 }
    }
    await store.put('zotly/wal/MAC-OLD.jsonl', new TextEncoder().encode(JSON.stringify(entry) + '\n'))
    const a = await device(store)
    await mkdir(path.join(a.root, 'inbox'), { recursive: true })

    expect(await a.service.save(a.root, input)).toMatchObject({ imported: 1, importedLocked: 0, conflicts: 0 })
    expect(await readFile(path.join(a.root, 'inbox', 'Groceries.md'), 'utf8')).toBe('milk')
    expect(store.objects.has('zotly/vaults/notes/imports/zotly-app.json')).toBe(true)

    const b = await device(store)
    expect(await b.service.save(b.root, input)).toMatchObject({ imported: 0, pulled: 1 })
    expect(await readFile(path.join(b.root, 'inbox', 'Groceries.md'), 'utf8')).toBe('milk')
  })

  it('syncs a note from one computer to another through the bucket', async () => {
    const store = createMemoryS3ObjectStore()
    const a = await device(store)
    const b = await device(store)
    await mkdir(path.join(a.root, 'Inbox'), { recursive: true })
    await writeFile(path.join(a.root, 'Inbox', 'Plan.md'), '# Plan\n')

    expect(await a.service.save(a.root, input)).toMatchObject({ pushed: 1, conflicts: 0 })
    expect(await b.service.save(b.root, input)).toMatchObject({ pulled: 1, conflicts: 0 })
    expect(await readFile(path.join(b.root, 'Inbox', 'Plan.md'), 'utf8')).toBe('# Plan\n')

    await writeFile(path.join(b.root, 'Inbox', 'Plan.md'), '# Plan\n\nFrom B\n')
    await b.service.sync(b.root)
    await a.service.sync(a.root)
    expect(await readFile(path.join(a.root, 'Inbox', 'Plan.md'), 'utf8')).toBe('# Plan\n\nFrom B\n')
    await Promise.all([a.service.copySettled(a.root), b.service.copySettled(b.root)])
    expect([...store.objects.keys()].every((key) => key.startsWith('zotly/vaults/notes/') || key.startsWith('zotly/notes/notes/'))).toBe(true)
    // The readable copy, made by one of the two.
    expect(new TextDecoder().decode(store.objects.get('zotly/notes/notes/Inbox/Plan.md')?.body)).toContain('# Plan')
    expect((await a.service.status(a.root)).copy).toMatchObject({ location: `${input.bucket}/zotly/notes/notes/` })
    expect([...store.objects.keys()].some((key) => key.includes('/imports/'))).toBe(false)
  })

  it('keeps the secret in system storage, never in its settings file', async () => {
    const store = createMemoryS3ObjectStore()
    const storageDirectory = await tempDir()
    const secrets = memorySecrets()
    const root = await tempDir()
    const service = new S3SyncService({ storageDirectory, secrets, createStore: () => store })
    await service.save(root, input)
    const settings = await readFile(path.join(storageDirectory, 'settings.json'), 'utf8')
    expect(settings).not.toContain('secret-for-tests')
    expect([...secrets.values.values()]).toEqual(['secret-for-tests'])
    const status = await service.status(root)
    expect(status).toMatchObject({ configured: true, bucket: 'kiran-notes', hasSecretKey: true, vaultName: 'Notes' })
    expect(JSON.stringify(status)).not.toContain('secret-for-tests')

    // Saving again without a new secret keeps the saved one.
    await service.save(root, { ...input, secretAccessKey: null })
    expect([...secrets.values.values()]).toEqual(['secret-for-tests'])

    await service.disconnect(root)
    expect(secrets.values.size).toBe(0)
    expect((await service.status(root)).configured).toBe(false)
  })

  it('saves nothing when the bucket refuses the keys', async () => {
    const refusing: S3ObjectStore = {
      get: async () => {
        throw new S3RequestError('Access Denied', 403, 'AccessDenied')
      },
      put: async () => {
        throw new S3RequestError('Access Denied', 403, 'AccessDenied')
      },
      list: async () => []
    }
    const { root, secrets, service } = await device(refusing)
    await expect(service.save(root, input)).rejects.toThrow(/refused these keys/)
    expect(secrets.values.size).toBe(0)
    expect((await service.status(root)).configured).toBe(false)
  })

  it('refuses a vault that already syncs with ZenNotes Cloud', async () => {
    const { root, service } = await device(createMemoryS3ObjectStore(), {
      syncsElsewhere: async () => 'This vault already syncs with ZenNotes Cloud.'
    })
    await expect(service.save(root, input)).rejects.toThrow(/ZenNotes Cloud/)
  })

  it('checks what the settings page sends', async () => {
    const { root, service } = await device(createMemoryS3ObjectStore())
    await expect(service.save(root, { ...input, bucket: 'Bad_Bucket' })).rejects.toThrow(/Bucket names/)
    await expect(service.save(root, { ...input, endpoint: 'http://example.com' })).rejects.toThrow(/https/)
    await expect(service.save(root, { ...input, secretAccessKey: null })).rejects.toThrow(/secret access key/)
    await expect(service.save(root, { ...input, vaultName: '!!!' })).rejects.toThrow(/letter or number/)
    expect(normalizePrefix('/zotly')).toBe('zotly/')
    expect(normalizePrefix('')).toBe('')
    expect(() => normalizePrefix('a/../b')).toThrow()
    expect(vaultIdFor('Kiran’s Notes')).toBe('kiran-s-notes')
    expect(keepBothPath('Inbox/plan.md')).toBe('Inbox/plan (this computer).md')
  })

  it('holds a note edited on both computers until one is picked', async () => {
    const store = createMemoryS3ObjectStore()
    const a = await device(store)
    const b = await device(store)
    await writeFile(path.join(a.root, 'Plan.md'), 'base\n')
    await a.service.save(a.root, input)
    await b.service.save(b.root, input)

    await writeFile(path.join(a.root, 'Plan.md'), 'edit from A\n')
    await writeFile(path.join(b.root, 'Plan.md'), 'edit from B\n')
    await a.service.sync(a.root)
    expect((await b.service.sync(b.root)).conflicts).toBe(1)
    const [conflict] = (await b.service.status(b.root)).conflicts
    expect(conflict).toMatchObject({ path: 'Plan.md', kind: 'edit' })
    expect(await readFile(path.join(b.root, 'Plan.md'), 'utf8')).toBe('edit from B\n')

    await b.service.resolveConflict(b.root, conflict.id, 'remote')
    await b.service.sync(b.root)
    expect(await readFile(path.join(b.root, 'Plan.md'), 'utf8')).toBe('edit from A\n')
    expect((await b.service.status(b.root)).conflicts).toEqual([])
  })

  it('asks which version to keep when both computers start with different notes', async () => {
    const store = createMemoryS3ObjectStore()
    const a = await device(store)
    const b = await device(store)
    await writeFile(path.join(a.root, 'Plan.md'), 'from A\n')
    await writeFile(path.join(b.root, 'Plan.md'), 'from B\n')
    await a.service.save(a.root, input)
    expect((await b.service.save(b.root, input)).conflicts).toBe(1)
    // The engine raises a first-sync clash as a pending conflict, like any other.
    const conflicts = (await b.service.status(b.root)).conflicts
    expect(conflicts.map((c) => c.path)).toEqual(['Plan.md'])
    const [conflict] = conflicts

    await b.service.resolveConflict(b.root, conflict.id, 'both')
    await b.service.sync(b.root)
    await a.service.sync(a.root)
    expect(await readFile(path.join(b.root, 'Plan.md'), 'utf8')).toBe('from A\n')
    expect(await readFile(path.join(b.root, 'Plan (this computer).md'), 'utf8')).toBe('from B\n')
    expect(await readFile(path.join(a.root, 'Plan (this computer).md'), 'utf8')).toBe('from B\n')
    expect((await b.service.status(b.root)).conflicts).toEqual([])
  })

  it('carries a task added to the daily note on one device to the other', async () => {
    const store = createMemoryS3ObjectStore()
    const mac = await device(store)
    const day = path.join('inbox', 'Daily Notes', '2026-12-02.md')
    await mkdir(path.join(mac.root, 'inbox', 'Daily Notes'), { recursive: true })
    await writeFile(path.join(mac.root, day), '# 2026-12-02\n\n## Tasks\n')
    await mac.service.save(mac.root, input)

    const phone = await device(store)
    await phone.service.save(phone.root, input)
    expect(await readFile(path.join(phone.root, day), 'utf8')).toBe('# 2026-12-02\n\n## Tasks\n')

    for (const task of ['call the bank', 'buy milk', 'book flights']) {
      const body = await readFile(path.join(phone.root, day), 'utf8')
      await writeFile(path.join(phone.root, day), `${body}- [ ] ${task}\n`)
      await phone.service.sync(phone.root)
    }
    const pulled = await mac.service.sync(mac.root)
    expect(pulled).toMatchObject({ conflicts: 0 })
    expect(await readFile(path.join(mac.root, day), 'utf8')).toBe(
      '# 2026-12-02\n\n## Tasks\n- [ ] call the bank\n- [ ] buy milk\n- [ ] book flights\n'
    )
  })

  it('keeps the tasks when both devices started the same daily note', async () => {
    const store = createMemoryS3ObjectStore()
    const mac = await device(store)
    await mkdir(path.join(mac.root, 'inbox'), { recursive: true })
    await mac.service.save(mac.root, input)
    const phone = await device(store)
    await phone.service.save(phone.root, input)
    const day = path.join('inbox', 'Daily Notes', '2026-12-02.md')
    for (const root of [mac.root, phone.root]) {
      await mkdir(path.join(root, 'inbox', 'Daily Notes'), { recursive: true })
    }
    await writeFile(path.join(mac.root, day), '# 2026-12-02\n')
    await writeFile(path.join(phone.root, day), '# 2026-12-02\n- [ ] buy milk\n')

    await mac.service.sync(mac.root)
    expect(await phone.service.sync(phone.root)).toMatchObject({ conflicts: 0 })
    await mac.service.sync(mac.root)

    expect(await readFile(path.join(mac.root, day), 'utf8')).toBe('# 2026-12-02\n- [ ] buy milk\n')
    expect(await readFile(path.join(phone.root, day), 'utf8')).toBe('# 2026-12-02\n- [ ] buy milk\n')
    expect((await mac.service.status(mac.root)).conflicts).toEqual([])
    expect((await phone.service.status(phone.root)).conflicts).toEqual([])
  })

  it('still asks when both devices started the same note with different words', async () => {
    const store = createMemoryS3ObjectStore()
    const mac = await device(store)
    await mkdir(path.join(mac.root, 'inbox'), { recursive: true })
    await mac.service.save(mac.root, input)
    const phone = await device(store)
    await phone.service.save(phone.root, input)
    await mkdir(path.join(phone.root, 'inbox'), { recursive: true })
    await writeFile(path.join(mac.root, 'inbox', 'plan.md'), 'from the computer\n')
    await writeFile(path.join(phone.root, 'inbox', 'plan.md'), 'from the phone\n')

    await mac.service.sync(mac.root)
    expect(await phone.service.sync(phone.root)).toMatchObject({ conflicts: 1 })
    expect(await readFile(path.join(phone.root, 'inbox', 'plan.md'), 'utf8')).toBe('from the phone\n')
  })

  it('lets go of a held note once one side holds all of the other', async () => {
    const store = createMemoryS3ObjectStore()
    const mac = await device(store)
    await mkdir(path.join(mac.root, 'inbox'), { recursive: true })
    await mac.service.save(mac.root, input)
    const phone = await device(store)
    await phone.service.save(phone.root, input)
    await mkdir(path.join(phone.root, 'inbox'), { recursive: true })
    await writeFile(path.join(mac.root, 'inbox', 'day.md'), '# Day\n')
    await writeFile(path.join(phone.root, 'inbox', 'day.md'), '- [ ] milk\n')
    await mac.service.sync(mac.root)
    expect(await phone.service.sync(phone.root)).toMatchObject({ conflicts: 1 })

    await writeFile(path.join(phone.root, 'inbox', 'day.md'), '# Day\n- [ ] milk\n')
    await phone.service.sync(phone.root)
    expect((await phone.service.status(phone.root)).conflicts).toEqual([])
    await mac.service.sync(mac.root)
    expect(await readFile(path.join(mac.root, 'inbox', 'day.md'), 'utf8')).toBe('# Day\n- [ ] milk\n')
  })

  describe('files over the 5 MiB inline limit', () => {
    /** Binary bytes made in the test, not valid UTF-8, a little over 6 MiB. */
    function largeBytes(seed: number): Buffer {
      const bytes = Buffer.alloc(6 * 1024 * 1024 + 4099)
      let x = seed >>> 0
      for (let i = 0; i < bytes.length; i++) {
        x = (Math.imul(x, 1664525) + 1013904223) >>> 0
        bytes[i] = x >>> 24
      }
      bytes[0] = 0xff
      bytes[1] = 0xfe
      return bytes
    }
    const sha = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex')
    const keysUnder = (store: ReturnType<typeof createMemoryS3ObjectStore>, part: string) =>
      [...store.objects.keys()].filter((key) => key.includes(part))

    it('uploads a large binary file and a second computer downloads the same bytes', async () => {
      const store = createMemoryS3ObjectStore()
      const a = await device(store)
      const b = await device(store)
      const bytes = largeBytes(7)
      await mkdir(path.join(a.root, 'attachments'), { recursive: true })
      await writeFile(path.join(a.root, 'attachments', 'large.bin'), bytes)

      expect(await a.service.save(a.root, input)).toMatchObject({ pushed: 1, conflicts: 0 })

      const blobKey = `zotly/vaults/notes/blobs/${sha(bytes)}`
      expect(keysUnder(store, '/blobs/')).toEqual([blobKey])
      expect(Buffer.from(store.objects.get(blobKey)!.body).equals(bytes)).toBe(true)
      // Nothing the bucket holds names where the file sits on this computer.
      for (const key of keysUnder(store, '/log/')) {
        const record = new TextDecoder().decode(store.objects.get(key)!.body)
        expect(record).not.toContain(a.root)
        expect(record).toContain('"byte_length":' + bytes.byteLength)
      }

      expect(await b.service.save(b.root, input)).toMatchObject({ pulled: 1, conflicts: 0 })
      expect((await readFile(path.join(b.root, 'attachments', 'large.bin'))).equals(bytes)).toBe(true)
    })

    it('refuses a file that changed after the scan and writes no blob or log entry', async () => {
      const store = createMemoryS3ObjectStore()
      const a = await device(store)
      await a.service.save(a.root, input)
      const before = [...store.objects.keys()].sort()

      const file = path.join(a.root, 'large.bin')
      await writeFile(file, largeBytes(11))
      // The desktop scanner, as a run uses it, then an edit before the upload.
      const [scannedItem] = await new DesktopCloudSyncRepository(a.root).scan()
      expect(scannedItem.content).toMatchObject({ data: '', byte_length: largeBytes(11).length })
      await writeFile(file, largeBytes(99))

      const remote = createS3SyncRemote({ store, prefix: 'zotly/', resolveContent: resolveS3SyncUploadBytes })
      await expect(
        remote.mutate('notes', {
          mutations: [{
            type: 'upsert',
            operation_id: 'op-large',
            item_id: 'item-large',
            base_revision: null,
            path: scannedItem.path,
            kind: scannedItem.kind,
            content: scannedItem.content
          }]
        })
      ).rejects.toThrow(S3_SYNC_SOURCE_CHANGED_MESSAGE)
      expect([...store.objects.keys()].sort()).toEqual(before)

      // The next run scans the file as it is now and uploads it.
      expect(await a.service.sync(a.root)).toMatchObject({ pushed: 1, conflicts: 0 })
      expect(keysUnder(store, '/blobs/')).toEqual([`zotly/vaults/notes/blobs/${sha(largeBytes(99))}`])
    })
  })

  describe('resolveS3SyncUploadBytes', () => {
    async function scanned(bytes: Buffer): Promise<{ file: string; content: CloudSyncContent }> {
      const file = path.join(await tempDir(), 'large.bin')
      await writeFile(file, bytes)
      // As the scanner leaves a file over the inline limit: no data, the
      // real hash and length, and the file it came from on the side.
      const content = rememberCloudSyncUploadSource(
        {
          encoding: 'base64',
          data: '',
          sha256: createHash('sha256').update(bytes).digest('hex'),
          byte_length: bytes.byteLength,
          media_type: 'application/octet-stream'
        },
        file
      )
      return { file, content }
    }
    const bytes = Buffer.alloc(5 * 1024 * 1024 + 1, 0xab)

    it('returns the source bytes when they still match the scan', async () => {
      const { content } = await scanned(bytes)
      expect(Buffer.from(await resolveS3SyncUploadBytes(content)).equals(bytes)).toBe(true)
      expect(JSON.stringify(content)).not.toContain('large.bin')
    })

    it('refuses a source whose length, bytes or presence changed', async () => {
      const longer = await scanned(bytes)
      await writeFile(longer.file, Buffer.concat([bytes, Buffer.from([1])]))
      await expect(resolveS3SyncUploadBytes(longer.content)).rejects.toThrow(S3_SYNC_SOURCE_CHANGED_MESSAGE)

      const edited = await scanned(bytes)
      await writeFile(edited.file, Buffer.alloc(bytes.length, 0xcd))
      await expect(resolveS3SyncUploadBytes(edited.content)).rejects.toThrow(S3_SYNC_SOURCE_CHANGED_MESSAGE)

      const removed = await scanned(bytes)
      await rm(removed.file)
      const error = await resolveS3SyncUploadBytes(removed.content).catch((e: Error) => e)
      expect((error as Error).message).toBe(S3_SYNC_SOURCE_CHANGED_MESSAGE)
      expect((error as Error).message).not.toContain(removed.file)
    })

    it('fails the request before any blob or log entry when the source changed', async () => {
      const store = createMemoryS3ObjectStore()
      const remote = createS3SyncRemote({ store, resolveContent: resolveS3SyncUploadBytes })
      const { file, content } = await scanned(bytes)
      await writeFile(file, Buffer.alloc(bytes.length, 0x11))
      await expect(
        remote.mutate('v', {
          mutations: [
            { type: 'upsert', operation_id: 'op-1', item_id: 'i-1', base_revision: null, path: 'large.bin', kind: 'binary', content }
          ]
        })
      ).rejects.toThrow(S3_SYNC_SOURCE_CHANGED_MESSAGE)
      expect(store.objects.size).toBe(0)
    })

    it('decodes inline UTF-8 and base64 content as before', async () => {
      const textBytes = Buffer.from('# Plan\n')
      const inline: CloudSyncContent = {
        encoding: 'utf8',
        data: '# Plan\n',
        sha256: createHash('sha256').update(textBytes).digest('hex'),
        byte_length: textBytes.byteLength,
        media_type: 'text/markdown'
      }
      expect(Buffer.from(await resolveS3SyncUploadBytes(inline)).equals(textBytes)).toBe(true)
      const binary = Buffer.from([0, 1, 2, 0xff])
      const base64: CloudSyncContent = { ...inline, encoding: 'base64', data: binary.toString('base64'), media_type: 'application/octet-stream' }
      expect(Buffer.from(await resolveS3SyncUploadBytes(base64)).equals(binary)).toBe(true)
    })
  })
})
