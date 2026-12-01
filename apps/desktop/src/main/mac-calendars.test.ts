import { chmod, mkdtemp, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { CalendarFeedsService } from './calendar-feeds'
import {
  MAC_CALENDARS_HELPER,
  createMacCalendars,
  helperRunner,
  macCalendarsHelperPath,
  type MacCalendarsCommand,
  type MacCalendarsRunner
} from './mac-calendars'

const dirs: string[] = []
afterEach(async () => {
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })))
})

async function tempDir(): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'zn-maccal-'))
  dirs.push(dir)
  return dir
}

const CALENDARS = [
  { id: 'cal-home', name: 'Home', account: 'iCloud', color: '#ff2968' },
  { id: 'cal-work', name: 'Work', account: 'Google', color: '#1a73e8' },
  { name: 'No id' }
]
const EVENTS = [
  {
    calendarId: 'cal-work', uid: 'u1', key: 'u1', title: 'Design review',
    start: '2026-11-30T17:00:00.000Z', end: '2026-11-30T18:00:00.000Z', allDay: false, recurring: false,
    location: 'Room 4', organizer: { name: 'Sam', email: 'sam@example.com' },
    attendees: [{ email: 'kim@example.com' }, {}]
  },
  { calendarId: 'cal-work', uid: 'u2', title: 'No key or start' }
]

/** A fake helper: answers by command, and records what it was asked. */
function fakeHelper(state: { access: string }) {
  const calls: Array<{ command: MacCalendarsCommand; input: string | null; timeoutMs: number }> = []
  const run: MacCalendarsRunner = async (command, input, timeoutMs) => {
    calls.push({ command, input, timeoutMs })
    const answer = (value: unknown, failed = false) => ({ stdout: `${JSON.stringify(value)}\n`, failed })
    switch (command) {
      case 'access':
        return answer({ access: state.access })
      case 'request-access':
        if (state.access === 'not-determined') state.access = 'granted'
        return answer({ access: state.access })
      case 'calendars':
        return answer({ calendars: state.access === 'granted' ? CALENDARS : [] })
      case 'events':
        if (state.access !== 'granted') return answer({ error: 'Calendar access is off for this app.' }, true)
        return answer({ events: EVENTS })
    }
  }
  return { run, calls }
}

describe('Mac calendars through the helper', () => {
  it('reads access, calendars and events, dropping malformed entries', async () => {
    const { run, calls } = fakeHelper({ access: 'granted' })
    const host = createMacCalendars({ run })
    expect(await host.access()).toBe('granted')
    expect(await host.calendars()).toEqual([
      { id: 'cal-home', name: 'Home', account: 'iCloud', color: '#ff2968' },
      { id: 'cal-work', name: 'Work', account: 'Google', color: '#1a73e8' }
    ])
    const events = await host.events({ fromIso: '2026-11-30T00:00:00.000Z', toIso: '2026-12-01T00:00:00.000Z', calendarIds: ['cal-work'] })
    expect(events).toEqual([
      {
        calendarId: 'cal-work', uid: 'u1', key: 'u1', title: 'Design review',
        start: '2026-11-30T17:00:00.000Z', end: '2026-11-30T18:00:00.000Z', allDay: false,
        location: 'Room 4', description: null, url: null,
        organizer: { name: 'Sam', email: 'sam@example.com' },
        attendees: [{ name: null, email: 'kim@example.com' }],
        recurring: false
      }
    ])
    const sent = calls.find((call) => call.command === 'events')
    expect(JSON.parse(sent?.input ?? '')).toEqual({
      fromIso: '2026-11-30T00:00:00.000Z',
      toIso: '2026-12-01T00:00:00.000Z',
      calendarIds: ['cal-work']
    })
  })

  it('asks for no events when no calendar is chosen', async () => {
    const { run, calls } = fakeHelper({ access: 'granted' })
    expect(await createMacCalendars({ run }).events({ fromIso: 'a', toIso: 'b', calendarIds: [] })).toEqual([])
    expect(calls).toEqual([])
  })

  it('gives macOS’s question time for the person to answer', async () => {
    const { run, calls } = fakeHelper({ access: 'not-determined' })
    expect(await createMacCalendars({ run }).requestAccess()).toBe('granted')
    expect(calls[0]?.command).toBe('request-access')
    expect(calls[0]?.timeoutMs).toBeGreaterThanOrEqual(5 * 60_000)
  })

  it('turns the helper’s error, an unknown access word or no answer into what the service expects', async () => {
    const { run } = fakeHelper({ access: 'denied' })
    await expect(createMacCalendars({ run }).events({ fromIso: 'a', toIso: 'b', calendarIds: ['x'] }))
      .rejects.toThrow('Calendar access is off for this app.')
    expect(await createMacCalendars({ run: async () => ({ stdout: '{"access":"maybe"}', failed: false }) }).access())
      .toBe('unsupported')
    await expect(createMacCalendars({ run: async () => ({ stdout: '', failed: true }) }).calendars())
      .rejects.toThrow('The Mac calendar reader gave no answer.')
    await expect(createMacCalendars({ run: async () => ({ stdout: '{"calendars":[]}', failed: true }) }).calendars())
      .rejects.toThrow('stopped before it answered')
  })

  it('opens System Settings only when given a way to', async () => {
    const { run } = fakeHelper({ access: 'denied' })
    expect(createMacCalendars({ run }).openSettings).toBeUndefined()
    let opened = 0
    await createMacCalendars({ run, openSettings: async () => void opened++ }).openSettings?.()
    expect(opened).toBe(1)
  })
})

