import { describe, expect, it } from 'vitest'
import { s3SyncProgressText } from './S3SyncSettings'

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
