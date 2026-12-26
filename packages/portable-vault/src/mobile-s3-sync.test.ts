/**
 * S3 sync on a phone: two devices over one in-memory bucket, through the same
 * shared rules the desktop app runs, so the bucket layout is the desktop's.
 */
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { afterEach, beforeEach, describe, it } from 'vitest'
import { createMemoryS3ObjectStore } from '@zennotes/shared-domain/s3-object-store'
import type { S3SyncSettingsInput } from '@zennotes/bridge-contract/s3-sync'
import { installTestHost, RecordingHttp, type TestHost } from '../test/test-host'
import type { CloudDownloadToFile, CloudFileFingerprint } from './host'
import { MemoryVaultFileSystem } from './memory-fs'
import { PortableVault } from './vault-fs'
import { onVaultChange } from './events'
import {
  configureMobileS3Sync,
  disconnectMobileS3Sync,
  getMobileS3SyncStatus,
  isMobileS3SyncConfigured,
  saveMobileS3Sync,
  syncMobileS3Vault
} from './mobile-s3-sync'

const input: S3SyncSettingsInput = {
  bucket: 'kiran-notes',
  region: 'us-east-1',
  endpoint: null,
  prefix: 'zotly/',
  forcePathStyle: false,
  accessKeyId: 'AKIATEST',
  secretAccessKey: 'secret-for-tests',
  vaultName: 'Notes'
}

let bucket: ReturnType<typeof createMemoryS3ObjectStore>

function device(word: string, key: string): { host: TestHost; vault: PortableVault<MemoryVaultFileSystem> } {
  const host = installTestHost({ shell: { deviceWord: word } })
  configureMobileS3Sync({ readableCopy: null, createStore: () => bucket })
  return { host, vault: new PortableVault('Notes', new MemoryVaultFileSystem(key)) }
}

/**
 * A phone's vault folder with the native sync path: files hashed natively,
 * signed downloads written straight into staging files, and (through the
 * host's `putFile`) large files sent by signed PUT. Links resolve against the
 * in-memory bucket by their key.
 */
class NativeS3Folder extends MemoryVaultFileSystem {
  readonly downloads: string[] = []
  readonly inlineReads: string[] = []

  async readForSync(path: string, textCandidate: boolean): Promise<CloudFileFingerprint> {
    const bytes = Buffer.from(await super.readBase64(path), 'base64')
    let utf8 = false
    if (textCandidate) {
      try {
        new TextDecoder('utf-8', { fatal: true }).decode(bytes)
        utf8 = true
      } catch {}
    }
    const inline = bytes.length <= 5 * 1024 * 1024
    if (inline) this.inlineReads.push(path)
    return {
      uri: `file:///vault/${path}`,
      byteLength: bytes.length,
      sha256: createHash('sha256').update(bytes).digest('hex'),
      utf8,
      ...(inline ? { inlineBase64: bytes.toString('base64') } : {})
    }
  }

  async copyForSync(fromRel: string, toRel: string): Promise<void> {
    await this.copy(fromRel, toRel)
  }

  async download(options: CloudDownloadToFile): Promise<void> {
    const key = linkKey(options.url)
    this.downloads.push(key)
    const found = await bucket.get(key)
    if (!found) throw new Error('The signed link names no object.')
    const body = Buffer.from(found.body)
    if (body.length !== options.byteLength || createHash('sha256').update(body).digest('hex') !== options.sha256) {
      throw new Error('Downloaded bytes do not match.')
    }
    const parent = options.to.slice(0, options.to.lastIndexOf('/'))
    if (parent) await this.mkdir(parent)
    this.put(options.to, new Uint8Array(body))
  }

  async readHeader(): Promise<string> {
    throw new Error('No encrypted vaults here.')
  }

  async decryptFile(): Promise<{ byteLength: number; sha256: string }> {
    throw new Error('No encrypted vaults here.')
  }

  async sealForUpload(): Promise<never> {
    throw new Error('No encrypted vaults here.')
  }
}

function linkKey(url: string): string {
  return decodeURIComponent(new URL(url).pathname.slice(1))
}

