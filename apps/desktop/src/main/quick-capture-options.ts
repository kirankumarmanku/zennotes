import path from 'node:path'
import type { QuickCaptureOptions } from '@shared/ipc'

/**
 * Quick capture's own choices (Zotly, Kiran 2026-12-10): always open pinned,
 * show the calendar and tasks side view, and write to a vault of its own.
 * Kept in the machine config beside the pin; pure so it is tested apart from
 * Electron.
 */

interface QuickCaptureConfig {
  quickCaptureAlwaysPinned: boolean
  quickCaptureSidePanel: boolean
  quickCaptureVaultRoot: string | null
}

export function quickCaptureOptionsFromConfig(cfg: QuickCaptureConfig): QuickCaptureOptions {
  return {
    alwaysPinned: cfg.quickCaptureAlwaysPinned,
    sidePanel: cfg.quickCaptureSidePanel,
    vaultRoot: cfg.quickCaptureVaultRoot
  }
}

/**
 * The choices a renderer may change. A vault must be one this app already
 * knows as a local vault (the switcher's list), so a renderer cannot point
 * Quick capture at an arbitrary folder. An unknown root is dropped; null
 * goes back to following the window Quick capture was opened from.
 */
export function parseQuickCaptureOptionsPatch(
  raw: unknown,
  knownRoots: readonly string[]
): Partial<QuickCaptureOptions> {
  if (!raw || typeof raw !== 'object') return {}
  const input = raw as Record<string, unknown>
  const patch: Partial<QuickCaptureOptions> = {}
  if (typeof input.alwaysPinned === 'boolean') patch.alwaysPinned = input.alwaysPinned
  if (typeof input.sidePanel === 'boolean') patch.sidePanel = input.sidePanel
  if (input.vaultRoot === null) patch.vaultRoot = null
  else if (typeof input.vaultRoot === 'string' && input.vaultRoot.trim()) {
    const wanted = path.resolve(input.vaultRoot)
    const known = knownRoots.find((root) => path.resolve(root) === wanted)
    if (known) patch.vaultRoot = path.resolve(known)
  }
  return patch
}

export function applyQuickCaptureOptionsPatch<T extends QuickCaptureConfig>(
  cfg: T,
  patch: Partial<QuickCaptureOptions>
): T {
  return {
    ...cfg,
    ...(patch.alwaysPinned !== undefined ? { quickCaptureAlwaysPinned: patch.alwaysPinned } : {}),
    ...(patch.sidePanel !== undefined ? { quickCaptureSidePanel: patch.sidePanel } : {}),
    ...(patch.vaultRoot !== undefined ? { quickCaptureVaultRoot: patch.vaultRoot } : {}),
    // Turning Always pin on pins the window now too.
    ...(patch.alwaysPinned === true ? { quickCapturePinned: true } : {})
  }
}

/** Whether a freshly shown Quick capture window is pinned. */
export function pinnedOnShow(cfg: { quickCapturePinned: boolean; quickCaptureAlwaysPinned: boolean }): boolean {
  return cfg.quickCaptureAlwaysPinned || cfg.quickCapturePinned
}

/** Which vault a shown Quick capture window holds: its own pick while that
 *  vault is still known, else the window it was opened from (null). */
export function quickCaptureVaultOnShow(
  chosen: string | null,
  knownRoots: readonly string[]
): string | null {
  if (!chosen) return null
  const wanted = path.resolve(chosen)
  return knownRoots.some((root) => path.resolve(root) === wanted) ? wanted : null
}
