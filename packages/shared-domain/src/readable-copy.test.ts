import { createHash } from 'node:crypto'
import { describe, expect, it } from 'vitest'
import type { CloudSyncMutation } from '@zennotes/bridge-contract/cloud-sync'
import { createFakeDrive } from './google-drive-fake'
import { createGoogleDriveObjectStore, GoogleDriveClient } from './google-drive-object-store'
import { createGoogleDriveReadableCopyStore } from './readable-copy-drive'
import { createS3ReadableCopyStore } from './readable-copy-s3'
import { createReadableCopyMemory, updateReadableCopy, type ReadableCopyInput, type ReadableCopyStore } from './readable-copy'
import { createMemoryS3ObjectStore, S3RequestError, type S3ObjectStore } from './s3-object-store'
import { createS3SyncRemote, ensureS3SyncVault } from './s3-sync-remote'

const sha = (text: string) => createHash('sha256').update(text).digest('hex')
const read = (value: Uint8Array | undefined) => new TextDecoder().decode(value)
const DRIVE_ROOT = 'picked'

/** A vault whose sync log this test writes, as devices would. */
function vaultOn(store: S3ObjectStore, prefix: string) {
  const remote = createS3SyncRemote({ store, prefix, snapshotEvery: 1000 })
  const items = new Map<string, { id: string; revision: number; text: string }>()
  let counter = 0
  const send = async (mutations: CloudSyncMutation[]) => {
    const answer = await remote.mutate('v', { mutations } as never)
    expect(answer.conflicts).toEqual([])
    return answer.acknowledged
  }
  return {
    remote,
    async write(files: Record<string, string>) {
      const names = Object.keys(files)
      for (let at = 0; at < names.length; at += 100) {
        const batch = names.slice(at, at + 100)
        const acks = await send(
          batch.map((path) => ({
            type: 'upsert',
            operation_id: `op${++counter}`,
            item_id: items.get(path)?.id ?? `item${counter}`,
            base_revision: items.get(path)?.revision ?? null,
            path,
            kind: 'note',
            content: { encoding: 'utf8', data: files[path], sha256: sha(files[path]), byte_length: Buffer.byteLength(files[path]), media_type: 'text/markdown' }
          })) as never
        )
        batch.forEach((path, i) => items.set(path, { id: acks[i].item_id, revision: acks[i].revision, text: files[path] }))
      }
    },
    async move(from: string, to: string) {
      const item = items.get(from)!
      const [ack] = await send([{ type: 'move', operation_id: `op${++counter}`, item_id: item.id, base_revision: item.revision, path: to } as never])
      items.delete(from)
      items.set(to, { ...item, revision: ack.revision })
    },
    async remove(path: string) {
      const item = items.get(path)!
      await send([{ type: 'delete', operation_id: `op${++counter}`, item_id: item.id, base_revision: item.revision } as never])
      items.delete(path)
    },
    /** What the copy should hold. */
    files(): Record<string, string> {
      return Object.fromEntries([...items].filter(([path]) => !path.startsWith('.zennotes/')).map(([path, item]) => [path, item.text]))
    }
  }
}

function device(vault: ReturnType<typeof vaultOn>, store: ReadableCopyStore, extra: Partial<ReadableCopyInput> & { name?: string } = {}) {
  const { name = 'mac', ...rest } = extra
  const input: ReadableCopyInput = {
    store,
    memory: createReadableCopyMemory(),
    holder: name,
    vaultCreatedAt: 'then',
    index: (after) => vault.remote.index('v', after),
    read: (hash) => vault.remote.blob('v', hash),
    ...rest
  }
  return { input, pass: (more: Partial<ReadableCopyInput> = {}) => updateReadableCopy({ ...input, ...more }) }
}

interface Place {
  vault: ReturnType<typeof vaultOn>
  copyStore(): ReadableCopyStore
  /** What a person sees of the copy. */
  tree(): Record<string, string>
  /** Someone puts or edits a file there by hand. */
  byHand(path: string, text: string): Promise<void>
  requests(): number
}

