import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { describe, it } from 'node:test'
import { fileURLToPath } from 'node:url'

import { refreshDmgEntries } from './zotly-mac-feed.mjs'
import {
  CALENDAR_USAGE,
  MAC_CALENDARS_HELPER,
  helperInfoPlist,
  swiftcArguments
} from '../../apps/desktop/scripts/build-mac-calendars.mjs'

const require = createRequire(import.meta.url)
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..')
const { notarizeCredentials } = require(path.join(root, 'apps/desktop/scripts/notarize.cjs'))
const zotlyConfig = require(path.join(root, 'apps/desktop/electron-builder.zotly.cjs'))
const pkg = require(path.join(root, 'apps/desktop/package.json'))

describe('notarizeCredentials', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'zotly-notarize-'))
  const key = path.join(dir, 'AuthKey_TEST.p8')
  writeFileSync(key, 'not a real key')

  it('uses the App Store Connect key, the way ZotlyApp notarizes', () => {
    assert.deepEqual(
      notarizeCredentials({ APPLE_API_KEY: key, APPLE_API_KEY_ID: 'TEST', APPLE_API_ISSUER: 'issuer' }),
      { appleApiKey: key, appleApiKeyId: 'TEST', appleApiIssuer: 'issuer' }
    )
  })

  it('prefers the key over an Apple ID', () => {
    const credentials = notarizeCredentials({
      APPLE_API_KEY: key,
      APPLE_API_KEY_ID: 'TEST',
      APPLE_API_ISSUER: 'issuer',
      APPLE_ID: 'someone@example.com',
      APPLE_APP_SPECIFIC_PASSWORD: 'pw',
      APPLE_TEAM_ID: 'TEAM'
    })
    assert.equal(credentials.appleApiKey, key)
    assert.equal(credentials.appleId, undefined)
  })

  it('keeps upstream\'s Apple ID notarization', () => {
    assert.deepEqual(
      notarizeCredentials({ APPLE_ID: 'someone@example.com', APPLE_APP_SPECIFIC_PASSWORD: 'pw', APPLE_TEAM_ID: 'TEAM' }),
      { appleId: 'someone@example.com', appleIdPassword: 'pw', teamId: 'TEAM' }
    )
  })

  it('refuses a half-set key instead of skipping notarization', () => {
    assert.throws(() => notarizeCredentials({ APPLE_API_KEY: key }), /APPLE_API_KEY_ID, APPLE_API_ISSUER/)
  })

  it('refuses a key path that does not exist', () => {
    assert.throws(
      () => notarizeCredentials({ APPLE_API_KEY: path.join(dir, 'missing.p8'), APPLE_API_KEY_ID: 'X', APPLE_API_ISSUER: 'Y' }),
      /does not exist/
    )
  })

  it('returns null with nothing set', () => {
    assert.equal(notarizeCredentials({}), null)
  })

  it('cleans up', () => rmSync(dir, { recursive: true, force: true }))
})

