// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { NoteMeta } from '@shared/ipc'
import type { CalendarMeeting } from '@zennotes/bridge-contract/calendar'
import { meetingNoteTitle } from '@shared/meeting-notes'
import { ensureMeetingNote } from './meeting-note-open'

const meeting: CalendarMeeting = {
  uid: 'standup', key: 'standup@1', title: 'Standup', start: new Date(2026, 11, 11, 9, 30).toISOString(),
  end: new Date(2026, 11, 11, 10, 0).toISOString(), allDay: false, location: null, description: null,
  url: null, organizer: null, attendees: [], recurring: false, feedId: 'f', feedName: 'Work'
}

function note(path: string): NoteMeta {
  const title = path.split('/').pop()!.replace(/\.md$/, '')
  return { path, title, folder: 'inbox', siblingOrder: 0, createdAt: 0, updatedAt: 0, size: 0, tags: [], wikilinks: [] } as unknown as NoteMeta
}

function bridge(notes: NoteMeta[], templates: Array<{ raw: string; sourcePath: string }> = []) {
  const zen = {
    listNotes: vi.fn(async () => notes),
    getVaultSettings: vi.fn(async () => null),
    listTemplates: vi.fn(async () => templates),
    createNote: vi.fn(async (_folder: string, title: string, sub: string) => note(`inbox/${sub}/${title}.md`)),
    writeNote: vi.fn(async () => undefined)
  }
  ;(window as unknown as { zen: unknown }).zen = zen
  return zen
}

afterEach(() => {
  delete (window as unknown as { zen?: unknown }).zen
})

describe('ensureMeetingNote', () => {
  it('opens the note the meeting already has', async () => {
    const existing = note(`inbox/Meetings/${meetingNoteTitle(meeting)}.md`)
    const zen = bridge([existing])
    await expect(ensureMeetingNote(meeting)).resolves.toBe(existing)
    expect(zen.createNote).not.toHaveBeenCalled()
  })

  it('makes the meeting note in Inbox/Meetings when there is none', async () => {
    const zen = bridge([])
    const made = await ensureMeetingNote(meeting)
    expect(zen.createNote).toHaveBeenCalledWith('inbox', meetingNoteTitle(meeting), 'Meetings')
    expect(made.path).toBe(`inbox/Meetings/${meetingNoteTitle(meeting)}.md`)
    expect(zen.writeNote).toHaveBeenCalledWith(made.path, expect.stringContaining('Standup'))
  })

  it('uses a vault template named Meeting', async () => {
    const zen = bridge([], [{ raw: '---\nname: Meeting\n---\n## Agenda only\n', sourcePath: '.zennotes/templates/meeting.md' }])
    await ensureMeetingNote(meeting)
    expect(zen.writeNote).toHaveBeenCalledWith(expect.any(String), expect.stringContaining('Agenda only'))
  })
})