async function bucket(options: { wrap?: (store: S3ObjectStore) => S3ObjectStore } = {}): Promise<Place & { memory: ReturnType<typeof createMemoryS3ObjectStore> }> {
  const memory = createMemoryS3ObjectStore()
  let count = 0
  const counted = new Proxy(memory, {
    get(target, name) {
      const value = target[name as keyof typeof target]
      if (typeof value !== 'function') return value
      return (...args: unknown[]) => {
        count += 1
        return (value as (...a: unknown[]) => unknown).apply(target, args)
      }
    }
  }) as S3ObjectStore
  await ensureS3SyncVault(memory, { prefix: 'zotly/', vaultId: 'v' })
  const root = 'zotly/notes/v/'
  return {
    memory,
    vault: vaultOn(memory, 'zotly/'),
    copyStore: () => createS3ReadableCopyStore({ store: options.wrap ? options.wrap(counted) : counted, prefix: 'zotly/', vaultId: 'v', bucket: 'b' }),
    tree: () =>
      Object.fromEntries([...memory.objects].filter(([key]) => key.startsWith(root)).map(([key, object]) => [key.slice(root.length), read(object.body)])),
    async byHand(path, text) {
      await memory.put(root + path, new TextEncoder().encode(text))
    },
    requests: () => count
  }
}

async function drive(): Promise<Place & { fake: ReturnType<typeof createFakeDrive> }> {
  const fake = createFakeDrive()
  const client = () => new GoogleDriveClient(async () => 'token', { fetchImplementation: fake.fetchImplementation, sleep: async () => undefined })
  const store = createGoogleDriveObjectStore({
    rootFolderId: DRIVE_ROOT,
    dataFolderKey: 'zotly',
    token: async () => 'token',
    fetchImplementation: fake.fetchImplementation,
    sleep: async () => undefined
  })
  await ensureS3SyncVault(store, { prefix: 'zotly/', vaultId: 'v' })
  return {
    fake,
    vault: vaultOn(store, 'zotly/'),
    copyStore: () =>
      createGoogleDriveReadableCopyStore({ client: client(), pickedFolderId: DRIVE_ROOT, folderName: 'Notes', vaultId: 'v', sleep: async () => undefined }),
    tree: () => Object.fromEntries(Object.entries(fake.tree()).filter(([path]) => !path.startsWith('.zotly/'))),
    async byHand(path, text) {
      const at = path.lastIndexOf('/')
      const existing = [...fake.files.values()].filter((file) => file.name === path.slice(at + 1) && !file.trashed)
      if (existing.length) existing[0].body = new TextEncoder().encode(text)
      else {
        let parent = DRIVE_ROOT
        for (const part of path.slice(0, Math.max(0, at)).split('/').filter(Boolean)) {
          parent = [...fake.files.values()].find((file) => file.name === part && file.parents[0] === parent)?.id ?? (await client().createFolder(part, parent)).id
        }
        await client().createFile(path.slice(at + 1), parent, new TextEncoder().encode(text), 'text/markdown')
      }
    },
    requests: () => fake.requests.length
  }
}

const NOTES = {
  'Inbox/plan.md': '# Plan',
  'Inbox/Meetings/2026-12-26 Standup.md': 'met',
  'Projects/Zotly/idée.md': 'idée',
  'root note.md': 'at the root',
  'assets/pic.png': 'not really a picture',
  '.zennotes/vault.json': '{"settings":true}'
}

