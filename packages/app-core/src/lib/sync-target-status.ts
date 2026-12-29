import { create } from "zustand";
import { getZenBridge } from "@zennotes/bridge-contract/bridge";
import type { GoogleDriveSyncStatus } from "@zennotes/bridge-contract/google-drive-sync";
import type { S3SyncStatus } from "@zennotes/bridge-contract/s3-sync";
import { formatRelativeSyncTime } from "./cloud-auto-sync";
import { onGoogleDriveAutoSyncRun, onGoogleDriveAutoSyncStart } from "./google-drive-auto-sync";
import { onS3AutoSyncRun, onS3AutoSyncStart } from "./s3-auto-sync";
import { announceSyncTargetConflicts, openSyncTargetSettings, type SyncTarget } from "./sync-target-conflict-notice";

/**
 * What the bottom bar says about S3 and Google Drive sync, each only while it
 * is on for the open vault. The two are kept apart from each other and from
 * Cloud's status (cloud-auto-sync.ts): each entry speaks for its own sync.
 *
 * The host is the source: its status is read when a vault opens, when an
 * automatic run starts and ends, once a second while a run goes (for its file
 * count), and whenever the sync's Settings page reads it, so connecting,
 * disconnecting or settling a conflict there shows here at once. A sync that
 * lost its key or sign-in runs no more, and another window can turn one off,
 * so it is also read once a minute and when the window comes back.
 */

export const SYNC_TARGETS: readonly SyncTarget[] = ["s3", "google-drive"];

/** How often a running sync's file count is read. */
export const SYNC_TARGET_POLL_MS = 1_000;
/** How often the status is read with nothing running. */
export const SYNC_TARGET_IDLE_MS = 60_000;

export type SyncTargetHostStatus = Pick<
  S3SyncStatus,
  "available" | "configured" | "lastSyncedAt" | "lastError" | "syncing" | "progress" | "conflicts" | "copy"
> & {
  /** The saved key, or the Google sign-in, is still on this device. */
  hasAccess: boolean;
};

export interface SyncTargetState {
  status: SyncTargetHostStatus | null;
  /** This window asked for a run and hasn't heard its end. The host can take
   *  a moment to mark the run as going. */
  running: boolean;
}

type SyncTargetStatusStore = Record<SyncTarget, SyncTargetState>;

const IDLE: SyncTargetState = { status: null, running: false };

export const useSyncTargetStatusStore = create<SyncTargetStatusStore>(() => ({
  s3: IDLE,
  "google-drive": IDLE,
}));

export type SyncTargetPhase = "ready" | "syncing" | "conflict" | "access" | "error" | "copy-error";

export interface SyncTargetView {
  phase: SyncTargetPhase;
  /** "S3 synced", "Drive: 2 to review". */
  label: string;
  /** "2m ago", "120 of 1,840": the first to go when there is no room. */
  detail: string | null;
  /** The whole of it, for the hover and screen readers. */
  title: string;
  /** What a press does: run the sync, or open its Settings page, which says
   *  what is wrong and holds what settles it. */
  action: "sync" | "settings";
}

const SHORT: Record<SyncTarget, string> = { s3: "S3", "google-drive": "Drive" };
const FULL: Record<SyncTarget, string> = { s3: "S3 sync", "google-drive": "Google Drive sync" };

const count = (n: number): string => n.toLocaleString();

