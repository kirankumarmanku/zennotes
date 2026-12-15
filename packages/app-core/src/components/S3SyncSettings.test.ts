import { describe, expect, it } from 'vitest'
import { s3SyncProgressText, s3SyncStatusLine } from './S3SyncSettings'

describe('S3 sync progress line', () => {
  it('counts files received and sent', () => {
    expect(s3SyncProgressText({ stage: 'receiving', done: 120, total: 1840 })).toBe(
      `Receiving files: 120 of ${(1840).toLocaleString()}.`
    )
    expect(s3SyncProgressText({ stage: 'sending', done: 3, total: 40 })).toBe('Sending files: 3 of 40.')
  })

  it('says nothing before any files move', () => {
    expect(s3SyncProgressText(null)).toBeNull()
    expect(s3SyncProgressText({ stage: 'receiving', done: 0, total: 0 })).toBeNull()
  })
})

describe('S3 sync status line', () => {
  const at = (iso: string) => Date.parse(iso)
  const formatTime = (ms: number) => new Date(ms).toISOString()
  const base = {
    configured: true,
    hasSecretKey: true,
    lastSyncedAt: at('2026-12-03T23:16:29Z'),
    lastError: null,
    syncing: false,
    progress: null,
    syncingSince: null,
    device: 'iPhone'
  }

  it('shows the last good sync when all is well', () => {
    expect(s3SyncStatusLine({ busy: null, status: base, message: null, formatTime })).toBe(
      'Last synced 2026-12-03T23:16:29.000Z.'
    )
  })

  it('says it is syncing before any file moves, not the old time', () => {
    const status = { ...base, syncing: true, syncingSince: at('2026-12-15T18:00:00Z') }
    expect(
      s3SyncStatusLine({ busy: null, status, message: null, now: at('2026-12-15T18:00:30Z'), formatTime })
    ).toBe('Syncing… Checking for changes.')
  })

  it('says when a long run started, so one that never ends is plain to see', () => {
    const status = {
      ...base,
      syncing: true,
      syncingSince: at('2026-12-15T18:00:00Z'),
      progress: { stage: 'receiving' as const, done: 3, total: 40 }
    }
    expect(
      s3SyncStatusLine({ busy: null, status, message: null, now: at('2026-12-15T18:10:00Z'), formatTime })
    ).toBe('Syncing… Receiving files: 3 of 40. Started 2026-12-15T18:00:00.000Z.')
  })

  it('puts a failed run’s reason beside the last good sync', () => {
    const status = { ...base, lastError: 'The connection to the bucket notes kept timing out.' }
    expect(s3SyncStatusLine({ busy: null, status, message: null, formatTime })).toBe(
      'The connection to the bucket notes kept timing out. Last synced 2026-12-03T23:16:29.000Z.'
    )
  })

  it('says the vault is not syncing when this device has lost the secret key', () => {
    const status = { ...base, hasSecretKey: false }
    expect(s3SyncStatusLine({ busy: null, status, message: null, formatTime })).toMatch(
      /^The secret access key is missing from this iPhone, so this vault isn’t syncing\./
    )
  })
})
