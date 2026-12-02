import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { createMemoryS3ObjectStore, S3RequestError, type S3ObjectStore } from '@zennotes/shared-domain/s3-object-store'
import { keepBothPath, normalizePrefix, S3SyncService, vaultIdFor, type S3SyncSecrets } from './service'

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
    expect([...store.objects.keys()].every((key) => key.startsWith('zotly/vaults/notes/'))).toBe(true)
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
})
