import { createHash } from 'node:crypto'
import { describe, expect, it } from 'vitest'
import type { CloudSyncMutation } from '@zennotes/bridge-contract/cloud-sync'
import { createFakeDrive } from './google-drive-fake'
import { createGoogleDriveObjectStore, GOOGLE_DRIVE_FOLDER_MIME, GoogleDriveClient } from './google-drive-object-store'
import { createGoogleDriveReadableCopyStore } from './readable-copy-drive'
import { createReadableCopyMemory, updateReadableCopy, type ReadableCopyInput } from './readable-copy'
import { applyIncoming, type IncomingState, type IncomingVault } from './readable-copy-incoming'
import { createS3SyncRemote, ensureS3SyncVault, type S3SyncRemote } from './s3-sync-remote'

const ROOT = 'picked'
const sha = (value: string | Uint8Array) => createHash('sha256').update(value).digest('hex')
const bytes = (text: string) => new TextEncoder().encode(text)
const DAY = 24 * 60 * 60_000

async function setup() {
  const fake = createFakeDrive()
  const client = new GoogleDriveClient(async () => 'token', { fetchImplementation: fake.fetchImplementation, sleep: async () => undefined })
  const log = createGoogleDriveObjectStore({
    rootFolderId: ROOT,
    dataFolderKey: 'zotly',
    token: async () => 'token',
    fetchImplementation: fake.fetchImplementation,
    sleep: async () => undefined
  })
  await ensureS3SyncVault(log, { prefix: 'zotly/', vaultId: 'v' })
  const newRemote = () => createS3SyncRemote({ store: log, prefix: 'zotly/', snapshotEvery: 1000 })
  const remote = newRemote()
  let counter = 0

  /** What the vault holds, as every device would get it. */
  async function notes(): Promise<Record<string, string>> {
    const fresh = newRemote()
    const manifest = await fresh.manifest('v', { includeContent: true, perPage: 1000 })
    return Object.fromEntries(
      manifest.data.map((item) => [item.path, item.content!.encoding === 'utf8' ? item.content!.data : Buffer.from(item.content!.data, 'base64').toString('latin1')])
    )
  }
  async function send(mutation: (item: { id: string; revision: number } | null) => CloudSyncMutation, path: string): Promise<void> {
    const item = (await newRemote().manifest('v', { perPage: 1000 })).data.find((one) => one.path === path)
    const answer = await remote.mutate('v', { mutations: [mutation(item ? { id: item.item_id, revision: item.revision } : null)] })
    expect(answer.conflicts).toEqual([])
  }
  const zotly = {
    write: (path: string, text: string) =>
      send(
        (item) => ({
          type: 'upsert',
          operation_id: `op${++counter}`,
          item_id: item?.id ?? `item${counter}`,
          base_revision: item?.revision ?? null,
          path,
          kind: 'text',
          content: { encoding: 'utf8', data: text, sha256: sha(text), byte_length: Buffer.byteLength(text), media_type: 'text/markdown' }
        }),
        path
      ),
    move: (from: string, to: string) =>
      send((item) => ({ type: 'move', operation_id: `op${++counter}`, item_id: item!.id, base_revision: item!.revision, path: to }), from),
    remove: (path: string) => send((item) => ({ type: 'delete', operation_id: `op${++counter}`, item_id: item!.id, base_revision: item!.revision }), path)
  }

  function device(name = 'mac', extra: Partial<ReadableCopyInput> & { remote?: S3SyncRemote; source?: string | null } = {}) {
    const { remote: own = newRemote(), source = 'me', ...rest } = extra
    const store = createGoogleDriveReadableCopyStore({
      client: new GoogleDriveClient(async () => 'token', { fetchImplementation: fake.fetchImplementation, sleep: async () => undefined }),
      pickedFolderId: ROOT,
      folderName: 'Notes',
      vaultId: 'v',
      ...(source ? { source } : {}),
      sleep: async () => undefined
    })
    let state: IncomingState | null = null
    const vault: IncomingVault = {
      files: () => own.index('v', 0)!.files,
      refresh: () => own.refresh('v'),
      append: (body, content) => own.append('v', body, content),
      read: (hash) => own.blob('v', hash)
    }
    const input: ReadableCopyInput = {
      store,
      memory: createReadableCopyMemory(),
      holder: name,
      vaultCreatedAt: 'then',
      index: (after) => own.index('v', after),
      read: (hash) => own.blob('v', hash),
      incoming: {
        load: async () => state,
        save: async (update) => {
          state = applyIncoming(state, update)
        },
        refresh: vault.refresh,
        append: vault.append
      },
      ...rest
    }
    return {
      store,
      state: () => state,
      open: () => (state?.open ?? []).map(({ path, why }) => `${why} ${path}`).sort(),
      /** A sync, then the pass after it. */
      async pass(more: Partial<ReadableCopyInput> = {}) {
        await own.refresh('v')
        return updateReadableCopy({ ...input, ...more })
      },
      passWithoutSync: (more: Partial<ReadableCopyInput> = {}) => updateReadableCopy({ ...input, ...more }),
      settle: (choice: 'local' | 'remote' | 'both', path?: string) =>
        store.incoming!.settle({
          open: state!.open.find((open) => open.why === 'conflict' && (!path || open.path === path))!,
          choice,
          vault,
          besidePath: (at) => at.replace(/\.md$/, ' (this Mac).md')
        })
    }
  }

  const live = () => [...fake.files.values()].filter((file) => !file.trashed)
  const inFolder = (parent: string, name: string) => live().find((file) => file.name === name && file.parents[0] === parent)
  async function folder(path: string): Promise<string> {
    let at = ROOT
    for (const part of path.split('/').filter(Boolean)) at = inFolder(at, part)?.id ?? (await client.createFolder(part, at)).id
    return at
  }
  /** What a person does in Drive. */
  const person = {
    async add(path: string, content: string | Uint8Array, type = 'text/markdown') {
      const at = path.lastIndexOf('/')
      const made = await client.createFile(path.slice(at + 1), await folder(path.slice(0, Math.max(at, 0))), typeof content === 'string' ? bytes(content) : content, type)
      return fake.files.get(made.id)!
    },
    async find(path: string) {
      const at = path.lastIndexOf('/')
      const found = inFolder(await folder(path.slice(0, Math.max(at, 0))), path.slice(at + 1))
      if (!found) throw new Error(`no ${path} in Drive`)
      return found
    },
    async edit(path: string, text: string) {
      const file = await person.find(path)
      file.body = bytes(text)
      return file
    },
    async trash(path: string) {
      ;(await person.find(path)).trashed = true
    }
  }
  const tree = () => Object.fromEntries(Object.entries(fake.tree()).filter(([path]) => !path.startsWith('.zotly/')))
  return { fake, client, remote, zotly, notes, device, person, folder, tree, live }
}

