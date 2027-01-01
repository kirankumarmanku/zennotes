import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { createMemoryS3ObjectStore, type S3ObjectStore } from '@zennotes/shared-domain/s3-object-store'
import { createFakeDrive } from '@zennotes/shared-domain/google-drive-fake'
import { SyncTargetLock } from '@zennotes/shared-domain/sync-target-lock'
import type { S3SyncSecrets } from '@zennotes/shared-domain/s3-sync-host-service'
import { createGoogleDriveObjectStore } from '@zennotes/shared-domain/google-drive-object-store'
import { createS3SyncRemote } from '@zennotes/shared-domain/s3-sync-remote'
import { S3SyncService } from '../s3-sync/service'
import { GoogleDriveSyncService } from './service'

const dirs: string[] = []
async function tempDir(): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'zn-gdrive-'))
  dirs.push(dir)
  return dir
}
afterEach(async () => {
  // A pass over the Drive folder may still be writing down where it is.
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })))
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

/** Plays the browser: answers Google's page by sending the person back to the loopback address. */
function browser(code: string) {
  const opened: string[] = []
  return {
    opened,
    async openExternal(url: string) {
      opened.push(url)
      const page = new URL(url)
      const back = new URL(page.searchParams.get('redirect_uri')!)
      back.searchParams.set('code', code)
      back.searchParams.set('state', page.searchParams.get('state')!)
      // Not awaited: the real browser answers on its own time.
      void fetch(back).catch(() => undefined)
    }
  }
}

async function computer(options: {
  drive?: ReturnType<typeof createFakeDrive>
  bucket?: S3ObjectStore
  code?: string
}) {
  const root = await tempDir()
  const lock = new SyncTargetLock()
  const s3 = options.bucket
    ? new S3SyncService({
        storageDirectory: await tempDir(),
        secrets: memorySecrets(),
        createStore: () => options.bucket!,
        withWindowSync: (vaultRoot, run) => lock.run(vaultRoot, run)
      })
    : null
  const google = browser(options.code ?? 'code-1')
  const driveStorage = await tempDir()
  const driveSecrets = memorySecrets()
  const drive = options.drive
    ? new GoogleDriveSyncService({
        storageDirectory: driveStorage,
        secrets: driveSecrets,
        oauth: { clientId: 'client.apps.googleusercontent.com', clientSecret: 'not-secret' },
        openExternal: google.openExternal,
        readableCopy: { minIntervalMs: 0 },
        fetchImplementation: options.drive.fetchImplementation,
        withRun: (vaultRoot, run) => lock.run(vaultRoot, run)
      })
    : null
  return { root, s3, drive, google, driveStorage, driveSecrets }
}

const bucketInput = {
  bucket: 'kiran-notes',
  region: 'us-east-1',
  endpoint: null,
  prefix: 'zotly/',
  forcePathStyle: false,
  accessKeyId: 'AKIAEXAMPLEKEY',
  secretAccessKey: 'secret-for-tests',
  vaultName: 'Notes'
}

