/**
 * Leaving the app finishes a sync (the phones' background-sync.ts). It used
 * to know only Cloud, so a vault that syncs with S3 kept an edit made just
 * before leaving until the next Sync now.
 */
import assert from 'node:assert/strict'
import { afterEach, describe, it } from 'vitest'
import { createMemoryS3ObjectStore } from '@zennotes/shared-domain/s3-object-store'
import type { S3SyncSettingsInput } from '@zennotes/bridge-contract/s3-sync'
import { installTestHost } from '../test/test-host'
import { MemoryVaultFileSystem } from './memory-fs'
import { configureMobileS3Sync, saveMobileS3Sync } from './mobile-s3-sync'
import {
  activePortableVault,
  openPortableVault,
  openVaultBackgroundSyncHost,
  s3BackgroundSyncHost
} from './portable-bridge'

const input: S3SyncSettingsInput = {
  bucket: 'kiran-notes',
  region: 'us-east-1',
  endpoint: null,
  prefix: 'zotly/',
  forcePathStyle: false,
  accessKeyId: 'AKIATEST',
  secretAccessKey: 'secret-for-tests',
  vaultName: 'Notes'
}

afterEach(() => {
  configureMobileS3Sync({})
})

describe('background sync for the open vault', () => {
  it('finishes an S3 sync for a vault that syncs with S3, and waits for one that does not', async () => {
    const bucket = createMemoryS3ObjectStore()
    installTestHost({ shell: { deviceWord: 'iPhone' } })
    configureMobileS3Sync({ readableCopy: null, createStore: () => bucket })
    const files = new MemoryVaultFileSystem('phone/background')
    await openPortableVault('Notes', files)

    assert.equal(await s3BackgroundSyncHost.ready(), false)
    assert.equal(await openVaultBackgroundSyncHost.ready(), false)

    await saveMobileS3Sync(activePortableVault(), input)
    assert.equal(await s3BackgroundSyncHost.ready(), true)
    assert.equal(await openVaultBackgroundSyncHost.ready(), true)

    const before = [...bucket.objects.keys()].length
    await files.writeText('inbox/left.md', '# Written just before leaving\n')
    await openVaultBackgroundSyncHost.sync()
    assert.ok([...bucket.objects.keys()].length > before, 'the note reached the bucket')
  })
})