const START = { 'Inbox/plan.md': '# Plan', 'Inbox/list.md': '- milk', 'Projects/idée.md': 'idée', 'root.md': 'root' }
async function synced() {
  const place = await setup()
  for (const [path, text] of Object.entries(START)) await place.zotly.write(path, text)
  const mac = place.device()
  await mac.pass()
  expect(place.tree()).toEqual(START)
  return { ...place, mac }
}

describe('a file edited in the Drive folder', () => {
  it('changes its note, and both sides then agree', async () => {
    const { mac, person, notes, tree, device } = await synced()
    const file = await person.edit('Inbox/plan.md', '# Plan from Drive')
    expect((await mac.pass()).brought).toBe(1)
    expect(await notes()).toEqual({ ...START, 'Inbox/plan.md': '# Plan from Drive' })
    expect(tree()['Inbox/plan.md']).toBe('# Plan from Drive')
    expect(file.properties.zotlySha256).toBe(sha('# Plan from Drive'))
    // Nothing goes round again, here or on a device that was not there.
    expect((await mac.pass()).brought ?? 0).toBe(0)
    expect((await device('phone').pass()).brought ?? 0).toBe(0)
    expect(mac.open()).toEqual([])
  })

  it('goes on following the note afterwards', async () => {
    const { mac, person, zotly, tree, notes } = await synced()
    await person.edit('Inbox/plan.md', 'two')
    await mac.pass()
    await zotly.write('Inbox/plan.md', 'three')
    await mac.pass()
    expect(tree()['Inbox/plan.md']).toBe('three')
    await person.edit('Inbox/plan.md', 'four')
    await mac.pass()
    expect((await notes())['Inbox/plan.md']).toBe('four')
  })

  it('asks when the note changed too, and leaves both as they are until then', async () => {
    const { mac, person, zotly, notes, tree } = await synced()
    await person.edit('Inbox/plan.md', 'theirs')
    await zotly.write('Inbox/plan.md', 'ours')
    await mac.pass()
    await mac.pass()
    expect(mac.open()).toEqual(['conflict Inbox/plan.md'])
    expect((await notes())['Inbox/plan.md']).toBe('ours')
    expect(tree()['Inbox/plan.md']).toBe('theirs')
  })

  for (const [choice, wanted] of [
    ['local', { 'Inbox/plan.md': 'ours' }],
    ['remote', { 'Inbox/plan.md': 'theirs' }],
    ['both', { 'Inbox/plan.md': 'theirs', 'Inbox/plan (this Mac).md': 'ours' }]
  ] as const) {
    it(`carries out the pick: ${choice}`, async () => {
      const { mac, person, zotly, notes, tree, device } = await synced()
      await person.edit('Inbox/plan.md', 'theirs')
      await zotly.write('Inbox/plan.md', 'ours')
      await mac.pass()
      await mac.settle(choice)
      await mac.pass()
      await mac.pass()
      expect(await notes()).toEqual({ ...START, ...wanted })
      expect(tree()).toEqual({ ...START, ...wanted })
      expect(mac.open()).toEqual([])
      expect((await device('phone').pass()).brought ?? 0).toBe(0)
    })
  }

  it('refuses a pick made on words that have changed since', async () => {
    const { mac, person, zotly, notes, tree } = await synced()
    await person.edit('Inbox/plan.md', 'theirs')
    await zotly.write('Inbox/plan.md', 'ours')
    await mac.pass()
    await person.edit('Inbox/plan.md', 'theirs, later')
    await expect(mac.settle('local')).rejects.toThrow('changed again')
    expect(tree()['Inbox/plan.md']).toBe('theirs, later')
    await mac.pass()
    await zotly.write('Inbox/plan.md', 'ours, later')
    await expect(mac.settle('remote')).rejects.toThrow('changed again')
    expect((await notes())['Inbox/plan.md']).toBe('ours, later')
  })

  it('drops the question once both sides say the same', async () => {
    const { mac, person, zotly } = await synced()
    await person.edit('Inbox/plan.md', 'theirs')
    await zotly.write('Inbox/plan.md', 'ours')
    await mac.pass()
    await zotly.write('Inbox/plan.md', 'theirs')
    await mac.pass()
    expect(mac.open()).toEqual([])
  })

  it('comes back as a note when the note was deleted or renamed in Zotly', async () => {
    const { mac, person, zotly, notes, tree } = await synced()
    await person.edit('Inbox/plan.md', 'still wanted')
    await person.edit('Inbox/list.md', '- milk\n- eggs')
    await zotly.remove('Inbox/plan.md')
    await zotly.move('Inbox/list.md', 'Inbox/shopping.md')
    await mac.pass()
    const wanted = { 'Projects/idée.md': 'idée', 'root.md': 'root', 'Inbox/plan.md': 'still wanted', 'Inbox/list.md': '- milk\n- eggs', 'Inbox/shopping.md': '- milk' }
    expect(await notes()).toEqual(wanted)
    expect(tree()).toEqual(wanted)
  })

  it('is taken once when two devices see it at the same moment', async () => {
    const { mac, person, notes, device, remote } = await synced()
    const phone = device('phone')
    await phone.pass()
    await person.edit('Inbox/plan.md', 'once')
    await person.add('Inbox/new.md', 'new')
    await Promise.all([mac.pass(), phone.pass()])
    await mac.pass()
    await phone.pass()
    expect(await notes()).toEqual({ ...START, 'Inbox/plan.md': 'once', 'Inbox/new.md': 'new' })
    await remote.refresh('v')
    // Four notes, one edit, one new file.
    expect(remote.index('v', 0)!.sequence).toBe(6)
    expect(mac.open()).toEqual([])
    expect(phone.open()).toEqual([])
  })

  it('asks no one when this device was only behind', async () => {
    const { mac, person, zotly, device, notes } = await synced()
    const phone = device('phone')
    await phone.pass()
    await zotly.write('Inbox/plan.md', 'newer')
    await mac.pass()
    await person.edit('Inbox/plan.md', 'newer still')
    // The phone's sync ran before the Mac's change arrived.
    await phone.passWithoutSync()
    expect(phone.open().filter((open) => open.startsWith('conflict'))).toEqual([])
    await phone.pass()
    expect((await notes())['Inbox/plan.md']).toBe('newer still')
  })

  it('waits for a file that is still being saved, and asks before emptying a note', async () => {
    const { mac, person, notes } = await synced()
    const file = await person.edit('Inbox/plan.md', 'half')
    file.modifiedTime = new Date().toISOString()
    await mac.pass()
    expect((await notes())['Inbox/plan.md']).toBe('# Plan')
    expect(mac.open()).toEqual(['wait Inbox/plan.md'])
    await mac.pass({ now: () => Date.now() + 30_000 })
    expect((await notes())['Inbox/plan.md']).toBe('half')
    await person.edit('Inbox/list.md', '')
    await mac.pass()
    expect((await notes())['Inbox/list.md']).toBe('- milk')
    expect(mac.open()).toEqual(['conflict Inbox/list.md'])
  })

  it('works while Drive has no checksum for it yet', async () => {
    const { mac, person, notes, fake, zotly, tree } = await synced()
    const file = await person.edit('Inbox/plan.md', 'unhashed')
    fake.unhashed.add(file.id)
    await mac.pass()
    expect((await notes())['Inbox/plan.md']).toBe('unhashed')
    // And an edit Zotly cannot see is not written over.
    const other = await person.edit('Inbox/list.md', 'mine')
    fake.unhashed.add(other.id)
    await zotly.write('Inbox/list.md', 'ours')
    await mac.pass()
    expect(tree()['Inbox/list.md']).toBe('mine')
  })
})