describe('GoogleDriveSyncService', () => {
  it('signs in through the loopback page, lists folders and syncs a vault with the picked folder', async () => {
    const drive = createFakeDrive({ rootId: 'notes-folder' })
    drive.files.get('notes-folder')!.parents = ['root']
    const mac = await computer({ drive, code: 'mac' })
    expect((await mac.drive!.status(mac.root)).signedIn).toBe(false)

    await mac.drive!.signInWithGoogle(mac.root)
    const page = new URL(mac.google.opened[0])
    expect(page.searchParams.get('scope')).toBe('https://www.googleapis.com/auth/drive')
    expect(page.searchParams.get('code_challenge_method')).toBe('S256')
    expect(page.searchParams.get('access_type')).toBe('offline')
    const exchange = drive.tokenRequests.find((request) => request.grant_type === 'authorization_code')!
    expect(exchange.code_verifier).toBeTruthy()
    expect(exchange.client_secret).toBe('not-secret')
    const signedIn = await mac.drive!.status(mac.root)
    expect(signedIn).toMatchObject({ signedIn: true, account: 'kiran@example.com', configured: false })

    expect((await mac.drive!.listFolders(mac.root, 'root')).map((folder) => folder.name)).toEqual(['Picked'])

    await writeFile(path.join(mac.root, 'hello.md'), '# Hello from the Mac\n')
    const first = await mac.drive!.connect(mac.root, { folderId: 'notes-folder', vaultName: 'Notes' })
    expect(first.pushed).toBe(1)
    const status = await mac.drive!.status(mac.root)
    expect(status).toMatchObject({ configured: true, folderName: 'Picked', vaultName: 'Notes', lastError: null })
    expect(drive.named('.zotly')[0].parents).toEqual(['notes-folder'])
    expect(drive.named('zotly')).toHaveLength(0)

    // A second computer, its own sign-in, the same folder and vault name.
    const other = await computer({ drive, code: 'other' })
    await other.drive!.signInWithGoogle(other.root)
    const second = await other.drive!.connect(other.root, { folderId: 'notes-folder', vaultName: 'Notes' })
    expect(second.pulled).toBe(1)
    expect(await readFile(path.join(other.root, 'hello.md'), 'utf8')).toBe('# Hello from the Mac\n')
  })

  it('treats the picked folder as the vault, whatever each device calls its vault', async () => {
    const drive = createFakeDrive({ rootId: 'notes-folder' })
    drive.files.get('notes-folder')!.parents = ['root']
    const mac = await computer({ drive, code: 'mac' })
    await mac.drive!.signInWithGoogle(mac.root)
    await writeFile(path.join(mac.root, 'meeting.md'), 'Latest from the Mac\n')
    await mac.drive!.connect(mac.root, { folderId: 'notes-folder', vaultName: 'personal 2' })

    const other = await computer({ drive, code: 'other' })
    await other.drive!.signInWithGoogle(other.root)
    await other.drive!.connect(other.root, { folderId: 'notes-folder', vaultName: 'Personal-Zen' })
    expect(await readFile(path.join(other.root, 'meeting.md'), 'utf8')).toBe('Latest from the Mac\n')
    expect(drive.named('vaults')).toHaveLength(1)
    expect(drive.named('personal-zen')).toHaveLength(0)
  })

  for (const choice of ['local', 'remote', 'both'] as const) {
    it(`settles a conflict the other device kept editing after it began: ${choice}`, async () => {
      const drive = createFakeDrive({ rootId: 'notes-folder' })
      drive.files.get('notes-folder')!.parents = ['root']
      const mac = await computer({ drive, code: 'mac' })
      await mac.drive!.signInWithGoogle(mac.root)
      await mkdir(path.join(mac.root, '.obsidian', 'plugins', 'make-md'), { recursive: true })
      await writeFile(path.join(mac.root, '.obsidian', 'plugins', 'make-md', 'data.json'), '{"open":"a"}\n')
      await mac.drive!.connect(mac.root, { folderId: 'notes-folder', vaultName: 'personal 2' })
      const phone = await computer({ drive, code: 'phone' })
      await phone.drive!.signInWithGoogle(phone.root)
      await phone.drive!.connect(phone.root, { folderId: 'notes-folder', vaultName: 'Notes' })
      const file = (device: typeof mac) => path.join(device.root, '.obsidian', 'plugins', 'make-md', 'data.json')

      await writeFile(file(phone), '{"open":"phone"}\n')
      await writeFile(file(mac), '{"open":"mac 1"}\n')
      await mac.drive!.sync(mac.root)
      expect((await phone.drive!.sync(phone.root)).conflicts).toBe(1)
      // The Mac changes the file again while the phone's question waits.
      await writeFile(file(mac), '{"open":"mac 2"}\n')
      await mac.drive!.sync(mac.root)
      await phone.drive!.sync(phone.root)

      const [conflict] = (await phone.drive!.status(phone.root)).conflicts
      expect(conflict.path).toBe('.obsidian/plugins/make-md/data.json')
      expect(await phone.drive!.conflictPreview(phone.root, conflict.id)).toMatchObject({
        local: { text: '{"open":"phone"}\n' },
        remote: { text: '{"open":"mac 2"}\n' }
      })
      await phone.drive!.resolveConflict(phone.root, conflict.id, choice)
      expect((await phone.drive!.status(phone.root)).conflicts).toEqual([])
      await phone.drive!.sync(phone.root)
      await mac.drive!.sync(mac.root)
      const kept = choice === 'local' ? '{"open":"phone"}\n' : '{"open":"mac 2"}\n'
      for (const device of [phone, mac]) {
        expect(await readFile(file(device), 'utf8')).toBe(kept)
      }
      if (choice === 'both') {
        const copies = (await readdir(path.join(phone.root, '.obsidian', 'plugins', 'make-md'))).filter((name) => name !== 'data.json')
        expect(copies).toHaveLength(1)
        expect(await readFile(path.join(phone.root, '.obsidian', 'plugins', 'make-md', copies[0]), 'utf8')).toBe('{"open":"phone"}\n')
      }
    })
  }

  it('leaves each device’s Obsidian window layout out of sync, deleting none', async () => {
    const drive = createFakeDrive({ rootId: 'notes-folder' })
    drive.files.get('notes-folder')!.parents = ['root']
    const mac = await computer({ drive, code: 'mac' })
    await mac.drive!.signInWithGoogle(mac.root)
    await mkdir(path.join(mac.root, '.obsidian'))
    await writeFile(path.join(mac.root, '.obsidian', 'workspace.json'), 'mac layout\n')
    await writeFile(path.join(mac.root, '.obsidian', 'app.json'), '{}\n')
    await mac.drive!.connect(mac.root, { folderId: 'notes-folder', vaultName: 'personal 2' })
    const phone = await computer({ drive, code: 'phone' })
    await phone.drive!.signInWithGoogle(phone.root)
    await mkdir(path.join(phone.root, '.obsidian'))
    await writeFile(path.join(phone.root, '.obsidian', 'workspace.json'), 'phone layout\n')
    await phone.drive!.connect(phone.root, { folderId: 'notes-folder', vaultName: 'Notes' })
    await writeFile(path.join(phone.root, '.obsidian', 'workspace.json'), 'phone layout 2\n')
    await phone.drive!.sync(phone.root)
    await mac.drive!.sync(mac.root)
    expect(await readFile(path.join(mac.root, '.obsidian', 'workspace.json'), 'utf8')).toBe('mac layout\n')
    expect(await readFile(path.join(phone.root, '.obsidian', 'workspace.json'), 'utf8')).toBe('phone layout 2\n')
    expect(await readFile(path.join(phone.root, '.obsidian', 'app.json'), 'utf8')).toBe('{}\n')
    expect(drive.tree()['.obsidian/workspace.json']).toBeUndefined()
    expect((await phone.drive!.status(phone.root)).conflicts).toEqual([])
  })

  it('moves a device on another vault in the folder to the folder’s vault, keeping edits on both', async () => {
    const drive = createFakeDrive({ rootId: 'notes-folder' })
    drive.files.get('notes-folder')!.parents = ['root']
    const record = () => drive.named('folder.json')[0]
    const phone = await computer({ drive, code: 'phone' })
    await phone.drive!.signInWithGoogle(phone.root)
    await writeFile(path.join(phone.root, 'meeting.md'), 'v1\n')
    await writeFile(path.join(phone.root, 'other.md'), 'o1\n')
    await phone.drive!.connect(phone.root, { folderId: 'notes-folder', vaultName: 'Personal-Zen' })

    // As builds before the folder record left it: the Mac on its own vault.
    record().body = new TextEncoder().encode(JSON.stringify({ format: 1, vault_id: 'personal-2', name: 'personal-2' }))
    const mac = await computer({ drive, code: 'mac' })
    await mac.drive!.signInWithGoogle(mac.root)
    await writeFile(path.join(mac.root, 'meeting.md'), 'v1\n')
    await writeFile(path.join(mac.root, 'other.md'), 'o1\n')
    await mac.drive!.connect(mac.root, { folderId: 'notes-folder', vaultName: 'personal-2' })
    drive.files.delete(record().id)

    await writeFile(path.join(mac.root, 'meeting.md'), 'v2 from the Mac\n')
    await writeFile(path.join(phone.root, 'other.md'), 'o2 from the phone\n')
    await mac.drive!.sync(mac.root)
    expect(JSON.parse(new TextDecoder().decode(record().body))).toMatchObject({ vault_id: 'personal-2' })

    const moved = await phone.drive!.sync(phone.root)
    expect(moved.conflicts).toBe(0)
    expect(await readFile(path.join(phone.root, 'meeting.md'), 'utf8')).toBe('v2 from the Mac\n')
    expect(await readFile(path.join(phone.root, 'other.md'), 'utf8')).toBe('o2 from the phone\n')
    expect((await phone.drive!.status(phone.root)).vaultName).toBe('personal-2')

    expect((await mac.drive!.sync(mac.root)).conflicts).toBe(0)
    expect(await readFile(path.join(mac.root, 'other.md'), 'utf8')).toBe('o2 from the phone\n')
    // The vault left behind stays as it was.
    expect(drive.named('personal-zen')).toHaveLength(1)
  })

  it('sends the notes up again when the folder is emptied by hand, deleting nothing on either device', async () => {
    const drive = createFakeDrive({ rootId: 'notes-folder' })
    drive.files.get('notes-folder')!.parents = ['root']
    const mac = await computer({ drive, code: 'mac' })
    await mac.drive!.signInWithGoogle(mac.root)
    await writeFile(path.join(mac.root, 'a.md'), 'a\n')
    await writeFile(path.join(mac.root, 'b.md'), 'b\n')
    await mac.drive!.connect(mac.root, { folderId: 'notes-folder', vaultName: 'personal-2' })
    const phone = await computer({ drive, code: 'phone' })
    await phone.drive!.signInWithGoogle(phone.root)
    await phone.drive!.connect(phone.root, { folderId: 'notes-folder', vaultName: 'Personal-Zen' })
    expect(await readFile(path.join(phone.root, 'b.md'), 'utf8')).toBe('b\n')

    // The person moves Zotly's folder out of the picked folder, as a backup.
    drive.named('.zotly')[0].parents = ['root']
    await writeFile(path.join(mac.root, 'a.md'), 'a edited on the Mac\n')

    expect((await mac.drive!.sync(mac.root)).conflicts).toBe(0)
    expect(await readFile(path.join(mac.root, 'b.md'), 'utf8')).toBe('b\n')
    expect(drive.named('.zotly').filter((folder) => folder.parents[0] === 'notes-folder')).toHaveLength(1)

    expect((await phone.drive!.sync(phone.root)).conflicts).toBe(0)
    expect(await readFile(path.join(phone.root, 'a.md'), 'utf8')).toBe('a edited on the Mac\n')
    expect(await readFile(path.join(phone.root, 'b.md'), 'utf8')).toBe('b\n')

    // A third device that picks the folder now gets everything.
    const laptop = await computer({ drive, code: 'laptop' })
    await laptop.drive!.signInWithGoogle(laptop.root)
    await laptop.drive!.connect(laptop.root, { folderId: 'notes-folder', vaultName: 'Anything' })
    expect(await readFile(path.join(laptop.root, 'a.md'), 'utf8')).toBe('a edited on the Mac\n')
    expect(await readFile(path.join(laptop.root, 'b.md'), 'utf8')).toBe('b\n')
  })

  it('stops a running sync when Disconnect is pressed, keeping the notes here', async () => {
    const drive = createFakeDrive({ rootId: 'notes-folder' })
    drive.files.get('notes-folder')!.parents = ['root']
    const mac = await computer({ drive, code: 'mac' })
    await mac.drive!.signInWithGoogle(mac.root)
    await writeFile(path.join(mac.root, 'a.md'), 'a\n')
    await mac.drive!.connect(mac.root, { folderId: 'notes-folder', vaultName: 'Notes' })

    // A long run: every new file in Drive waits until released.
    await writeFile(path.join(mac.root, 'b.md'), 'b\n')
    const release = drive.hold()
    const running = mac.drive!.sync(mac.root)
    const outcome = running.then(
      () => 'finished',
      (error: unknown) => (error instanceof Error ? error.message : String(error))
    )
    await new Promise((resolve) => setTimeout(resolve, 50))
    const started = Date.now()
    await mac.drive!.disconnect(mac.root)
    expect(Date.now() - started).toBeLessThan(2_000)
    expect(await outcome).toBe('Sync stopped.')
    expect(await mac.drive!.status(mac.root)).toMatchObject({ signedIn: false, configured: false })
    expect(await readFile(path.join(mac.root, 'a.md'), 'utf8')).toBe('a\n')
    expect(await readFile(path.join(mac.root, 'b.md'), 'utf8')).toBe('b\n')
    release()

    // And it can connect again, to the same or another folder.
    await mac.drive!.signInWithGoogle(mac.root)
    expect((await mac.drive!.connect(mac.root, { folderId: 'notes-folder', vaultName: 'Notes' })).conflicts).toBe(0)
  })

  it('refuses a new folder until the old one is disconnected, and signs out on disconnect', async () => {
    const drive = createFakeDrive({ rootId: 'notes-folder' })
    const mac = await computer({ drive })
    await mac.drive!.signInWithGoogle(mac.root)
    await mac.drive!.connect(mac.root, { folderId: 'notes-folder', vaultName: 'Notes' })
    await expect(mac.drive!.connect(mac.root, { folderId: 'another', vaultName: 'Notes' })).rejects.toThrow(
      /Disconnect Google Drive sync first/
    )
    await mac.drive!.disconnect(mac.root)
    expect(await mac.drive!.status(mac.root)).toMatchObject({ signedIn: false, configured: false })
    expect(drive.revoked.has('refresh-code-1')).toBe(true)
  })

  it('says the sign-in ended when Google revoked it, instead of failing quietly', async () => {
    const drive = createFakeDrive({ rootId: 'notes-folder' })
    const mac = await computer({ drive })
    await mac.drive!.signInWithGoogle(mac.root)
    await mac.drive!.connect(mac.root, { folderId: 'notes-folder', vaultName: 'Notes' })
    drive.revoked.add('refresh-code-1')
    // A fresh service, as after a restart: no cached access token.
    const restarted = new GoogleDriveSyncService({
      storageDirectory: mac.driveStorage,
      secrets: mac.driveSecrets,
      oauth: { clientId: 'client.apps.googleusercontent.com', clientSecret: 'not-secret' },
      openExternal: async () => undefined,
      fetchImplementation: drive.fetchImplementation
    })
    await expect(restarted.sync(mac.root)).rejects.toThrow(/Sign in to Google again/)
    expect((await restarted.status(mac.root)).lastError).toMatch(/Sign in to Google again/)
  })

  it('syncs one vault with a bucket and a Drive folder at once, carrying notes between them', async () => {
    const drive = createFakeDrive({ rootId: 'notes-folder' })
    const bucket = createMemoryS3ObjectStore()
    // The Mac syncs with both; a phone only with Drive; an old laptop only with S3.
    const mac = await computer({ drive, bucket, code: 'mac' })
    const phone = await computer({ drive, code: 'phone' })
    const laptop = await computer({ bucket })

    await writeFile(path.join(mac.root, 'plan.md'), 'from the Mac\n')
    await mac.s3!.save(mac.root, bucketInput)
    await mac.drive!.signInWithGoogle(mac.root)
    await mac.drive!.connect(mac.root, { folderId: 'notes-folder', vaultName: 'Notes' })

    await laptop.s3!.save(laptop.root, bucketInput)
    await phone.drive!.signInWithGoogle(phone.root)
    await phone.drive!.connect(phone.root, { folderId: 'notes-folder', vaultName: 'Notes' })
    expect(await readFile(path.join(laptop.root, 'plan.md'), 'utf8')).toBe('from the Mac\n')
    expect(await readFile(path.join(phone.root, 'plan.md'), 'utf8')).toBe('from the Mac\n')

    // A note written where only S3 reaches gets to the phone through the Mac.
    await writeFile(path.join(laptop.root, 'laptop.md'), 'from the laptop\n')
    await laptop.s3!.sync(laptop.root)
    await Promise.all([mac.s3!.sync(mac.root), mac.drive!.sync(mac.root)])
    await mac.drive!.sync(mac.root)
    await phone.drive!.sync(phone.root)
    expect(await readFile(path.join(phone.root, 'laptop.md'), 'utf8')).toBe('from the laptop\n')

    // And the other way.
    await writeFile(path.join(phone.root, 'phone.md'), 'from the phone\n')
    await phone.drive!.sync(phone.root)
    await mac.drive!.sync(mac.root)
    await mac.s3!.sync(mac.root)
    await laptop.s3!.sync(laptop.root)
    expect(await readFile(path.join(laptop.root, 'phone.md'), 'utf8')).toBe('from the phone\n')

    // The same note edited where only S3 reaches and where only Drive
    // reaches: the Mac keeps one, and the second run asks which to keep
    // instead of overwriting either.
    await writeFile(path.join(laptop.root, 'plan.md'), 'laptop edit\n')
    await writeFile(path.join(phone.root, 'plan.md'), 'phone edit\n')
    await laptop.s3!.sync(laptop.root)
    await phone.drive!.sync(phone.root)
    await mac.s3!.sync(mac.root)
    const run = await mac.drive!.sync(mac.root)
    expect(run.conflicts).toBe(1)
    expect(await readFile(path.join(mac.root, 'plan.md'), 'utf8')).toBe('laptop edit\n')
    const conflict = (await mac.drive!.status(mac.root)).conflicts[0]
    expect(conflict.path).toBe('plan.md')
    expect(await mac.drive!.conflictPreview(mac.root, conflict.id)).toMatchObject({
      path: 'plan.md',
      local: { text: 'laptop edit\n', deleted: false },
      remote: { text: 'phone edit\n', deleted: false }
    })
    await mac.drive!.resolveConflict(mac.root, conflict.id, 'both')
    await mac.drive!.sync(mac.root)
    await mac.s3!.sync(mac.root)
    await laptop.s3!.sync(laptop.root)
    await phone.drive!.sync(phone.root)
    for (const device of [mac, laptop, phone]) {
      const texts = new Set([
        await readFile(path.join(device.root, 'plan.md'), 'utf8').catch(() => ''),
        await readFile(path.join(device.root, 'plan (this computer).md'), 'utf8').catch(() => '')
      ])
      expect(texts).toEqual(new Set(['laptop edit\n', 'phone edit\n']))
    }
  })

  describe('the folder older builds named “zotly”', () => {
    /** What a build before the rename left: its folder under the old name. */
    async function olderFolder() {
      const drive = createFakeDrive({ rootId: 'notes-folder' })
      drive.files.get('notes-folder')!.parents = ['root']
      const mac = await computer({ drive, code: 'mac' })
      await mac.drive!.signInWithGoogle(mac.root)
      await mkdir(path.join(mac.root, 'Inbox'))
      await writeFile(path.join(mac.root, 'Inbox', 'a.md'), 'a\n')
      await writeFile(path.join(mac.root, 'b.md'), 'b\n')
      await mac.drive!.connect(mac.root, { folderId: 'notes-folder', vaultName: 'Notes' })
      await mac.drive!.copySettled(mac.root)
      const data = drive.named('.zotly')[0]
      data.name = 'zotly'
      data.properties = {}
      return { drive, mac, data }
    }
    /** An older build's view of the vault: by the old name only. */
    const olderDevice = (drive: ReturnType<typeof createFakeDrive>) =>
      createS3SyncRemote({
        store: createGoogleDriveObjectStore({
          rootFolderId: 'notes-folder',
          token: async () => 'token',
          fetchImplementation: drive.fetchImplementation,
          sleep: async () => undefined
        }),
        prefix: 'zotly/'
      })

    it('gets its new name in place, and every device goes on from where it was', async () => {
      const { drive, mac, data } = await olderFolder()
      const files = [...drive.files.values()].filter((file) => file.parents[0] === data.id).map((file) => file.id)
      await writeFile(path.join(mac.root, 'b.md'), 'b edited\n')
      expect(await mac.drive!.sync(mac.root)).toMatchObject({ pushed: 1, pulled: 0, conflicts: 0 })
      expect(data).toMatchObject({ name: '.zotly', trashed: false, parents: ['notes-folder'] })
      expect([...drive.files.values()].filter((file) => file.parents[0] === data.id).map((file) => file.id)).toEqual(files)

      const other = await computer({ drive, code: 'other' })
      await other.drive!.signInWithGoogle(other.root)
      expect(await other.drive!.connect(other.root, { folderId: 'notes-folder' })).toMatchObject({ pulled: 2, conflicts: 0 })
      expect(await readFile(path.join(other.root, 'b.md'), 'utf8')).toBe('b edited\n')
      // One stand-in, once: later runs make no more of them.
      await mac.drive!.sync(mac.root)
      expect(drive.named('zotly')).toHaveLength(1)
      expect(drive.named('.zotly')).toHaveLength(1)
      await mac.drive!.copySettled(mac.root)
      expect(drive.tree()).toMatchObject({ 'Inbox/a.md': 'a\n', 'b.md': 'b edited\n' })
    })

    it('stops an older build with an error rather than let it start a second vault', async () => {
      const { drive, mac } = await olderFolder()
      const before = olderDevice(drive)
      expect((await before.manifest('notes', {})).data).toHaveLength(2)
      await mac.drive!.sync(mac.root)

      const older = olderDevice(drive)
      const count = drive.files.size
      await expect(older.manifest('notes', {})).rejects.toThrow('Update-Zotly-on-this-device')
      await expect(older.changes('notes', 1, 200)).rejects.toThrow('Update-Zotly-on-this-device')
      await expect(
        older.mutate('notes', { mutations: [{ type: 'delete', operation_id: 'x', item_id: 'y', base_revision: 1 }] } as never)
      ).rejects.toThrow('Update-Zotly-on-this-device')
      expect(drive.files.size).toBe(count)
      // One that was already running keeps the ids it knows, so what it still
      // sends lands in the renamed folder, where the others read it.
      const item = (await before.manifest('notes', {})).data.find((entry) => entry.path === 'b.md')!
      await before.mutate('notes', { mutations: [{ type: 'move', operation_id: 'late', item_id: item.item_id, base_revision: item.revision, path: 'late.md' }] } as never)
      await mac.drive!.sync(mac.root)
      expect(await readFile(path.join(mac.root, 'late.md'), 'utf8')).toBe('b\n')
    })

    it('keeps working under the old name when Drive refuses the rename, and leaves nothing behind', async () => {
      const { drive, mac, data } = await olderFolder()
      drive.locked.add(data.id)
      await writeFile(path.join(mac.root, 'b.md'), 'b edited\n')
      expect(await mac.drive!.sync(mac.root)).toMatchObject({ pushed: 1, conflicts: 0 })
      expect(data.name).toBe('zotly')
      expect(drive.named('zotly').filter((folder) => !folder.trashed)).toEqual([data])
      drive.locked.clear()
      await mac.drive!.sync(mac.root)
      expect(data.name).toBe('.zotly')
    })

    it('leaves one stand-in when two devices rename at the same moment', async () => {
      const { drive, mac } = await olderFolder()
      const other = await computer({ drive, code: 'other' })
      await other.drive!.signInWithGoogle(other.root)
      await Promise.all([mac.drive!.sync(mac.root), other.drive!.connect(other.root, { folderId: 'notes-folder' })])
      await Promise.all([mac.drive!.sync(mac.root), other.drive!.sync(other.root)])
      expect(drive.named('.zotly').filter((folder) => !folder.trashed)).toHaveLength(1)
      expect(drive.named('zotly').filter((folder) => !folder.trashed)).toHaveLength(1)
      expect(await readFile(path.join(other.root, 'Inbox', 'a.md'), 'utf8')).toBe('a\n')
    })

    it('leaves a folder of the person’s own named zotly alone', async () => {
      const drive = createFakeDrive({ rootId: 'notes-folder' })
      drive.files.get('notes-folder')!.parents = ['root']
      const mac = await computer({ drive, code: 'mac' })
      drive.files.set('mine', { ...drive.files.get('notes-folder')!, id: 'mine', name: 'zotly', parents: ['notes-folder'] })
      await mac.drive!.signInWithGoogle(mac.root)
      await writeFile(path.join(mac.root, 'a.md'), 'a\n')
      await mac.drive!.connect(mac.root, { folderId: 'notes-folder', vaultName: 'Notes' })
      expect(drive.files.get('mine')).toMatchObject({ name: 'zotly', trashed: false })
      expect([...drive.files.values()].filter((file) => file.parents[0] === 'mine')).toEqual([])
      expect(drive.named('.zotly')).toHaveLength(1)
    })
  })

  describe('files the person adds or edits in the Drive folder', () => {
    async function pair() {
      const drive = createFakeDrive({ rootId: 'notes-folder' })
      drive.files.get('notes-folder')!.parents = ['root']
      const mac = await computer({ drive, code: 'mac' })
      const phone = await computer({ drive, code: 'phone' })
      await mac.drive!.signInWithGoogle(mac.root)
      await phone.drive!.signInWithGoogle(phone.root)
      await mkdir(path.join(mac.root, 'Inbox'))
      await writeFile(path.join(mac.root, 'Inbox', 'plan.md'), 'plan\n')
      await writeFile(path.join(mac.root, 'b.md'), 'b\n')
      await mac.drive!.connect(mac.root, { folderId: 'notes-folder', vaultName: 'Notes' })
      await mac.drive!.copySettled(mac.root)
      await phone.drive!.connect(phone.root, { folderId: 'notes-folder' })
      await phone.drive!.copySettled(phone.root)
      /** What the app does each minute. */
      const minute = async (device: typeof mac) => {
        const result = await device.drive!.sync(device.root)
        await device.drive!.copySettled(device.root)
        return result
      }
      const text = (device: typeof mac, name: string) => readFile(path.join(device.root, name), 'utf8').catch(() => null)
      const add = (name: string, body: string, parent = 'notes-folder') => {
        const id = `mine-${name}`
        drive.files.set(id, { ...drive.files.get('notes-folder')!, id, name, mimeType: 'text/markdown', parents: [parent], body: new TextEncoder().encode(body), properties: {}, createdTime: '2027-01-01T00:00:00.000Z' })
        return drive.files.get(id)!
      }
      const edit = (name: string, body: string) => {
        drive.named(name).find((file) => !file.trashed)!.body = new TextEncoder().encode(body)
      }
      return { drive, mac, phone, minute, text, add, edit }
    }

    it('reach the vault on every device, and stay in step', async () => {
      const { drive, mac, phone, minute, text, add, edit } = await pair()
      edit('plan.md', 'plan from Drive\n')
      add('new.md', 'new\n', drive.named('Inbox')[0].id)
      await minute(mac)
      await minute(mac)
      await minute(phone)
      for (const device of [mac, phone]) {
        expect(await text(device, 'Inbox/plan.md')).toBe('plan from Drive\n')
        expect(await text(device, 'Inbox/new.md')).toBe('new\n')
      }
      await writeFile(path.join(phone.root, 'Inbox', 'new.md'), 'new, from the phone\n')
      await minute(phone)
      await minute(mac)
      expect(drive.tree()).toMatchObject({ 'Inbox/new.md': 'new, from the phone\n', 'Inbox/plan.md': 'plan from Drive\n' })
      expect(await text(mac, 'Inbox/new.md')).toBe('new, from the phone\n')
      expect((await mac.drive!.status(mac.root)).conflicts).toEqual([])
      // The sign-in itself is not in what is kept about Drive's changes.
      expect(await readFile(path.join(mac.driveStorage, 'settings.json'), 'utf8')).not.toContain('refresh-mac')
    })

    it('never touch a note that has edits not sent yet: the engine asks', async () => {
      const { mac, minute, text, edit } = await pair()
      edit('plan.md', 'theirs\n')
      await minute(mac)
      await writeFile(path.join(mac.root, 'Inbox', 'plan.md'), 'ours, unsent\n')
      expect((await minute(mac)).conflicts).toBe(1)
      expect(await text(mac, 'Inbox/plan.md')).toBe('ours, unsent\n')
    })

    for (const choice of ['local', 'remote', 'both'] as const) {
      it(`wait in the conflict list when the note changed too: ${choice}`, async () => {
        const { drive, mac, phone, minute, text, edit } = await pair()
        edit('plan.md', 'theirs\n')
        await writeFile(path.join(mac.root, 'Inbox', 'plan.md'), 'ours\n')
        await minute(mac)
        await minute(phone)
        expect((await minute(mac)).conflicts).toBe(1)
        expect((await minute(phone)).conflicts).toBe(1)
        const [conflict] = (await mac.drive!.status(mac.root)).conflicts
        expect(conflict).toMatchObject({ path: 'Inbox/plan.md', kind: 'edit' })
        expect(await mac.drive!.conflictPreview(mac.root, conflict.id)).toMatchObject({
          path: 'Inbox/plan.md',
          local: { text: 'ours\n' },
          remote: { text: 'theirs\n' }
        })
        await mac.drive!.resolveConflict(mac.root, conflict.id, choice)
        expect((await mac.drive!.status(mac.root)).conflicts).toEqual([])
        await expect(mac.drive!.resolveConflict(mac.root, conflict.id, choice)).rejects.toThrow('already settled')
        await minute(mac)
        await minute(phone)
        await minute(phone)
        const kept = choice === 'local' ? 'ours\n' : 'theirs\n'
        for (const device of [mac, phone]) {
          expect(await text(device, 'Inbox/plan.md')).toBe(kept)
          expect(await text(device, 'Inbox/plan (this computer).md')).toBe(choice === 'both' ? 'ours\n' : null)
          expect((await device.drive!.status(device.root)).conflicts).toEqual([])
        }
        expect(drive.tree()['Inbox/plan.md']).toBe(kept)
      })
    }

    it('can be settled right after the app starts again', async () => {
      const { drive, mac, minute, text, edit } = await pair()
      edit('b.md', 'theirs\n')
      await writeFile(path.join(mac.root, 'b.md'), 'ours\n')
      await minute(mac)
      const restarted = new GoogleDriveSyncService({
        storageDirectory: mac.driveStorage,
        secrets: mac.driveSecrets,
        oauth: { clientId: 'client.apps.googleusercontent.com', clientSecret: 'not-secret' },
        openExternal: async () => undefined,
        readableCopy: { minIntervalMs: 0 },
        fetchImplementation: drive.fetchImplementation
      })
      const [conflict] = (await restarted.status(mac.root)).conflicts
      expect(await restarted.conflictPreview(mac.root, conflict.id)).toMatchObject({ local: { text: 'ours\n' }, remote: { text: 'theirs\n' } })
      await restarted.resolveConflict(mac.root, conflict.id, 'remote')
      await restarted.sync(mac.root)
      expect(await text(mac, 'b.md')).toBe('theirs\n')
    })

    it('leave every note where it is when files go from Drive', async () => {
      const { drive, mac, phone, minute, text } = await pair()
      drive.named('Inbox')[0].trashed = true
      drive.files.delete(drive.named('b.md')[0].id)
      await minute(mac)
      await minute(phone)
      await minute(mac)
      for (const device of [mac, phone]) {
        expect(await text(device, 'Inbox/plan.md')).toBe('plan\n')
        expect(await text(device, 'b.md')).toBe('b\n')
      }
    })

    it('go on to the bucket too when the vault syncs with both', async () => {
      const drive = createFakeDrive({ rootId: 'notes-folder' })
      const bucket = createMemoryS3ObjectStore()
      const mac = await computer({ drive, bucket, code: 'mac' })
      const laptop = await computer({ bucket })
      await writeFile(path.join(mac.root, 'plan.md'), 'plan\n')
      await mac.s3!.save(mac.root, bucketInput)
      await mac.drive!.signInWithGoogle(mac.root)
      await mac.drive!.connect(mac.root, { folderId: 'notes-folder', vaultName: 'Notes' })
      await mac.drive!.copySettled(mac.root)
      await laptop.s3!.save(laptop.root, bucketInput)
      drive.named('plan.md').find((file) => !file.trashed)!.body = new TextEncoder().encode('edited in Drive\n')
      await mac.drive!.sync(mac.root)
      await mac.drive!.copySettled(mac.root)
      await mac.drive!.sync(mac.root)
      await mac.s3!.sync(mac.root)
      await laptop.s3!.sync(laptop.root)
      expect(await readFile(path.join(laptop.root, 'plan.md'), 'utf8')).toBe('edited in Drive\n')
    })
  })

  it('keeps syncing, and says why, when the readable copy fails', async () => {
    const drive = createFakeDrive({ rootId: 'notes-folder' })
    drive.files.get('notes-folder')!.parents = ['root']
    const root = await tempDir()
    const google = browser('mac')
    const service = new GoogleDriveSyncService({
      storageDirectory: await tempDir(),
      secrets: memorySecrets(),
      oauth: { clientId: 'client.apps.googleusercontent.com', clientSecret: 'not-secret' },
      openExternal: google.openExternal,
      readableCopy: { minIntervalMs: 0 },
      fetchImplementation: async (input, init) => {
        const body = init?.body ? Buffer.from(init.body as Uint8Array).toString('latin1') : ''
        if (body.includes('zotlyPath')) {
          return new Response(JSON.stringify({ error: { message: 'Full', errors: [{ reason: 'storageQuotaExceeded' }] } }), { status: 403 })
        }
        return drive.fetchImplementation(input, init)
      }
    })
    await service.signInWithGoogle(root)
    await writeFile(path.join(root, 'a.md'), 'a\n')
    expect(await service.connect(root, { folderId: 'notes-folder', vaultName: 'Notes' })).toMatchObject({ pushed: 1 })
    await service.copySettled(root)
    const status = await service.status(root)
    expect(status).toMatchObject({ lastError: null, copy: { state: 'error', error: 'Your Google Drive is full, so Zotly could not save notes to it.' } })
    expect(status.lastSyncedAt).toBeTruthy()
  })
})
