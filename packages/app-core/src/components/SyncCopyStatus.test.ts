import { describe, expect, it } from 'vitest'
import type { SyncCopyStatus } from '@zennotes/bridge-contract/s3-sync'
import { syncCopyLine, syncCopyNotices } from './SyncCopyStatus'

const none = { count: 0, paths: [] }
const copy = (over: Partial<SyncCopyStatus> = {}): SyncCopyStatus => ({
  state: 'ready',
  location: 'the folder personal notes',
  done: 0,
  total: 0,
  files: 4012,
  finishedAt: 1,
  error: null,
  problems: { edited: none, taken: none, refused: none, undeletable: none, large: none },
  ...over
})
const time = () => 'today'

describe('the readable copy’s lines in Settings', () => {
  it('says where it is and how far it has come', () => {
    expect(syncCopyLine(copy(), 'drive', time)).toBe('Readable copy: 4,012 files in the folder personal notes. Last up to date today.')
    expect(syncCopyLine(copy({ state: 'copying', done: 120, total: 4012 }), 'drive', time)).toBe(
      'Readable copy: copying to the folder personal notes, 120 of 4,012 files.'
    )
    expect(syncCopyLine(copy({ state: 'waiting', finishedAt: null }), 'drive', time)).toContain('after the next sync')
  })

  it('keeps a failed copy apart from the sync', () => {
    expect(syncCopyLine(copy({ state: 'error', error: 'Your Google Drive is full.', finishedAt: null }), 'drive', time)).toBe(
      'Readable copy: the last try didn’t finish. Your Google Drive is full. Your notes still sync, and it will try again.'
    )
  })

  it('names the permission a bucket is missing, and the files it left alone', () => {
    expect(syncCopyNotices(copy(), 'bucket')).toEqual([])
    const [undeletable, edited] = syncCopyNotices(
      copy({
        location: 'my-bucket/zotly/notes/personal-2/',
        problems: { edited: { count: 1, paths: ['a.md'] }, taken: none, refused: none, undeletable: { count: 7, paths: ['b.md', 'c.md'] }, large: none }
      }),
      'bucket'
    )
    expect(undeletable).toContain('b.md, c.md and 5 more')
    expect(undeletable).toContain('s3:DeleteObject on my-bucket/zotly/notes/personal-2/*')
    expect(edited).toContain('a.md')
  })

  it('says which files in a Drive folder did not come in, and nothing about edits there', () => {
    const notices = syncCopyNotices(
      copy({
        problems: { edited: { count: 1, paths: ['a.md'] }, taken: none, refused: none, undeletable: none, large: none },
        incoming: { refused: { count: 1, paths: ['why?.md'] }, native: { count: 2, paths: ['Budget', 'Trip'] }, large: none }
      }),
      'drive'
    )
    expect(notices).toHaveLength(2)
    expect(notices[0]).toContain('why?.md')
    expect(notices[1]).toBe('2 files made with Google Docs, Sheets or the like stay in Google Drive only: Budget, Trip.')
    expect(notices.join(' ')).not.toMatch(/a\.md|S3|bucket/)
  })
})