describe('a file added to the Drive folder', () => {
  it('becomes a note, new folders and all, and then follows it', async () => {
    const { mac, person, notes, tree, zotly } = await synced()
    const file = await person.add('Trips/2027/japan.md', 'tickets')
    await person.add('assets/photo.png', new Uint8Array([0x89, 0x50, 0xff, 0x00]), 'image/png')
    expect((await mac.pass()).brought).toBe(2)
    expect(await notes()).toEqual({ ...START, 'Trips/2027/japan.md': 'tickets', 'assets/photo.png': '\x89P\xff\x00' })
    await zotly.write('Trips/2027/japan.md', 'tickets, hotel')
    await mac.pass()
    expect(new TextDecoder().decode(file.body)).toBe('tickets, hotel')
    await zotly.move('Trips/2027/japan.md', 'Trips/japan.md')
    await mac.pass()
    expect(tree()['Trips/japan.md']).toBe('tickets, hotel')
    expect(tree()['Trips/2027/japan.md']).toBeUndefined()
    await zotly.remove('Trips/japan.md')
    await mac.pass()
    // In Drive's trash, as with Zotly's own files.
    expect(file.trashed).toBe(true)
  })

  it('comes in when it was there before Zotly was', async () => {
    const place = await setup()
    await place.person.add('Old/diary.md', 'from before')
    await place.person.add('same.md', 'the same')
    await place.person.add('other.md', 'mine')
    await place.zotly.write('same.md', 'the same')
    await place.zotly.write('other.md', 'the note')
    const mac = place.device()
    await mac.pass()
    expect(await place.notes()).toEqual({ 'Old/diary.md': 'from before', 'same.md': 'the same', 'other.md': 'the note' })
    expect(mac.open()).toEqual(['conflict other.md'])
    expect(place.fake.named('same.md').filter((file) => !file.trashed)).toHaveLength(1)
    await mac.settle('both')
    await mac.pass()
    await mac.pass()
    expect(await place.notes()).toMatchObject({ 'other.md': 'mine', 'other (this Mac).md': 'the note' })
  })

  it('counts as an edit when an editor saved a new file in the old one’s place', async () => {
    const { mac, person, notes, tree } = await synced()
    await person.trash('Inbox/plan.md')
    await person.add('Inbox/plan.md', 'saved the other way')
    await mac.pass()
    expect((await notes())['Inbox/plan.md']).toBe('saved the other way')
    expect(tree()['Inbox/plan.md']).toBe('saved the other way')
    expect(mac.open()).toEqual([])
  })

  it('asks when a note of that name says something else', async () => {
    const { mac, person, notes, live } = await synced()
    await person.add('Inbox/plan.md', 'another plan')
    await mac.pass()
    expect((await notes())['Inbox/plan.md']).toBe('# Plan')
    expect(mac.open()).toEqual(['conflict Inbox/plan.md'])
    await mac.settle('remote')
    // A later note makes the copy look at everything again.
    await mac.pass({ now: () => Date.now() + DAY + 1 })
    expect((await notes())['Inbox/plan.md']).toBe('another plan')
    expect(live().filter((file) => file.name === 'plan.md').map((file) => new TextDecoder().decode(file.body))).toEqual(['another plan'])
  })

  it('comes in one at a time when two have the same name', async () => {
    const { mac, person, notes } = await synced()
    await person.add('twice.md', 'one')
    await person.add('twice.md', 'two')
    await mac.pass()
    await mac.pass()
    expect(['one', 'two']).toContain((await notes())['twice.md'])
    expect(mac.open()).toEqual(['conflict twice.md'])
  })

  it('uses the vault’s own folder when only the case or the accents differ', async () => {
    const { mac, person, notes, zotly, tree } = await synced()
    await zotly.write('Café/menu.md', 'menu')
    await mac.pass()
    await person.add('inbox/lower.md', 'lower')
    await person.add('Cafe\u0301/prices.md', 'prices')
    await mac.pass()
    expect(Object.keys(await notes()).sort()).toEqual([...Object.keys(START), 'Café/menu.md', 'Café/prices.md', 'Inbox/lower.md'].sort())
    await mac.pass({ now: () => Date.now() + DAY + 1 })
    expect(tree()).toMatchObject({ 'Inbox/lower.md': 'lower', 'Café/prices.md': 'prices' })
  })

  it('leaves out what is no note, and says which', async () => {
    const { mac, person, notes, folder, client, fake } = await synced()
    await person.add('.DS_Store', 'x')
    await person.add('Inbox/~$plan.docx', 'x')
    await person.add('Inbox/plan.md.sb-1a2b3c4d-Ab12Cd', 'x')
    await person.add('.zennotes/vault.json', '{}')
    await person.add('Inbox/why?.md', 'x')
    await person.add('Inbox/b.md', 'fine')
    ;(await person.add('slash.md', 'x')).name = 'a/b.md'
    await person.add('Inbox', 'a file named as a folder')
    await person.add('Bad: folder/one.md', 'x')
    await person.add('Bad: folder/two.md', 'x')
    ;(await person.add('locked.md', 'x')).canEdit = false
    await person.add('Budget', '', 'application/vnd.google-apps.spreadsheet')
    await person.add('Shortcut', '', 'application/vnd.google-apps.shortcut')
    await person.add('virus.md', 'x')
    fake.flagged.add('virus.md')
    const other = await folder('Other vault')
    await client.createFolder('.zotly', other)
    await person.add('Other vault/theirs.md', 'not ours')
    await mac.pass()
    expect(await notes()).toEqual({ ...START, 'Inbox/b.md': 'fine' })
    expect(mac.open()).toEqual(
      ['native Budget', 'refused Bad: folder', 'refused Inbox', 'refused Inbox/why?.md', 'refused a/b.md', 'refused locked.md', 'refused virus.md'].sort()
    )
    // The same from a look at everything.
    await mac.pass({ now: () => Date.now() + DAY + 1 })
    expect(await notes()).toEqual({ ...START, 'Inbox/b.md': 'fine' })
    expect(mac.open()).toHaveLength(7)
    // A better name lets it in.
    ;(await person.find('Bad: folder/one.md')).parents = [await folder('Inbox')]
    await mac.pass()
    expect(await notes()).toMatchObject({ 'Inbox/one.md': 'x' })
  })

  it('never takes in the stand-in folder for older builds or the sync data', async () => {
    const { mac, client, notes } = await synced()
    const standIn = await client.createFolder('zotly', ROOT, { zotlyRole: 'moved' })
    await client.createFile('Safe-to-delete.txt', standIn.id, bytes('x'), 'text/plain')
    await mac.pass()
    await mac.pass({ now: () => Date.now() + DAY + 1 })
    expect(await notes()).toEqual(START)
    expect(mac.open()).toEqual([])
  })

  it('leaves a large file on a phone to a computer', async () => {
    const { mac, person, notes, device } = await synced()
    const phone = device('phone', { maxBytes: 100 })
    await phone.pass()
    await person.add('talk.txt', 'x'.repeat(500))
    await phone.pass()
    expect(phone.open()).toEqual(['large talk.txt'])
    await mac.pass()
    expect((await notes())['talk.txt']).toHaveLength(500)
  })

  it('brings many in in parts on a phone', async () => {
    const { person, notes, device } = await synced()
    const phone = device('phone', { maxItems: 10 })
    await phone.pass()
    for (let i = 0; i < 23; i += 1) await person.add(`Many/${i}.md`, `n${i}`)
    expect(await phone.pass()).toMatchObject({ state: 'partial', brought: 10 })
    expect((await phone.pass()).brought).toBe(10)
    expect(await phone.pass()).toMatchObject({ state: 'done', brought: 3 })
    expect(Object.keys(await notes())).toHaveLength(27)
  })

  it('goes on after being cut off between the note and its marks', async () => {
    const { mac, person, notes, fake, live } = await synced()
    await person.add('new.md', 'new')
    await person.edit('root.md', 'root 2')
    const real = fake.fetchImplementation
    const cut = new GoogleDriveClient(async () => 'token', {
      sleep: async () => undefined,
      fetchImplementation: async (url, init) => {
        if (init?.method === 'PATCH' && String(init.body).includes('zotlyPath')) throw new TypeError('offline')
        return real(url, init)
      }
    })
    const store = createGoogleDriveReadableCopyStore({ client: cut, pickedFolderId: ROOT, folderName: 'Notes', vaultId: 'v', source: 'me', sleep: async () => undefined })
    await expect(mac.pass({ store })).rejects.toThrow('offline')
    expect(await notes()).toMatchObject({ 'new.md': 'new', 'root.md': 'root 2' })
    await mac.pass()
    await mac.pass()
    expect(await notes()).toEqual({ ...START, 'new.md': 'new', 'root.md': 'root 2' })
    expect(live().filter((file) => file.name === 'new.md')).toHaveLength(1)
    expect(mac.open()).toEqual([])
  })
})

