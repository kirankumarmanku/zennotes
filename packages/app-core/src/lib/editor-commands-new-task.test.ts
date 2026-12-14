// @vitest-environment jsdom
import { describe, expect, it } from 'vitest'
import { EditorState } from '@codemirror/state'
import { EditorView } from '@codemirror/view'
import { insertNewTask } from './editor-commands'

function run(doc: string, at: number): { doc: string; caret: number } {
  const view = new EditorView({ state: EditorState.create({ doc, selection: { anchor: at } }) })
  insertNewTask(view)
  const out = { doc: view.state.doc.toString(), caret: view.state.selection.main.head }
  view.destroy()
  return out
}

describe('insertNewTask', () => {
  it('makes an empty document a task', () => {
    expect(run('', 0)).toEqual({ doc: '- [ ] ', caret: 6 })
  })
  it('adds the task under a line with text, at its indentation', () => {
    expect(run('  - [ ] first', 5)).toEqual({ doc: '  - [ ] first\n  - [ ] ', caret: 22 })
  })
  it('keeps a quote', () => {
    expect(run('> idea', 6)).toEqual({ doc: '> idea\n> - [ ] ', caret: 15 })
  })
  it('leaves what was written alone when the caret is mid-line', () => {
    expect(run('buy milk', 3).doc).toBe('buy milk\n- [ ] ')
  })
})