for (const [name, open] of [['a bucket', bucket], ['a Drive folder', drive]] as const) {
  describe(`the readable copy in ${name}`, () => {
    it('holds the vault’s folders and files, without the app’s settings', async () => {
      const place = await open()
      await place.vault.write(NOTES)
      const outcome = await device(place.vault, place.copyStore()).pass()
      expect(outcome.state).toBe('done')
      expect(place.tree()).toEqual(place.vault.files())
      expect(Object.keys(place.tree())).not.toContain('.zennotes/vault.json')
      expect(outcome.record).toMatchObject({ complete: true, files: 5, lease: null })
    })

    it('carries over edits, renames, moves and deletes, and nothing else', async () => {
      const place = await open()
      await place.vault.write(NOTES)
      const mac = device(place.vault, place.copyStore())
      await mac.pass()
      await place.vault.write({ 'Inbox/plan.md': '# Plan, longer', 'Inbox/new.md': 'new' })
      await place.vault.move('root note.md', 'Archive/2026/root note.md')
      await place.vault.move('Projects/Zotly/idée.md', 'Projects/Zotly/idea.md')
      await place.vault.remove('assets/pic.png')
      const outcome = await mac.pass()
      expect(place.tree()).toEqual(place.vault.files())
      expect(outcome.written).toBe(4)
      // A device that was not there for the first copy ends the same way.
      await place.vault.move('Inbox/new.md', 'Inbox/newer.md')
      await device(place.vault, place.copyStore(), { name: 'phone' }).pass()
      expect(place.tree()).toEqual(place.vault.files())
    })

    it('gets two notes that swapped names right', async () => {
      const place = await open()
      await place.vault.write({ 'a.md': 'first', 'b.md': 'second' })
      const mac = device(place.vault, place.copyStore())
      await mac.pass()
      await place.vault.move('a.md', 'c.md')
      await place.vault.move('b.md', 'a.md')
      await place.vault.move('c.md', 'b.md')
      await mac.pass()
      expect(place.tree()).toEqual({ 'a.md': 'second', 'b.md': 'first' })
    })

    it('asks for nothing when nothing changed', async () => {
      const place = await open()
      await place.vault.write(NOTES)
      const mac = device(place.vault, place.copyStore())
      await mac.pass()
      const before = place.requests()
      expect((await mac.pass()).state).toBe('nothing')
      expect(place.requests()).toBe(before)
      // Only the app's own settings changed: not the copy's business either.
      await place.vault.write({ '.zennotes/vault.json': '{}' })
      const after = place.requests()
      expect((await mac.pass()).state).toBe('nothing')
      expect(place.requests()).toBe(after)
    })

    it('never touches a file Zotly did not write, whatever its name', async () => {
      const place = await open()
      await place.byHand('Inbox/plan.md', 'mine, from before')
      await place.byHand('Taxes/2025.pdf', 'also mine')
      await place.vault.write(NOTES)
      const mac = device(place.vault, place.copyStore())
      await mac.pass()
      await place.vault.write({ 'Inbox/plan.md': 'changed' })
      await place.vault.remove('root note.md')
      await mac.pass()
      await place.vault.remove('Inbox/plan.md')
      await device(place.vault, place.copyStore(), { name: 'phone', now: () => Date.now() + 25 * 60 * 60_000 }).pass()
      expect(place.tree()).toMatchObject({ 'Inbox/plan.md': 'mine, from before', 'Taxes/2025.pdf': 'also mine' })
      expect(place.tree()['root note.md']).toBeUndefined()
    })

    it('leaves a copy someone edited by hand, says so, and never deletes it', async () => {
      const place = await open()
      await place.vault.write(NOTES)
      const mac = device(place.vault, place.copyStore())
      await mac.pass()
      await place.byHand('Inbox/plan.md', 'my edit')
      await place.vault.write({ 'Inbox/plan.md': '# Plan 2' })
      const outcome = await mac.pass()
      expect(place.tree()['Inbox/plan.md']).toBe('my edit')
      const { edited, taken } = outcome.record!.problems
      expect(edited.count + taken.count).toBe(1)
      expect([...edited.paths, ...taken.paths]).toEqual(['Inbox/plan.md'])
      await place.vault.remove('Inbox/plan.md')
      await mac.pass()
      expect(place.tree()['Inbox/plan.md']).toBe('my edit')
    })

    it('carries on where a cut-off first copy stopped, without copying twice', async () => {
      const place = await open()
      const many = Object.fromEntries(Array.from({ length: 60 }, (_, i) => [`Notes/${i % 5}/n${i}.md`, `note ${i}`]))
      await place.vault.write(many)
      let reads = 0
      const failing = device(place.vault, place.copyStore(), {
        read: async (hash) => {
          if (++reads > 25) throw new TypeError('offline')
          return place.vault.remote.blob('v', hash)
        }
      })
      await expect(failing.pass()).rejects.toThrow('offline')
      const there = Object.keys(place.tree()).length
      expect(there).toBeGreaterThan(15)
      let more = 0
      const outcome = await device(place.vault, place.copyStore(), {
        read: (hash) => {
          more += 1
          return place.vault.remote.blob('v', hash)
        }
      }).pass()
      expect(outcome.state).toBe('done')
      expect(more).toBe(60 - there)
      expect(place.tree()).toEqual(many)
    })

    it('lets a phone copy in parts and a computer take over', async () => {
      const place = await open()
      const many = Object.fromEntries(Array.from({ length: 30 }, (_, i) => [`n${i}.md`, `note ${i}`]))
      await place.vault.write({ ...many, 'big.mov': 'x'.repeat(5000) })
      const phone = device(place.vault, place.copyStore(), { name: 'phone', maxItems: 10, maxBytes: 1000 })
      expect((await phone.pass()).state).toBe('partial')
      expect(Object.keys(place.tree())).toHaveLength(10)
      await phone.pass()
      await phone.pass()
      const last = await phone.pass()
      expect(last.record).toMatchObject({ complete: true, files: 30, problems: { large: { count: 1, paths: ['big.mov'] } } })
      const mac = await device(place.vault, place.copyStore()).pass()
      expect(mac.record).toMatchObject({ files: 31, owed: [], problems: { large: { count: 0 } } })
      expect(place.tree()).toEqual(place.vault.files())
    })

    it('lets one of two devices do it, and neither doubles a file', async () => {
      const place = await open()
      await place.vault.write(NOTES)
      const results = await Promise.all([
        device(place.vault, place.copyStore(), { name: 'mac' }).pass(),
        device(place.vault, place.copyStore(), { name: 'phone' }).pass()
      ])
      expect(results.map((result) => result.state).sort()).toContain('done')
      expect(place.tree()).toEqual(place.vault.files())
      const held = device(place.vault, place.copyStore(), { name: 'mac', whileIdle: () => new Promise((resolve) => setTimeout(resolve, 20)) })
      await place.vault.write({ 'Inbox/plan.md': 'later' })
      const running = held.pass()
      await new Promise((resolve) => setTimeout(resolve, 15))
      expect((await device(place.vault, place.copyStore(), { name: 'phone' }).pass()).state).toBe('busy')
      expect((await running).state).toBe('done')
      expect(place.tree()).toEqual(place.vault.files())
    })

    it('takes over from a device that vanished mid-copy, once its lease ends', async () => {
      const place = await open()
      await place.vault.write(NOTES)
      const gone = device(place.vault, place.copyStore(), { name: 'gone', whileIdle: () => new Promise<void>(() => undefined) })
      void gone.pass()
      await new Promise((resolve) => setTimeout(resolve, 20))
      const mac = device(place.vault, place.copyStore())
      expect((await mac.pass()).state).toBe('busy')
      expect((await mac.pass({ now: () => Date.now() + 4 * 60_000 })).state).toBe('done')
      expect(place.tree()).toEqual(place.vault.files())
    })

    it('puts back a file deleted from the copy at the daily look', async () => {
      const place = await open()
      await place.vault.write(NOTES)
      const mac = device(place.vault, place.copyStore())
      await mac.pass()
      if ('fake' in place) (place as Awaited<ReturnType<typeof drive>>).fake.named('plan.md')[0].trashed = true
      else await (place as Awaited<ReturnType<typeof bucket>>).memory.delete!('zotly/notes/v/Inbox/plan.md')
      expect((await mac.pass()).state).toBe('nothing')
      await mac.pass({ now: () => Date.now() + 25 * 60 * 60_000 })
      expect(place.tree()).toEqual(place.vault.files())
    })

    it('stops when asked, between two files', async () => {
      const place = await open()
      await place.vault.write(Object.fromEntries(Array.from({ length: 40 }, (_, i) => [`n${i}.md`, `${i}`])))
      const abort = new AbortController()
      const pass = device(place.vault, place.copyStore(), { signal: abort.signal, onProgress: (done) => done === 1 && abort.abort() }).pass()
      await expect(pass).rejects.toThrow('stopped')
      expect(Object.keys(place.tree()).length).toBeLessThan(15)
    })
  })
}

