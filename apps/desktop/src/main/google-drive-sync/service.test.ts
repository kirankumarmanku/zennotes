import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { createMemoryS3ObjectStore, type S3ObjectStore } from '@zennotes/shared-domain/s3-object-store'
import { createFakeDrive } from '@zennotes/shared-domain/google-drive-fake'
import { SyncTargetLock } from '@zennotes/shared-domain/sync-target-lock'
import type { S3SyncSecrets } from '@zennotes/shared-domain/s3-sync-host-service'
import { S3SyncService } from '../s3-sync/service'
import { GoogleDriveSyncService } from './service'

const dirs: string[] = []
async function tempDir(): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'zn-gdrive-'))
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
    expect(drive.named('zotly')[0].parents).toEqual(['notes-folder'])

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
    drive.named('zotly')[0].parents = ['root']
    await writeFile(path.join(mac.root, 'a.md'), 'a edited on the Mac\n')

    expect((await mac.drive!.sync(mac.root)).conflicts).toBe(0)
    expect(await readFile(path.join(mac.root, 'b.md'), 'utf8')).toBe('b\n')
    expect(drive.named('zotly').filter((folder) => folder.parents[0] === 'notes-folder')).toHaveLength(1)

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
})