/** The phone, with its native file PUT writing into the bucket by link. */
function nativePhone(folder: NativeS3Folder, storage?: TestHost['storage'], secrets?: TestHost['secrets']) {
  const http = new RecordingHttp(undefined, async (options) => {
    if (options.uri === undefined) throw new Error('Only file uploads here.')
    const bytes = Buffer.from(await folder.readBase64(options.uri.replace('file:///vault/', '')), 'base64')
    if (createHash('sha256').update(bytes).digest('hex') !== options.sha256) throw new Error('The file changed.')
    await bucket.put(linkKey(options.url), new Uint8Array(bytes))
    return { status: 200 }
  })
  const host = installTestHost({
    shell: { deviceWord: 'iPhone' },
    http,
    ...(storage ? { storage } : {}),
    ...(secrets ? { secrets } : {})
  })
  configureMobileS3Sync({ readableCopy: null, createStore: () => bucket })
  return { host, http, vault: new PortableVault('Notes', folder) }
}

beforeEach(() => {
  bucket = createMemoryS3ObjectStore()
})

afterEach(() => {
  configureMobileS3Sync({})
})

describe('mobile S3 sync', () => {
  it('shares notes between two devices through the desktop bucket layout', async () => {
    const phone = device('iPhone', 'phone/vault')
    phone.vault.fs.put('inbox/idea.md', '# Idea\n\nFrom the phone.\n')
    const first = await saveMobileS3Sync(phone.vault, input)
    assert.equal(first.pushed >= 1, true)

    const keys = [...bucket.objects.keys()]
    assert.ok(keys.includes('zotly/vaults/notes/vault.json'), keys.join('\n'))
    assert.ok(keys.some((key) => key.startsWith('zotly/vaults/notes/log/')))
    assert.ok(keys.some((key) => key.startsWith('zotly/vaults/notes/blobs/')))

    // The secret sits in the host's secure storage, never in the settings.
    const secretKeys = [...phone.host.secrets.values.keys()]
    assert.equal(secretKeys.length, 1)
    assert.match(secretKeys[0]!, /^s3-sync:[0-9a-f]{32}$/)
    const settings = phone.host.storage.values.get('zennotes-s3-sync/settings.json') ?? ''
    assert.ok(settings.length > 0)
    assert.equal(settings.includes('secret-for-tests'), false)

    const mac = device('computer', 'mac/vault')
    const joined = await saveMobileS3Sync(mac.vault, input)
    assert.equal(joined.pulled >= 1, true)
    assert.equal(await mac.vault.fs.readText('inbox/idea.md'), '# Idea\n\nFrom the phone.\n')

    await mac.vault.fs.writeText('inbox/idea.md', '# Idea\n\nEdited on the Mac.\n')
    await syncMobileS3Vault(mac.vault)

    // Back on the phone: its own host and fresh service, same bucket.
    installTestHost({ shell: { deviceWord: 'iPhone' }, storage: phone.host.storage, secrets: phone.host.secrets })
    configureMobileS3Sync({ readableCopy: null, createStore: () => bucket })
    const back = await syncMobileS3Vault(phone.vault)
    assert.equal(back.pulled, 1)
    assert.equal(await phone.vault.fs.readText('inbox/idea.md'), '# Idea\n\nEdited on the Mac.\n')

    const status = await getMobileS3SyncStatus(phone.vault)
    assert.equal(status.configured, true)
    assert.equal(status.hasSecretKey, true)
    assert.equal(status.prefix, 'zotly/')
    assert.notEqual(status.lastSyncedAt, null)
  })

  describe('the minute-by-minute run reads only files that changed', () => {
    const reads = (vault: PortableVault<MemoryVaultFileSystem>) => vault.fs.calls.get('readBase64') ?? 0

    it('a run with nothing new reads no file', async () => {
      const phone = device('iPhone', 'phone/vault')
      for (let index = 0; index < 20; index += 1) phone.vault.fs.put(`inbox/note-${index}.md`, `note ${index}\n`)
      phone.vault.fs.put('assets/photo.png', new Uint8Array([137, 80, 78, 71, 1, 2, 3]))
      await saveMobileS3Sync(phone.vault, input)
      // One more run seeds the cache against the state the first run saved.
      await syncMobileS3Vault(phone.vault)

      const before = reads(phone.vault)
      const result = await syncMobileS3Vault(phone.vault)
      assert.deepEqual([result.pulled, result.pushed], [0, 0])
      assert.equal(reads(phone.vault), before)
    })

    it('a run with nothing new reads nothing from the bucket but the log listing', async () => {
      const phone = device('iPhone', 'phone/vault')
      for (let index = 0; index < 20; index += 1) phone.vault.fs.put(`inbox/note-${index}.md`, `note ${index}\n`)
      await saveMobileS3Sync(phone.vault, { ...input })
      await syncMobileS3Vault(phone.vault)

      // Count what the bucket hands out from here on.
      const fetched: string[] = []
      const get = bucket.get.bind(bucket)
      bucket.get = async (key) => {
        fetched.push(key)
        return await get(key)
      }
      const result = await syncMobileS3Vault(phone.vault)
      assert.deepEqual([result.pulled, result.pushed], [0, 0])
      // No snapshot, log entry or file: the kept index is current.
      assert.deepEqual(
        fetched.filter((key) => /\/(snapshots|log|blobs)\//.test(key)),
        []
      )
      bucket.get = get

      // Another device's edit still arrives through the kept index. (A
      // second vault on this host stands in for the Mac, so the phone keeps
      // the same service and its kept index.)
      const mac = new PortableVault('Notes', new MemoryVaultFileSystem('mac/vault'))
      await saveMobileS3Sync(mac, input)
      await mac.fs.writeText('inbox/note-3.md', 'edited on the Mac\n')
      await syncMobileS3Vault(mac)
      const back = await syncMobileS3Vault(phone.vault)
      assert.equal(back.pulled, 1)
      assert.equal(await phone.vault.fs.readText('inbox/note-3.md'), 'edited on the Mac\n')
    })

    it('reads and sends a note edited on the phone, and only that one', async () => {
      const phone = device('iPhone', 'phone/vault')
      phone.vault.fs.put('inbox/a.md', 'a\n')
      phone.vault.fs.put('inbox/b.md', 'b\n')
      await saveMobileS3Sync(phone.vault, input)
      await syncMobileS3Vault(phone.vault)

      await phone.vault.fs.writeText('inbox/a.md', 'a, edited\n')
      const before = reads(phone.vault)
      const result = await syncMobileS3Vault(phone.vault)
      assert.equal(result.pushed, 1)
      assert.equal(reads(phone.vault) - before, 1)

      const mac = device('computer', 'mac/vault')
      await saveMobileS3Sync(mac.vault, input)
      assert.equal(await mac.vault.fs.readText('inbox/a.md'), 'a, edited\n')
      assert.equal(await mac.vault.fs.readText('inbox/b.md'), 'b\n')
    })

    it('takes another device’s edit to a note the phone skipped', async () => {
      const phone = device('iPhone', 'phone/vault')
      phone.vault.fs.put('inbox/a.md', 'from the phone\n')
      await saveMobileS3Sync(phone.vault, input)
      await syncMobileS3Vault(phone.vault)

      const mac = device('computer', 'mac/vault')
      await saveMobileS3Sync(mac.vault, input)
      await mac.vault.fs.writeText('inbox/a.md', 'edited on the Mac\n')
      await syncMobileS3Vault(mac.vault)

      installTestHost({ shell: { deviceWord: 'iPhone' }, storage: phone.host.storage, secrets: phone.host.secrets })
      configureMobileS3Sync({ readableCopy: null, createStore: () => bucket })
      const back = await syncMobileS3Vault(phone.vault)
      assert.equal(back.pulled, 1)
      assert.equal(await phone.vault.fs.readText('inbox/a.md'), 'edited on the Mac\n')
      // And the run after it has nothing to read or send.
      await syncMobileS3Vault(phone.vault)
      const before = reads(phone.vault)
      const quiet = await syncMobileS3Vault(phone.vault)
      assert.deepEqual([quiet.pulled, quiet.pushed], [0, 0])
      assert.equal(reads(phone.vault), before)
    })

    it('a phone edit and a Mac edit to the same note still wait for a choice', async () => {
      const phone = device('iPhone', 'phone/vault')
      phone.vault.fs.put('inbox/a.md', 'start\n')
      await saveMobileS3Sync(phone.vault, input)
      await syncMobileS3Vault(phone.vault)

      const mac = device('computer', 'mac/vault')
      await saveMobileS3Sync(mac.vault, input)
      await mac.vault.fs.writeText('inbox/a.md', 'the Mac says\n')
      await syncMobileS3Vault(mac.vault)

      installTestHost({ shell: { deviceWord: 'iPhone' }, storage: phone.host.storage, secrets: phone.host.secrets })
      configureMobileS3Sync({ readableCopy: null, createStore: () => bucket })
      await phone.vault.fs.writeText('inbox/a.md', 'the phone says\n')
      const result = await syncMobileS3Vault(phone.vault)
      assert.equal(result.conflicts, 1)
      assert.equal(await phone.vault.fs.readText('inbox/a.md'), 'the phone says\n')
    })
  })

  describe('on a phone with the native sync path, files move as ZenNotes Cloud moves them', () => {
    const big = (letter: string) => `# Big\n${letter.repeat(300 * 1024)}\n`

    // Both vaults live on one host (as two vaults on one device would), so
    // each keeps its settings; only the phone's folder has the native path.
    const macVault = () => new PortableVault('Notes', new MemoryVaultFileSystem('mac/vault'))

    it('downloads a large note natively, takes small ones inline, and hashes natively', async () => {
      const folder = new NativeS3Folder('phone/vault')
      folder.put('mine.md', 'from the phone\n')
      const phone = nativePhone(folder)
      const mac = macVault()
      mac.fs.put('small.md', 'hello\n')
      mac.fs.put('big.md', big('a'))
      await saveMobileS3Sync(mac, input)

      await saveMobileS3Sync(phone.vault, input)
      assert.equal(await folder.readText('small.md'), 'hello\n')
      assert.equal(await folder.readText('big.md'), big('a'))
      assert.deepEqual(folder.downloads.map((key) => key.split('/').at(-1)), [
        createHash('sha256').update(big('a')).digest('hex')
      ])

      // A Mac edit to the large note comes down the same way on catch-up.
      await mac.fs.writeText('big.md', big('b'))
      await mac.fs.writeText('small.md', 'hello again\n')
      await syncMobileS3Vault(mac)
      await syncMobileS3Vault(phone.vault)
      assert.equal(await folder.readText('big.md'), big('b'))
      assert.equal(await folder.readText('small.md'), 'hello again\n')
      assert.equal(folder.downloads.length, 2)

      // And the phone's own note reached the Mac.
      await syncMobileS3Vault(mac)
      assert.equal(await mac.fs.readText('mine.md'), 'from the phone\n')
    })

    // 6 MiB is hashed, base64'd and copied several times, which can take
    // longer than vitest's 5 s default on a busy hosted runner.
    it('sends a file over 5 MiB by native PUT without reading it into the web view', async () => {
      const folder = new NativeS3Folder('phone/vault')
      const scan = new Uint8Array(6 * 1024 * 1024).map((_, index) => (index * 31) % 251)
      folder.put('scans/receipt.pdf', scan)
      const phone = nativePhone(folder)
      await saveMobileS3Sync(phone.vault, input)
      const sha = createHash('sha256').update(scan).digest('hex')
      assert.deepEqual(phone.http.uploads.map((upload) => linkKey(upload.url)), [`zotly/vaults/notes/blobs/${sha}`])
      assert.equal(folder.inlineReads.includes('scans/receipt.pdf'), false)

      const mac = macVault()
      await saveMobileS3Sync(mac, input)
      const landed = Buffer.from(await mac.fs.readBase64('scans/receipt.pdf'), 'base64')
      assert.equal(createHash('sha256').update(landed).digest('hex'), sha)
    }, 30_000)

    it("sends the phone's own saves without re-reading the whole vault, and stays quiet when nothing changed", async () => {
      const folder = new NativeS3Folder('phone/vault')
      folder.put('a.md', 'a\n')
      folder.put('b.md', 'b\n')
      const phone = nativePhone(folder)
      const mac = macVault()
      await saveMobileS3Sync(phone.vault, input)

      const resyncs: string[] = []
      const stop = onVaultChange((event) => {
        if (event.scope === 'resync') resyncs.push(event.path)
      })
      const cacheWrites: string[] = []
      const write = phone.host.storage.write.bind(phone.host.storage)
      phone.host.storage.write = async (key: string, value: string) => {
        if (key.includes('/scan-cache/')) cacheWrites.push(key)
        return write(key, value)
      }
      try {
        // A quiet minute: nothing read, nothing rebuilt, the cache left alone.
        folder.inlineReads.length = 0
        await syncMobileS3Vault(phone.vault)
        assert.deepEqual(folder.inlineReads, [])
        assert.deepEqual(resyncs, [])
        assert.deepEqual(cacheWrites, [])

        // A note saved on the phone goes up, and the app, which saved it,
        // is not asked to re-read every note for it.
        await folder.writeText('a.md', 'a, typed on the phone\n')
        await syncMobileS3Vault(phone.vault)
        assert.deepEqual(folder.inlineReads, ['a.md'])
        assert.deepEqual(resyncs, [])
        assert.equal(cacheWrites.length, 1)
        await saveMobileS3Sync(mac, input)
        assert.equal(await mac.fs.readText('a.md'), 'a, typed on the phone\n')

        // A note that came down from the bucket still shows at once.
        await mac.fs.writeText('b.md', 'b, from the Mac\n')
        await syncMobileS3Vault(mac)
        // (The Mac's vault shares this host's change feed.)
        resyncs.length = 0
        await syncMobileS3Vault(phone.vault)
        assert.equal(await folder.readText('b.md'), 'b, from the Mac\n')
        assert.equal(resyncs.length, 1)
      } finally {
        stop()
      }
    })

    it('shows a large note it downloaded natively in the same run', async () => {
      const folder = new NativeS3Folder('phone/vault')
      const phone = nativePhone(folder)
      const mac = macVault()
      mac.fs.put('small.md', 'hello\n')
      await saveMobileS3Sync(mac, input)
      await saveMobileS3Sync(phone.vault, input)

      const resyncs: string[] = []
      const stop = onVaultChange((event) => {
        if (event.scope === 'resync') resyncs.push(event.path)
      })
      try {
        await mac.fs.writeText('big.md', big('c'))
        await syncMobileS3Vault(mac)
        resyncs.length = 0
        await syncMobileS3Vault(phone.vault)
        assert.equal(folder.downloads.length, 1)
        assert.equal(await folder.readText('big.md'), big('c'))
        assert.equal(resyncs.length, 1)
      } finally {
        stop()
      }
    })
  })

  it('disconnect forgets the secret and the engine state but leaves the bucket', async () => {
    const phone = device('iPhone', 'phone/vault')
    phone.vault.fs.put('a.md', 'a\n')
    await saveMobileS3Sync(phone.vault, input)
    assert.equal(await isMobileS3SyncConfigured(phone.vault), true)
    const objects = bucket.objects.size

    await disconnectMobileS3Sync(phone.vault)
    assert.equal(await isMobileS3SyncConfigured(phone.vault), false)
    assert.equal(phone.host.secrets.values.size, 0)
    assert.equal(
      [...phone.host.storage.values.keys()].some((key) => key.startsWith('zennotes-s3-sync/states/')),
      false
    )
    assert.equal(bucket.objects.size, objects)
  })

  it('refuses a vault that already syncs another way', async () => {
    const host = installTestHost({
      shell: { deviceWord: 'iPhone' },
      vaults: { syncsElsewhere: async () => 'This vault is in iCloud Drive.' }
    })
    configureMobileS3Sync({ readableCopy: null, createStore: () => bucket })
    void host
    const vault = new PortableVault('Notes', new MemoryVaultFileSystem('icloud/vault'))
    await assert.rejects(saveMobileS3Sync(vault, input), /iCloud Drive/)
    await assert.rejects(syncMobileS3Vault(vault), /iCloud Drive/)
    const status = await getMobileS3SyncStatus(vault)
    assert.equal(status.available, false)
    assert.match(status.unavailableReason ?? '', /iCloud Drive/)
    assert.equal(bucket.objects.size, 0)
  })

  it('says it needs secure storage when the Keychain is missing', async () => {
    const phone = device('iPhone', 'phone/vault')
    phone.host.secrets.isAvailable = false
    const status = await getMobileS3SyncStatus(phone.vault)
    assert.equal(status.canStoreSecurely, false)
    await assert.rejects(saveMobileS3Sync(phone.vault, input))
    assert.equal(bucket.objects.size, 0)
  })

  describe('a run that fails or is still going shows in Settings', () => {
    it('keeps the reason when the secret key is gone, beside the last good sync', async () => {
      const phone = device('iPhone', 'phone/vault')
      phone.vault.fs.put('a.md', 'a\n')
      await saveMobileS3Sync(phone.vault, input)
      const before = await getMobileS3SyncStatus(phone.vault)
      assert.ok(before.lastSyncedAt)

      // The Keychain lost the key: the run fails before it reaches the bucket.
      phone.host.secrets.values.clear()
      configureMobileS3Sync({ readableCopy: null, createStore: () => bucket })
      await assert.rejects(syncMobileS3Vault(phone.vault), /secret access key is missing/)
      const after = await getMobileS3SyncStatus(phone.vault)
      assert.match(after.lastError ?? '', /secret access key is missing from this iPhone/)
      assert.equal(after.lastSyncedAt, before.lastSyncedAt)
      assert.equal(after.hasSecretKey, false)
    })

    it('keeps the reason when the vault cannot be read for the run', async () => {
      const phone = device('iPhone', 'phone/vault')
      phone.vault.fs.put('a.md', 'a\n')
      await saveMobileS3Sync(phone.vault, input)
      phone.vault.fs.put('b.md', 'b\n')
      const original = phone.vault.fs.readdirStrict.bind(phone.vault.fs)
      phone.vault.fs.readdirStrict = async () => {
        throw new Error('The folder could not be listed.')
      }
      await assert.rejects(syncMobileS3Vault(phone.vault))
      assert.ok((await getMobileS3SyncStatus(phone.vault)).lastError)
      phone.vault.fs.readdirStrict = original
      await syncMobileS3Vault(phone.vault)
      assert.equal((await getMobileS3SyncStatus(phone.vault)).lastError, null)
    })

    it('says a run is going, and since when, before it has moved a file', async () => {
      const phone = device('iPhone', 'phone/vault')
      phone.vault.fs.put('a.md', 'a\n')
      await saveMobileS3Sync(phone.vault, input)
      let release!: () => void
      const held = new Promise<void>((resolve) => {
        release = resolve
      })
      const original = phone.vault.fs.readdirStrict.bind(phone.vault.fs)
      phone.vault.fs.readdirStrict = async (directory) => {
        await held
        return original(directory)
      }
      const before = Date.now()
      const running = syncMobileS3Vault(phone.vault)
      await new Promise((resolve) => setTimeout(resolve, 10))
      const during = await getMobileS3SyncStatus(phone.vault)
      assert.equal(during.syncing, true)
      assert.ok((during.syncingSince ?? 0) >= before)
      release()
      phone.vault.fs.readdirStrict = original
      await running
      const after = await getMobileS3SyncStatus(phone.vault)
      assert.equal(after.syncing, false)
      assert.equal(after.syncingSince, null)
    })
  })

  describe('notes the older Zotly app left in the bucket', () => {
    const NOTE = '0B1C2D3E-4F50-4A6B-8C7D-8E9FA0B1C2D3'
    const DAILY = '1A2B3C4D-5E6F-4A8B-9C0D-1E2F3A4B5C6D'
    const LOCKED = '2C3D4E5F-6071-4B8C-9DAE-BFC0D1E2F304'
    const T0 = 1_763_000_000

    async function oldAppBucket(): Promise<void> {
      const entries = [
        { timestamp: T0, operation: 'create', sectionID: NOTE, title: 'Groceries', content: 'milk\neggs', hlc: { millis: T0 * 1000, counter: 0 } },
        { timestamp: T0 + 1, operation: 'create', sectionID: DAILY, title: '', content: 'standup', meetingKey: 'daily:2026-11-08', hlc: { millis: (T0 + 1) * 1000, counter: 0 } },
        { timestamp: T0 + 2, operation: 'create', sectionID: LOCKED, title: 'Diary', content: 'secret\nlock:on', hlc: { millis: (T0 + 2) * 1000, counter: 0 } }
      ]
      const body = entries.map((entry) => JSON.stringify(entry).replace(/\//g, '\\/')).join('\n') + '\n'
      await bucket.put('zotly/wal/MAC-OLD.jsonl', new TextEncoder().encode(body))
      await bucket.put('zotly/wal/MAC-OLD.jsonl.meta', new TextEncoder().encode('{"seq":3}'))
    }

    it('brings them into the phone’s vault on the first sync and sends them through the bucket', async () => {
      await oldAppBucket()
      const phone = device('iPhone', 'phone/vault')
      await phone.vault.fs.mkdir('inbox')

      const first = await saveMobileS3Sync(phone.vault, input)
      assert.equal(first.imported, 2)
      assert.equal(first.importedLocked, 1)
      assert.equal(await phone.vault.fs.readText('inbox/Groceries.md'), 'milk\neggs')
      assert.equal(await phone.vault.fs.readText('inbox/Daily Notes/2026-11-08.md'), 'standup')
      assert.equal(await phone.vault.fs.statVerified('inbox/Diary.md'), null)
      assert.equal(first.pushed >= 2, true)

      // The old app's objects stay; the new vault and the marker sit beside them.
      const keys = [...bucket.objects.keys()]
      assert.ok(keys.includes('zotly/wal/MAC-OLD.jsonl'))
      assert.ok(keys.includes('zotly/vaults/notes/imports/zotly-app.json'), keys.join('\n'))

      const status = await getMobileS3SyncStatus(phone.vault)
      assert.equal(status.legacyImport?.notes, 2)
      assert.equal(status.legacyImport?.locked, 1)

      // Never twice on the same device.
      await phone.vault.fs.deleteFile('inbox/Groceries.md')
      const again = await syncMobileS3Vault(phone.vault)
      assert.equal(again.imported, undefined)
      assert.equal(await phone.vault.fs.statVerified('inbox/Groceries.md'), null)

      // A second device gets them through the new vault, not a second import,
      // so the note deleted on the phone stays deleted.
      const mac = device('computer', 'mac/vault')
      await mac.vault.fs.mkdir('inbox')
      const joined = await saveMobileS3Sync(mac.vault, input)
      assert.equal(joined.imported, 0)
      assert.equal(await mac.vault.fs.readText('inbox/Daily Notes/2026-11-08.md'), 'standup')
      assert.equal(await mac.vault.fs.statVerified('inbox/Groceries.md'), null)
      assert.equal((await getMobileS3SyncStatus(mac.vault)).legacyImport?.elsewhere, true)
    })

    it('keeps a note already in the vault and puts the old one beside it', async () => {
      await oldAppBucket()
      const phone = device('iPhone', 'phone/vault')
      phone.vault.fs.put('inbox/Groceries.md', 'my newer list')
      const first = await saveMobileS3Sync(phone.vault, input)
      assert.equal(first.imported, 2)
      assert.equal(await phone.vault.fs.readText('inbox/Groceries.md'), 'my newer list')
      assert.equal(await phone.vault.fs.readText('inbox/Groceries (old Zotly).md'), 'milk\neggs')
    })

    it('does nothing in a bucket the old app never used', async () => {
      const phone = device('iPhone', 'phone/vault')
      phone.vault.fs.put('inbox/a.md', 'a')
      const first = await saveMobileS3Sync(phone.vault, input)
      assert.equal(first.imported, 0)
      assert.equal(
        [...bucket.objects.keys()].some((key) => key.includes('/imports/')),
        false
      )
    })
  })
})

