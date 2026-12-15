// @vitest-environment jsdom
import { beforeEach, describe, expect, it, vi } from 'vitest'

/**
 * A vault.json synced in from another device can rename the open vault while
 * the Mac is still reading its tasks. A renamed vault is the same vault, so
 * the scan must still land: Home stayed on "Loading tasks…" for good, and
 * the folder-change guards took the vault for another one.
 */
describe('a vault renamed by its settings mid-scan', () => {
  let releaseScan!: (tasks: unknown[]) => void
  let zen: Record<string, unknown>

  beforeEach(() => {
    zen = {
      getCapabilities: () => ({}),
      listNotes: async () => [],
      listFolders: async () => [],
      listAssets: async () => [],
      hasAssetsDir: async () => false,
      getVaultSettings: vi.fn(async () => ({ displayName: 'Personal (phone)' })),
      scanTasks: vi.fn(
        () =>
          new Promise((resolve) => {
            releaseScan = resolve
          })
      ),
      scanTasksForPath: async () => [],
      readNote: async () => {
        throw new Error('not in this test')
      }
    }
    Object.defineProperty(window, 'zen', { configurable: true, value: zen })
    vi.resetModules()
    localStorage.clear()
  })

  it('ends the loading state with the scanned tasks', async () => {
    const { useStore } = await import('./store')
    useStore.setState({ vault: { root: '/v/Personal', name: 'Personal' } })
    const scan = useStore.getState().refreshTasks()
    expect(useStore.getState().tasksLoading).toBe(true)

    await useStore.getState().applyChange(
      { kind: 'change', path: '.zennotes/vault.json', folder: 'inbox', scope: 'vault-settings' } as never
    )
    expect(useStore.getState().vault?.name).toBe('Personal (phone)')

    const task = {
      id: 'inbox/a.md:0',
      sourcePath: 'inbox/a.md',
      sourceTitle: 'a',
      sourceFolder: 'inbox',
      lineNumber: 0,
      rawText: '- [ ] call Sam',
      content: 'call Sam',
      checked: false,
      priority: null,
      tags: [],
      dueDate: '2026-12-15',
      waiting: false
    }
    releaseScan([task])
    await scan

    expect(useStore.getState().tasksLoading).toBe(false)
    expect(useStore.getState().vaultTasks.map((t) => t.content)).toEqual(['call Sam'])
  })

  it('drops a scan that belongs to another vault', async () => {
    const { useStore } = await import('./store')
    useStore.setState({ vault: { root: '/v/Personal', name: 'Personal' } })
    const scan = useStore.getState().refreshTasks()
    useStore.setState({ vault: { root: '/v/Work', name: 'Work' }, vaultTasks: [] })
    releaseScan([{ id: 'x', content: 'from Personal', sourcePath: 'a.md' }])
    await scan
    expect(useStore.getState().vaultTasks).toEqual([])
  })
})

describe('new notes while a file operation holds the vault', () => {
  beforeEach(() => {
    Object.defineProperty(window, 'zen', {
      configurable: true,
      value: { getCapabilities: () => ({}) }
    })
    vi.resetModules()
    localStorage.clear()
  })

  it('is nothing to report when no operation holds it', async () => {
    const { useStore, noteWriteBlock } = await import('./store')
    useStore.setState({ vault: { root: '/v/Personal', name: 'Personal' } })
    expect(noteWriteBlock()).toBeNull()
  })

  it('turns into a stuck operation with a way out once it has held the vault too long', async () => {
    const quitApp = vi.fn()
    Object.defineProperty(window, 'zen', {
      configurable: true,
      value: { getCapabilities: () => ({}), quitApp }
    })
    const { useStore, noteWriteBlock, STUCK_FILE_OPERATION_MS } = await import('./store')
    const { runWorkspaceTransition } = await import('./lib/workspace-transition')
    const { useToastStore } = await import('./lib/toast')
    useStore.setState({ vault: { root: '/v/Personal', name: 'Personal' } })
    // A host call that never answers, like a read of a file a cloud drive
    // has not fetched.
    void runWorkspaceTransition(() => new Promise<void>(() => {}))
    await vi.waitFor(() => expect(noteWriteBlock()).not.toBeNull())
    expect(noteWriteBlock()?.stuck).toBe(false)
    const later = Date.now() + STUCK_FILE_OPERATION_MS + 1
    expect(noteWriteBlock(later)?.stuck).toBe(true)

    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(later)
    try {
      await useStore.getState().createAndOpen('inbox')
      await useStore.getState().createAndOpen('inbox')
    } finally {
      vi.useRealTimers()
    }
    const stuck = useToastStore.getState().toasts.filter((toast) => toast.type === 'error')
    expect(stuck).toHaveLength(1)
    expect(stuck[0].action?.label).toBe('Quit')
    stuck[0].action?.onClick()
    expect(quitApp).toHaveBeenCalledTimes(1)
  })
})
