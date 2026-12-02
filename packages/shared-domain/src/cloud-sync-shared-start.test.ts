import { describe, expect, it } from 'vitest'
import { sharedLineStart } from './cloud-sync-coordinator'

describe('sharedLineStart (a file both devices created)', () => {
  it('is the shorter side when the longer one only adds lines after it', () => {
    expect(sharedLineStart('# Day\n', '# Day\n- [ ] milk\n')).toBe('# Day\n')
    expect(sharedLineStart('# Day\n- [ ] milk\n', '# Day')).toBe('# Day')
    expect(sharedLineStart('', 'anything')).toBe('')
    expect(sharedLineStart('same\n', 'same\n')).toBe('same\n')
  })

  it('is nothing when the sides differ or split a line', () => {
    expect(sharedLineStart('from the computer\n', 'from the phone\n')).toBeNull()
    expect(sharedLineStart('# Da', '# Day\n')).toBeNull()
    expect(sharedLineStart('# Day\n- [ ] a\n', '# Day\n- [ ] b\n')).toBeNull()
  })
})
