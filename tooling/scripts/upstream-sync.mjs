#!/usr/bin/env node
// Helpers for .github/workflows/upstream-sync.yml, which merges the original
// ZenNotes repository's main into this fork's main.
//
//   node tooling/scripts/upstream-sync.mjs resolve <file>...
//     Resolves merge conflicts in package.json files that are only about the
//     "version" field, taking upstream's side (the version is set again
//     afterwards). Exits 1, leaving the files as they were, when any conflict
//     in them is about anything else. package-lock.json is not resolved here:
//     the workflow takes upstream's and has npm bring it in line.
//
//   node tooling/scripts/upstream-sync.mjs version <fork-version> <upstream-version>
//     Sets the version of the root package, every workspace package that
//     follows it, and package-lock.json to the fork's next version, and prints
//     it. That is upstream's version when upstream is ahead of the fork, and
//     otherwise the fork's version with its patch number raised by one, so a
//     merged build always outranks the last one built from the fork and the
//     Zotly Mac app's updater offers it.
import { existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const VERSION_LINE = /^\s*"version":\s*"[^"]*",?\s*$/

/** [major, minor, patch] of a version such as 2.95.0, v2.95.0 or 2.96.0-beta.1. */
export function parseVersion(version) {
  const match = /^v?(\d+)\.(\d+)\.(\d+)/.exec(String(version).trim())
  if (!match) throw new Error(`Not a version: ${version}`)
  return match.slice(1, 4).map(Number)
}

export function compareVersions(a, b) {
  const [x, y] = [parseVersion(a), parseVersion(b)]
  for (let i = 0; i < 3; i += 1) {
    if (x[i] !== y[i]) return x[i] > y[i] ? 1 : -1
  }
  return 0
}

export function nextForkVersion(forkVersion, upstreamVersion) {
  if (compareVersions(upstreamVersion, forkVersion) > 0) {
    return parseVersion(upstreamVersion).join('.')
  }
  const [major, minor, patch] = parseVersion(forkVersion)
  return `${major}.${minor}.${patch + 1}`
}

/**
 * The text with every conflict whose two sides differ only in "version" lines
 * replaced by upstream's side. `resolved` is false when the text has no
 * conflict markers or any conflict differs in something else; the text is then
 * returned unchanged.
 */
export function resolveVersionConflicts(text) {
  const lines = text.split('\n')
  const out = []
  let found = false
  for (let i = 0; i < lines.length; i += 1) {
    if (!lines[i].startsWith('<<<<<<< ')) {
      out.push(lines[i])
      continue
    }
    found = true
    const ours = []
    const theirs = []
    let side = ours
    let closed = false
    for (i += 1; i < lines.length; i += 1) {
      const line = lines[i]
      if (line.startsWith('|||||||')) return { text, resolved: false }
      if (line === '=======' && side === ours) {
        side = theirs
        continue
      }
      if (line.startsWith('>>>>>>> ') && side === theirs) {
        closed = true
        break
      }
      side.push(line)
    }
    if (!closed || ours.length !== theirs.length) return { text, resolved: false }
    for (let j = 0; j < ours.length; j += 1) {
      if (ours[j] === theirs[j]) continue
      if (!VERSION_LINE.test(ours[j]) || !VERSION_LINE.test(theirs[j])) {
        return { text, resolved: false }
      }
    }
    out.push(...theirs)
  }
  return { text: out.join('\n'), resolved: found }
}

function isVersionFile(file) {
  return path.basename(file) === 'package.json'
}

function resolveFiles(files) {
  const results = []
  for (const file of files) {
    if (!isVersionFile(file) || !existsSync(file)) {
      console.error(`Not only a version conflict: ${file}`)
      return false
    }
    const result = resolveVersionConflicts(readFileSync(file, 'utf8'))
    if (!result.resolved) {
      console.error(`Not only a version conflict: ${file}`)
      return false
    }
    results.push([file, result.text])
  }
  for (const [file, text] of results) writeFileSync(file, text)
  return true
}

/** Workspace package folders (relative to root) from package.json's "workspaces" globs of the form dir/*. */
function workspaceDirs(root) {
  const manifest = JSON.parse(readFileSync(path.join(root, 'package.json'), 'utf8'))
  const dirs = []
  for (const pattern of manifest.workspaces ?? []) {
    if (!pattern.endsWith('/*')) {
      if (existsSync(path.join(root, pattern, 'package.json'))) dirs.push(pattern)
      continue
    }
    const parent = pattern.slice(0, -2)
    if (!existsSync(path.join(root, parent))) continue
    for (const entry of readdirSync(path.join(root, parent), { withFileTypes: true })) {
      const dir = `${parent}/${entry.name}`
      if (entry.isDirectory() && existsSync(path.join(root, dir, 'package.json'))) dirs.push(dir)
    }
  }
  return dirs.sort()
}

/** Replaces the top-level "version" of a package.json's text, keeping the rest byte for byte. */
export function setManifestVersion(text, version) {
  const pattern = /^( {2}|\t)"version":\s*"[^"]*"/m
  if (!pattern.test(text)) throw new Error('No top-level "version" field')
  return text.replace(pattern, (_match, indent) => `${indent}"version": "${version}"`)
}

/**
 * Sets `target` on the root package and on every workspace package whose
 * version is one of `follow` (the versions the root had on either side of the
 * merge), in their package.json files and in package-lock.json. Packages with
 * a version of their own are left alone. Returns the files it changed.
 */
export function setVersions(root, target, follow) {
  const following = new Set(follow.map((v) => parseVersion(v).join('.')))
  const changed = []
  const dirs = ['.']
  for (const dir of workspaceDirs(root)) {
    const manifest = JSON.parse(readFileSync(path.join(root, dir, 'package.json'), 'utf8'))
    if (manifest.version && following.has(parseVersion(manifest.version).join('.'))) dirs.push(dir)
  }
  for (const dir of dirs) {
    const file = path.join(root, dir, 'package.json')
    const before = readFileSync(file, 'utf8')
    const after = setManifestVersion(before, target)
    if (after !== before) {
      writeFileSync(file, after)
      changed.push(path.relative(root, file))
    }
  }
  const lockFile = path.join(root, 'package-lock.json')
  if (existsSync(lockFile)) {
    const before = readFileSync(lockFile, 'utf8')
    const lock = JSON.parse(before)
    lock.version = target
    for (const dir of dirs) {
      const key = dir === '.' ? '' : dir
      if (lock.packages?.[key]) lock.packages[key].version = target
    }
    const after = `${JSON.stringify(lock, null, 2)}\n`
    if (after !== before) {
      writeFileSync(lockFile, after)
      changed.push('package-lock.json')
    }
  }
  return changed
}

function main(argv) {
  const [command, ...args] = argv
  if (command === 'resolve') {
    return resolveFiles(args) ? 0 : 1
  }
  if (command === 'version' && args.length === 2) {
    const [forkVersion, upstreamVersion] = args
    const target = nextForkVersion(forkVersion, upstreamVersion)
    const root = process.cwd()
    const current = JSON.parse(readFileSync(path.join(root, 'package.json'), 'utf8')).version
    setVersions(root, target, [forkVersion, upstreamVersion, current])
    console.log(target)
    return 0
  }
  console.error('Usage: upstream-sync.mjs resolve <file>... | version <fork-version> <upstream-version>')
  return 2
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exitCode = main(process.argv.slice(2))
}
