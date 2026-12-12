/**
 * Zotly's own keychain key on the Mac, so the app starts without a keychain
 * password prompt.
 *
 * Electron's safeStorage encrypts the S3 secret keys, calendar feed addresses
 * and sign-ins in remote-workspace-secrets.json with one key that Chromium
 * keeps in the login keychain as "<app name> Safe Storage". Every ZenNotes
 * build is named "ZenNotes", so upstream ZenNotes, a `npm run dev` run and
 * this fork all share one "ZenNotes Safe Storage" item. macOS lets only the
 * app that made an item read it without asking; any other app gets the
 * "wants to use your confidential information" password prompt, and pressing
 * Return in it (Allow, not Always Allow) asks again at the next launch. A
 * Zotly that finds the item made by another app therefore asks at every
 * start, because S3 sync reads its secret as the app opens.
 *
 * The Zotly Mac build (bundle id com.kirankumarmanku.zennotes, packaged) names
 * its key "Zotly ZenNotes Safe Storage" instead. Zotly makes that item itself,
 * so the keychain lists Zotly's Developer ID signature as allowed and every
 * later Zotly build, signed the same way, reads it without asking. Chromium
 * reads the app name once, just after the main script has run and before
 * `ready`, so the name is "Zotly ZenNotes" from the main script until `ready`
 * and "ZenNotes" again from then on (menus, About, notifications).
 *
 * Secrets saved under the old key move once: Zotly keeps its own file,
 * zotly-remote-workspace-secrets.json, and fills it from the old file by
 * starting itself once more with EXPORT_FLAG. That second process keeps the
 * old name, so it reads the old key (the old prompt, one last time),
 * decrypts the old entries and hands them back over a pipe; this process
 * encrypts them with the new key. The old file and the old item stay as they
 * were, so an older build or upstream ZenNotes still reads them.
 */
import { app, safeStorage } from 'electron'
import { execFileSync, spawn } from 'node:child_process'
import { mkdtempSync, readFileSync, writeSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'

export const ZOTLY_MAC_BUNDLE_ID = 'com.kirankumarmanku.zennotes'
/** Chromium names the key's keychain item "<this> Safe Storage", account "<this>". */
export const ZOTLY_KEY_APP_NAME = 'Zotly ZenNotes'
export const EXPORT_FLAG = '--zotly-export-old-secrets'
export const EXPORT_PATH_ENV = 'ZOTLY_OLD_SECRETS_PATH'
export const EXPORT_LINE_PREFIX = 'ZOTLY_OLD_SECRETS:'
export const OLD_SECRETS_FILE = 'remote-workspace-secrets.json'
export const ZOTLY_SECRETS_FILE = 'zotly-remote-workspace-secrets.json'
export const MIGRATED_MARKER_FILE = 'zotly-secrets-moved'
/** Long enough to read the prompt and type a password. */
const EXPORT_TIMEOUT_MS = 10 * 60_000

export type SafeStorageMode = 'shared-key' | 'own-key' | 'export-child'

export type ExportResult =
  | { ok: true; secrets: Record<string, string | null> }
  | { ok: false; reason: string }

/** CFBundleIdentifier of a bundle's Info.plist, XML or binary. */
export function readBundleIdentifier(infoPlistPath: string): string | null {
  try {
    const raw = readFileSync(infoPlistPath)
    if (raw.subarray(0, 6).toString('latin1') !== 'bplist') {
      const match = /<key>CFBundleIdentifier<\/key>\s*<string>([^<]+)<\/string>/.exec(raw.toString('utf8'))
      return match ? match[1].trim() : null
    }
    return execFileSync('/usr/bin/plutil', ['-extract', 'CFBundleIdentifier', 'raw', infoPlistPath], {
      encoding: 'utf8',
      timeout: 5_000
    }).trim()
  } catch {
    return null
  }
}

export function decideSafeStorageMode(input: {
  platform: NodeJS.Platform
  isPackaged: boolean
  bundleIdentifier: string | null
  argv: readonly string[]
}): SafeStorageMode {
  if (input.platform !== 'darwin' || !input.isPackaged) return 'shared-key'
  if (input.bundleIdentifier !== ZOTLY_MAC_BUNDLE_ID) return 'shared-key'
  return input.argv.includes(EXPORT_FLAG) ? 'export-child' : 'own-key'
}

let cachedMode: SafeStorageMode | null = null

export function safeStorageMode(): SafeStorageMode {
  if (cachedMode) return cachedMode
  let bundleIdentifier: string | null = null
  if (process.platform === 'darwin' && app.isPackaged) {
    // <App>.app/Contents/MacOS/<exe> -> <App>.app/Contents/Info.plist
    bundleIdentifier = readBundleIdentifier(path.resolve(path.dirname(process.execPath), '..', 'Info.plist'))
  }
  cachedMode = decideSafeStorageMode({
    platform: process.platform,
    isPackaged: app.isPackaged,
    bundleIdentifier,
    argv: process.argv
  })
  return cachedMode
}

/** Where safeStorage-encrypted secrets live: Zotly's own file under its own key. */
export function secretsFileName(): string {
  return safeStorageMode() === 'own-key' ? ZOTLY_SECRETS_FILE : OLD_SECRETS_FILE
}

let resolveSecretsReady: () => void = () => {}
const secretsReadyPromise = new Promise<void>((resolve) => {
  resolveSecretsReady = resolve
})

/** Resolves once the old secrets have moved (or there was nothing to move). */
export function secretsReady(): Promise<void> {
  return safeStorageMode() === 'own-key' ? secretsReadyPromise : Promise.resolve()
}

/**
 * The name to give app.setName() before `ready`. In the Zotly build this is
 * the key's name; `ready` puts `displayName` back. The paths Electron derives
 * from the name are pinned first, so the vaults, settings and logs stay where
 * they are.
 */
export function appNameBeforeReady(
  displayName: string,
  moveSecrets: () => Promise<unknown>
): string {
  if (safeStorageMode() !== 'own-key') return displayName
  for (const name of ['userData', 'sessionData', 'logs', 'crashDumps'] as const) {
    try {
      app.setPath(name, app.getPath(name))
    } catch {
      // Not every path exists on every Electron; the rest are still pinned.
    }
  }
  void app.whenReady().then(() => {
    app.setName(displayName)
    moveSecrets()
      .catch((error) => {
        console.warn('[secrets] could not move the old secrets:', (error as Error).message)
      })
      .finally(() => resolveSecretsReady())
  })
  return ZOTLY_KEY_APP_NAME
}

/** Starts this app again with EXPORT_FLAG and reads what it decrypted. */
export function exportOldSecretsWithChild(oldSecretsPath: string): Promise<ExportResult> {
  return new Promise((resolve) => {
    const env: NodeJS.ProcessEnv = { ...process.env, [EXPORT_PATH_ENV]: oldSecretsPath }
    // Its own temporary profile, never this one's (or it would lose the
    // single-instance lock and quit).
    delete env['ZENNOTES_USER_DATA_PATH']
    delete env['ZEN_PERF']
    let stdout = ''
    let settled = false
    const finish = (result: ExportResult): void => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      resolve(result)
    }
    const child = spawn(process.execPath, [EXPORT_FLAG], { env, stdio: ['ignore', 'pipe', 'ignore'] })
    const timer = setTimeout(() => {
      child.kill()
      finish({ ok: false, reason: 'timed out' })
    }, EXPORT_TIMEOUT_MS)
    child.stdout?.setEncoding('utf8')
    child.stdout?.on('data', (chunk: string) => {
      stdout += chunk
    })
    child.on('error', (error) => finish({ ok: false, reason: error.message }))
    child.on('close', () => finish(parseExportOutput(stdout)))
  })
}

