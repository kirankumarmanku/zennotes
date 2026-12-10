import { describe, expect, it } from 'vitest'
import type { CalendarMeeting } from '@zennotes/bridge-contract/calendar'
import type { VaultTask } from '@shared/tasks'
import {
  agendaDayLabel,
  localDayIso,
  meetingIsPast,
  quickPanelAgenda,
  quickPanelTasks
} from './quick-side-panel'

const NOW = new Date(2026, 11, 10, 9, 30)

function task(id: string, over: Partial<VaultTask> = {}): VaultTask {
  return {
    id,
    sourcePath: `inbox/${id}.md`,
    noteTitle: id,
    noteFolder: 'inbox',
    lineNumber: 0,
    taskIndex: 0,
    rawText: `- [ ] ${id}`,
    content: id,
    checked: false,
    forwarded: false,
    cancelled: false,
    inProgress: false,
    waiting: false,
    tags: [],
    ...over
  }
}

function meeting(key: string, start: string, end: string, extra: Partial<CalendarMeeting> = {}): CalendarMeeting {
  return {
    uid: key,
    key,
    title: key,
    start,
    end,
    allDay: false,
    location: null,
    description: null,
    url: null,
    organizer: null,
    attendees: [],
    recurring: false,
    feedId: 'f',
    feedName: 'Work',
    ...extra
  }
}

const local = (m: number, d: number, h = 0, min = 0): string => new Date(2026, m - 1, d, h, min).toISOString()

describe('quickPanelTasks', () => {
  it('lists only open tasks with a due date of their own, by group and day', () => {
    const groups = quickPanelTasks(
      [
        task('later', { due: '2026-12-14' }),
        task('soon', { due: '2026-12-11' }),
        task('late', { due: '2026-12-08' }),
        task('now', { due: '2026-12-10' }),
        task('done', { due: '2026-12-10', checked: true }),
        task('dropped', { due: '2026-12-10', cancelled: true }),
        task('daily', { due: '2026-12-10', dueInferred: true }),
        task('undated'),
        task('far', { due: '2026-12-30' }),
        task('archived', { due: '2026-12-10', noteFolder: 'archive' })
      ],
      NOW
    )
    expect(groups.map((g) => [g.id, g.tasks.map((t) => t.task.id)])).toEqual([
      ['overdue', ['late']],
      ['today', ['now']],
      ['upcoming', ['soon', 'later']]
    ])
  })

  it('leaves empty groups out', () => {
    expect(quickPanelTasks([task('undated')], NOW)).toEqual([])
  })
})

describe('quickPanelAgenda', () => {
  it('shows today even when empty, and later days only with meetings', () => {
    const days = quickPanelAgenda(
      [
        meeting('standup', local(12, 12, 9), local(12, 12, 9, 15)),
        meeting('next week', local(12, 17, 9), local(12, 17, 10))
      ],
      NOW
    )
    expect(days.map((d) => [d.day, d.meetings.map((m) => m.key)])).toEqual([
      ['2026-12-10', []],
      ['2026-12-12', ['standup']]
    ])
  })

  it('puts all-day meetings first, then by start', () => {
    const [today] = quickPanelAgenda(
      [
        meeting('lunch', local(12, 10, 12), local(12, 10, 13)),
        meeting('holiday', '2026-12-10', '2026-12-11', { allDay: true }),
        meeting('standup', local(12, 10, 9), local(12, 10, 9, 15))
      ],
      NOW
    )
    expect(today.meetings.map((m) => m.key)).toEqual(['holiday', 'standup', 'lunch'])
  })
})

describe('labels and times', () => {
  it('names today and tomorrow, then the weekday', () => {
    expect(agendaDayLabel('2026-12-10', NOW)).toBe('Today')
    expect(agendaDayLabel('2026-12-11', NOW)).toBe('Tomorrow')
    expect(agendaDayLabel('2026-12-12', NOW)).toBe('Sat, Dec 12')
  })

  it('counts days across a month end', () => {
    expect(localDayIso(new Date(2026, 11, 31, 23), 1)).toBe('2027-01-01')
  })

  it('reads a timed meeting that ended as past, never an all-day one', () => {
    expect(meetingIsPast(meeting('a', local(12, 10, 8), local(12, 10, 9)), NOW)).toBe(true)
    expect(meetingIsPast(meeting('b', local(12, 10, 9), local(12, 10, 10)), NOW)).toBe(false)
    expect(meetingIsPast(meeting('c', '2026-12-10', '2026-12-11', { allDay: true }), NOW)).toBe(false)
  })
})
