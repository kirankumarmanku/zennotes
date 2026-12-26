/**
 * Pure save logic for the quick-capture window.
 *
 * The quick-capture surface is single-field: you type in the editor and
 * the first non-empty line is the note's title (and filename). This
 * module owns the two decisions that were previously tangled inside a
 * React callback and caused the "rename creates a new file" bug:
 *
 *   1. What title does this body imply? (`deriveTitleFromBody`)
 *   2. Given the current mode + body, what vault operation should a save
 *      perform? (`planQuickCaptureSave`)
 *
 * Keeping these pure (no I/O, no React) makes the rules explicit and
 * unit-testable; the component just executes the returned plan.
 */

import { deriveTitleFromBody, timestampTitle } from '@shared/quick-note-title'
import { mergeCloudSyncText } from '@shared/cloud-sync-merge'

export { deriveTitleFromBody, timestampTitle }

/** Minimal shape of a loaded note — structurally satisfied by NoteMeta. */
export interface QuickCaptureNote {
  path: string
  title: string
  folder: string
}

export type QuickCaptureMode =
  | { kind: 'new' }
  | { kind: 'existing'; note: QuickCaptureNote }

/**
 * What a save should do at the vault level:
 *  - `noop`   — nothing to save (empty buffer).
 *  - `create` — brand-new note; create then write. The caller must adopt
 *               the result into `existing` mode so the NEXT save updates
 *               in place instead of creating a second file.
 *  - `write`  — overwrite an existing note in place; no rename.
 *  - `rename` — the title changed; rename the file in place, then write.
 *               Body is preserved if the rename fails (title clash).
 */
export type QuickCaptureSavePlan =
  | { op: 'noop' }
  | { op: 'create'; title: string; body: string }
  | { op: 'write'; path: string; body: string }
  | { op: 'rename'; path: string; title: string; body: string }

/**
 * Decide the vault operation for a save. Pure.
 *
 * Rename-in-place is applied only to notes in the `quick` folder: those
 * are the capture surface's own, and follow the first-line = title
 * convention. Notes opened from other folders via the picker keep their
 * filename (we only edit their text), so an arbitrary first line can
 * never silently rename a structured note.
 */
export function planQuickCaptureSave(
  mode: QuickCaptureMode,
  rawBody: string,
  now = new Date()
): QuickCaptureSavePlan {
  const body = rawBody.replace(/\s+$/u, '')
  if (!body) return { op: 'noop' }
  const out = `${body}\n`
  const title = deriveTitleFromBody(body) || timestampTitle(now)

  if (mode.kind === 'new') {
    return { op: 'create', title, body: out }
  }

  const note = mode.note
  if (note.folder === 'quick' && title !== note.title) {
    return { op: 'rename', path: note.path, title, body: out }
  }
  return { op: 'write', path: note.path, body: out }
}

/**
 * The text Quick Note's editor should hold once the note it has open changed
 * on disk under it: `base` is the body it last read or wrote, `local` what
 * the editor holds, `disk` the body now. Quick Note keeps the note in its own
 * window, so a task ticked on Home in the main window, or the widget, changed
 * the file while Quick Note still held the old line, and its next save wrote
 * the old line back (Kiran, 2026-12-26). Nothing typed here since: the disk's
 * text. Typing here too: both, merged line by line; where both changed the
 * same line, the line as typed here wins, since it is what is on screen.
 */
export function quickCaptureBodyAfterDiskChange(base: string, local: string, disk: string): string {
  if (disk === base) return local
  if (local === base || local.trimEnd() === base.trimEnd()) return disk
  return mergeCloudSyncText(base, local, disk).text
}

/** The one replacement that turns `from` into `to`: the span between their
 *  common start and common end, so the editor keeps the caret where it was
 *  in text that did not change. Null when they are the same. */
export function minimalTextChange(from: string, to: string): { from: number; to: number; insert: string } | null {
  if (from === to) return null
  let start = 0
  const max = Math.min(from.length, to.length)
  while (start < max && from.charCodeAt(start) === to.charCodeAt(start)) start++
  let end = 0
  while (
    end < max - start &&
    from.charCodeAt(from.length - 1 - end) === to.charCodeAt(to.length - 1 - end)
  ) end++
  return { from: start, to: from.length - end, insert: to.slice(start, to.length - end) }
}
