// @vitest-environment jsdom

import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from 'vitest'
import type { NoteMeta } from '@shared/ipc'
import type { VaultTask } from '@shared/tasks'
import { EditorView } from '@codemirror/view'
import { useStore } from '../store'
import { HomeView } from './HomeView'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const focusEditorNormalMode = vi.hoisted(() => vi.fn())
vi.mock('../lib/editor-focus', () => ({ focusEditorNormalMode }))

function note(title: string, updatedAt: number): NoteMeta {
  return {
    path: `inbox/${title}.md`,
    title,
    folder: 'inbox',
    siblingOrder: 0,
    createdAt: 0,
    updatedAt,
    size: 0,
    tags: [],
    wikilinks: [],
    hasAttachments: false,
    assetEmbeds: [],
    excerpt: ''
  }
}

describe('HomeView: opening a note hands the keyboard to the editor (#863)', () => {
  let host: HTMLDivElement
  let root: Root
  let originalState: ReturnType<typeof useStore.getState>
  let selectNote: Mock<ReturnType<typeof useStore.getState>['selectNote']>

  beforeEach(() => {
    originalState = useStore.getState()
    host = document.createElement('div')
    document.body.append(host)
    root = createRoot(host)
    focusEditorNormalMode.mockClear()
    selectNote = vi.fn(async () => {})
    useStore.setState({
      notes: [note('Support', 2), note('Plans', 1)],
      folders: [],
      vaultTasks: [],
      tasksLoading: true,
      refreshTasks: vi.fn(async () => {}),
      selectNote,
      vaultSettings: { ...originalState.vaultSettings, favorites: ['inbox/Plans.md'] }
    })
    act(() => root.render(createElement(HomeView, { sidebarOpen: true, onShowSidebar: () => {} })))
  })

  afterEach(() => {
    act(() => root.unmount())
    host.remove()
    useStore.setState(originalState, true)
  })

  const click = async (selector: string): Promise<void> => {
    const row = host.querySelector<HTMLButtonElement>(selector)
    expect(row).not.toBeNull()
    await act(async () => {
      row!.click()
    })
  }

  it('from a recent note', async () => {
    await click('[data-home-section="recent"] [data-home-note-path="inbox/Support.md"]')
    expect(selectNote).toHaveBeenCalledWith('inbox/Support.md')
    expect(focusEditorNormalMode).toHaveBeenCalledTimes(1)
  })

  it('from a favorite note', async () => {
    await click('[data-home-favorite="note"][data-home-note-path="inbox/Plans.md"]')
    expect(selectNote).toHaveBeenCalledWith('inbox/Plans.md')
    expect(focusEditorNormalMode).toHaveBeenCalledTimes(1)
  })

  it('names a new note first: New note focuses its title field, like every other New note button', async () => {
    const createAndOpen = vi.fn(async () => {})
    act(() => useStore.setState({ createAndOpen }))
    const button = [...host.querySelectorAll('button')].find((b) => b.textContent?.trim() === 'New note')
    expect(button).toBeDefined()
    await act(async () => {
      button!.click()
    })
    expect(createAndOpen).toHaveBeenCalledWith('inbox', '', { focusTitle: true })
  })

  it('offers a new line only while One line a day is turned on', async () => {
    const openOneLineView = vi.fn(async () => {})
    const button = (): HTMLButtonElement | undefined =>
      [...host.querySelectorAll('button')].find((b) => b.textContent?.trim() === 'New line')
    act(() => useStore.setState({ openOneLineView, oneLineEnabled: false }))
    expect(button()).toBeUndefined()
    act(() => useStore.setState({ oneLineEnabled: true }))
    await act(async () => button()!.click())
    expect(openOneLineView).toHaveBeenCalledTimes(1)
  })

  it('only once the note has opened', async () => {
    let opened: () => void = () => {}
    selectNote.mockImplementation(() => new Promise<void>((resolve) => (opened = resolve)))
    await click('[data-home-section="recent"] [data-home-note-path="inbox/Support.md"]')
    expect(focusEditorNormalMode).not.toHaveBeenCalled()
    await act(async () => opened())
    expect(focusEditorNormalMode).toHaveBeenCalledTimes(1)
  })
})

