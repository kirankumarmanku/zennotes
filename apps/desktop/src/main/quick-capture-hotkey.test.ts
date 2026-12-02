import { describe, expect, it } from 'vitest'
import {
  MAC_QUICK_CAPTURE_HOTKEY,
  UPSTREAM_QUICK_CAPTURE_HOTKEY,
  defaultQuickCaptureHotkey,
  describeHotkey,
  hotkeyTakenMessage,
  resolveQuickCaptureHotkey
} from './quick-capture-hotkey'

describe('Option+Space opens Quick capture on the Mac', () => {
  it('is the default on the Mac and nowhere else', () => {
    expect(defaultQuickCaptureHotkey('darwin')).toBe('Alt+Space')
    expect(defaultQuickCaptureHotkey('win32')).toBe(UPSTREAM_QUICK_CAPTURE_HOTKEY)
    expect(defaultQuickCaptureHotkey('linux')).toBe(UPSTREAM_QUICK_CAPTURE_HOTKEY)
  })

  it('moves a Mac config still on the upstream default to Option+Space', () => {
    expect(resolveQuickCaptureHotkey(UPSTREAM_QUICK_CAPTURE_HOTKEY, false, 'darwin')).toBe(
      MAC_QUICK_CAPTURE_HOTKEY
    )
  })

  it('keeps a shortcut picked in Settings, even the upstream one or Disabled', () => {
    expect(resolveQuickCaptureHotkey(UPSTREAM_QUICK_CAPTURE_HOTKEY, true, 'darwin')).toBe(
      UPSTREAM_QUICK_CAPTURE_HOTKEY
    )
    expect(resolveQuickCaptureHotkey('', true, 'darwin')).toBe('')
    expect(resolveQuickCaptureHotkey('', false, 'darwin')).toBe('')
    expect(resolveQuickCaptureHotkey('CommandOrControl+Alt+N', false, 'darwin')).toBe(
      'CommandOrControl+Alt+N'
    )
  })

  it('leaves Windows and Linux on what they had', () => {
    expect(resolveQuickCaptureHotkey(UPSTREAM_QUICK_CAPTURE_HOTKEY, false, 'win32')).toBe(
      UPSTREAM_QUICK_CAPTURE_HOTKEY
    )
    expect(resolveQuickCaptureHotkey(UPSTREAM_QUICK_CAPTURE_HOTKEY, false, 'linux')).toBe(
      UPSTREAM_QUICK_CAPTURE_HOTKEY
    )
  })
})

describe('when another app already holds the shortcut', () => {
  it('names the chord the way the platform does', () => {
    expect(describeHotkey('Alt+Space', 'darwin')).toBe('Option+Space')
    expect(describeHotkey('CommandOrControl+Shift+Space', 'darwin')).toBe('Cmd+Shift+Space')
    expect(describeHotkey('CommandOrControl+Shift+Space', 'win32')).toBe('Ctrl+Shift+Space')
    expect(describeHotkey('Alt+Space', 'linux')).toBe('Alt+Space')
  })

  it('says what is wrong and where to change it', () => {
    const message = hotkeyTakenMessage('Alt+Space', 'darwin')
    expect(message).toContain('Option+Space is already used by another app or the system')
    expect(message).toContain('ChatGPT, Raycast and Alfred')
    expect(message).toContain('Settings > Quick capture')
  })

  it('only names the usual Option+Space apps for Option+Space', () => {
    const message = hotkeyTakenMessage('CommandOrControl+Shift+Space', 'darwin')
    expect(message).toContain('Cmd+Shift+Space is already used')
    expect(message).not.toContain('Raycast')
  })
})
