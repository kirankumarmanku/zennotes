import type { CalendarMeeting } from '@zennotes/bridge-contract/calendar'
import { meetingDay } from '@shared/meeting-notes'
import type { NoteMeta, VaultSettings } from '@shared/ipc'
import { inferDailyTaskDueDates, type VaultTask } from '@shared/tasks'
import { DEFAULT_MEETING_NOTES_FOLDER } from '@shared/meeting-notes'
import { buildDailyNoteDateByPath, noteFolderSubpath, noteTitleForDate } from './vault-layout'

/**
 * What Home shows about the day: the meetings on it, in the order they
 * happen, and the one line under the date ("3 tasks today · 2 meetings
 * ahead"), as the older Zotly app's home did. Pure, so it is tested apart
 * from the view.
 */

/** The meetings on the viewer's local day `now` falls on: all-day ones first,
 *  then by start, then by title. A meeting that spans days shows on its first
 *  day only, as in the Calendar panel. */
export function meetingsOnDay(meetings: readonly CalendarMeeting[], now: Date): CalendarMeeting[] {
  const day = noteTitleForDate(now)
  return meetings
    .filter((meeting) => meetingDay(meeting) === day)
    .slice()
    .sort((a, b) => {
      if (a.allDay !== b.allDay) return a.allDay ? -1 : 1
      if (a.start !== b.start) return a.start < b.start ? -1 : 1
      return a.title.localeCompare(b.title)
    })
}

/** Timed meetings that have not started yet. All-day ones never count. */
export function meetingsAhead(meetings: readonly CalendarMeeting[], now: Date): number {
  const at = now.getTime()
  return meetings.filter((meeting) => !meeting.allDay && Date.parse(meeting.start) > at).length
}

/** Whether a task has a due date of its own: written on its line or in its
 *  note's frontmatter. A date taken from the daily note a task sits in
 *  (`dueInferred`) does not count, and neither does a planned day alone. */
export function hasDueDate(task: { due?: string; dueInferred?: boolean }): boolean {
  return Boolean(task.due) && !task.dueInferred
}

/** The day a Quick Note was made, or a meeting note's meeting is on: a date
 *  in its title ("Quick capture 2026-12-19 0930", "2026-11-25 1500 Design
 *  review", whose date is the meeting's own local day), else the file's own
 *  creation time. The title comes first because a note synced in from
 *  another device can carry the time it landed here. */
export function quickNoteDay(note: Pick<NoteMeta, 'title' | 'createdAt'>): string | undefined {
  const m = note.title.match(/\b(\d{4})-(\d{2})-(\d{2})\b/u)
  if (m) {
    const [y, mo, d] = [Number(m[1]), Number(m[2]), Number(m[3])]
    const date = new Date(y, mo - 1, d)
    if (date.getFullYear() === y && date.getMonth() === mo - 1 && date.getDate() === d) return m[0]
  }
  return Number.isFinite(note.createdAt) && note.createdAt > 0 ? noteTitleForDate(new Date(note.createdAt)) : undefined
}

/** A meeting note: Inbox/Meetings or a folder inside it, where Create note
 *  on a calendar meeting puts it (meetings-list.ts `isMeetingNote`). */
function inMeetingsFolder(note: NoteMeta, settings: VaultSettings | null | undefined): boolean {
  if (note.folder !== 'inbox') return false
  const subpath = noteFolderSubpath(note, settings)
  return subpath === DEFAULT_MEETING_NOTES_FOLDER || subpath.startsWith(`${DEFAULT_MEETING_NOTES_FOLDER}/`)
}

/**
 * The tasks Home, the Quick Note side view and the iPhone widget list, each
 * with the day it counts on (Kiran, 2026-12-19, an "effective date"):
 *
 *  1. a due date of its own (on the line or in the note's frontmatter) wins;
 *  2. an undated task in a daily note takes that note's date;
 *  3. an undated task in a Quick Note (the `quick` folder) takes the day the
 *     note was made (`quickNoteDay`);
 *  4. an undated task in a meeting note (Inbox/Meetings) takes the meeting's
 *     day, from the note's name, else the note's creation day (Kiran,
 *     2026-12-23);
 *  5. every other undated task stays off.
 *
 * Rules 2 to 4 mark the date `dueInferred`, as core's daily-note inference
 * does, so nothing writes it to the file. Rule 2 holds whether or not the
 * vault's "Tasks are due on the note's date" setting is on: Kiran asked for
 * it on Home and the widget. Old daily notes' open tasks count as overdue;
 * he chose that over a cutoff so he doesn't lose sight of them. A forwarded
 * (`[>]`) record takes no date, as in core.
 */