describe('electron-builder.zotly.cjs', () => {
  it('keeps upstream\'s settings and hardened runtime', () => {
    assert.equal(zotlyConfig.productName, pkg.build.productName)
    assert.equal(zotlyConfig.afterSign, 'scripts/notarize.cjs')
    assert.equal(zotlyConfig.afterPack, pkg.build.afterPack)
    assert.equal(zotlyConfig.mac.hardenedRuntime, true)
    assert.equal(zotlyConfig.mac.entitlements, pkg.build.mac.entitlements)
    assert.deepEqual(zotlyConfig.mac.target, pkg.build.mac.target)
    assert.equal(zotlyConfig.mac.notarize, false)
  })

  it('has its own bundle id, update feed and a signed .dmg', () => {
    assert.equal(zotlyConfig.appId, 'com.kirankumarmanku.zennotes')
    assert.notEqual(zotlyConfig.appId, pkg.build.appId)
    assert.deepEqual(zotlyConfig.publish, [{ provider: 'github', owner: 'kirankumarmanku', repo: 'zennotes' }])
    assert.equal(zotlyConfig.dmg.sign, true)
  })

  it('signs nothing with ZOTLY_UNSIGNED=1', () => {
    const file = path.join(root, 'apps/desktop/electron-builder.zotly.cjs')
    delete require.cache[file]
    process.env.ZOTLY_UNSIGNED = '1'
    try {
      const unsigned = require(file)
      assert.equal(unsigned.mac.identity, null)
      assert.equal(unsigned.dmg.sign, false)
    } finally {
      delete process.env.ZOTLY_UNSIGNED
      delete require.cache[file]
    }
    assert.equal('identity' in require(file).mac, false)
  })

  it('takes the build number as a string', () => {
    const file = path.join(root, 'apps/desktop/electron-builder.zotly.cjs')
    delete require.cache[file]
    process.env.ZOTLY_BUILD_NUMBER = '1234'
    try {
      assert.equal(require(file).buildVersion, '1234')
    } finally {
      delete process.env.ZOTLY_BUILD_NUMBER
      delete require.cache[file]
    }
    assert.equal('buildVersion' in require(file), false)
  })

  it('takes the version from ZOTLY_VERSION into the app', () => {
    const file = path.join(root, 'apps/desktop/electron-builder.zotly.cjs')
    delete require.cache[file]
    process.env.ZOTLY_VERSION = '2.96.1952'
    try {
      assert.equal(require(file).extraMetadata.version, '2.96.1952')
    } finally {
      delete process.env.ZOTLY_VERSION
      delete require.cache[file]
    }
    assert.equal('extraMetadata' in require(file), 'extraMetadata' in pkg.build)
  })

  it('raises the version with every build', async () => {
    const { zotlyMacVersion } = await import('./zotly-mac-version.mjs')
    assert.equal(zotlyMacVersion('2.96.1', 1952), '2.96.1952')
    assert.equal(zotlyMacVersion('2.97.0-beta.1', '1960'), '2.97.1960')
    assert.ok(zotlyMacVersion('2.96.1', 1953) > zotlyMacVersion('2.96.1', 1952))
    assert.throws(() => zotlyMacVersion('next', 1))
    assert.throws(() => zotlyMacVersion('2.96.1', 'abc'))
  })

  it('leaves package.json alone', () => {
    assert.equal(pkg.build.appId, 'com.adibhanna.zennotes')
    assert.equal(pkg.build.publish[0].owner, 'ZenNotes')
  })
})

describe('refreshDmgEntries', () => {
  const feed = [
    'version: 2.93.0',
    'files:',
    '  - url: ZenNotes-2.93.0-mac-arm64.zip',
    '    sha512: ZIPSHA',
    '    size: 100',
    '  - url: ZenNotes-2.93.0-mac-arm64.dmg',
    '    sha512: OLDDMG',
    '    size: 200',
    'path: ZenNotes-2.93.0-mac-arm64.zip',
    'sha512: ZIPSHA',
    "releaseDate: '2026-11-27T21:00:00.000Z'",
    ''
  ].join('\n')

  it('rewrites only the .dmg entries', () => {
    const seen = []
    const out = refreshDmgEntries(feed, (name) => {
      seen.push(name)
      return { sha512: 'NEWDMG', size: 201 }
    })
    assert.deepEqual(seen, ['ZenNotes-2.93.0-mac-arm64.dmg'])
    assert.match(out, /dmg\n {4}sha512: NEWDMG\n {4}size: 201\n/)
    assert.match(out, /zip\n {4}sha512: ZIPSHA\n {4}size: 100\n/)
    assert.match(out, /^sha512: ZIPSHA$/m)
    assert.equal(out.split('\n').length, feed.split('\n').length)
  })

  it('leaves a feed with no .dmg as it was', () => {
    const zipOnly = feed.replace(/ {2}- url: [^\n]*dmg\n[^\n]*\n[^\n]*\n/, '')
    assert.equal(refreshDmgEntries(zipOnly, () => assert.fail('no dmg')), zipOnly)
  })
})

