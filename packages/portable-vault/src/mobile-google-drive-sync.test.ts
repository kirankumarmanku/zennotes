/**
 * Google Drive sync on a phone: sign-in through the system browser and the
 * app's URL scheme, a folder in a fake Drive, and a vault that syncs with a
 * bucket and the folder at once.
 */
import assert from 'node:assert/strict'
import { beforeEach, describe, it } from 'vitest'
import { createMemoryS3ObjectStore } from '@zennotes/shared-domain/s3-object-store'
import { createFakeDrive } from '@zennotes/shared-domain/google-drive-fake'
import { installTestHost, RecordingHttp, type TestHost } from '../test/test-host'
import { MemoryVaultFileSystem } from './memory-fs'
import { PortableVault } from './vault-fs'
import { configureMobileS3Sync, saveMobileS3Sync, syncMobileS3Vault } from './mobile-s3-sync'
import {
  connectMobileGoogleDrive,
  getMobileGoogleDriveSyncStatus,
  googleIosRedirectUri,
  listMobileGoogleDriveFolders,
  resetMobileGoogleDriveSync,
  signInMobileGoogleDrive,
  syncMobileGoogleDriveVault
} from './mobile-google-drive-sync'

const CLIENT = '1234-abc.apps.googleusercontent.com'
let drive: ReturnType<typeof createFakeDrive>
let bucket: ReturnType<typeof createMemoryS3ObjectStore>

/** The phone's native HTTP, answered by the fake Drive and Google's token endpoint. */
function driveHttp(): RecordingHttp {
  return new RecordingHttp(async (request) => {
    const body = typeof request.data === 'string' ? Buffer.from(request.data, 'base64') : undefined
    const response = await drive.fetchImplementation(request.url, {
      method: request.method ?? 'GET',
      headers: request.headers ?? {},
      ...(body ? { body: request.headers?.['Content-Type']?.startsWith('multipart') ? new Uint8Array(body) : body.toString('utf8') } : {})
    })
    const bytes = Buffer.from(await response.arrayBuffer())
    return { status: response.status, headers: {}, data: bytes.toString('base64') }
  })
}

function phone(): { host: TestHost; vault: PortableVault<MemoryVaultFileSystem>; opened: string[] } {
  const opened: string[] = []
  const host = installTestHost({
    shell: {
      deviceWord: 'iPhone',
      googleDriveClientId: CLIENT,
      openExternal: async (url) => {
        opened.push(url)
      }
    },
    http: driveHttp()
  })
  resetMobileGoogleDriveSync()
  configureMobileS3Sync({ readableCopy: null, createStore: () => bucket })
  return { host, vault: new PortableVault('Notes', new MemoryVaultFileSystem(`phone-${Math.random()}`)), opened }
}

/** Google's page answers: the browser opens the app's URL scheme with the code. */
async function googleSendsBack(device: ReturnType<typeof phone>, code: string): Promise<void> {
  const page = new URL(device.opened.at(-1)!)
  const back = `${page.searchParams.get('redirect_uri')}?code=${code}&state=${page.searchParams.get('state')}`
  for (const listener of device.host.lifecycle.urlListeners) listener(back)
  for (let i = 0; i < 50; i += 1) {
    if ((await getMobileGoogleDriveSyncStatus(device.vault)).signedIn) return
    await new Promise((resolve) => setTimeout(resolve, 5))
  }
  throw new Error('The sign-in never finished.')
}

beforeEach(() => {
  drive = createFakeDrive({ rootId: 'notes-folder' })
  drive.files.get('notes-folder')!.parents = ['root']
  bucket = createMemoryS3ObjectStore()
})

