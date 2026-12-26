import { describe, expect, it } from 'vitest'
import type { CalendarMeeting } from '@zennotes/bridge-contract/calendar'
import type { NoteMeta, VaultSettings } from '@shared/ipc'
import type { VaultTask } from '@shared/tasks'
import { DEFAULT_VAULT_SETTINGS } from '@shared/ipc'
import {
  comingUpDayLabel,
  dailyNotePreview,
  daySummary,
  hasDueDate,
  homeDatedTasks,
  quickNoteDay,
  taskNoteLabel,
  homeTaskList,
  meetingsAhead,
  meetingsOnDay,
  msUntilNextDay
} from './home-today'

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

const local = (y: number, m: number, d: number, h = 0, min = 0): string =>
  new Date(y, m - 1, d, h, min).toISOString()

describe('meetingsOnDay', () => {
  const now = new Date(2026, 10, 27, 10, 0)
  const list = [
    meeting('lunch', local(2026, 11, 27, 12), local(2026, 11, 27, 13)),
    meeting('standup', local(2026, 11, 27, 9), local(2026, 11, 27, 9, 15)),
    meeting('offsite', '2026-11-27', '2026-11-28', { allDay: true }),
    meeting('tomorrow', local(2026, 11, 28, 9), local(2026, 11, 28, 10)),
    meeting('yesterday', local(2026, 11, 26, 9), local(2026, 11, 26, 10))
  ]

  it("keeps the viewer's day only: all-day first, then by start", () => {
    expect(meetingsOnDay(list, now).map((m) => m.key)).toEqual(['offsite', 'standup', 'lunch'])
  })

  it('counts timed meetings that have not started as ahead', () => {
    expect(meetingsAhead(meetingsOnDay(list, now), now)).toBe(1)
  })
})

describe('daySummary', () => {
  it('names tasks, overdue ones and meetings ahead', () => {
    expect(daySummary({ openTasks: 3, overdue: 1, meetingsAhead: 2 })).toBe('3 tasks today, 1 overdue · 2 meetings ahead')
    expect(daySummary({ openTasks: 1, overdue: 0, meetingsAhead: 0 })).toBe('1 task today')
    expect(daySummary({ openTasks: 0, overdue: 0, meetingsAhead: 1 })).toBe('1 meeting ahead')
  })

  it('says the day is clear when nothing is on it', () => {
    expect(daySummary({ openTasks: 0, overdue: 0, meetingsAhead: 0 })).toBe('Nothing scheduled. A clear day.')
  })
})

describe('dailyNotePreview', () => {
  it('folds whitespace and cuts long text at a word', () => {
    expect(dailyNotePreview('  one\n\ntwo  ')).toBe('one two')
    const long = 'word '.repeat(60)
    const cut = dailyNotePreview(long, 40)
    expect(cut.endsWith('…')).toBe(true)
    expect(cut.length).toBeLessThanOrEqual(41)
    expect(cut).not.toMatch(/wor…$/)
  })
})

describe('msUntilNextDay', () => {
  it('is the time to the next local midnight', () => {
    expect(msUntilNextDay(new Date(2026, 10, 27, 23, 0))).toBe(60 * 60 * 1000)
  })
})

describe('homeTaskList: only tasks with a day on them (Kiran, 2026-12-08)', () => {
  it("lists today's group while it has anything", () => {
    expect(homeTaskList({ today: ['a'], upcoming: ['b'] })).toEqual({ tasks: ['a'], comingUp: false })
  })

  it('falls back to what is coming up on a later day, soonest first', () => {
    const day: Record<string, string> = { b: '2026-12-12', c: '2026-12-09', d: '2026-12-12' }
    expect(homeTaskList({ today: [], upcoming: ['b', 'c', 'd'] }, (t) => day[t])).toEqual({
      tasks: ['c', 'b', 'd'],
      comingUp: true
    })
  })

  it('lists nothing when neither group has a task', () => {
    expect(homeTaskList({ today: [], upcoming: [] })).toEqual({ tasks: [], comingUp: false })
  })
})

describe('comingUpDayLabel', () => {
  const now = new Date(2026, 11, 8, 9, 30)
  it('says Tomorrow for the next day', () => {
    expect(comingUpDayLabel('2026-12-09', now)).toBe('Tomorrow')
  })
  it('gives the weekday and date further out, with the year only when it differs', () => {
    expect(comingUpDayLabel('2026-12-11', now)).toBe('Fri, Dec 11')
    expect(comingUpDayLabel('2027-01-04', now)).toBe('Mon, Jan 4, 2027')
  })
  it('passes through something that is not a date', () => {
    expect(comingUpDayLabel('', now)).toBe('')
  })
})

describe('hasDueDate: only a due date of its own (Kiran, 2026-12-10)', () => {
  it('counts a written due date', () => {
    expect(hasDueDate({ due: '2026-12-10' })).toBe(true)
  })
  it("does not count the daily note's date or no date at all", () => {
    expect(hasDueDate({ due: '2026-12-10', dueInferred: true })).toBe(false)
    expect(hasDueDate({})).toBe(false)
  })
})

