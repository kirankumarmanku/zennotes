/**
 * Copy, paste and the right-click menu in the Quick capture window.
 *
 * On macOS the window is a panel that takes the keyboard without making the
 * app the active one, so the app's Edit menu never sees ⌘C, ⌘X or ⌘V there
 * and nothing copies or pastes. Electron also shows no right-click menu on its
 * own. Both are handled for this window directly (Kiran, 2026-12-16).
 */

/** The clipboard command a key press stands for, or null. */
export type QuickCaptureEditCommand = 'copy' | 'cut' | 'paste' | 'pasteAndMatchStyle'

/** The parts of Electron's `Input` this reads. */
export interface EditKeyInput {
  type: string
  key: string
  code?: string
  meta: boolean
  control: boolean
  alt: boolean
  shift: boolean
}

/** ⌘C, ⌘X, ⌘V and ⌘⇧V on macOS. Ctrl and Alt chords are left alone, and so
 *  is every other key, so the editor's own shortcuts (⌘Z, ⌘A, ⌘Enter) still
 *  reach it. */
export function quickCaptureEditCommand(input: EditKeyInput): QuickCaptureEditCommand | null {
  if (input.type !== 'keyDown') return null
  if (!input.meta || input.control || input.alt) return null
  const letter = input.code?.startsWith('Key') ? input.code.slice(3).toLowerCase() : input.key.toLowerCase()
  if (letter === 'c' && !input.shift) return 'copy'
  if (letter === 'x' && !input.shift) return 'cut'
  if (letter === 'v') return input.shift ? 'pasteAndMatchStyle' : 'paste'
  return null
}

/** The parts of Electron's `ContextMenuParams` this reads. */
export interface ContextMenuInput {
  isEditable: boolean
  selectionText: string
  misspelledWord: string
  dictionarySuggestions: string[]
  editFlags: {
    canCut: boolean
    canCopy: boolean
    canPaste: boolean
    canSelectAll: boolean
  }
}

export type ContextMenuAction =
  | { kind: 'replaceMisspelling'; word: string }
  | { kind: 'learnSpelling'; word: string }
  | { kind: 'cut' }
  | { kind: 'copy' }
  | { kind: 'paste' }
  | { kind: 'selectAll' }

export type ContextMenuRow =
  | { label: string; enabled: boolean; action: ContextMenuAction }
  | { separator: true }

/** The rows of the right-click menu: spelling fixes first when the word under
 *  the pointer is misspelled, then Cut, Copy, Paste and Select All. Empty when
 *  there is nothing to offer (no text and nothing to select). */
export function quickCaptureContextMenuRows(params: ContextMenuInput): ContextMenuRow[] {
  const rows: ContextMenuRow[] = []
  if (params.isEditable && params.misspelledWord) {
    const suggestions = params.dictionarySuggestions.slice(0, 5)
    for (const word of suggestions) {
      rows.push({ label: word, enabled: true, action: { kind: 'replaceMisspelling', word } })
    }
    if (suggestions.length === 0) {
      rows.push({ label: 'No Guesses Found', enabled: false, action: { kind: 'copy' } })
    }
    rows.push({
      label: 'Learn Spelling',
      enabled: true,
      action: { kind: 'learnSpelling', word: params.misspelledWord }
    })
    rows.push({ separator: true })
  }
  const hasSelection = params.selectionText.trim().length > 0
  if (params.isEditable) {
    rows.push({ label: 'Cut', enabled: params.editFlags.canCut && hasSelection, action: { kind: 'cut' } })
  }
  if (params.isEditable || hasSelection) {
    rows.push({ label: 'Copy', enabled: params.editFlags.canCopy && hasSelection, action: { kind: 'copy' } })
  }
  if (params.isEditable) {
    rows.push({ label: 'Paste', enabled: params.editFlags.canPaste, action: { kind: 'paste' } })
  }
  if (params.isEditable || hasSelection) {
    rows.push({ separator: true })
    rows.push({ label: 'Select All', enabled: params.editFlags.canSelectAll, action: { kind: 'selectAll' } })
  }
  return rows
}
