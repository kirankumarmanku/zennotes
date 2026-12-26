// @vitest-environment jsdom

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { NoteMeta } from '@shared/ipc'
import { parseTasksFromBody, type VaultTask } from '@shared/tasks'
import { taskIndexInBody, useStore } from './store'

// Kiran (2026-12-26): writing a meeting note, a task ticked on Home ticked the
// line above it. Home's tasks come from the last scan of the file; the open
// note's buffer runs ahead of that scan while someone types, so a line added
// above a task moved it, and its old index named another line.

const PATH = 'inbox/Meetings/2026-12-26 1000 Design review.md'
const TITLE = '2026-12-26 1000 Design review'
const SAVED = '# Design review\n\n## Action items\n\n- [ ] Call Sam\n- [ ] Send the deck\n'
// Typed since the last save: a new action item above the others.
const TYPING = '# Design review\n\n## Action items\n\n- [ ] Draft the agenda\n- [ ] Call Sam\n- [ ] Send the deck\n'

function meta(): NoteMeta {
  return {
    path: PATH, title: TITLE, folder: 'inbox', siblingOrder: 0, createdAt: 0, updatedAt: 1, size: 0,
    tags: [], wikilinks: [], hasAttachments: false, assetEmbeds: [], excerpt: ''
  }
}
const scan = (body: string): VaultTask[] => parseTasksFromBody(body, { path: PATH, title: TITLE, folder: 'inbox' })
const listed = (content: string): VaultTask => scan(SAVED).find((t) => t.content === content)!
const lines = (): string[] => useStore.getState().noteContents[PATH]!.body.split('\n').filter((l) => l.startsWith('- ['))

describe('a task acted on from a list while its note is being written', () => {
  let original: ReturnType<typeof useStore.getState>
  const writeNote = vi.fn(async () => meta())
  beforeEach(() => {
    original = useStore.getState()
    writeNote.mockClear()
    Object.defineProperty(window, 'zen', {
      configurable: true,
      value: { readNote: vi.fn(async () => ({ ...meta(), body: SAVED })), writeNote, scanTasksForPath: vi.fn(async () => scan(SAVED)) }
    })
    useStore.setState({
      vault: { root: '/vault', name: 'Vault' } as never,
      notes: [meta()],
      vaultTasks: scan(SAVED),
      noteContents: { [PATH]: { ...meta(), body: TYPING } },
      noteDirty: { [PATH]: true }
    })
  })
  afterEach(() => useStore.setState(original, true))

  it('ticks the task that was tapped, not the line now at its old place', async () => {
    await useStore.getState().toggleTaskFromList(listed('Call Sam'))
    expect(lines()).toEqual(['- [ ] Draft the agenda', '- [x] Call Sam', '- [ ] Send the deck'])
  })

  it('cancels and starts the task that was tapped', async () => {
    await useStore.getState().cancelTaskFromList(listed('Send the deck'))
    await useStore.getState().startTaskFromList(listed('Call Sam'))
    expect(lines()).toEqual(['- [ ] Draft the agenda', '- [/] Call Sam', '- [-] Send the deck'])
  })

  it('gives the tapped task its due date', async () => {
    await useStore.getState().applyTaskMutation(listed('Call Sam'), { kind: 'set-due', due: '2026-12-30' })
    expect(lines()).toEqual(['- [ ] Draft the agenda', '- [ ] Call Sam due:2026-12-30', '- [ ] Send the deck'])
  })

  it('keeps to its own place when the tapped line was itself edited since', async () => {
    useStore.setState({ noteContents: { [PATH]: { ...meta(), body: SAVED.replace('Call Sam', 'Call Sam back') } } })
    await useStore.getState().toggleTaskFromList(listed('Call Sam'))
    expect(lines()).toEqual(['- [x] Call Sam back', '- [ ] Send the deck'])
  })
})

describe('taskIndexInBody', () => {
  it('keeps the index while the line still reads the same, ticked or not', () => {
    expect(taskIndexInBody(SAVED.replace('- [ ] Call', '- [x] Call'), listed('Call Sam'))).toBe(0)
  })
  it('follows the line when lines above it moved, nearest its old place', () => {
    expect(taskIndexInBody(TYPING, listed('Call Sam'))).toBe(1)
    const twice = '- [ ] Call Sam\n- [ ] Other\n- [ ] Other\n- [ ] Call Sam\n'
    expect(taskIndexInBody(twice, { ...listed('Call Sam'), taskIndex: 2 })).toBe(3)
  })
  it('keeps its index when no line reads as the task did', () => {
    expect(taskIndexInBody('- [ ] Something else\n', listed('Call Sam'))).toBe(0)
  })
})