export function homeDatedTasks<T extends VaultTask>(
  tasks: readonly T[],
  notes: readonly NoteMeta[],
  settings: VaultSettings | null | undefined
): T[] {
  const dailyOn = settings
    ? { ...settings, dailyNotes: { ...settings.dailyNotes, tasksDueOnNoteDate: true } }
    : settings
  const dueByPath = buildDailyNoteDateByPath(notes, dailyOn as VaultSettings | null | undefined)
  const madeOn = new Map<string, string>()
  for (const note of notes) {
    if (note.folder !== 'quick' && !inMeetingsFolder(note, settings)) continue
    const day = quickNoteDay(note)
    if (day) madeOn.set(note.path, day)
  }
  const out: T[] = []
  for (const task of inferDailyTaskDueDates([...tasks], dueByPath) as T[]) {
    if (task.due) {
      out.push(task)
      continue
    }
    const day = task.forwarded ? undefined : madeOn.get(task.sourcePath)
    if (day) out.push({ ...task, due: day, dueInferred: true })
  }
  return out
}

/**
 * Which tasks Home lists: what is due today or overdue, and with nothing due
 * today, what is coming up on a later day. The caller keeps only tasks with a
 * day (`homeDatedTasks`): Kiran found undated tasks from other notes
 * cluttering Home (2026-12-08).
 */
export function homeTaskList<T>(
  groups: { today: readonly T[]; upcoming: readonly T[] },
  dayOf: (task: T) => string | undefined = () => undefined
): {
  tasks: readonly T[]
  comingUp: boolean
} {
  if (groups.today.length > 0) return { tasks: groups.today, comingUp: false }
  // Soonest first; the sort is stable, so one day keeps the Tasks view's order.
  const tasks = groups.upcoming
    .map((task, i) => ({ task, i, day: dayOf(task) ?? '9999-99-99' }))
    .sort((a, b) => (a.day !== b.day ? (a.day < b.day ? -1 : 1) : a.i - b.i))
    .map((entry) => entry.task)
  return { tasks, comingUp: tasks.length > 0 }
}

/** The note a Home task row names beside the task: a meeting note's meeting
 *  ("Design review"), not its file name ("2026-12-26 1000 Design review"),
 *  whose date and time Home already says by placing the task. On a phone the
 *  full name took the row and cut the task itself to "Send the ..." (Kiran,
 *  2026-12-26). A name that is only a date (a daily note) stays as it is. */
export function taskNoteLabel(title: string): string {
  return title.replace(/^\d{4}-\d{2}-\d{2}[ T]\d{2}:?\d{2}\s+/u, '').trim() || title
}

/** The short day a coming-up task sits on, beside its note ("Thu, Dec 10"). */
export function comingUpDayLabel(iso: string, now: Date): string {
  const [y, m, d] = iso.split('-').map(Number)
  if (!y || !m || !d) return iso
  const day = new Date(y, m - 1, d)
  const tomorrow = new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1)
  if (day.getTime() === tomorrow.getTime()) return 'Tomorrow'
  return day.toLocaleDateString('en-US', {
    weekday: 'short',
    month: 'short',
    day: 'numeric',
    ...(y !== now.getFullYear() ? { year: 'numeric' } : {})
  })
}

function plural(n: number, word: string): string {
  return `${n} ${word}${n === 1 ? '' : 's'}`
}

/** The line under Home's date. */
export function daySummary(input: { openTasks: number; overdue: number; meetingsAhead: number }): string {
  const parts: string[] = []
  if (input.openTasks > 0) {
    parts.push(
      input.overdue > 0
        ? `${plural(input.openTasks, 'task')} today, ${input.overdue} overdue`
        : `${plural(input.openTasks, 'task')} today`
    )
  }
  if (input.meetingsAhead > 0) parts.push(`${plural(input.meetingsAhead, 'meeting')} ahead`)
  return parts.length > 0 ? parts.join(' · ') : 'Nothing scheduled. A clear day.'
}

/** The first few lines of a daily note's excerpt, for the Today card. */
export function dailyNotePreview(excerpt: string, max = 160): string {
  const text = excerpt.replace(/\s+/g, ' ').trim()
  if (text.length <= max) return text
  const cut = text.slice(0, max)
  const space = cut.lastIndexOf(' ')
  return `${(space > max * 0.6 ? cut.slice(0, space) : cut).trimEnd()}…`
}

/** Milliseconds until the next local midnight, so Home turns the day over
 *  when it is left open overnight. */
export function msUntilNextDay(now: Date): number {
  const next = new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1)
  return Math.max(1000, next.getTime() - now.getTime())
}
