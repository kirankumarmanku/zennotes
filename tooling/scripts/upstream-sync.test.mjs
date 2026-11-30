import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { test } from 'node:test'
import {
  compareVersions,
  nextForkVersion,
  resolveVersionConflicts,
  setManifestVersion,
  setVersions
} from './upstream-sync.mjs'

test('takes upstream version when upstream is ahead, else raises the fork patch', () => {
  assert.equal(nextForkVersion('2.93.1', '2.95.0'), '2.95.0')
  assert.equal(nextForkVersion('2.95.0', '2.95.0'), '2.95.1')
  assert.equal(nextForkVersion('2.95.1', '2.95.1'), '2.95.2')
  assert.equal(nextForkVersion('2.95.2', '2.95.1'), '2.95.3')
  assert.equal(nextForkVersion('2.95.2', '2.96.0-beta.1'), '2.96.0')
  assert.equal(compareVersions('2.10.0', '2.9.9'), 1)
})

test('resolves conflicts that only differ in version lines, taking upstream', () => {
  const text = [
    '{',
    '<<<<<<< HEAD',
    '  "version": "2.93.1",',
    '=======',
    '  "version": "2.95.0",',
    '>>>>>>> upstream/main',
    '  "private": true',
    '}',
    ''
  ].join('\n')
  const result = resolveVersionConflicts(text)
  assert.equal(result.resolved, true)
  assert.equal(result.text, '{\n  "version": "2.95.0",\n  "private": true\n}\n')
})

test('leaves any other conflict alone', () => {
  const text = [
    '<<<<<<< HEAD',
    '  "version": "2.93.1",',
    '  "main": "a.js",',
    '=======',
    '  "version": "2.95.0",',
    '  "main": "b.js",',
    '>>>>>>> upstream/main',
    ''
  ].join('\n')
  assert.deepEqual(resolveVersionConflicts(text), { text, resolved: false })
  assert.equal(resolveVersionConflicts('{}\n').resolved, false)
})

test('sets the version of the root, following workspaces and the lockfile', () => {
  const root = mkdtempSync(path.join(tmpdir(), 'upstream-sync-'))
  const write = (file, value) => {
    mkdirSync(path.dirname(path.join(root, file)), { recursive: true })
    writeFileSync(path.join(root, file), typeof value === 'string' ? value : `${JSON.stringify(value, null, 2)}\n`)
  }
  write('package.json', { name: 'mono', version: '2.95.0', workspaces: ['apps/*', 'packages/*'] })
  write('apps/desktop/package.json', '{\n  "name": "desktop",\n  "version": "2.93.1",\n  "deps": { "x": { "version": "1.0.0" } }\n}\n')
  write('packages/cli/package.json', { name: 'cli', version: '0.20.0' })
  write('package-lock.json', {
    name: 'mono',
    version: '2.95.0',
    packages: {
      '': { name: 'mono', version: '2.95.0' },
      'apps/desktop': { name: 'desktop', version: '2.93.1' },
      'packages/cli': { name: 'cli', version: '0.20.0' }
    }
  })

  const changed = setVersions(root, '2.95.0', ['2.93.1', '2.95.0'])
  assert.deepEqual(changed, [path.join('apps', 'desktop', 'package.json'), 'package-lock.json'])
  assert.equal(
    readFileSync(path.join(root, 'apps/desktop/package.json'), 'utf8'),
    '{\n  "name": "desktop",\n  "version": "2.95.0",\n  "deps": { "x": { "version": "1.0.0" } }\n}\n'
  )
  const lock = JSON.parse(readFileSync(path.join(root, 'package-lock.json'), 'utf8'))
  assert.equal(lock.packages['apps/desktop'].version, '2.95.0')
  assert.equal(lock.packages['packages/cli'].version, '0.20.0')
  assert.equal(JSON.parse(readFileSync(path.join(root, 'packages/cli/package.json'), 'utf8')).version, '0.20.0')
})

test('changes only the top-level version of a manifest', () => {
  assert.equal(
    setManifestVersion('{\n  "version": "1.0.0",\n  "a": {\n    "version": "9.9.9"\n  }\n}\n', '1.0.1'),
    '{\n  "version": "1.0.1",\n  "a": {\n    "version": "9.9.9"\n  }\n}\n'
  )
})