export function parseExportOutput(stdout: string): ExportResult {
  const line = stdout
    .split('\n')
    .reverse()
    .find((candidate) => candidate.startsWith(EXPORT_LINE_PREFIX))
  if (!line) return { ok: false, reason: 'no answer from the export' }
  try {
    const parsed = JSON.parse(line.slice(EXPORT_LINE_PREFIX.length)) as ExportResult
    if (parsed && parsed.ok === true && parsed.secrets && typeof parsed.secrets === 'object') return parsed
    if (parsed && parsed.ok === false) return { ok: false, reason: String(parsed.reason) }
  } catch {
    // fall through
  }
  return { ok: false, reason: 'unreadable answer from the export' }
}

/** Decrypts every entry of an old secrets file with the current key. */
export function decryptOldSecrets(
  raw: unknown,
  available: boolean,
  decrypt: (encoded: string) => string
): ExportResult {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return { ok: false, reason: 'not a secrets map' }
  if (!available) return { ok: false, reason: 'the old key could not be read' }
  const secrets: Record<string, string | null> = {}
  for (const [key, value] of Object.entries(raw)) {
    if (typeof value !== 'string' || !value.trim()) continue
    try {
      secrets[key] = decrypt(value)
    } catch {
      secrets[key] = null
    }
  }
  return { ok: true, secrets }
}

function runExportChild(): void {
  let result: ExportResult
  try {
    const file = process.env[EXPORT_PATH_ENV] ?? ''
    const raw = JSON.parse(readFileSync(file, 'utf8')) as unknown
    result = decryptOldSecrets(raw, safeStorage.isEncryptionAvailable(), (encoded) =>
      safeStorage.decryptString(Buffer.from(encoded, 'base64'))
    )
  } catch (error) {
    result = { ok: false, reason: (error as Error).message }
  }
  try {
    writeSync(1, `${EXPORT_LINE_PREFIX}${JSON.stringify(result)}\n`)
  } finally {
    // process.exit, not app.exit: nothing after this, the app's own `ready`
    // work included, may run in this process.
    process.exit(0)
  }
}

// The export process: a throwaway profile and no Dock icon before anything
// else in the main process runs, then decrypt, answer and quit at `ready`,
// before the app's own `ready` work opens a window.
if (safeStorageMode() === 'export-child') {
  app.setPath('userData', mkdtempSync(path.join(os.tmpdir(), 'zotly-secrets-export-')))
  try {
    app.dock?.hide()
  } catch {
    // The Dock icon is cosmetic.
  }
  void app.whenReady().then(runExportChild)
}
