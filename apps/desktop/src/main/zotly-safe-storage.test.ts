import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const machine = vi.hoisted(() => ({ userData: '', encryption: true, key: 'new' }))

vi.mock('electron', () => ({
  app: { isPackaged: true, getPath: () => machine.userData },
  // A stand-in for the OS cipher, sealed with whichever key this process has.
  safeStorage: {
    isEncryptionAvailable: () => machine.encryption,
    encryptString: (text: string) => Buffer.from(`${machine.key}:${Buffer.from(text).toString('hex')}`),
    decryptString: (sealed: Buffer) => {
      const [key, hex] = sealed.toString().split(':')
      if (key !== machine.key) throw new Error('another key')
      return Buffer.from(hex, 'hex').toString()
    }
  }
}))

// The Zotly Mac build, whatever machine the tests run on.
vi.mock('./zotly-safe-storage', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./zotly-safe-storage')>()
  return {
    ...actual,
    secretsFileName: () => actual.ZOTLY_SECRETS_FILE,
    secretsReady: () => Promise.resolve()
  }
})

import {
  decideSafeStorageMode,
  decryptOldSecrets,
  EXPORT_FLAG,
  EXPORT_LINE_PREFIX,
  MIGRATED_MARKER_FILE,
  OLD_SECRETS_FILE,
  parseExportOutput,
  readBundleIdentifier,
  ZOTLY_MAC_BUNDLE_ID,
  ZOTLY_SECRETS_FILE,
  type ExportResult
} from './zotly-safe-storage'
import { getCalendarFeedSecret, getS3SyncSecret, moveOldSecretsToOwnKey, setS3SyncSecret } from './secret-store'

const seal = (key: string, text: string): string =>
  Buffer.from(`${key}:${Buffer.from(text).toString('hex')}`).toString('base64')

describe('which key the app uses', () => {
  const base = { platform: 'darwin' as const, isPackaged: true, bundleIdentifier: ZOTLY_MAC_BUNDLE_ID, argv: ['/x'] }

  it('gives the packaged Zotly Mac build its own key', () => {
    expect(decideSafeStorageMode(base)).toBe('own-key')
  })

  it('makes the export process the one started with the export flag', () => {
    expect(decideSafeStorageMode({ ...base, argv: ['/x', EXPORT_FLAG] })).toBe('export-child')
  })

  it('leaves upstream ZenNotes, dev runs and other systems on the shared key', () => {
    expect(decideSafeStorageMode({ ...base, bundleIdentifier: 'com.adibhanna.zennotes' })).toBe('shared-key')
    expect(decideSafeStorageMode({ ...base, bundleIdentifier: null })).toBe('shared-key')
    expect(decideSafeStorageMode({ ...base, isPackaged: false })).toBe('shared-key')
    expect(decideSafeStorageMode({ ...base, platform: 'linux' })).toBe('shared-key')
    expect(decideSafeStorageMode({ ...base, platform: 'win32', argv: ['/x', EXPORT_FLAG] })).toBe('shared-key')
  })
})

describe('reading the bundle id', () => {
  let dir = ''
  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'zotly-plist-'))
  })
  afterEach(async () => {
    await rm(dir, { recursive: true, force: true })
  })

  it('reads an XML Info.plist', async () => {
    const plist = join(dir, 'Info.plist')
    await writeFile(
      plist,
      `<?xml version="1.0"?><plist><dict><key>CFBundleName</key><string>ZenNotes</string>\n<key>CFBundleIdentifier</key>\n  <string>${ZOTLY_MAC_BUNDLE_ID}</string></dict></plist>`
    )
    expect(readBundleIdentifier(plist)).toBe(ZOTLY_MAC_BUNDLE_ID)
  })

  it('answers null for a missing file', () => {
    expect(readBundleIdentifier(join(dir, 'nope.plist'))).toBeNull()
  })
})

describe('the export process answer', () => {
  it('finds its line among Electron chatter', () => {
    const out = `noise\n${EXPORT_LINE_PREFIX}${JSON.stringify({ ok: true, secrets: { a: 'b', c: null } })}\n`
    expect(parseExportOutput(out)).toEqual({ ok: true, secrets: { a: 'b', c: null } })
  })

  it('reads a refusal or no answer as a failure', () => {
    expect(parseExportOutput(`${EXPORT_LINE_PREFIX}{"ok":false,"reason":"denied"}\n`)).toEqual({ ok: false, reason: 'denied' })
    expect(parseExportOutput('')).toMatchObject({ ok: false })
    expect(parseExportOutput(`${EXPORT_LINE_PREFIX}{oops\n`)).toMatchObject({ ok: false })
  })

  it('decrypts what it can and marks the rest', () => {
    const result = decryptOldSecrets({ a: 'x', b: 'bad', c: 7, d: ' ' }, true, (encoded) => {
      if (encoded === 'bad') throw new Error('bad')
      return `plain-${encoded}`
    })
    expect(result).toEqual({ ok: true, secrets: { a: 'plain-x', b: null } })
  })

  it('fails when the old key was refused', () => {
    expect(decryptOldSecrets({ a: 'x' }, false, () => 'never')).toMatchObject({ ok: false })
  })
})