describe('each vault on the Mac chooses from the Calendar app’s calendars', () => {
  it('lists them after access, ticks them per vault and shows only ticked ones’ meetings', async () => {
    const state = { access: 'not-determined' }
    const { run } = fakeHelper(state)
    let opened = 0
    const feeds = new CalendarFeedsService({
      storageDirectory: await tempDir(),
      secrets: { get: async () => null, set: async () => true, delete: async () => undefined },
      device: 'Mac',
      deviceCalendars: createMacCalendars({ run, openSettings: async () => void opened++ })
    })
    const work = { key: 'work-key', name: 'Work' }
    const home = { key: 'home-key', name: 'Home' }

    const before = await feeds.sources(work)
    expect(before.device).toEqual({ access: 'not-determined', label: 'Mac', error: null })
    expect(before.sources).toEqual([])

    const after = await feeds.requestDeviceAccess(work)
    expect(after.device.access).toBe('granted')
    expect(after.sources.map((source) => [source.id, source.detail, source.selected])).toEqual([
      ['device:cal-work', 'Google', false],
      ['device:cal-home', 'iCloud', false]
    ])

    await feeds.choose(work, ['device:cal-work'])
    expect((await feeds.sources(home)).sources.every((source) => !source.selected)).toBe(true)
    const range = ['2026-11-30T00:00:00.000Z', '2026-12-01T00:00:00.000Z'] as const
    const meetings = await feeds.meetings(...range, work)
    expect(meetings.failures).toEqual([])
    expect(meetings.meetings.map((meeting) => [meeting.title, meeting.feedId, meeting.feedName])).toEqual([
      ['Design review', 'device:cal-work', 'Work']
    ])
    expect((await feeds.meetings(...range, home)).meetings).toEqual([])

    await feeds.openDeviceSettings()
    expect(opened).toBe(1)
  })
})

describe('finding the helper', () => {
  it('uses the one beside the app’s executable on a Mac, and none elsewhere', () => {
    const execPath = '/Applications/ZenNotes.app/Contents/MacOS/ZenNotes'
    const helper = `/Applications/ZenNotes.app/Contents/MacOS/${MAC_CALENDARS_HELPER}`
    const exists = (file: string) => file === helper
    expect(macCalendarsHelperPath({ platform: 'darwin', execPath, packaged: true, env: {}, exists })).toBe(helper)
    expect(macCalendarsHelperPath({ platform: 'linux', execPath, packaged: true, env: {}, exists })).toBeNull()
    expect(macCalendarsHelperPath({ platform: 'darwin', execPath, packaged: true, env: {}, exists: () => false })).toBeNull()
  })

  it('takes a hand-built helper only in a development run', () => {
    const env = { ZOTLY_MAC_CALENDARS_HELPER: '/tmp/zotly-calendars' }
    const exists = () => true
    const execPath = '/x/Electron.app/Contents/MacOS/Electron'
    expect(macCalendarsHelperPath({ platform: 'darwin', execPath, packaged: false, env, exists })).toBe('/tmp/zotly-calendars')
    expect(macCalendarsHelperPath({ platform: 'darwin', execPath, packaged: true, env, exists }))
      .toBe(`/x/Electron.app/Contents/MacOS/${MAC_CALENDARS_HELPER}`)
  })

  // A shell script can't be run as an executable on Windows.
  it.skipIf(process.platform === 'win32')('runs a real executable with the command and stdin', async () => {
    const dir = await tempDir()
    const script = path.join(dir, 'helper.sh')
    await writeFile(script, '#!/bin/sh\nread -r line\nprintf \'{"command":"%s","input":%s}\\n\' "$1" "$line"\n')
    await chmod(script, 0o755)
    const result = await helperRunner(script)('events', '{"a":1}\n', 5000)
    expect(result.failed).toBe(false)
    expect(JSON.parse(result.stdout)).toEqual({ command: 'events', input: { a: 1 } })
  })
})
