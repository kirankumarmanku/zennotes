import { describe, expect, it } from 'vitest'
import { queueSyncConflictChoices, syncConflictLines } from './SyncConflictList'

describe('sync conflict list', () => {
  it('marks the lines only one side has', () => {
    expect(syncConflictLines('# Plan\nmilk\neggs', '# Plan\nmilk\nbread')).toEqual([
      { line: '# Plan', differs: false },
      { line: 'milk', differs: false },
      { line: 'eggs', differs: true }
    ])
    expect(syncConflictLines('a', null)).toEqual([{ line: 'a', differs: false }])
  })

  it('keeps one pending pick per note, the newest', () => {
    const queue = queueSyncConflictChoices([{ id: 'a', choice: 'local' }, { id: 'b', choice: 'local' }], [
      { id: 'a', choice: 'remote' },
      { id: 'c', choice: 'remote' }
    ])
    expect(queue).toEqual([
      { id: 'b', choice: 'local' },
      { id: 'a', choice: 'remote' },
      { id: 'c', choice: 'remote' }
    ])
  })
})
