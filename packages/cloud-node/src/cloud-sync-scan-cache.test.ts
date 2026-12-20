import { mkdtemp, rm, writeFile, utimes } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import type { CloudSyncState } from '@zennotes/shared-domain/cloud-sync-engine'
import { DesktopCloudSyncRepository, type DesktopScanCacheEntry } from './cloud-sync-filesystem'

const dirs: string[] = []
afterEach(async () => {
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })))
})

function trackedFrom(items: Array<{ path: string; content: { sha256: string } }>): CloudSyncState {
  return {
    version: 1,
    items: Object.fromEntries(items.map((item, i) => [`id-${i}`, { item_id: `id-${i}`, path: item.path, sha256: item.content.sha256 }]))
  } as unknown as CloudSyncState
}

describe('DesktopCloudSyncRepository with a scan cache', () => {
  it('reads only files that changed since the last scan that the engine agreed on', async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'zn-scan-'))
    dirs.push(root)
    for (let i = 0; i < 30; i += 1) await writeFile(path.join(root, `n${i}.md`), `note ${i}\n`)
    let cache: Record<string, DesktopScanCacheEntry> = {}
    let tracked: CloudSyncState | null = null
    const progress: Array<[number, number]> = []
    const repository = new DesktopCloudSyncRepository(root, {}, {
      loadTracked: async () => tracked,
      load: async () => cache,
      save: async (next) => {
        cache = next
      },
      onProgress: (done, total) => progress.push([done, total])
    })
    const first = await repository.scan()
    expect(first).toHaveLength(30)
    expect(first.every((item) => typeof item.content.data === 'string')).toBe(true)
    expect(progress.at(-1)).toEqual([30, 30])

    // Not yet agreed with a remote: every file is read again.
    const second = await repository.scan()
    expect(second.every((item) => typeof item.content.data === 'string')).toBe(true)

    tracked = trackedFrom(second)
    const later = new Date(Date.now() + 5_000)
    await writeFile(path.join(root, 'n3.md'), 'edited\n')
    await utimes(path.join(root, 'n3.md'), later, later)
    const third = await repository.scan()
    expect(third).toHaveLength(30)
    const edited = third.find((item) => item.path === 'n3.md')!
    expect(edited.content.data).toBe('edited\n')
    const untouched = third.find((item) => item.path === 'n7.md')!
    expect(untouched.content.sha256).toBe(second.find((item) => item.path === 'n7.md')!.content.sha256)
    expect(() => untouched.content.data).toThrow(/scan cache/)
  })
})
