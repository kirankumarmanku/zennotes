import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

import { MAX_ITEMS, SIGNED_LINE, formatReleaseNotes, releaseNotes } from './zotly-release-notes.mjs'

describe('formatReleaseNotes', () => {
  it('uses hand-written notes when there are some', () => {
    const notes = formatReleaseNotes({ handWritten: '## Quick Note\n\n- Always pin\n\n', subjects: ['ignored'] })
    assert.equal(notes, `## Quick Note\n\n- Always pin\n\n${SIGNED_LINE}\n`)
  })

  it('lists the commits since the last release, with upstream merges as one line', () => {
    const notes = formatReleaseNotes({
      subjects: ['Quick Note: always pin', 'Home lists only tasks with a due date'],
      upstreamMerges: 2,
      previousTag: 'zotly-mac-v2.98.2007-2007'
    })
    assert.equal(
      notes,
      "## What's new since zotly-mac-v2.98.2007-2007\n\n" +
        '- Quick Note: always pin\n- Home lists only tasks with a due date\n' +
        `- The latest changes from upstream ZenNotes\n\n${SIGNED_LINE}\n`
    )
  })

  it('caps a long list', () => {
    const subjects = Array.from({ length: MAX_ITEMS + 5 }, (_, n) => `Change ${n}`)
    const notes = formatReleaseNotes({ subjects })
    assert.match(notes, /- And 5 more changes\n/)
    assert.equal(notes.match(/^- Change /gm).length, MAX_ITEMS)
  })

  it('says so when nothing changed', () => {
    assert.equal(
      formatReleaseNotes({ previousTag: 'zotly-mac-v1-1' }),
      `No app changes since zotly-mac-v1-1.\n\n${SIGNED_LINE}\n`
    )
  })
})

describe('releaseNotes', () => {
  it('reads this repository without failing', () => {
    assert.match(releaseNotes('zotly-mac-v0.0.0-0'), /Signed with Developer ID/)
  })
})