describe('Google Drive sync on a phone', () => {
  it('names the iOS client’s reversed id as the redirect', () => {
    assert.equal(googleIosRedirectUri(CLIENT), 'com.googleusercontent.apps.1234-abc:/oauth2redirect')
  })

  it('signs in through the browser and the app’s link, picks a folder and syncs', async () => {
    const one = phone()
    await one.vault.fs.writeText('hello.md', 'from the phone\n')
    await signInMobileGoogleDrive(one.vault)
    assert.equal((await getMobileGoogleDriveSyncStatus(one.vault)).signInPending, true)
    assert.equal(new URL(one.opened[0]).searchParams.get('redirect_uri'), googleIosRedirectUri(CLIENT))
    await googleSendsBack(one, 'phone-one')
    const status = await getMobileGoogleDriveSyncStatus(one.vault)
    assert.equal(status.account, 'kiran@example.com')
    assert.deepEqual((await listMobileGoogleDriveFolders(one.vault, 'root')).map((folder) => folder.name), ['Picked'])
    const first = await connectMobileGoogleDrive(one.vault, { folderId: 'notes-folder', vaultName: 'Notes' })
    assert.equal(first.pushed, 1)
    // The note itself lands in the picked folder too, through native HTTP.
    for (let i = 0; i < 400 && !drive.tree()['hello.md']; i += 1) await new Promise((resolve) => setTimeout(resolve, 10))
    assert.equal(drive.tree()['hello.md'], 'from the phone\n')

    const two = phone()
    await signInMobileGoogleDrive(two.vault)
    await googleSendsBack(two, 'phone-two')
    const second = await connectMobileGoogleDrive(two.vault, { folderId: 'notes-folder', vaultName: 'Notes' })
    assert.equal(second.pulled, 1)
    assert.equal(await two.vault.fs.readText('hello.md'), 'from the phone\n')
  })

  it('brings a file someone put in the folder onto the phone', async () => {
    const add = (id: string, name: string, mimeType: string, parent: string, text = '') =>
      drive.files.set(id, { ...drive.files.get('notes-folder')!, id, name, mimeType, parents: [parent], body: new TextEncoder().encode(text), properties: {} })
    add('trips', 'Trips', 'application/vnd.google-apps.folder', 'notes-folder')
    add('japan', 'japan.md', 'text/markdown', 'trips', 'tickets\n')
    const one = phone()
    await one.vault.fs.writeText('hello.md', 'from the phone\n')
    await signInMobileGoogleDrive(one.vault)
    await googleSendsBack(one, 'phone')
    await connectMobileGoogleDrive(one.vault, { folderId: 'notes-folder', vaultName: 'Notes' })
    for (let i = 0; i < 400 && !drive.files.get('japan')!.properties.zotlyPath; i += 1) await new Promise((resolve) => setTimeout(resolve, 10))
    const result = await syncMobileGoogleDriveVault(one.vault)
    assert.equal(result.pulled, 1)
    assert.equal(await one.vault.fs.readText('Trips/japan.md'), 'tickets\n')
    assert.equal(drive.files.get('japan')!.trashed, false)
  })

  it('syncs one vault with a bucket and a Drive folder at once', async () => {
    const both = phone()
    await both.vault.fs.writeText('both.md', 'on both\n')
    await saveMobileS3Sync(both.vault, {
      bucket: 'kiran-notes', region: 'us-east-1', endpoint: null, prefix: 'zotly/', forcePathStyle: false,
      accessKeyId: 'AKIATEST', secretAccessKey: 'secret-for-tests', vaultName: 'Notes'
    })
    await signInMobileGoogleDrive(both.vault)
    await googleSendsBack(both, 'both')
    await connectMobileGoogleDrive(both.vault, { folderId: 'notes-folder', vaultName: 'Notes' })
    // Running both at once is safe: the second waits for the first.
    await Promise.all([syncMobileS3Vault(both.vault), syncMobileGoogleDriveVault(both.vault)])

    const driveOnly = phone()
    await signInMobileGoogleDrive(driveOnly.vault)
    await googleSendsBack(driveOnly, 'drive-only')
    await connectMobileGoogleDrive(driveOnly.vault, { folderId: 'notes-folder', vaultName: 'Notes' })
    assert.equal(await driveOnly.vault.fs.readText('both.md'), 'on both\n')
    assert.ok((await bucket.list('zotly/vaults/notes/log/')).length > 0)
  })
})