/** What to show for one sync, or null while it is off for this vault. */
export function syncTargetView(
  target: SyncTarget,
  { status, running }: SyncTargetState,
  now = Date.now(),
): SyncTargetView | null {
  if (!status?.available || !status.configured) return null;
  const name = SHORT[target];
  const full = FULL[target];
  const synced = status.lastSyncedAt;
  const last = synced ? ` Last synced ${formatRelativeSyncTime(synced, now)}.` : "";
  const settings = "Click to open its settings.";

  if (!status.hasAccess) {
    return target === "s3"
      ? {
          phase: "access",
          label: `${name} key missing`,
          detail: null,
          title: `${full}: the secret access key is missing from this device.${last} ${settings}`,
          action: "settings",
        }
      : {
          phase: "access",
          label: `${name} signed out`,
          detail: null,
          title: `${full}: the Google sign-in is missing from this device.${last} ${settings}`,
          action: "settings",
        };
  }
  // A choice that waits outranks a run: no run can make it, and one starts
  // every minute.
  const waiting = status.conflicts.length;
  if (waiting > 0) {
    return {
      phase: "conflict",
      label: `${name}: ${count(waiting)} to review`,
      detail: null,
      title: `${full}: ${waiting === 1 ? "1 note" : `${count(waiting)} notes`} changed in two places. Click to pick which version to keep.`,
      action: "settings",
    };
  }
  if (running || status.syncing) {
    const progress = status.syncing && status.progress && status.progress.total > 0 ? status.progress : null;
    const moved = progress ? `${count(progress.done)} of ${count(progress.total)}` : null;
    return {
      phase: "syncing",
      label: `${name} syncing…`,
      detail: moved,
      title: `${full} is running${moved ? `: ${moved} files` : ""}. ${settings}`,
      action: "settings",
    };
  }
  if (status.lastError) {
    return {
      phase: "error",
      label: `${name} sync failed`,
      detail: null,
      title: `${full} didn’t finish. ${status.lastError}${last} ${settings}`,
      action: "settings",
    };
  }
  // The notes are synced, but the folders and notes to read there are behind.
  if (status.copy?.state === "error") {
    return {
      phase: "copy-error",
      label: `${name} copy failed`,
      detail: null,
      title: `${full}: your notes are synced, but the readable copy didn’t finish. It will try again. ${settings}`,
      action: "settings",
    };
  }
  return {
    phase: "ready",
    label: synced ? `${name} synced` : `${name} not synced yet`,
    detail: synced ? formatRelativeSyncTime(synced, now) : null,
    title: `${full}: ${synced ? `synced ${formatRelativeSyncTime(synced, now)}` : "not synced yet"}. Click to sync now.`,
    action: "sync",
  };
}

/** A sync that has stopped until the person acts, or whose last run failed:
 *  the bar comes back for these when it is turned off, as for Cloud's. The
 *  next try after a failure still counts, so the bar doesn't blink. */
export function syncTargetNeedsUser(state: SyncTargetStatusStore): boolean {
  return SYNC_TARGETS.some((target) => {
    const status = state[target].status;
    if (!status?.available || !status.configured) return false;
    return !status.hasAccess || status.conflicts.length > 0 || !!status.lastError;
  });
}

/** Whether the bar has an S3 or Drive entry to draw. */
export function syncTargetsShown(state: SyncTargetStatusStore): boolean {
  return SYNC_TARGETS.some((target) => syncTargetView(target, state[target]) !== null);
}

// --- Reading the host -------------------------------------------------------

/** Bumped when a vault opens or closes, so a read begun before is dropped. */
let session = 0;
let active = false;
/** The newest read of each target: a slower, older one never lands over it. */
const reads: Record<SyncTarget, number> = { s3: 0, "google-drive": 0 };
const runs: Record<SyncTarget, number> = { s3: 0, "google-drive": 0 };

function put(target: SyncTarget, change: Partial<SyncTargetState>): void {
  useSyncTargetStatusStore.setState((state) => ({ [target]: { ...state[target], ...change } }));
}

function fromS3(status: S3SyncStatus): SyncTargetHostStatus {
  return { ...status, hasAccess: status.hasSecretKey };
}

function fromDrive(status: GoogleDriveSyncStatus): SyncTargetHostStatus {
  return { ...status, hasAccess: status.signedIn };
}

async function read(target: SyncTarget): Promise<SyncTargetHostStatus | null> {
  const bridge = getZenBridge();
  if (target === "s3") return bridge.s3SyncStatus ? fromS3(await bridge.s3SyncStatus()) : null;
  return bridge.googleDriveSyncStatus ? fromDrive(await bridge.googleDriveSyncStatus()) : null;
}