describe('moves, copies and deletes made in Drive', () => {
  it('moves the note when its file is renamed or moved, edited or not', async () => {
    const { mac, person, notes, tree, folder, zotly } = await synced()
    ;(await person.find('Inbox/plan.md')).name = 'plan 2027.md'
    const list = await person.edit('Inbox/list.md', '- milk\n- tea')
    list.parents = [await folder('Archive')]
    await mac.pass()
    const wanted = { 'Inbox/plan 2027.md': '# Plan', 'Archive/list.md': '- milk\n- tea', 'Projects/idée.md': 'idée', 'root.md': 'root' }
    expect(await notes()).toEqual(wanted)
    await zotly.write('Archive/list.md', 'on from here')
    await mac.pass({ now: () => Date.now() + DAY + 1 })
    expect(tree()).toEqual({ ...wanted, 'Archive/list.md': 'on from here' })
  })

  it('moves a whole folder’s notes when the folder is renamed', async () => {
    const { mac, fake, notes, tree } = await synced()
    fake.named('Inbox')[0].name = 'Entrada'
    await mac.pass()
    const wanted = { 'Entrada/plan.md': '# Plan', 'Entrada/list.md': '- milk', 'Projects/idée.md': 'idée', 'root.md': 'root' }
    expect(await notes()).toEqual(wanted)
    await mac.pass({ now: () => Date.now() + DAY + 1 })
    expect(tree()).toEqual(wanted)
  })

  it('asks after a move when both also changed the words', async () => {
    const { mac, person, notes, zotly } = await synced()
    ;(await person.edit('Inbox/plan.md', 'theirs')).name = 'moved.md'
    await zotly.write('Inbox/plan.md', 'ours')
    await mac.pass()
    await mac.pass()
    expect((await notes())['Inbox/moved.md']).toBe('ours')
    expect(mac.open()).toEqual(['conflict Inbox/moved.md'])
  })

  it('makes a new note of a copy made in Drive', async () => {
    const { mac, fake, notes, person } = await synced()
    const plan = await person.find('Inbox/plan.md')
    fake.files.set('copy', { ...plan, id: 'copy', name: 'Copy of plan.md', properties: { ...plan.properties }, createdTime: '2027-01-01T00:00:00.000Z' })
    await mac.pass()
    expect(await notes()).toEqual({ ...START, 'Inbox/Copy of plan.md': '# Plan' })
  })

  it('never deletes a note because its file or folder went', async () => {
    const { mac, person, fake, notes, tree } = await synced()
    await person.trash('Inbox/plan.md')
    fake.files.delete((await person.find('root.md')).id)
    fake.named('Projects')[0].trashed = true
    ;(await person.find('Inbox/list.md')).parents = ['root']
    await mac.pass()
    expect(await notes()).toEqual(START)
    await mac.pass({ now: () => Date.now() + DAY + 1 })
    expect(await notes()).toEqual(START)
    expect(tree()).toEqual(START)
  })
})

