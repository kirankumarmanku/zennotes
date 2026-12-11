import type { NoteMeta } from '@shared/ipc'
import type { CalendarEvent } from '@shared/calendar-ics'
import { DEFAULT_MEETING_NOTES_FOLDER, meetingNoteBody, meetingNoteTitle } from '@shared/meeting-notes'
import { parseCustomTemplate } from '@shared/template-files'
import { findMeetingNote } from './calendar-meetings'
import { renderTemplate } from './template-render'
import { normalizeVaultSettings } from './vault-layout'

/**
 * A meeting's note, made when it has none, through `window.zen` alone, for
 * hosts that run no app store (the Mac's Quick capture window, Kiran
 * 2026-12-11). Same note as Home's and the calendar's "+ Note"
 * (store.openMeetingNote): Inbox/Meetings, named for the meeting, with a
 * vault template called "Meeting" in place of the default sections.
 *
 * The note list is read fresh first, so a note another window made a moment
 * ago is opened rather than made twice.
 */
export async function ensureMeetingNote(meeting: CalendarEvent): Promise<NoteMeta> {
  const [notes, rawSettings] = await Promise.all([
    window.zen.listNotes(),
    Promise.resolve()
      .then(() => window.zen.getVaultSettings())
      .catch(() => null)
  ])
  const settings = normalizeVaultSettings(rawSettings)
  const live = notes.filter((n) => n.folder !== 'trash')
  const existing = findMeetingNote(live, settings, meeting)
  if (existing) return existing

  const title = meetingNoteTitle(meeting)
  let template: string | undefined
  try {
    const files = (await window.zen.listTemplates?.()) ?? []
    const found = files
      .map((f) => parseCustomTemplate(f.raw, f.sourcePath))
      .find((t) => t.name.trim().toLowerCase() === 'meeting')
    if (found) template = renderTemplate(found.body, { title, now: new Date() }).body
  } catch {
    // No templates readable: the default sections.
  }
  const meta = await window.zen.createNote('inbox', title, DEFAULT_MEETING_NOTES_FOLDER)
  await window.zen.writeNote(meta.path, meetingNoteBody(meeting, { template }))
  return meta
}