describe('HomeView: Tasks leaves empty tasks out (#1026)', () => {
  let host: HTMLDivElement
  let root: Root
  let originalState: ReturnType<typeof useStore.getState>

  function isoOffset(days: number): string {
    const now = new Date()
    const d = new Date(now.getFullYear(), now.getMonth(), now.getDate() + days)
    return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`
  }

  function task(id: string, content: string, due?: string): VaultTask {
    return {
      id,
      sourcePath: `inbox/${id}.md`,
      noteTitle: `Note ${id}`,
      noteFolder: 'inbox',
      lineNumber: 0,
      taskIndex: 0,
      rawText: `- [ ] ${content}`.trimEnd(),
      content,
      checked: false,
      forwarded: false,
      cancelled: false,
      inProgress: false,
      waiting: false,
      tags: [],
      ...(due ? { due } : {})
    }
  }

  // Five real tasks, one of them late, and a daily-note template's two
  // placeholders: yesterday's (now overdue) and today's.
  const TASKS = [
    task('a-late', 'Renew the passport', isoOffset(-2)),
    task('b', 'Call the bank', isoOffset(0)),
    task('c', 'Water the plants', isoOffset(0)),
    task('d', 'Book the dentist', isoOffset(0)),
    task('e', 'Send the invoice', isoOffset(0)),
    task('blank-late', '', isoOffset(-1)),
    task('blank-today', '', isoOffset(0))
  ]

  beforeEach(() => {
    originalState = useStore.getState()
    host = document.createElement('div')
    document.body.append(host)
    root = createRoot(host)
    useStore.setState({
      notes: [],
      folders: [],
      vaultTasks: TASKS,
      tasksLoading: false,
      showArchivedTasks: false,
      refreshTasks: vi.fn(async () => {})
    })
  })

  afterEach(() => {
    act(() => root.unmount())
    host.remove()
    useStore.setState(originalState, true)
  })

  const section = (): Element => host.querySelector('[data-home-section="tasks"]')!
  const rows = (): string[] =>
    [...section().querySelectorAll('li')].map((li) => li.textContent ?? '')

  it('lists only real tasks, and the overdue badge and "+N more" count only them', () => {
    useStore.setState({ hideEmptyTasks: true })
    act(() => root.render(createElement(HomeView, { sidebarOpen: true, onShowSidebar: () => {} })))
    expect(rows()).toHaveLength(5)
    expect(rows().some((text) => text.includes('- [ ]'))).toBe(false)
    expect(section().textContent).toContain('1 overdue')
    expect(section().textContent).not.toMatch(/more tasks?/)

    // Off, they show again and count again.
    act(() => useStore.setState({ hideEmptyTasks: false }))
    expect(rows()).toHaveLength(6)
    expect(section().textContent).toContain('2 overdue')
    expect(section().textContent).toContain('+1 more task')
  })

  it('says all clear when the day holds only placeholders', () => {
    useStore.setState({ hideEmptyTasks: true, vaultTasks: TASKS.filter((t) => t.content === '') })
    act(() => root.render(createElement(HomeView, { sidebarOpen: true, onShowSidebar: () => {} })))
    expect(rows()).toHaveLength(0)
    expect(section().textContent).toContain('No open tasks. All clear.')
    expect(section().textContent).not.toContain('overdue')
  })

  it('shows what is coming up when nothing is due today, never tasks without a date', () => {
    useStore.setState({
      hideEmptyTasks: true,
      vaultTasks: [
        task('later', 'Plan the trip', isoOffset(3)),
        task('soon', 'Pick up the parcel', isoOffset(1)),
        task('old-1', 'Fix the bike'),
        task('old-2', 'Read the lease'),
        { ...task('done', 'Pay rent', isoOffset(2)), checked: true }
      ]
    })
    act(() => root.render(createElement(HomeView, { sidebarOpen: true, onShowSidebar: () => {} })))
    expect(section().textContent).toContain('Nothing due today. Coming up:')
    expect(rows()).toHaveLength(2)
    expect(rows()[0]).toContain('Pick up the parcel')
    expect(rows()[0]).toContain('Tomorrow')
    // The day sits under the task with the note's name, not beside it: on a
    // narrow phone with larger text it cut the task short (Kiran, 2026-12-26).
    const day = section().querySelector('[data-home-task-day]')!
    expect(day.textContent).toBe('Tomorrow')
    expect(day.closest('[data-home-task-meta]')).not.toBeNull()
    expect(rows()[1]).toContain('Plan the trip')
    expect(rows().join(' ')).not.toContain('Fix the bike')
    expect(rows().join(' ')).not.toContain('Read the lease')
  })

  it('says all clear when the only open tasks have no date and sit outside a daily note', () => {
    useStore.setState({
      hideEmptyTasks: true,
      vaultTasks: [task('old-1', 'Fix the bike'), task('old-2', 'Read the lease')]
    })
    act(() => root.render(createElement(HomeView, { sidebarOpen: true, onShowSidebar: () => {} })))
    expect(rows()).toHaveLength(0)
    expect(section().textContent).toContain('No open tasks. All clear.')
    expect(section().textContent).not.toContain('Coming up')
  })

  it("dates a daily note's and a Quick Note's undated tasks, and leaves other undated tasks out (Kiran, 2026-12-19)", () => {
    const now = new Date()
    const todayIso = isoOffset(0)
    const oldIso = isoOffset(-5)
    const dailyPath = `inbox/Daily Notes/${todayIso}.md`
    const oldDailyPath = `inbox/Daily Notes/${oldIso}.md`
    const quickPath = 'quick/Buy milk.md'
    useStore.setState({
      hideEmptyTasks: true,
      notes: [
        { ...note(todayIso, now.getTime()), path: dailyPath, folder: 'inbox' },
        { ...note(oldIso, now.getTime()), path: oldDailyPath, folder: 'inbox' },
        { ...note('Buy milk', now.getTime()), path: quickPath, folder: 'quick', createdAt: now.getTime() }
      ],
      vaultSettings: {
        ...useStore.getState().vaultSettings,
        // Home dates daily notes' tasks even with the Tasks views' switch off.
        dailyNotes: { ...useStore.getState().vaultSettings.dailyNotes, enabled: true, tasksDueOnNoteDate: false }
      },
      vaultTasks: [
        { ...task('day', 'Call Sam'), sourcePath: dailyPath, noteTitle: todayIso },
        { ...task('old-day', 'Return the library book'), sourcePath: oldDailyPath, noteTitle: oldIso },
        { ...task('quick', 'Buy milk'), sourcePath: quickPath, noteTitle: 'Buy milk', noteFolder: 'quick' },
        { ...task('day-due', 'Pay the plumber', isoOffset(2)), sourcePath: dailyPath, noteTitle: todayIso },
        task('other', 'Fix the bike')
      ]
    })
    act(() => root.render(createElement(HomeView, { sidebarOpen: true, onShowSidebar: () => {} })))
    const text = rows().join(' ')
    expect(rows()).toHaveLength(3)
    expect(text).toContain('Call Sam')
    expect(text).toContain('Buy milk')
    expect(text).toContain('Return the library book')
    expect(section().textContent).toContain('1 overdue')
    // A due date of its own wins over the daily note's date: two days out, so
    // it waits behind today's tasks.
    expect(text).not.toContain('Pay the plumber')
    expect(text).not.toContain('Fix the bike')
  })

  it("names a meeting note's task by its meeting and lets that name give way to the task (Kiran, 2026-12-26)", () => {
    const meetingPath = 'inbox/Meetings/2026-12-26 1000 Design review.md'
    useStore.setState({
      hideEmptyTasks: true,
      vaultTasks: [{ ...task('m', 'Send the deck to Priya', isoOffset(0)), sourcePath: meetingPath, noteTitle: '2026-12-26 1000 Design review' }]
    })
    act(() => root.render(createElement(HomeView, { sidebarOpen: true, onShowSidebar: () => {} })))
    const label = section().querySelector('[data-home-task-note]')!
    expect(label.textContent).toBe('Design review')
    // The task has a line of its own and the meeting's name sits under it, so
    // no name, however long, leaves the task without room (Kiran, 2026-12-26:
    // "it is showing meeting name instead of task").
    const text = section().querySelector('[data-home-task-text]')!
    expect(text.textContent).toBe('Send the deck to Priya')
    expect(text.contains(label)).toBe(false)
    expect(text.parentElement).toBe(section().querySelector('[data-home-item]'))
    expect(label.className).not.toContain('shrink-0')
  })

  it('leaves out a task with only a planned day', () => {
    useStore.setState({
      hideEmptyTasks: true,
      vaultTasks: [
        { ...task('planned', 'Draft the talk'), fields: { scheduled: isoOffset(0) } },
        task('due', 'Send the invoice', isoOffset(2))
      ]
    })
    act(() => root.render(createElement(HomeView, { sidebarOpen: true, onShowSidebar: () => {} })))
    expect(section().textContent).toContain('Coming up')
    expect(rows()).toHaveLength(1)
    expect(rows()[0]).toContain('Send the invoice')
  })

  it('keeps upcoming tasks off Home while something is due today or overdue', () => {
    useStore.setState({
      hideEmptyTasks: true,
      vaultTasks: [
        task('late', 'Renew the passport', isoOffset(-2)),
        task('later', 'Plan the trip', isoOffset(3)),
        task('old', 'Fix the bike')
      ]
    })
    act(() => root.render(createElement(HomeView, { sidebarOpen: true, onShowSidebar: () => {} })))
    expect(rows()).toHaveLength(1)
    expect(rows()[0]).toContain('Renew the passport')
    expect(section().textContent).not.toContain('Coming up')
  })

  it('loads tasks when a vault opens under a Home that is already showing', () => {
    const refreshTasks = vi.fn(async () => {})
    useStore.setState({ vault: null, vaultTasks: [], refreshTasks })
    act(() => root.render(createElement(HomeView, { sidebarOpen: true, onShowSidebar: () => {} })))
    expect(refreshTasks).not.toHaveBeenCalled()
    act(() =>
      useStore.setState({ vault: { ...(originalState.vault ?? {}), root: '/vaults/zotly' } as never })
    )
    expect(refreshTasks).toHaveBeenCalledTimes(1)
  })

  it("reads again the notes open in tabs when Home comes back, so a note written out of sight shows its new tasks (Kiran, 2026-12-26)", () => {
    const meetingPath = 'inbox/Meetings/2026-12-26 1000 Design review.md'
    const rescanTasksForPath = vi.fn(async () => {})
    const refreshTasks = vi.fn(async () => {})
    useStore.setState({
      notes: [{ ...note('2026-12-26 1000 Design review', 1), path: meetingPath }],
      vault: { root: '/vaults/zotly', name: 'Zotly' } as never,
      paneLayout: { kind: 'leaf', id: 'p1', tabs: [meetingPath, 'zennotes://tasks'], pinnedTabs: [], activeTab: meetingPath } as never,
      rescanTasksForPath,
      refreshTasks
    })
    act(() => root.render(createElement(HomeView, { sidebarOpen: true, onShowSidebar: () => {} })))
    expect(rescanTasksForPath).toHaveBeenCalledWith(meetingPath)
    expect(rescanTasksForPath).toHaveBeenCalledTimes(1)
    expect(refreshTasks).not.toHaveBeenCalled()
  })

  it('leaves out the Recent heading while there is nothing recent', () => {
    useStore.setState({ notes: [] })
    act(() => root.render(createElement(HomeView, { sidebarOpen: true, onShowSidebar: vi.fn() })))
    const section = host.querySelector('[data-home-section="recent"]')
    expect(section?.textContent).not.toContain('Recent')
    expect(section?.textContent).toContain('New note')
  })
})

describe('HomeView: the day comes first, as in the older Zotly app', () => {
  let host: HTMLDivElement
  let root: Root
  let originalState: ReturnType<typeof useStore.getState>
  let originalZen: unknown

  function iso(d: Date): string {
    return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`
  }
  const todayIso = iso(new Date())

  function dayNote(): NoteMeta {
    return {
      ...note(todayIso, 5),
      path: `inbox/Daily Notes/${todayIso}.md`,
      excerpt: 'Pick up the keys. Call Sam about Friday.'
    }
  }

  beforeEach(() => {
    // jsdom has no layout; CodeMirror still measures the caret.
    Object.defineProperty(Range.prototype, 'getClientRects', { configurable: true, value: () => [] })
    Object.defineProperty(Range.prototype, 'getBoundingClientRect', {
      configurable: true,
      value: () => new DOMRect()
    })
    originalState = useStore.getState()
    originalZen = (window as { zen?: unknown }).zen
    host = document.createElement('div')
    document.body.append(host)
    root = createRoot(host)
    useStore.setState({
      notes: [note('Plans', 1)],
      folders: [],
      vaultTasks: [],
      tasksLoading: false,
      refreshTasks: vi.fn(async () => {})
    })
  })

  afterEach(() => {
    act(() => root.unmount())
    host.remove()
    ;(window as { zen?: unknown }).zen = originalZen
    useStore.setState(originalState, true)
  })

  const render = async (): Promise<void> => {
    await act(async () => {
      root.render(createElement(HomeView, { sidebarOpen: true, onShowSidebar: () => {} }))
    })
  }
  const order = (): string[] =>
    [...host.querySelectorAll('[data-home-section]')].map((s) => s.getAttribute('data-home-section') ?? '')

  const editorView = (): EditorView => {
    const el = host.querySelector<HTMLElement>('[data-home-day-note] .cm-editor')
    expect(el).not.toBeNull()
    return EditorView.findFromDOM(el!)!
  }

  it("draws today's note's tasks and bullets as the note's own editor does, not as raw '- ' (Kiran, 2026-12-26)", async () => {
    const path = `inbox/Daily Notes/${todayIso}.md`
    ;(window as { zen?: unknown }).zen = {
      ...(originalZen as object),
      calendarMeetings: vi.fn(async () => ({ meetings: [], failures: [] })),
      writeNote: vi.fn(async () => ({ ...dayNote(), path }))
    }
    useStore.setState({
      livePreview: true,
      notes: [note('Plans', 1), dayNote()],
      noteContents: { [path]: { ...dayNote(), body: 'Morning\n\n- [ ] Water plants\n- Pick up the keys\n' } },
      noteDirty: {},
      vaultSettings: {
        ...originalState.vaultSettings,
        dailyNotes: { ...originalState.vaultSettings.dailyNotes, enabled: true }
      }
    })
    await render()
    const lines = [...host.querySelectorAll('[data-home-day-note] .cm-line')]
    const task = lines.find((l) => l.textContent?.includes('Water plants'))!
    expect(task.querySelector('.cm-task-checkbox')).not.toBeNull()
    expect(task.textContent?.trimStart().startsWith('-')).toBe(false)
    const bullet = lines.find((l) => l.textContent?.includes('Pick up the keys'))!
    expect(bullet.textContent?.trimStart().startsWith('-')).toBe(false)
  })

  it("puts Today, Tasks and Meetings above Recent, with today's note open to write in", async () => {
    const openTodayDailyNote = vi.fn(async () => {})
    const calendarMeetings = vi.fn(async () => ({ meetings: [], failures: [] }))
    const path = `inbox/Daily Notes/${todayIso}.md`
    const writeNote = vi.fn(async () => ({ ...dayNote(), path }))
    ;(window as { zen?: unknown }).zen = { ...(originalZen as object), calendarMeetings, writeNote }
    useStore.setState({
      notes: [note('Plans', 1), dayNote()],
      noteContents: { [path]: { ...dayNote(), body: 'Pick up the keys.' } },
      noteDirty: {},
      openTodayDailyNote,
      vaultSettings: {
        ...originalState.vaultSettings,
        dailyNotes: { ...originalState.vaultSettings.dailyNotes, enabled: true }
      }
    })
    await render()
    expect(order()).toEqual(['day-note', 'tasks', 'meetings', 'recent'])
    expect(host.querySelector('[data-inline-note-editor]')?.getAttribute('data-inline-note-path')).toBe(path)
    expect(editorView().state.doc.toString()).toBe('Pick up the keys.')
    expect(host.querySelector('[data-home-section="meetings"]')?.textContent).toContain('No meetings today.')

    // Typing writes the note, through the same buffer every pane edits.
    act(() => {
      const view = editorView()
      view.dispatch({ changes: { from: view.state.doc.length, insert: ' Call Sam.' } })
    })
    expect(useStore.getState().noteContents[path]?.body).toBe('Pick up the keys. Call Sam.')
    expect(useStore.getState().noteDirty[path]).toBe(true)

    // Its arrows are the text's, not Home's row-to-row navigation.
    const down = new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true, cancelable: true })
    act(() => {
      editorView().contentDOM.dispatchEvent(down)
    })
    expect(document.activeElement?.closest('[data-home-item]') ?? null).toBeNull()

    // The note still opens full size from the card's Open.
    const open = host.querySelector<HTMLButtonElement>('[data-home-kind="day-note"]')!
    expect(open.getAttribute('data-home-note-path')).toBe(path)
    await act(async () => open.click())
    expect(openTodayDailyNote).toHaveBeenCalledTimes(1)

    // Leaving Home saves what was typed, as closing a tab does.
    await act(async () => {
      root.render(createElement('div'))
    })
    await act(async () => {})
    expect(writeNote).toHaveBeenCalledWith(path, 'Pick up the keys. Call Sam.')
  })

  it("starts today's note right on Home, turning daily notes on first when they are off", async () => {
    const calls: string[] = []
    const path = `inbox/Daily Notes/${todayIso}.md`
    const setVaultSettings = vi.fn(async (next: { dailyNotes: { enabled: boolean } }) => {
      calls.push(`settings:${next.dailyNotes.enabled}`)
      useStore.setState({ vaultSettings: next as never })
      return true
    })
    const ensureDailyNoteForDate = vi.fn(async () => {
      calls.push('ensure')
      useStore.setState({
        notes: [note('Plans', 1), dayNote()],
        noteContents: { [path]: { ...dayNote(), body: '## Plan\n' } },
        noteDirty: {}
      })
      return dayNote()
    })
    const openTodayDailyNote = vi.fn(async () => {})
    useStore.setState({
      setVaultSettings: setVaultSettings as never,
      ensureDailyNoteForDate: ensureDailyNoteForDate as never,
      openTodayDailyNote,
      vaultSettings: {
        ...originalState.vaultSettings,
        dailyNotes: { ...originalState.vaultSettings.dailyNotes, enabled: false }
      }
    })
    await render()
    const start = host.querySelector<HTMLButtonElement>('[data-home-day-start]')!
    expect(start.textContent).toContain("Write today's note")
    expect(start.textContent).toContain('Turns on daily notes')
    await act(async () => start.click())
    await act(async () => {
      await new Promise((resolve) => requestAnimationFrame(() => resolve(null)))
    })
    expect(calls).toEqual(['settings:true', 'ensure'])
    expect(openTodayDailyNote).not.toHaveBeenCalled()
    // The new note is on Home, its template in it, with the caret at its end.
    const view = editorView()
    expect(view.state.doc.toString()).toBe('## Plan\n')
    expect(view.state.selection.main.head).toBe(view.state.doc.length)
    expect(view.hasFocus).toBe(true)
  })

  it("lists today's meetings in order and opens or starts each one's note", async () => {
    const at = (h: number): string => {
      const d = new Date()
      return new Date(d.getFullYear(), d.getMonth(), d.getDate(), h).toISOString()
    }
    const base = {
      location: null,
      description: null,
      url: null,
      organizer: null,
      attendees: [],
      recurring: false,
      allDay: false,
      feedId: 'f',
      feedName: 'Work'
    }
    const meetings = [
      { ...base, uid: 'b', key: 'b', title: 'Design review', start: at(15), end: at(16) },
      { ...base, uid: 'a', key: 'a', title: 'Standup', start: at(9), end: at(10) }
    ]
    const calendarMeetings = vi.fn(async () => ({ meetings, failures: [] }))
    ;(window as { zen?: unknown }).zen = { ...(originalZen as object), calendarMeetings }
    const openMeetingNote = vi.fn(async () => null)
    useStore.setState({ openMeetingNote })
    await render()
    const rows = [...host.querySelectorAll<HTMLButtonElement>('[data-home-kind="meeting"]')]
    expect(rows.map((r) => r.getAttribute('data-home-meeting'))).toEqual(['a', 'b'])
    expect(rows[0]!.textContent).toContain('Standup')
    await act(async () => rows[1]!.click())
    expect(openMeetingNote).toHaveBeenCalledWith(expect.objectContaining({ key: 'b' }))
  })

  it('leaves Meetings out where the host reads no calendars', async () => {
    ;(window as { zen?: unknown }).zen = { ...(originalZen as object), calendarMeetings: undefined }
    await render()
    expect(order()).toEqual(['day-note', 'tasks', 'recent'])
  })
})
