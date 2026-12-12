import { describe, expect, it } from 'vitest'
import {
  MAC_QUICK_CAPTURE_HOTKEY,
  UPSTREAM_QUICK_CAPTURE_HOTKEY,
  defaultQuickCaptureHotkey,
  describeHotkey,
  hotkeyTakenMessage,
  resolveQuickCaptureHotkey,
  saveQuickCaptureHotkey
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

describe('Saving the Quick capture shortcut in Settings', () => {
  /** A settings file and the system's shortcuts, in memory. */
  function fakeMac(options: { saved?: string; refuse?: string[]; fileBroken?: boolean } = {}) {
    let file = options.saved ?? 'CommandOrControl+Shift+Space'
    let bound = file
    const store = {
      bind(accelerator: string) {
        if (options.refuse?.includes(accelerator)) {
          bound = ''
          return { ok: false }
        }
        bound = accelerator
        return { ok: true }
      },
      async readSaved() {
        return file
      },
      async writeSaved(accelerator: string) {
        if (!options.fileBroken) file = accelerator
      }
    }
    return { store, bound: () => bound, file: () => file }
  }

  it('binds Option+Space, writes it, and reads it back after Settings reopens', async () => {
    const mac = fakeMac()
    const result = await saveQuickCaptureHotkey('Alt+Space', mac.store, 'darwin')
    expect(result).toEqual({ ok: true, hotkey: 'Alt+Space' })
    expect(mac.bound()).toBe('Alt+Space')
    // Reopening Settings and restarting read the file.
    expect(await mac.store.readSaved()).toBe('Alt+Space')
    expect(resolveQuickCaptureHotkey(mac.file(), true, 'darwin')).toBe('Alt+Space')
  })

  it('says why and keeps the old shortcut when the system refuses the new one', async () => {
    const mac = fakeMac({ refuse: ['Alt+Space'] })
    const result = await saveQuickCaptureHotkey('Alt+Space', mac.store, 'darwin')
    expect(result.ok).toBe(false)
    expect(result.hotkey).toBe('CommandOrControl+Shift+Space')
    expect(result.error).toContain('Option+Space is already used')
    expect(mac.bound()).toBe('CommandOrControl+Shift+Space')
    expect(mac.file()).toBe('CommandOrControl+Shift+Space')
  })

  it('does not call it saved when the settings file did not take it', async () => {
    const mac = fakeMac({ fileBroken: true })
    const result = await saveQuickCaptureHotkey('Alt+Space', mac.store, 'darwin')
    expect(result.ok).toBe(false)
    expect(result.error).toContain("Option+Space couldn't be saved")
    expect(mac.bound()).toBe('CommandOrControl+Shift+Space')
  })

  it('turns the shortcut off and keeps it off', async () => {
    const mac = fakeMac({ saved: 'Alt+Space' })
    expect(await saveQuickCaptureHotkey('', mac.store, 'darwin')).toEqual({ ok: true, hotkey: '' })
    expect(mac.file()).toBe('')
    expect(resolveQuickCaptureHotkey(mac.file(), true, 'darwin')).toBe('')
  })
})
