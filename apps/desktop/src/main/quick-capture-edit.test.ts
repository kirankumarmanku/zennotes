import { describe, expect, it } from 'vitest'
import {
  quickCaptureContextMenuRows,
  quickCaptureEditCommand,
  type ContextMenuInput,
  type EditKeyInput
} from './quick-capture-edit'

const key = (over: Partial<EditKeyInput>): EditKeyInput => ({
  type: 'keyDown',
  key: 'c',
  code: 'KeyC',
  meta: true,
  control: false,
  alt: false,
  shift: false,
  ...over
})

describe('Quick capture copy and paste keys (Kiran, 2026-12-16)', () => {
  it('maps ⌘C, ⌘X, ⌘V and ⌘⇧V', () => {
    expect(quickCaptureEditCommand(key({}))).toBe('copy')
    expect(quickCaptureEditCommand(key({ key: 'x', code: 'KeyX' }))).toBe('cut')
    expect(quickCaptureEditCommand(key({ key: 'v', code: 'KeyV' }))).toBe('paste')
    expect(quickCaptureEditCommand(key({ key: 'V', code: 'KeyV', shift: true }))).toBe('pasteAndMatchStyle')
  })

  it('goes by the key position, so other keyboard layouts still copy', () => {
    expect(quickCaptureEditCommand(key({ key: 'ц', code: 'KeyC' }))).toBe('copy')
  })

  it('leaves key up, Ctrl, Alt and other chords to the editor', () => {
    expect(quickCaptureEditCommand(key({ type: 'keyUp' }))).toBeNull()
    expect(quickCaptureEditCommand(key({ meta: false, control: true }))).toBeNull()
    expect(quickCaptureEditCommand(key({ alt: true }))).toBeNull()
    expect(quickCaptureEditCommand(key({ shift: true }))).toBeNull()
    expect(quickCaptureEditCommand(key({ key: 'z', code: 'KeyZ' }))).toBeNull()
    expect(quickCaptureEditCommand(key({ key: 'a', code: 'KeyA' }))).toBeNull()
    expect(quickCaptureEditCommand(key({ key: 'Enter', code: 'Enter' }))).toBeNull()
  })
})

const params = (over: Partial<ContextMenuInput>): ContextMenuInput => ({
  isEditable: true,
  selectionText: '',
  misspelledWord: '',
  dictionarySuggestions: [],
  editFlags: { canCut: true, canCopy: true, canPaste: true, canSelectAll: true },
  ...over
})

const labels = (input: ContextMenuInput): string[] =>
  quickCaptureContextMenuRows(input).map((row) => ('separator' in row ? '-' : `${row.label}${row.enabled ? '' : ' (off)'}`))

describe('Quick capture right-click menu (Kiran, 2026-12-16)', () => {
  it('offers Cut, Copy, Paste and Select All in the note', () => {
    expect(labels(params({ selectionText: 'buy milk' }))).toEqual(['Cut', 'Copy', 'Paste', '-', 'Select All'])
  })

  it('greys out Cut and Copy with nothing selected', () => {
    expect(labels(params({}))).toEqual(['Cut (off)', 'Copy (off)', 'Paste', '-', 'Select All'])
  })

  it('puts spelling fixes first for a misspelled word', () => {
    expect(
      labels(params({ misspelledWord: 'tomorow', dictionarySuggestions: ['tomorrow', 'tomorrows'] }))
    ).toEqual(['tomorrow', 'tomorrows', 'Learn Spelling', '-', 'Cut (off)', 'Copy (off)', 'Paste', '-', 'Select All'])
  })

  it('offers only Copy on selected text outside the editor', () => {
    expect(labels(params({ isEditable: false, selectionText: 'Home' }))).toEqual(['Copy', '-', 'Select All'])
  })

  it('offers nothing on a plain button', () => {
    expect(labels(params({ isEditable: false }))).toEqual([])
  })
})
