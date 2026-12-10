#!/usr/bin/env node
// The notes on a Zotly Mac release (.github/workflows/zotly-mac.yml and
// zotly-release-notes.yml).
//
// A hand-written release-notes/zotly-mac/<tag>.md wins. Without one, the notes
// list what changed since the last zotly-mac-v* release, one line per commit on
// main (first parent), with upstream ZenNotes merges as one line.
//
//   node tooling/scripts/zotly-release-notes.mjs --tag zotly-mac-v2.98.2008-2008
import { execFileSync } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

export const SIGNED_LINE =
  'Signed with Developer ID and notarized. ZenNotes-mac-arm64.dmg is for Apple silicon Macs.'
export const MAX_ITEMS = 30

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..')

export function handWrittenNotesPath(tag, dir = root) {
  return path.join(dir, 'release-notes', 'zotly-mac', `${tag}.md`)
}

export function formatReleaseNotes({ handWritten = '', subjects = [], upstreamMerges = 0, previousTag = null }) {
  const own = handWritten.trim()
  if (own) return `${own}\n\n${SIGNED_LINE}\n`
  const items = subjects.map((s) => s.trim()).filter(Boolean)
  const lines = items.slice(0, MAX_ITEMS).map((s) => `- ${s}`)
  if (items.length > MAX_ITEMS) lines.push(`- And ${items.length - MAX_ITEMS} more changes`)
  if (upstreamMerges > 0) lines.push('- The latest changes from upstream ZenNotes')
  const since = previousTag ? ` since ${previousTag}` : ''
  const body = lines.length
    ? `## What's new${since}\n\n${lines.join('\n')}`
    : `No app changes${since}.`
  return `${body}\n\n${SIGNED_LINE}\n`
}

function git(args) {
  return execFileSync('git', args, { cwd: root, encoding: 'utf8' }).trim()
}

function refExists(ref) {
  try {
    git(['rev-parse', '--verify', '--quiet', `${ref}^{commit}`])
    return true
  } catch {
    return false
  }
}

export function previousReleaseTag(head) {
  try {
    return git(['describe', '--tags', '--abbrev=0', '--match', 'zotly-mac-v*', `${head}^`]) || null
  } catch {
    return null
  }
}

export function releaseNotes(tag) {
  const file = handWrittenNotesPath(tag)
  const handWritten = existsSync(file) ? readFileSync(file, 'utf8') : ''
  if (handWritten.trim()) return formatReleaseNotes({ handWritten })
  const head = tag && refExists(tag) ? tag : 'HEAD'
  const previousTag = previousReleaseTag(head)
  const range = previousTag ? [`${previousTag}..${head}`] : ['-1', head]
  const subjects = git(['log', '--first-parent', '--no-merges', '--format=%s', ...range])
    .split('\n')
    .filter(Boolean)
  const merges = git(['log', '--first-parent', '--merges', '--format=%h', ...range])
    .split('\n')
    .filter(Boolean).length
  return formatReleaseNotes({ subjects, upstreamMerges: merges, previousTag })
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  const i = process.argv.indexOf('--tag')
  const tag = i >= 0 ? process.argv[i + 1] : ''
  process.stdout.write(releaseNotes(tag))
}
