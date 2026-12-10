import path from 'node:path'
import { describe, expect, it } from 'vitest'
import {
  applyQuickCaptureOptionsPatch,
  parseQuickCaptureOptionsPatch,
  pinnedOnShow,
  quickCaptureOptionsFromConfig,
  quickCaptureVaultOnShow
} from './quick-capture-options'

const WORK = path.resolve('/vaults/Work')
const PERSONAL = path.resolve('/vaults/Personal')

const base = {
  quickCapturePinned: false,
  quickCaptureAlwaysPinned: false,
  quickCaptureSidePanel: false,
  quickCaptureVaultRoot: null as string | null
}

describe('Quick capture options', () => {
  it('reads the saved choices', () => {
    expect(
      quickCaptureOptionsFromConfig({
        ...base,
        quickCaptureAlwaysPinned: true,
        quickCaptureVaultRoot: WORK
      })
    ).toEqual({ alwaysPinned: true, sidePanel: false, vaultRoot: WORK })
  })

  it('keeps only booleans and a vault the app already knows', () => {
    expect(
      parseQuickCaptureOptionsPatch(
        { alwaysPinned: true, sidePanel: 'yes', vaultRoot: PERSONAL },
        [WORK, PERSONAL]
      )
    ).toEqual({ alwaysPinned: true, vaultRoot: PERSONAL })
    expect(parseQuickCaptureOptionsPatch({ vaultRoot: '/etc' }, [WORK])).toEqual({})
    expect(parseQuickCaptureOptionsPatch({ vaultRoot: null }, [WORK])).toEqual({ vaultRoot: null })
    expect(parseQuickCaptureOptionsPatch('nope', [WORK])).toEqual({})
  })

  it('pins the window now when Always pin is turned on', () => {
    const next = applyQuickCaptureOptionsPatch(base, { alwaysPinned: true })
    expect(next.quickCaptureAlwaysPinned).toBe(true)
    expect(next.quickCapturePinned).toBe(true)
    const off = applyQuickCaptureOptionsPatch({ ...next }, { alwaysPinned: false })
    expect(off.quickCaptureAlwaysPinned).toBe(false)
    expect(off.quickCapturePinned).toBe(true)
  })

  it('opens pinned with Always pin on, whatever the pin was left at', () => {
    expect(pinnedOnShow({ quickCapturePinned: false, quickCaptureAlwaysPinned: true })).toBe(true)
    expect(pinnedOnShow({ quickCapturePinned: true, quickCaptureAlwaysPinned: false })).toBe(true)
    expect(pinnedOnShow({ quickCapturePinned: false, quickCaptureAlwaysPinned: false })).toBe(false)
  })

  it('keeps its own vault while that vault is known, else follows the window', () => {
    expect(quickCaptureVaultOnShow(WORK, [WORK, PERSONAL])).toBe(WORK)
    expect(quickCaptureVaultOnShow(WORK, [PERSONAL])).toBeNull()
    expect(quickCaptureVaultOnShow(null, [WORK])).toBeNull()
  })
})
