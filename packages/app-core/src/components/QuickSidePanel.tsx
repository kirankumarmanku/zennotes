import { useCallback, useEffect, useMemo, useState } from 'react'
import type { CalendarMeeting } from '@zennotes/bridge-contract/calendar'
import type { NoteMeta } from '@shared/ipc'
import type { VaultTask } from '@shared/tasks'
import {
  CALENDAR_FEEDS_CHANGED_EVENT,
  calendarFeedsSupported,
  findMeetingNote,
  meetingTimeLabel
} from '../lib/calendar-meetings'
import { normalizeVaultSettings } from '../lib/vault-layout'
import { comingUpDayLabel } from '../lib/home-today'
import { InlineMarkdown } from '../lib/inline-markdown'
import {
  QUICK_PANEL_AGENDA_DAYS,
  localDayIso,
  meetingIsPast,
  quickPanelAgenda,
  quickPanelTasks
} from '../lib/quick-side-panel'

const REFRESH_MS = 5 * 60_000
const MAX_TASKS_PER_GROUP = 12

/**
 * The calendar and tasks side view beside a Quick Note, as the older Jotly
 * app had beside its scratch pad (Kiran, 2026-12-10): today's date, the
 * meetings of today and the next two days, and the open tasks that have a
 * due date of their own, Overdue, Today and Coming up.
 *
 * It reads through `window.zen` alone, so it works in the Mac's Quick
 * capture window (which runs no app store) and on the phone. It re-reads
 * when the vault changes, when the window gets focus, every few minutes,
 * and when `reloadKey` changes (another vault opened).
 *
 * `onOpenTask` opens a task's note; `onToggleTask`, where a host has one,
 * checks a task off from its row. `onOpenMeeting`, where a host has it,
 * gives each meeting a Create note button (Open note once it has one) that
 * makes the meeting's note and opens it (Kiran, 2026-12-11).
 */
