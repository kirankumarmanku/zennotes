import { execFile } from 'node:child_process'
import { existsSync } from 'node:fs'
import path from 'node:path'
import type {
  CalendarPerson,
  DeviceCalendarAccess,
  DeviceCalendarEvent,
  DeviceCalendarInfo,
  DeviceCalendarsHost
} from '@zennotes/bridge-contract/calendar'

/**
 * The Mac Calendar app's calendars for meeting notes, read through
 * zotly-calendars, the small EventKit helper the packaged app carries in
 * Contents/MacOS (native/mac-calendars, built by scripts/build-mac-calendars.mjs).
 * Read-only: the helper lists calendars and reads events, and has no way to
 * add, change or answer one.
 *
 * shared-domain's CalendarFeedsService decides which calendars a vault
 * shows; this file only runs the helper and turns its answers into the
 * shapes the service reads, so a missing or odd field never reaches a note.
 */

/** Same name as MAC_CALENDARS_HELPER in scripts/build-mac-calendars.mjs. */
export const MAC_CALENDARS_HELPER = 'zotly-calendars'

/** macOS System Settings, Privacy & Security, Calendars. */
export const MAC_CALENDAR_SETTINGS_URL = 'x-apple.systempreferences:com.apple.preference.security?Privacy_Calendars'

const QUICK_TIMEOUT_MS = 20_000
/** The system's question waits on the person. */
const QUESTION_TIMEOUT_MS = 10 * 60_000

export type MacCalendarsCommand = 'access' | 'request-access' | 'calendars' | 'events'

/** Runs the helper with one command (and stdin), giving back what it printed. */
export type MacCalendarsRunner = (
  command: MacCalendarsCommand,
  input: string | null,
  timeoutMs: number
) => Promise<{ stdout: string; failed: boolean }>

const ACCESS: readonly DeviceCalendarAccess[] = [
  'unsupported',
  'not-determined',
  'granted',
  'denied',
  'restricted',
  'write-only'
]

function accessFrom(value: unknown): DeviceCalendarAccess {
  return ACCESS.includes(value as DeviceCalendarAccess) ? (value as DeviceCalendarAccess) : 'unsupported'
}

function text(value: unknown): string | null {
  return typeof value === 'string' && value.length > 0 ? value : null
}

function personFrom(value: unknown): CalendarPerson | null {
  if (!value || typeof value !== 'object') return null
  const raw = value as Record<string, unknown>
  const person = { name: text(raw.name), email: text(raw.email) }
  return person.name || person.email ? person : null
}

export function calendarFrom(value: unknown): DeviceCalendarInfo | null {
  if (!value || typeof value !== 'object') return null
  const raw = value as Record<string, unknown>
  const id = text(raw.id)
  if (!id) return null
  return { id, name: text(raw.name) ?? 'Untitled calendar', account: text(raw.account), color: text(raw.color) }
}

export function eventFrom(value: unknown): DeviceCalendarEvent | null {
  if (!value || typeof value !== 'object') return null
  const raw = value as Record<string, unknown>
  const calendarId = text(raw.calendarId)
  const uid = text(raw.uid)
  const key = text(raw.key)
  const start = text(raw.start)
  const end = text(raw.end)
  if (!calendarId || !uid || !key || !start || !end) return null
  return {
    calendarId,
    uid,
    key,
    title: text(raw.title) ?? 'Untitled event',
    start,
    end,
    allDay: raw.allDay === true,
    location: text(raw.location),
    description: text(raw.description),
    url: text(raw.url),
    organizer: personFrom(raw.organizer),
    attendees: Array.isArray(raw.attendees)
      ? raw.attendees.map(personFrom).filter((person): person is CalendarPerson => person !== null)
      : [],
    recurring: raw.recurring === true
  }
}

/** The helper's one JSON answer, or its error as a thrown sentence. */
async function ask(
  run: MacCalendarsRunner,
  command: MacCalendarsCommand,
  input: string | null,
  timeoutMs: number
): Promise<Record<string, unknown>> {
  const { stdout, failed } = await run(command, input, timeoutMs)
  let answer: unknown
  try {
    answer = JSON.parse(stdout.trim().split('\n').pop() ?? '')
  } catch {
    throw new Error('The Mac calendar reader gave no answer.')
  }
  if (!answer || typeof answer !== 'object') throw new Error('The Mac calendar reader gave no answer.')
  const record = answer as Record<string, unknown>
  const error = text(record.error)
  if (error) throw new Error(error)
  if (failed) throw new Error('The Mac calendar reader stopped before it answered.')
  return record
}

/** The Mac's calendars over a runner (the real helper, or a test's). */
export function createMacCalendars(options: {
  run: MacCalendarsRunner
  openSettings?: () => Promise<void>
}): DeviceCalendarsHost {
  const { run } = options
  const host: DeviceCalendarsHost = {
    async access() {
      return accessFrom((await ask(run, 'access', null, QUICK_TIMEOUT_MS)).access)
    },
    async requestAccess() {
      return accessFrom((await ask(run, 'request-access', null, QUESTION_TIMEOUT_MS)).access)
    },
    async calendars() {
      const { calendars } = await ask(run, 'calendars', null, QUICK_TIMEOUT_MS)
      return (Array.isArray(calendars) ? calendars : [])
        .map(calendarFrom)
        .filter((calendar): calendar is DeviceCalendarInfo => calendar !== null)
    },
    async events(request) {
      if (!request.calendarIds.length) return []
      const input = JSON.stringify({
        fromIso: request.fromIso,
        toIso: request.toIso,
        calendarIds: request.calendarIds
      })
      const { events } = await ask(run, 'events', input, QUICK_TIMEOUT_MS)
      return (Array.isArray(events) ? events : [])
        .map(eventFrom)
        .filter((event): event is DeviceCalendarEvent => event !== null)
    }
  }
  if (options.openSettings) {
    const open = options.openSettings
    host.openSettings = async () => {
      await open()
    }
  }
  return host
}

/** Runs the helper binary at `helperPath`. */
export function helperRunner(helperPath: string): MacCalendarsRunner {
  return (command, input, timeoutMs) =>
    new Promise((resolve) => {
      const child = execFile(
        helperPath,
        [command],
        { timeout: timeoutMs, maxBuffer: 32 * 1024 * 1024, encoding: 'utf8', windowsHide: true },
        (error, stdout) => resolve({ stdout: String(stdout ?? ''), failed: Boolean(error) })
      )
      child.stdin?.on('error', () => undefined)
      child.stdin?.end(input ?? '')
    })
}

/**
 * Where the packaged app keeps the helper: beside its own executable in
 * Contents/MacOS. In a development run only, ZOTLY_MAC_CALENDARS_HELPER
 * points at a helper built by hand. Null off macOS or when the helper is
 * missing (a build without it), and the Mac then reads only feeds.
 */
export function macCalendarsHelperPath(options: {
  platform: NodeJS.Platform
  execPath: string
  packaged: boolean
  env: NodeJS.ProcessEnv
  exists?: (file: string) => boolean
}): string | null {
  if (options.platform !== 'darwin') return null
  const exists = options.exists ?? existsSync
  // Only ever a Mac path, so join it the Mac way whatever runs this (tests run
  // on Windows too, where path.join would turn the slashes round).
  const override = options.packaged ? undefined : options.env.ZOTLY_MAC_CALENDARS_HELPER
  const candidate = override && path.posix.isAbsolute(override)
    ? override
    : path.posix.join(path.posix.dirname(options.execPath), MAC_CALENDARS_HELPER)
  return exists(candidate) ? candidate : null
}
