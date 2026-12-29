import type { S3SyncConflictSummary } from "@zennotes/bridge-contract/s3-sync";
import { requestSettingsTarget } from "./settings-navigation";
import { useToastStore } from "./toast";

/**
 * The notice for notes that changed on this device and in S3 or Google
 * Drive: once per conflict, the first time a run leaves it waiting, under
 * the target's own name, with Review opening that target's conflict list in
 * Settings. Cloud's conflicts keep Cloud's own notice (cloud-auto-sync.ts);
 * an S3 or Drive conflict never goes there.
 *
 * What was announced is kept on this device, so a conflict that stays
 * waiting is not announced again on each run, or after a restart; a
 * conflict settled and later raised again is new.
 */

export type SyncTarget = "s3" | "google-drive";

const STORAGE_KEY = "zotly.syncConflictNotices.v1";
const TOAST_MS = 10_000;

const memory: Record<SyncTarget, Set<string>> = {
  s3: new Set(),
  "google-drive": new Set(),
};
let loaded = false;

function storage(): Storage | null {
  try {
    return typeof localStorage === "undefined" ? null : localStorage;
  } catch {
    return null;
  }
}

function load(): void {
  if (loaded) return;
  loaded = true;
  try {
    const raw = storage()?.getItem(STORAGE_KEY);
    if (!raw) return;
    const parsed = JSON.parse(raw) as Partial<Record<SyncTarget, unknown>>;
    for (const target of ["s3", "google-drive"] as const) {
      const ids = parsed[target];
      if (Array.isArray(ids)) for (const id of ids) if (typeof id === "string") memory[target].add(id);
    }
  } catch {
    // A damaged record only means a notice may show once more.
  }
}

function save(): void {
  try {
    storage()?.setItem(
      STORAGE_KEY,
      JSON.stringify({ s3: [...memory.s3], "google-drive": [...memory["google-drive"]] }),
    );
  } catch {
    // Not kept: at worst the notice shows once more after a restart.
  }
}

function noteName(path: string): string {
  const name = path.split("/").pop() ?? path;
  return name.replace(/\.md$/i, "");
}

function where(target: SyncTarget): string {
  return target === "google-drive" ? "in Google Drive" : "in the S3 bucket";
}

/** The conflicts not announced yet; marks them announced and forgets settled ones. */
export function freshSyncTargetConflicts(
  target: SyncTarget,
  conflicts: readonly S3SyncConflictSummary[],
): S3SyncConflictSummary[] {
  load();
  const known = memory[target];
  const waiting = new Set(conflicts.map((conflict) => conflict.id));
  let changed = false;
  for (const id of [...known]) {
    if (!waiting.has(id)) {
      known.delete(id);
      changed = true;
    }
  }
  const fresh = conflicts.filter((conflict) => !known.has(conflict.id));
  for (const conflict of fresh) known.add(conflict.id);
  if (fresh.length || changed) save();
  return fresh;
}

/** The notice's sentence for `fresh` new conflicts. */
export function syncTargetConflictMessage(target: SyncTarget, fresh: readonly S3SyncConflictSummary[]): string {
  return fresh.length === 1
    ? `“${noteName(fresh[0].path)}” changed on this device and ${where(target)}. Pick which version to keep.`
    : `${fresh.length} notes changed on this device and ${where(target)}. Pick which version to keep for each.`;
}

/** Show the notice for conflicts a run left waiting, if any are new. */
export function announceSyncTargetConflicts(
  target: SyncTarget,
  conflicts: readonly S3SyncConflictSummary[],
): void {
  const fresh = freshSyncTargetConflicts(target, conflicts);
  if (!fresh.length) return;
  useToastStore.getState().addToast(
    syncTargetConflictMessage(target, fresh),
    "info",
    { label: "Review", onClick: () => openSyncTargetSettings(target) },
    TOAST_MS,
  );
}

/** Open the target's own Settings page: its state, its conflicts, Sync now. */
export function openSyncTargetSettings(target: SyncTarget): void {
  requestSettingsTarget(target);
  // Loaded when pressed: the store pulls in most of the app.
  void import("../store").then(({ useStore }) => useStore.getState().setSettingsOpen(true));
}

/** For tests. */
export function resetSyncTargetConflictNotices(): void {
  memory.s3.clear();
  memory["google-drive"].clear();
  loaded = true;
}