describe('moving the old secrets to Zotly’s own key', () => {
  beforeEach(async () => {
    machine.userData = await mkdtemp(join(tmpdir(), 'zotly-secrets-'))
    machine.encryption = true
    machine.key = 'new'
  })
  afterEach(async () => {
    await rm(machine.userData, { recursive: true, force: true })
  })

  const writeOld = async (entries: Record<string, string>): Promise<void> => {
    await writeFile(join(machine.userData, OLD_SECRETS_FILE), JSON.stringify(entries))
  }
  // What the export process answers: the old file decrypted with the old key.
  const exportWithOldKey = async (oldPath: string): Promise<ExportResult> => {
    const raw = JSON.parse(await readFile(oldPath, 'utf8')) as Record<string, string>
    const secrets: Record<string, string | null> = {}
    for (const [key, value] of Object.entries(raw)) {
      const [sealedWith, hex] = Buffer.from(value, 'base64').toString().split(':')
      secrets[key] = sealedWith === 'old' ? Buffer.from(hex, 'hex').toString() : null
    }
    return { ok: true, secrets }
  }

  it('moves every old secret once and keeps the old file', async () => {
    const old = {
      's3-sync:vault-a': seal('old', 'aws-secret-a'),
      'calendar-feed:work': seal('old', 'https://calendar.example/private.ics')
    }
    await writeOld(old)
    const exportOld = vi.fn(exportWithOldKey)

    await expect(moveOldSecretsToOwnKey(exportOld)).resolves.toBe('moved')
    expect(exportOld).toHaveBeenCalledTimes(1)
    expect(await getS3SyncSecret('vault-a')).toBe('aws-secret-a')
    expect(await getCalendarFeedSecret('work')).toBe('https://calendar.example/private.ics')
    // The old file is untouched, for an older build or upstream ZenNotes.
    expect(JSON.parse(await readFile(join(machine.userData, OLD_SECRETS_FILE), 'utf8'))).toEqual(old)
    const own = JSON.parse(await readFile(join(machine.userData, ZOTLY_SECRETS_FILE), 'utf8'))
    expect(Object.keys(own).sort()).toEqual(['calendar-feed:work', 's3-sync:vault-a'])

    // The next start asks nothing.
    await expect(moveOldSecretsToOwnKey(exportOld)).resolves.toBe('already')
    expect(exportOld).toHaveBeenCalledTimes(1)
  })

  it('starts the export process only when there is something to move', async () => {
    const exportOld = vi.fn(exportWithOldKey)
    await expect(moveOldSecretsToOwnKey(exportOld)).resolves.toBe('nothing')
    expect(exportOld).not.toHaveBeenCalled()
    await readFile(join(machine.userData, MIGRATED_MARKER_FILE), 'utf8')
  })

  it('keeps a secret saved under the new key over the old copy', async () => {
    await writeOld({ 's3-sync:vault-a': seal('old', 'old-secret'), 's3-sync:vault-b': seal('old', 'b-secret') })
    await setS3SyncSecret('vault-a', 'entered-again')
    await expect(moveOldSecretsToOwnKey(exportWithOldKey)).resolves.toBe('moved')
    expect(await getS3SyncSecret('vault-a')).toBe('entered-again')
    expect(await getS3SyncSecret('vault-b')).toBe('b-secret')
  })

  it('tries again at the next start when the old key was refused', async () => {
    await writeOld({ 's3-sync:vault-a': seal('old', 'aws-secret-a') })
    await expect(moveOldSecretsToOwnKey(async () => ({ ok: false, reason: 'denied' }))).resolves.toBe('failed')
    await expect(readFile(join(machine.userData, MIGRATED_MARKER_FILE), 'utf8')).rejects.toThrow()
    await expect(moveOldSecretsToOwnKey(exportWithOldKey)).resolves.toBe('moved')
    expect(await getS3SyncSecret('vault-a')).toBe('aws-secret-a')
  })

  it('stops asking after three refusals', async () => {
    await writeOld({ 's3-sync:vault-a': seal('old', 'aws-secret-a') })
    let asked = 0
    const refuse = async () => {
      asked += 1
      return { ok: false as const, reason: 'denied' }
    }
    for (let i = 0; i < 3; i += 1) await expect(moveOldSecretsToOwnKey(refuse)).resolves.toBe('failed')
    await expect(moveOldSecretsToOwnKey(refuse)).resolves.toBe('already')
    expect(asked).toBe(3)
  })

  it('never overwrites its own file when that file cannot be read', async () => {
    await writeOld({ 's3-sync:vault-a': seal('old', 'aws-secret-a') })
    await writeFile(join(machine.userData, ZOTLY_SECRETS_FILE), '{not json')
    await expect(moveOldSecretsToOwnKey(exportWithOldKey)).resolves.toBe('failed')
    expect(await readFile(join(machine.userData, ZOTLY_SECRETS_FILE), 'utf8')).toBe('{not json')
  })
})