describe('the readable copy in a bucket', () => {
  const refusing = (deny: (method: string, key: string) => boolean) => (store: S3ObjectStore): S3ObjectStore => ({
    get: (key) => store.get(key),
    list: (prefix, options) => store.list(prefix, options),
    head: (key) => store.head!(key),
    put: async (key, body, options) => {
      if (deny('PUT', key)) throw new S3RequestError('Access Denied', 403, 'AccessDenied')
      return store.put(key, body, options)
    },
    delete: async (key) => {
      if (deny('DELETE', key)) throw new S3RequestError('Access Denied', 403, 'AccessDenied')
      return store.delete!(key)
    }
  })

  it('goes on without the delete permission, and says which files stay', async () => {
    let allowed = false
    const place = await bucket({ wrap: refusing((method) => method === 'DELETE' && !allowed) })
    await place.vault.write(NOTES)
    const mac = device(place.vault, place.copyStore())
    await mac.pass()
    await place.vault.move('Inbox/plan.md', 'Inbox/plans.md')
    await place.vault.write({ 'root note.md': 'edited' })
    const outcome = await mac.pass()
    expect(outcome.state).toBe('done')
    expect(outcome.record!.problems.undeletable).toEqual({ count: 1, paths: ['Inbox/plan.md'] })
    expect(place.tree()).toEqual({ ...place.vault.files(), 'Inbox/plan.md': '# Plan' })
    // Once the permission is there, the next try within the hour clears them.
    allowed = true
    const later = await mac.pass({ now: () => Date.now() + 61 * 60_000 })
    expect(later.record!.problems.undeletable.count).toBe(0)
    expect(place.tree()).toEqual(place.vault.files())
  })

  it('names one path the bucket refuses and copies the rest', async () => {
    const place = await bucket({ wrap: refusing((method, key) => method === 'PUT' && key.endsWith('idée.md')) })
    await place.vault.write(NOTES)
    const outcome = await device(place.vault, place.copyStore()).pass()
    expect(outcome.state).toBe('done')
    expect(outcome.record!.problems.refused).toEqual({ count: 1, paths: ['Projects/Zotly/idée.md'] })
    expect(Object.keys(place.tree())).toHaveLength(4)
  })

  it('fails as a whole when the key may not write there at all', async () => {
    const place = await bucket({ wrap: refusing((method, key) => method === 'PUT' && key.includes('/notes/')) })
    await place.vault.write(Object.fromEntries(Array.from({ length: 40 }, (_, i) => [`n${i}.md`, `${i}`])))
    await expect(device(place.vault, place.copyStore()).pass()).rejects.toMatchObject({ status: 403 })
    // And another device may try at once: the lease was given back.
    expect(JSON.parse(read(place.memory.objects.get('zotly/vaults/v/copy.json')!.body))).toMatchObject({ lease: null, complete: false })
  })

  it('keeps out of the sync data and refuses a path too long for a key', async () => {
    const place = await bucket()
    const long = `${'long name '.repeat(20)}/`.repeat(6) + 'n.md'
    await place.vault.write({ [long]: 'x', 'vaults/v/log/000000000001.json': 'a note folder like ours' })
    const before = [...place.memory.objects.keys()].filter((key) => key.startsWith('zotly/vaults/'))
    const outcome = await device(place.vault, place.copyStore()).pass()
    expect(outcome.record!.problems.refused.count).toBe(1)
    expect([...place.memory.objects.keys()].filter((key) => key.startsWith('zotly/vaults/'))).toEqual([...before, 'zotly/vaults/v/copy.json'])
  })
})

