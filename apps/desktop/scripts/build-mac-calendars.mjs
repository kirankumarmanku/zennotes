// Builds zotly-calendars, the small helper that reads the Mac Calendar app's
// calendars (EventKit) for meeting notes, into a packaged ZenNotes.app.
// electron-builder's afterPack hook (build/after-pack.js) calls this for each
// macOS architecture, before the app is signed.
//
// The helper lands in Contents/MacOS beside the app's own executable. The
// app's main process runs it, so macOS treats the app as responsible for it:
// the calendar question names the app and shows the app's
// NSCalendarsFullAccessUsageDescription (package.json mac.extendInfo).
// electron-builder signs it again later with entitlements.mac.inherit.plist,
// which carries the same calendars entitlement it is signed with here.
//
// Read-only: the helper lists calendars and reads events, nothing else.
import { execFile } from 'node:child_process'
import { chmod, copyFile, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'

const run = promisify(execFile)
const here = dirname(fileURLToPath(import.meta.url))
const sources = join(here, '..', 'native', 'mac-calendars')

/** The helper's file name in Contents/MacOS. src/main/mac-calendars.ts reads the same name. */
export const MAC_CALENDARS_HELPER = 'zotly-calendars'
export const CALENDAR_USAGE =
  'ZenNotes reads your calendars to list your meetings and start notes on them. It never changes an event.'
export const SWIFT_TARGETS = { arm64: 'arm64-apple-macos12.0', x64: 'x86_64-apple-macos12.0' }

/** The helper's embedded Info.plist, filled for this app. */
export function helperInfoPlist(template, { appId, version, usage = CALENDAR_USAGE }) {
  const escape = (text) => String(text).replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;')
  return template
    .replaceAll('__APP_ID__', escape(appId))
    .replaceAll('__VERSION__', escape(version))
    .replaceAll('__USAGE__', escape(usage))
}

/** The swiftc arguments for one architecture. */
export function swiftcArguments({ arch, sdk, infoPlist, output }) {
  const target = SWIFT_TARGETS[arch]
  if (!target) throw new Error(`Unsupported calendar helper architecture: ${arch}`)
  return [
    'swiftc', '-target', target, '-sdk', sdk, '-O',
    '-module-name', 'ZotlyCalendars',
    '-framework', 'AppKit', '-framework', 'EventKit',
    // An Info.plist inside the binary, so the helper names its purpose even
    // if macOS ever asks in its own name.
    '-Xlinker', '-sectcreate', '-Xlinker', '__TEXT', '-Xlinker', '__info_plist', '-Xlinker', infoPlist,
    '-o', output,
    join(sources, 'main.swift')
  ]
}

/**
 * @param {object} options
 * @param {string} options.appPath  the packaged ZenNotes.app
 * @param {'arm64'|'x64'} options.arch
 * @param {string} options.appId    the app's bundle identifier
 * @param {string} options.version
 * @param {{ identity: string, keychain: string | null, timestamp?: string } | null} options.signing
 *   null signs ad hoc
 */
export async function buildMacCalendars({ appPath, arch, appId, version, signing }) {
  if (!SWIFT_TARGETS[arch]) throw new Error(`Unsupported calendar helper architecture: ${arch}`)
  const work = await mkdtemp(join(tmpdir(), 'zotly-calendars-'))
  try {
    const infoPlist = join(work, 'Info.plist')
    await writeFile(infoPlist, helperInfoPlist(await readFile(join(sources, 'Info.plist'), 'utf8'), { appId, version }))
    const output = join(work, MAC_CALENDARS_HELPER)
    const sdk = (await run('xcrun', ['--show-sdk-path', '--sdk', 'macosx'])).stdout.trim()
    await run('xcrun', swiftcArguments({ arch, sdk, infoPlist, output }), { maxBuffer: 16 * 1024 * 1024 })

    const args = ['--force', '--options', 'runtime', '--identifier', `${appId}.calendars`]
    if (signing) {
      args.push('--sign', signing.identity, signing.timestamp ? `--timestamp=${signing.timestamp}` : '--timestamp')
      if (signing.keychain) args.push('--keychain', signing.keychain)
    } else {
      args.push('--sign', '-')
    }
    await run('codesign', [...args, '--entitlements', join(sources, 'calendars.entitlements'), output])

    const destination = join(appPath, 'Contents', 'MacOS', MAC_CALENDARS_HELPER)
    await rm(destination, { force: true })
    await copyFile(output, destination)
    await chmod(destination, 0o755)
  } finally {
    await rm(work, { recursive: true, force: true })
  }
}
