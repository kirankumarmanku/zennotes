import type { CalendarMeeting } from '@zennotes/bridge-contract/calendar'
import type { VaultTask } from '@shared/tasks'
import { filterTasksForDisplay } from '@shared/tasks'
import { taskDay } from '@shared/task-planning'
import { meetingDay } from '@shared/meeting-notes'
import type { NoteMeta, VaultSettings } from '@shared/ipc'
import { homeDatedTasks } from './home-today'

/**
 * What the Quick Note side view lists, the older Jotly app's Agenda and
 * Tasks beside its scratch pad (Kiran, 2026-12-10). Pure, so it is tested
 * apart from the view.
 *
 * Tasks follow Home's rule: only open tasks with a day (`homeDatedTasks`:
 * their own due date, or a daily note's or Quick Note's date), grouped Overdue, Today and Coming up (the next week).
 * Meetings come from the calendars the vault shows, for today and the next
 * two days; a day with none is left out, except today.
 */

export const QUICK_PANEL_UPCOMING_DAYS = 7
export const QUICK_PANEL_AGENDA_DAYS = 3

export interface QuickPanelTaskGroup {
  id: 'overdue' | 'today' | 'upcoming'
  label: string
  tasks: Array<{ task: VaultTask; day: string }>
}

export interface QuickPanelAgendaDay {
  /** `YYYY-MM-DD`, the viewer's local day. */
  day: string
  label: string
  meetings: CalendarMeeting[]
}

/** `YYYY-MM-DD` of the viewer's local day `offset` days after `now`. */
export function localDayIso(now: Date, offset = 0): string {
  const d = new Date(now.getFullYear(), now.getMonth(), now.getDate() + offset)
  const pad = (n: number): string => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`
}

function isOpen(task: VaultTask): boolean {
  return !task.checked && !task.cancelled && !task.forwarded
}

export function quickPanelTasks(
  tasks: readonly VaultTask[],
  now: Date,
  notes: readonly NoteMeta[] = [],
  settings: VaultSettings | null = null
): QuickPanelTaskGroup[] {
  const today = localDayIso(now)
  const last = localDayIso(now, QUICK_PANEL_UPCOMING_DAYS)
  const overdue: QuickPanelTaskGroup['tasks'] = []
  const dueToday: QuickPanelTaskGroup['tasks'] = []
  const upcoming: QuickPanelTaskGroup['tasks'] = []
  for (const task of homeDatedTasks(filterTasksForDisplay([...tasks], false), notes, settings)) {
    if (!isOpen(task)) continue
    const day = taskDay(task, today)
    if (!day) continue
    if (day < today) overdue.push({ task, day })
    else if (day === today) dueToday.push({ task, day })
    else if (day <= last) upcoming.push({ task, day })
  }
  // Soonest first; the sort is stable, so one day keeps the scan's order.
  const byDay = (a: { day: string }, b: { day: string }): number =>
    a.day === b.day ? 0 : a.day < b.day ? -1 : 1
  overdue.sort(byDay)
  upcoming.sort(byDay)
  const groups: QuickPanelTaskGroup[] = [
    { id: 'overdue', label: 'Overdue', tasks: overdue },
    { id: 'today', label: 'Today', tasks: dueToday },
    { id: 'upcoming', label: 'Coming up', tasks: upcoming }
  ]
  return groups.filter((group) => group.tasks.length > 0)
}

/** "Today", "Tomorrow", then "Fri, Dec 12". */
export function agendaDayLabel(iso: string, now: Date): string {
  if (iso === localDayIso(now)) return 'Today'
  if (iso === localDayIso(now, 1)) return 'Tomorrow'
  const [y, m, d] = iso.split('-').map(Number)
  if (!y || !m || !d) return iso
  return new Date(y, m - 1, d).toLocaleDateString('en-US', {
    weekday: 'short',
    month: 'short',
    day: 'numeric'
  })
}

export function quickPanelAgenda(meetings: readonly CalendarMeeting[], now: Date): QuickPanelAgendaDay[] {
  const out: QuickPanelAgendaDay[] = []
  for (let offset = 0; offset < QUICK_PANEL_AGENDA_DAYS; offset++) {
    const day = localDayIso(now, offset)
    const onDay = meetings
      .filter((meeting) => meetingDay(meeting) === day)
      .slice()
      .sort((a, b) => {
        if (a.allDay !== b.allDay) return a.allDay ? -1 : 1
        if (a.start !== b.start) return a.start < b.start ? -1 : 1
        return a.title.localeCompare(b.title)
      })
    if (onDay.length > 0 || offset === 0) {
      out.push({ day, label: agendaDayLabel(day, now), meetings: onDay })
    }
  }
  return out
}

/** A timed meeting that has already ended today reads as past (dimmed). */
export function meetingIsPast(meeting: CalendarMeeting, now: Date): boolean {
  if (meeting.allDay) return false
  const end = Date.parse(meeting.end)
  return Number.isFinite(end) && end < now.getTime()
}