describe('homeDatedTasks: the day each task counts on (Kiran, 2026-12-19)', () => {
  const meta = (path: string, folder: NoteMeta['folder'], createdAt = 0): NoteMeta => ({
    path,
    title: path.replace(/^.*\//, '').replace(/\.md$/, ''),
    folder,
    siblingOrder: 0,
    createdAt,
    updatedAt: createdAt,
    size: 0,
    tags: [],
    wikilinks: [],
    hasAttachments: false,
    assetEmbeds: [],
    excerpt: ''
  })
  const t = (id: string, sourcePath: string, extra: Partial<VaultTask> = {}): VaultTask => ({
    id,
    sourcePath,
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
    ...extra
  })
  const settings = (tasksDueOnNoteDate: boolean): VaultSettings => ({
    ...DEFAULT_VAULT_SETTINGS,
    dailyNotes: { ...DEFAULT_VAULT_SETTINGS.dailyNotes, enabled: true, tasksDueOnNoteDate }
  })
  const made = new Date(2026, 11, 18, 21, 30).getTime()
  const notes = [
    meta('inbox/Daily Notes/2026-12-19.md', 'inbox'),
    meta('quick/Buy milk.md', 'quick', made),
    meta('quick/Quick capture 2026-12-01 0930.md', 'quick', made),
    meta('inbox/Projects.md', 'inbox'),
    meta('inbox/Meetings/2026-12-17 1500 Design review.md', 'inbox', made),
    meta('inbox/Meetings/Retro notes.md', 'inbox', made),
    meta('inbox/Other/2026-12-02 0900 Not a meeting.md', 'inbox', made)
  ]

  it('keeps a due date of its own, dates daily-note and Quick Note tasks, and drops the rest', () => {
    const out = homeDatedTasks(
      [
        t('own', 'inbox/Projects.md', { due: '2026-12-25' }),
        t('daily', 'inbox/Daily Notes/2026-12-19.md'),
        t('daily-due', 'inbox/Daily Notes/2026-12-19.md', { due: '2026-12-30' }),
        t('quick', 'quick/Buy milk.md'),
        t('quick-titled', 'quick/Quick capture 2026-12-01 0930.md'),
        t('forwarded', 'quick/Buy milk.md', { forwarded: true }),
        t('other', 'inbox/Projects.md')
      ],
      notes,
      settings(true)
    )
    expect(out.map((x) => [x.id, x.due, x.dueInferred ?? false])).toEqual([
      ['own', '2026-12-25', false],
      ['daily', '2026-12-19', true],
      ['daily-due', '2026-12-30', false],
      ['quick', '2026-12-18', true],
      ['quick-titled', '2026-12-01', true]
    ])
  })

  it("dates a daily note's tasks even with the Tasks views' switch off", () => {
    const out = homeDatedTasks([t('daily', 'inbox/Daily Notes/2026-12-19.md')], notes, settings(false))
    expect(out.map((x) => x.due)).toEqual(['2026-12-19'])
  })

  it('takes a date in the title, else the creation day', () => {
    expect(quickNoteDay({ title: 'Quick capture 2026-12-01 0930', createdAt: made })).toBe('2026-12-01')
    expect(quickNoteDay({ title: 'Buy milk', createdAt: made })).toBe('2026-12-18')
    expect(quickNoteDay({ title: 'Buy milk', createdAt: 0 })).toBeUndefined()
  })
})

describe('homeDatedTasks: meeting notes (Kiran, 2026-12-23)', () => {
  it("dates a meeting note's undated tasks by the meeting's day, else the note's creation day", () => {
    const made = new Date(2026, 11, 18, 21, 30).getTime()
    const meta = (path: string): NoteMeta => ({
      path,
      title: path.replace(/^.*\//, '').replace(/\.md$/, ''),
      folder: 'inbox',
      siblingOrder: 0,
      createdAt: made,
      updatedAt: made,
      size: 0,
      tags: [],
      wikilinks: [],
      hasAttachments: false,
      assetEmbeds: [],
      excerpt: ''
    })
    const t = (id: string, sourcePath: string, due?: string): VaultTask => ({
      id,
      sourcePath,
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
      ...(due ? { due } : {})
    })
    const notes = [
      meta('inbox/Meetings/2026-12-17 1500 Design review.md'),
      meta('inbox/Meetings/Q1/Retro notes.md'),
      meta('inbox/Other/2026-12-02 0900 Not a meeting.md')
    ]
    const out = homeDatedTasks(
      [
        t('meeting', 'inbox/Meetings/2026-12-17 1500 Design review.md'),
        t('meeting-due', 'inbox/Meetings/2026-12-17 1500 Design review.md', '2026-12-31'),
        t('retro', 'inbox/Meetings/Q1/Retro notes.md'),
        t('other', 'inbox/Other/2026-12-02 0900 Not a meeting.md')
      ],
      notes,
      DEFAULT_VAULT_SETTINGS
    )
    expect(out.map((x) => [x.id, x.due, x.dueInferred ?? false])).toEqual([
      ['meeting', '2026-12-17', true],
      ['meeting-due', '2026-12-31', false],
      ['retro', '2026-12-18', true]
    ])
  })
})

describe('taskNoteLabel: the note named beside a Home task (Kiran, 2026-12-26)', () => {
  it("names a meeting note by its meeting, without the name's date and time", () => {
    expect(taskNoteLabel('2026-12-26 1000 Design review')).toBe('Design review')
    expect(taskNoteLabel('2026-12-26T10:00 Standup')).toBe('Standup')
  })
  it('leaves a daily note, a Quick Note and any other name as they are', () => {
    expect(taskNoteLabel('2026-12-26')).toBe('2026-12-26')
    expect(taskNoteLabel('Buy milk')).toBe('Buy milk')
    expect(taskNoteLabel('2026-12-26 1000')).toBe('2026-12-26 1000')
  })
})