describe('looking for changes in Drive', () => {
  it('takes one request when nothing changed, and none of Zotly’s own writes for a change', async () => {
    const { mac, zotly, fake } = await synced()
    await mac.pass()
    let before = fake.requests.length
    await mac.pass()
    // The log's listing (the sync), and the change list.
    expect(fake.requests.length - before).toBeLessThanOrEqual(2)
    await zotly.write('Inbox/plan.md', 'from Zotly')
    await mac.pass()
    before = fake.requests.length
    expect((await mac.pass()).state).toBe('nothing')
    expect(fake.requests.slice(before).filter((request) => !request.startsWith('GET'))).toEqual([])
  })

  it('looks at everything when Drive forgot the place, or the sign-in is another', async () => {
    const { mac, person, fake, notes } = await synced()
    await person.edit('Inbox/plan.md', 'found anyway')
    fake.forgetChanges()
    await mac.pass()
    expect((await notes())['Inbox/plan.md']).toBe('found anyway')
  })

  it('leaves the vault alone without a source, as before', async () => {
    const { device, person, notes } = await synced()
    await person.edit('Inbox/plan.md', 'mine')
    await device('old', { source: null }).pass({ now: () => Date.now() + DAY + 1 })
    expect(await notes()).toEqual(START)
  })

  it('is safe beside a device with an older build', async () => {
    const { mac, device, person, notes, zotly, tree } = await synced()
    const old = device('old', { source: null })
    await old.pass()
    await person.add('Inbox/new.md', 'new')
    await person.edit('Inbox/plan.md', 'edited')
    await old.pass({ now: () => Date.now() + DAY + 1 })
    await mac.pass({ now: () => Date.now() + DAY + 2 })
    await zotly.write('root.md', 'root 2')
    await old.pass({ now: () => Date.now() + 2 * DAY + 3 })
    await mac.pass({ now: () => Date.now() + 2 * DAY + 4 })
    const wanted = { ...START, 'Inbox/new.md': 'new', 'Inbox/plan.md': 'edited', 'root.md': 'root 2' }
    expect(await notes()).toEqual(wanted)
    expect(tree()).toEqual(wanted)
    expect(mac.open()).toEqual([])
  })

  it('makes no folder of its own out of a folder without files', async () => {
    const { mac, folder, notes, live } = await synced()
    await folder('Empty/deeper')
    await mac.pass()
    expect(await notes()).toEqual(START)
    expect(live().filter((file) => file.mimeType === GOOGLE_DRIVE_FOLDER_MIME && file.name === 'Empty')).toHaveLength(1)
  })
})