export function QuickSidePanel({
  onOpenTask,
  onToggleTask,
  onOpenMeeting,
  reloadKey,
  className
}: {
  onOpenTask: (task: VaultTask) => void
  onToggleTask?: (task: VaultTask) => Promise<unknown> | void
  onOpenMeeting?: (meeting: CalendarMeeting) => Promise<unknown> | void
  reloadKey?: unknown
  className?: string
}): JSX.Element {
  const [tasks, setTasks] = useState<VaultTask[]>([])
  const [meetings, setMeetings] = useState<CalendarMeeting[]>([])
  const [calendarError, setCalendarError] = useState<string | null>(null)
  const [notes, setNotes] = useState<NoteMeta[]>([])
  const [vaultSettings, setVaultSettings] = useState<ReturnType<typeof normalizeVaultSettings>>(() =>
    normalizeVaultSettings(null)
  )
  const [openingMeeting, setOpeningMeeting] = useState<string | null>(null)
  const wantsMeetingNotes = Boolean(onOpenMeeting)
  const [now, setNow] = useState(() => new Date())
  const [nonce, setNonce] = useState(0)
  const bump = useCallback(() => setNonce((n) => n + 1), [])

  useEffect(() => {
    const timer = setInterval(bump, REFRESH_MS)
    window.addEventListener('focus', bump)
    window.addEventListener(CALENDAR_FEEDS_CHANGED_EVENT, bump)
    let pending: ReturnType<typeof setTimeout> | null = null
    const off = window.zen?.onVaultChange?.(() => {
      if (pending) clearTimeout(pending)
      pending = setTimeout(bump, 400)
    })
    return () => {
      clearInterval(timer)
      if (pending) clearTimeout(pending)
      window.removeEventListener('focus', bump)
      window.removeEventListener(CALENDAR_FEEDS_CHANGED_EVENT, bump)
      off?.()
    }
  }, [bump])

  useEffect(() => {
    let live = true
    const at = new Date()
    setNow(at)
    void Promise.resolve()
      .then(() => window.zen.scanTasks())
      .then((all) => {
        if (live) setTasks(all)
      })
      .catch(() => {
        if (live) setTasks([])
      })
    const read = window.zen?.calendarMeetings
    {
      // The notes and settings date a daily note's and a Quick Note's undated
      // tasks (homeDatedTasks), and say which meetings already have a note
      // (their button reads Open note).
      void Promise.resolve()
        .then(() => window.zen.listNotes())
        .then((all) => {
          if (live) setNotes(all.filter((n) => n.folder !== 'trash'))
        })
        .catch(() => undefined)
      void Promise.resolve()
        .then(() => window.zen.getVaultSettings())
        .then((settings) => {
          if (live) setVaultSettings(normalizeVaultSettings(settings))
        })
        .catch(() => undefined)
    }
    if (read) {
      const from = new Date(at.getFullYear(), at.getMonth(), at.getDate()).toISOString()
      const to = new Date(at.getFullYear(), at.getMonth(), at.getDate() + QUICK_PANEL_AGENDA_DAYS).toISOString()
      read(from, to)
        .then((result) => {
          if (!live) return
          setMeetings(result.meetings)
          setCalendarError(result.failures.length > 0 ? `Couldn't read ${result.failures[0].feedName}` : null)
        })
        .catch((error: unknown) => {
          if (!live) return
          setMeetings([])
          setCalendarError(error instanceof Error ? error.message : String(error))
        })
    }
    return () => {
      live = false
    }
  }, [nonce, reloadKey, wantsMeetingNotes])

  const taskGroups = useMemo(() => quickPanelTasks(tasks, now, notes, vaultSettings), [tasks, now, notes, vaultSettings])
  const agenda = useMemo(() => quickPanelAgenda(meetings, now), [meetings, now])
  const showCalendar = calendarFeedsSupported()
  const todayIso = localDayIso(now)

  const toggle = useCallback(
    async (task: VaultTask) => {
      if (!onToggleTask) return
      // Drop the row at once; the next read brings it back if the write failed.
      setTasks((current) => current.filter((t) => t.id !== task.id))
      await onToggleTask(task)
      bump()
    },
    [onToggleTask, bump]
  )

  const openMeeting = useCallback(
    async (meeting: CalendarMeeting) => {
      if (!onOpenMeeting || openingMeeting) return
      const id = `${meeting.feedId}:${meeting.key}`
      setOpeningMeeting(id)
      try {
        await onOpenMeeting(meeting)
      } finally {
        setOpeningMeeting(null)
        bump()
      }
    },
    [onOpenMeeting, openingMeeting, bump]
  )

  return (
    <aside
      className={['flex min-h-0 flex-col overflow-y-auto text-sm', className ?? ''].join(' ')}
      aria-label="Calendar and tasks"
      data-quick-side-panel
    >
      <div className="px-3 pb-2 pt-3">
        <div className="text-2xs uppercase tracking-wide text-ink-400">
          {now.toLocaleDateString('en-US', { weekday: 'long' })}
        </div>
        <div className="text-base font-semibold text-ink-900">
          {now.toLocaleDateString('en-US', { month: 'long', day: 'numeric' })}
        </div>
      </div>

      {showCalendar && (
        <section className="px-3 pb-3" aria-label="Agenda">
          <h3 className="mb-1 text-2xs font-semibold uppercase tracking-wide text-ink-500">Agenda</h3>
          {calendarError && <p className="mb-1 text-xs text-ink-400">{calendarError}</p>}
          {agenda.map((day) => (
            <div key={day.day} className="mb-2">
              <div className="mb-0.5 text-2xs uppercase tracking-wide text-ink-400">{day.label}</div>
              {day.meetings.length === 0 ? (
                <p className="text-xs text-ink-400">No meetings</p>
              ) : (
                <ul className="space-y-0.5">
                  {day.meetings.map((meeting) => (
                    <li
                      key={`${meeting.feedId}:${meeting.key}`}
                      className={[
                        'flex items-center gap-2 rounded-md px-1 py-0.5',
                        meetingIsPast(meeting, now) ? 'opacity-50' : ''
                      ].join(' ')}
                      title={meeting.location ?? undefined}
                    >
                      <span className="w-14 shrink-0 text-xs tabular-nums text-ink-500">
                        {meetingTimeLabel(meeting)}
                      </span>
                      <span className="min-w-0 flex-1 truncate text-ink-800">{meeting.title}</span>
                      {onOpenMeeting && (() => {
                        const hasNote = Boolean(findMeetingNote(notes, vaultSettings, meeting))
                        const opening = openingMeeting === `${meeting.feedId}:${meeting.key}`
                        return (
                          <button
                            type="button"
                            onClick={() => void openMeeting(meeting)}
                            disabled={openingMeeting !== null}
                            data-quick-meeting-note
                            aria-label={`${hasNote ? 'Open the note for' : 'Create a note for'} ${meeting.title || 'this meeting'}`}
                            className={[
                              'shrink-0 rounded px-1 text-2xs transition-colors disabled:opacity-60',
                              hasNote ? 'text-accent hover:bg-accent/10' : 'text-ink-500 hover:bg-paper-200 hover:text-ink-800'
                            ].join(' ')}
                          >
                            {opening ? 'Opening…' : hasNote ? 'Open note' : 'Create note'}
                          </button>
                        )
                      })()}
                    </li>
                  ))}
                </ul>
              )}
            </div>
          ))}
        </section>
      )}

      <section className="px-3 pb-3" aria-label="Tasks">
        <h3 className="mb-1 text-2xs font-semibold uppercase tracking-wide text-ink-500">Tasks</h3>
        {taskGroups.length === 0 && <p className="text-xs text-ink-400">Nothing due this week</p>}
        {taskGroups.map((group) => (
          <div key={group.id} className="mb-2">
            <div
              className={[
                'mb-0.5 text-2xs uppercase tracking-wide',
                group.id === 'overdue' ? 'text-red-500' : 'text-ink-400'
              ].join(' ')}
            >
              {group.label}
              {group.tasks.length > MAX_TASKS_PER_GROUP ? ` · ${group.tasks.length}` : ''}
            </div>
            <ul className="space-y-0.5">
              {group.tasks.slice(0, MAX_TASKS_PER_GROUP).map(({ task, day }) => (
                <li key={task.id} className="flex items-start gap-1.5 rounded-md px-1 py-0.5 hover:bg-paper-200/70">
                  {onToggleTask && (
                    <button
                      type="button"
                      aria-label={`Check off ${task.content}`}
                      onClick={() => void toggle(task)}
                      className="mt-0.5 h-3.5 w-3.5 shrink-0 rounded border border-ink-400 hover:border-accent"
                    />
                  )}
                  <button
                    type="button"
                    onClick={() => onOpenTask(task)}
                    className="min-w-0 flex-1 text-left"
                    title={task.noteTitle}
                  >
                    <span className="line-clamp-2 text-ink-800">
                      <InlineMarkdown text={task.content} interactiveLinks={false} />
                    </span>
                    {day !== todayIso && (
                      <span className="block text-2xs text-ink-400">{comingUpDayLabel(day, now)}</span>
                    )}
                  </button>
                </li>
              ))}
            </ul>
          </div>
        ))}
      </section>
    </aside>
  )
}
