/**
 * Which system-wide shortcut opens the Quick capture window (a new Quick
 * note), and what to say when the system won't give it to us.
 *
 * Zotly on the Mac opens it with Option+Space. Elsewhere the upstream
 * default stays: on Windows Alt+Space is the window menu of every app.
 */

/** Upstream ZenNotes' default, and what a config without the key reads as. */
export const UPSTREAM_QUICK_CAPTURE_HOTKEY = 'CommandOrControl+Shift+Space'

/** Zotly's default on the Mac: Option+Space. */
export const MAC_QUICK_CAPTURE_HOTKEY = 'Alt+Space'

export function defaultQuickCaptureHotkey(platform: NodeJS.Platform): string {
  return platform === 'darwin' ? MAC_QUICK_CAPTURE_HOTKEY : UPSTREAM_QUICK_CAPTURE_HOTKEY
}

/**
 * The shortcut to bind from what the config holds. On the Mac a config
 * still on the upstream default that nobody picked in Settings moves to
 * Option+Space; anything picked in Settings (Disabled included) stays.
 */
export function resolveQuickCaptureHotkey(
  stored: string,
  chosen: boolean,
  platform: NodeJS.Platform
): string {
  if (platform === 'darwin' && !chosen && stored === UPSTREAM_QUICK_CAPTURE_HOTKEY) {
    return MAC_QUICK_CAPTURE_HOTKEY
  }
  return stored
}

/** "Option+Space", "Cmd+Shift+Space" or "Ctrl+Shift+Space", for messages. */
export function describeHotkey(accelerator: string, platform: NodeJS.Platform): string {
  const mac = platform === 'darwin'
  return accelerator
    .split('+')
    .map((part) => {
      switch (part) {
        case 'CommandOrControl':
        case 'CmdOrCtrl':
          return mac ? 'Cmd' : 'Ctrl'
        case 'Command':
        case 'Cmd':
        case 'Meta':
          return mac ? 'Cmd' : 'Meta'
        case 'Control':
        case 'Ctrl':
          return 'Ctrl'
        case 'Alt':
        case 'Option':
          return mac ? 'Option' : 'Alt'
        default:
          return part
      }
    })
    .join('+')
}

/**
 * Electron's globalShortcut.register fails quietly when another app (or the
 * system) already holds the chord, so this is the one thing we can say.
 */
export function hotkeyTakenMessage(accelerator: string, platform: NodeJS.Platform): string {
  const chord = describeHotkey(accelerator, platform)
  const usual =
    accelerator === MAC_QUICK_CAPTURE_HOTKEY && platform === 'darwin'
      ? ' Apps like ChatGPT, Raycast and Alfred often use Option+Space.'
      : ''
  return (
    `${chord} is already used by another app or the system, so it can't open Quick capture.` +
    usual +
    ' Free it in that app, or pick another shortcut in Settings > Quick capture.'
  )
}