describe('people and Zotly changing things at once', () => {
  // Each step is a random act by someone, with passes by two devices mixed
  // in at random; every text is written once, so a lost one shows.
  const seeds = Number(process.env.INCOMING_SEEDS ?? 6)
  const first = Number(process.env.INCOMING_FROM ?? 1)
  for (let seed = first; seed < first + seeds; seed += 1) {
    it(`loses no one’s words (${seed})`, async () => {
      let state = seed * 7919
      const random = (n: number) => {
        state = (Math.imul(state, 1103515245) + 12345) & 0x7fffffff
        return (state >> 8) % n
      }
      const { fake, zotly, notes, tree, device, person, folder, live, mac } = await synced()
      const phone = device('phone')
      const gone = new Set<string>()
      const trashed = new Set<string>()
      const written = new Set<string>(Object.values(START))
      const names = ['Inbox/plan.md', 'Inbox/list.md', 'Projects/idée.md', 'root.md', 'Inbox/x.md', 'Projects/y.md', 'z.md']
      const text = (file: { body: Uint8Array }) => new TextDecoder().decode(file.body)
      let now = Date.now()
      let count = 0
      const log: string[] = []
      const drivefiles = () => live().filter((file) => file.mimeType !== GOOGLE_DRIVE_FOLDER_MIME && file.name.endsWith('.md') && file.properties)
      for (let i = 0; i < 30; i += 1) {
        const act = random(12)
        const path = names[random(names.length)]
        const words = `${act < 4 ? 'zotly' : 'person'} ${(count += 1)}`
        const current = await notes()
        if (act < 2) {
          if (current[path] !== undefined) gone.add(current[path])
          written.add(words)
          await zotly.write(path, words)
          log.push(`zotly writes ${path}: ${words}`)
        } else if (act === 2 && current[path] !== undefined) {
          const to = names[random(names.length)]
          if (current[to] !== undefined) continue
          await zotly.move(path, to)
          log.push(`zotly moves ${path} to ${to}`)
        } else if (act === 3 && current[path] !== undefined && random(2)) {
          gone.add(current[path])
          await zotly.remove(path)
          log.push(`zotly deletes ${path}`)
        } else if (act === 4 || act === 5) {
          const files = drivefiles()
          if (!files.length) continue
          const file = files[random(files.length)]
          gone.add(text(file))
          written.add(words)
          file.body = bytes(words)
          log.push(`person edits ${file.name}: ${words}`)
        } else if (act === 6) {
          written.add(words)
          await person.add(path, words)
          log.push(`person adds ${path}: ${words}`)
        } else if (act === 7) {
          const files = drivefiles()
          if (!files.length) continue
          const file = files[random(files.length)]
          if (random(2)) file.parents = [await folder(['Inbox', 'Projects', 'Elsewhere'][random(3)])]
          else file.name = `${file.name.replace('.md', '')} r${count}.md`
          log.push(`person moves a file to ${file.name}`)
        } else if (act === 8 && random(2)) {
          const files = drivefiles()
          if (!files.length) continue
          const file = files[random(files.length)]
          // Their own words that Zotly never saw go when they throw them away.
          // So do a note's, once a file of theirs has its place: that is how
          // some editors save.
          trashed.add(text(file))
          if (!Object.values(current).includes(text(file))) gone.add(text(file))
          file.trashed = true
          log.push(`person trashes ${file.name}`)
        } else if (act === 9) {
          await Promise.all([mac.pass({ now: () => now }), phone.pass({ now: () => now })])
          log.push('both pass')
        } else {
          await (random(2) ? mac : phone).pass({ now: () => now })
          log.push('one passes')
        }
      }
      for (let i = 0; i < 6; i += 1) {
        now += DAY + 1
        await mac.pass({ now: () => now })
        await phone.pass({ now: () => now })
      }
      const [inNotes, inDrive] = [await notes(), tree()]
      const there = new Set([...Object.values(inNotes), ...live().map((file) => text(file))])
      const lost = [...written].filter((words) => !gone.has(words) && !trashed.has(words) && !there.has(words))
      expect({ lost, log: lost.length ? log : [] }).toEqual({ lost: [], log: [] })
      // What no one has to decide is the same on both sides.
      const asked = new Set((mac.state()?.open ?? []).map((open) => open.path))
      expect([...asked].filter((path) => !mac.open().includes(`conflict ${path}`))).toEqual([])
      for (const path of new Set([...Object.keys(inNotes), ...Object.keys(inDrive)])) {
        if (!asked.has(path)) expect({ path, text: inDrive[path], log }).toEqual({ path, text: inNotes[path], log })
      }
      expect(phone.open()).toEqual(mac.open())
      expect(fake.files.size).toBeGreaterThan(0)
    }, 30_000)
  }
})