/** Read one sync's status again. */
export async function refreshSyncTargetStatus(target: SyncTarget): Promise<void> {
  if (!active) return;
  const opened = session;
  const ticket = ++reads[target];
  try {
    const status = await read(target);
    if (opened === session && ticket === reads[target]) put(target, { status });
  } catch {
    // The host said nothing: what was known stands until the next read.
  }
}

/** The sync's Settings page read the status itself: show the same here. */
export function publishS3SyncStatus(status: S3SyncStatus): void {
  if (!active) return;
  reads.s3 += 1;
  put("s3", { status: fromS3(status) });
}

export function publishGoogleDriveSyncStatus(status: GoogleDriveSyncStatus): void {
  if (!active) return;
  reads["google-drive"] += 1;
  put("google-drive", { status: fromDrive(status) });
}

function started(target: SyncTarget): void {
  runs[target] += 1;
  put(target, { running: true });
  void refreshSyncTargetStatus(target);
}

async function ended(target: SyncTarget): Promise<void> {
  const run = runs[target];
  // Read first, so the old time doesn't show for a moment after the run.
  await refreshSyncTargetStatus(target);
  if (run === runs[target]) put(target, { running: false });
}

/** Run one sync now, from the bar. The host joins a run already going. */
export async function runSyncTargetNow(target: SyncTarget): Promise<void> {
  const bridge = getZenBridge();
  const syncNow = target === "s3" ? bridge.s3SyncNow : bridge.googleDriveSyncNow;
  if (!syncNow || !active) return;
  const opened = session;
  try {
    const running = syncNow();
    started(target);
    await running;
  } catch {
    // The host keeps the reason, and the status read below shows it.
  }
  if (opened !== session) return;
  await ended(target);
  announceSyncTargetConflicts(target, useSyncTargetStatusStore.getState()[target].status?.conflicts ?? []);
}

/** What a press on one sync's entry does. */
export function pressSyncTarget(target: SyncTarget, view: SyncTargetView): void {
  if (view.action === "sync") void runSyncTargetNow(target);
  else openSyncTargetSettings(target);
}

let stopWatching: (() => void) | null = null;

/** Follow the open vault's syncs. Called again for each vault. */
export function startSyncTargetStatus(): void {
  stopSyncTargetStatus();
  active = true;
  const stops = [
    onS3AutoSyncStart(() => started("s3")),
    onS3AutoSyncRun(() => void ended("s3")),
    onGoogleDriveAutoSyncStart(() => started("google-drive")),
    onGoogleDriveAutoSyncRun(() => void ended("google-drive")),
  ];
  let timer: ReturnType<typeof setInterval> | null = null;
  const poll = (state: SyncTargetStatusStore): void => {
    const busy = SYNC_TARGETS.some((target) => state[target].running || state[target].status?.syncing);
    if (busy && timer === null) {
      timer = setInterval(() => {
        const current = useSyncTargetStatusStore.getState();
        for (const target of SYNC_TARGETS) {
          if (current[target].running || current[target].status?.syncing) void refreshSyncTargetStatus(target);
        }
      }, SYNC_TARGET_POLL_MS);
    } else if (!busy && timer !== null) {
      clearInterval(timer);
      timer = null;
    }
  };
  stops.push(useSyncTargetStatusStore.subscribe(poll));
  const readAll = (): void => {
    if (document.visibilityState === "hidden") return;
    for (const target of SYNC_TARGETS) void refreshSyncTargetStatus(target);
  };
  const idle = setInterval(readAll, SYNC_TARGET_IDLE_MS);
  window.addEventListener("focus", readAll);
  document.addEventListener("visibilitychange", readAll);
  stops.push(() => {
    clearInterval(idle);
    window.removeEventListener("focus", readAll);
    document.removeEventListener("visibilitychange", readAll);
  });
  stopWatching = () => {
    for (const stop of stops) stop();
    if (timer !== null) clearInterval(timer);
  };
  for (const target of SYNC_TARGETS) void refreshSyncTargetStatus(target);
}

export function stopSyncTargetStatus(): void {
  active = false;
  session += 1;
  stopWatching?.();
  stopWatching = null;
  useSyncTargetStatusStore.setState({ s3: IDLE, "google-drive": IDLE });
}