describe('Mac Calendar app access', () => {
  const desktop = path.join(root, 'apps/desktop')
  const read = (file) => readFileSync(path.join(desktop, file), 'utf8')

  it('asks for calendars in the app\'s own Info.plist, on macOS 14 and earlier', () => {
    const info = pkg.build.mac.extendInfo
    assert.equal(info.NSCalendarsFullAccessUsageDescription, CALENDAR_USAGE)
    assert.equal(info.NSCalendarsUsageDescription, CALENDAR_USAGE)
    assert.equal(zotlyConfig.mac.extendInfo.NSCalendarsFullAccessUsageDescription, CALENDAR_USAGE)
  })

  it('signs the app and its helpers with the calendars entitlement', () => {
    for (const file of ['build/entitlements.mac.plist', 'build/entitlements.mac.inherit.plist', 'native/mac-calendars/calendars.entitlements']) {
      assert.match(read(file), /<key>com\.apple\.security\.personal-information\.calendars<\/key>\s*<true\/>/, file)
    }
  })

  it('builds the helper in afterPack, for each architecture, under the name the app runs', () => {
    assert.match(read('build/after-pack.js'), /buildMacCalendars\(/)
    assert.match(read('src/main/mac-calendars.ts'), new RegExp(`MAC_CALENDARS_HELPER = '${MAC_CALENDARS_HELPER}'`))
    for (const [arch, target] of [['arm64', 'arm64-apple-macos12.0'], ['x64', 'x86_64-apple-macos12.0']]) {
      const args = swiftcArguments({ arch, sdk: '/sdk', infoPlist: '/w/Info.plist', output: '/w/out' })
      assert.equal(args[args.indexOf('-target') + 1], target)
      assert.ok(args.includes('EventKit'))
      assert.ok(args.join(' ').includes('-Xlinker -sectcreate -Xlinker __TEXT -Xlinker __info_plist -Xlinker /w/Info.plist'))
    }
    assert.throws(() => swiftcArguments({ arch: 'ia32', sdk: '/sdk', infoPlist: 'i', output: 'o' }), /Unsupported/)
  })

  it('fills the helper\'s Info.plist for this app', () => {
    const plist = helperInfoPlist(read('native/mac-calendars/Info.plist'), { appId: 'com.kirankumarmanku.zennotes', version: '2.93.0' })
    assert.match(plist, /<string>com\.kirankumarmanku\.zennotes\.calendars<\/string>/)
    assert.match(plist, /<key>NSCalendarsFullAccessUsageDescription<\/key>\s*<string>ZenNotes reads your calendars/)
    assert.doesNotMatch(plist, /__[A-Z_]+__/)
    assert.match(helperInfoPlist('<string>__USAGE__</string>', { appId: 'a', version: '1', usage: 'a < b & c' }), /a &lt; b &amp; c/)
  })

  it('checks each built app for the helper, its architecture and the entitlement', () => {
    const script = readFileSync(path.join(root, 'tooling/scripts/zotly-mac-release.sh'), 'utf8')
    assert.match(script, /Contents\/MacOS\/zotly-calendars/)
    assert.match(script, /lipo -archs "\$helper"/)
    assert.match(script, /personal-information\.calendars/)
  })
})

describe('where the Mac app sends people for releases', () => {
  it('opens the fork\'s releases, the same place the updater reads', () => {
    assert.equal(pkg.homepage, 'https://github.com/kirankumarmanku/zennotes/releases/latest')
    assert.deepEqual(zotlyConfig.publish, [{ provider: 'github', owner: 'kirankumarmanku', repo: 'zennotes' }])
    for (const file of ['apps/desktop/src/main/index.ts', 'packages/app-core/src/lib/commands.ts', 'packages/app-core/src/components/SettingsModal.tsx']) {
      const source = readFileSync(path.join(root, file), 'utf8')
      assert.doesNotMatch(source, /ZenNotes\/zennotes\/releases/, file)
      assert.match(source, /kirankumarmanku\/zennotes\/releases\/latest/, file)
    }
  })
})

describe('publishing a Zotly Mac release', () => {
  const workflow = readFileSync(path.join(root, '.github/workflows/zotly-mac.yml'), 'utf8')
  const publish = workflow.slice(workflow.indexOf('- name: Publish the release'))

  it('makes the release tag with ZOTLY_RELEASE_TOKEN when there is one', () => {
    // The workflow token gets 403 making a tag on a commit that changes
    // .github/workflows, which every upstream merge does.
    assert.match(publish, /GH_TOKEN: \$\{\{ secrets\.ZOTLY_RELEASE_TOKEN \|\| github\.token \}\}/)
  })

  it('says how to publish when GitHub refuses the workflow token', () => {
    assert.match(publish, /::error::.*ZOTLY_RELEASE_TOKEN.*git push origin/)
  })
})

describe('a tag pushed by the release itself', () => {
  const workflow = readFileSync(path.join(root, '.github/workflows/zotly-mac.yml'), 'utf8')

  it('builds nothing when the tag already has a published update feed', () => {
    // Otherwise the second run replaces the release's files mid-download.
    assert.match(workflow, /needs: check\n\s+if: needs\.check\.outputs\.build == 'true'/)
    assert.match(workflow, /grep -qx 'latest-mac\.yml'/)
  })
})