describe('the readable copy in a Drive folder', () => {
  it('keeps a file’s id, and so its links, through edits, renames and moves', async () => {
    const place = await drive()
    await place.vault.write(NOTES)
    const mac = device(place.vault, place.copyStore())
    await mac.pass()
    const id = place.fake.named('plan.md')[0].id
    await place.vault.write({ 'Inbox/plan.md': 'edited' })
    await mac.pass()
    await place.vault.move('Inbox/plan.md', 'Done/plan 2026.md')
    await mac.pass()
    expect(place.fake.files.get(id)).toMatchObject({ name: 'plan 2026.md', trashed: false })
    expect(place.tree()).toEqual(place.vault.files())
  })

  it('removes a folder it made once it is empty, never one it did not make', async () => {
    const place = await drive()
    await place.byHand('Mine/readme.txt', 'hello')
    await place.vault.write({ 'Mine/note.md': 'a', 'Deep/er/note.md': 'b', 'stay.md': 'c' })
    const mac = device(place.vault, place.copyStore())
    await mac.pass()
    place.fake.named('readme.txt')[0].trashed = true
    await place.vault.remove('Mine/note.md')
    await place.vault.remove('Deep/er/note.md')
    await mac.pass()
    expect(place.fake.named('Mine')[0].trashed).toBe(false)
    expect(place.fake.named('Deep')[0].trashed).toBe(true)
    expect(place.fake.named('er')[0].trashed).toBe(true)
    // What goes is in the trash, not gone.
    expect(read(place.fake.named('note.md')[0].body)).toBeTruthy()
  })

  it('clears a double two devices made at the same moment', async () => {
    const place = await drive()
    await place.vault.write({ 'a.md': 'one' })
    const mac = device(place.vault, place.copyStore())
    await mac.pass()
    const first = place.fake.named('a.md')[0]
    place.fake.files.set('twin', { ...first, id: 'twin', createdTime: '2027-01-01T00:00:00.000Z' })
    await place.vault.write({ 'b.md': 'two' })
    await device(place.vault, place.copyStore(), { name: 'phone' }).pass()
    expect(place.fake.named('a.md').filter((file) => !file.trashed).map((file) => file.id)).toEqual([first.id])
  })

  it('makes the folder again when someone renamed it in Drive, and leaves theirs', async () => {
    const place = await drive()
    await place.vault.write({ 'Inbox/a.md': 'one', 'Inbox/b.md': 'two' })
    await device(place.vault, place.copyStore()).pass()
    place.fake.named('Inbox')[0].name = 'My inbox'
    await device(place.vault, place.copyStore(), { name: 'phone', now: () => Date.now() + 25 * 60 * 60_000 }).pass()
    expect(place.tree()).toEqual({ 'Inbox/a.md': 'one', 'Inbox/b.md': 'two', 'My inbox/a.md': 'one', 'My inbox/b.md': 'two' })
  })

  it('writes nothing into a folder that is itself sync data', async () => {
    const place = await drive()
    await place.vault.write({ 'a.md': 'one' })
    const inside = place.fake.named('v')[0].id
    const client = new GoogleDriveClient(async () => 't', { fetchImplementation: place.fake.fetchImplementation })
    const store = createGoogleDriveReadableCopyStore({ client, pickedFolderId: inside, folderName: null, vaultId: 'v' })
    const before = place.fake.files.size
    await expect(device(place.vault, store).pass()).rejects.toThrow('inside Zotly’s own sync data')
    expect(place.fake.files.size).toBe(before)
  })

  it('never puts notes from a vault folder named zotly into the sync data', async () => {
    const place = await drive()
    await place.vault.write({ 'zotly/a.md': 'one', 'b.md': 'two' })
    const outcome = await device(place.vault, place.copyStore()).pass()
    expect(outcome.record!.problems.refused.paths).toEqual(['zotly/a.md'])
    expect(place.tree()).toEqual({ 'b.md': 'two' })
  })
})
