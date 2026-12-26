import type { ZenBridge } from "@zennotes/bridge-contract/bridge";
import { getZenBridge } from "@zennotes/bridge-contract/bridge";
import type { S3SyncConflictSummary, S3SyncRunResult } from "@zennotes/bridge-contract/s3-sync";
import { announceSyncTargetConflicts } from "./sync-target-conflict-notice";
import {
  CloudAutoSyncController,
  type CloudAutoSyncControllerOptions,
  type CloudAutoSyncReason,
} from "@zennotes/shared-domain/cloud-auto-sync";
import {
  defaultCloudAutoSyncEnvironment,
  isCloudSyncableVaultChange,
  type CloudAutoSyncEnvironment,
  type CloudAutoSyncRuntime,
} from "./cloud-auto-sync";

/**
 * Automatic S3 sync for the open vault, on the desktop and the phones alike.
 *
 * S3 sync used to run only from Settings (Connect and sync, Sync now), so a
 * note written on one device stayed there until someone pressed the button.
 * This runs the same sync on its own, with Cloud's controller:
 *
 * - when the window opens on a vault that syncs with S3, and each time the
 *   app comes back to the screen or the network returns;
 * - a few seconds after a note changes (a burst of saves makes one run);
 * - every minute while the window is on screen, to pick up other devices'
 *   notes.
 *
 * One run at a time: the controller never starts a run while one is going,
 * and the host joins a run already in progress (another window's, or Sync
 * now's), so the bucket sees one sync per device. Conflicts are the engine's
 * as before: a note changed in two places waits in Settings for a choice.
 * Failures back off 5, 15, 60 and 300 seconds; the error stays on the
 * settings page as with Sync now. Sync now still runs one right away.
 */

export type S3AutoSyncBridge = Partial<
  Pick<ZenBridge, "s3SyncStatus" | "s3SyncNow">
> &
  Pick<ZenBridge, "onVaultChange">;

type Timings = Pick<
  CloudAutoSyncControllerOptions,
  "debounceMs" | "intervalMs" | "retryDelaysMs" | "onError"
> & {
  /** What a run left waiting; by default the S3 conflict notice. */
  onConflicts?: (conflicts: S3SyncConflictSummary[]) => void;
};

/** A save is followed by more while someone types; wait for a pause. */
export const S3_AUTO_SYNC_DEBOUNCE_MS = 3_000;
/** How often other devices' notes are looked for while the app is open. */
export const S3_AUTO_SYNC_INTERVAL_MS = 60_000;

type RunListener = (result: S3SyncRunResult | null, error: unknown) => void;
const runListeners = new Set<RunListener>();

/** Hear about automatic runs, e.g. so Settings shows the new time. */
export function onS3AutoSyncRun(listener: RunListener): () => void {
  runListeners.add(listener);
  return () => {
    runListeners.delete(listener);
  };
}

const startListeners = new Set<() => void>();

/** Hear when an automatic run starts, e.g. so Settings says it is syncing
 *  before the run has moved a file. */
export function onS3AutoSyncStart(listener: () => void): () => void {
  startListeners.add(listener);
  return () => {
    startListeners.delete(listener);
  };
}

function announceStart(): void {
  for (const listener of [...startListeners]) {
    try {
      listener();
    } catch {
      // A listener's failure is its own.
    }
  }
}

function announce(result: S3SyncRunResult | null, error: unknown): void {
  for (const listener of [...runListeners]) {
    try {
      listener(result, error);
    } catch {
      // A listener's failure is its own.
    }
  }
}

export function startS3AutoSync(
  bridge: S3AutoSyncBridge,
  environment: CloudAutoSyncEnvironment = defaultCloudAutoSyncEnvironment(),
  timings: Timings = {},
): CloudAutoSyncRuntime {
  const status = bridge.s3SyncStatus;
  const syncNow = bridge.s3SyncNow;
  if (!status || !syncNow) return { request: () => {}, stop: () => {} };

  const reportError = timings.onError ?? logAutomaticS3SyncError;
  const announceConflicts = timings.onConflicts ?? ((conflicts) => announceSyncTargetConflicts("s3", conflicts));
  // Once per conflict, under S3's name (never Cloud's notice).
  const noticeConflicts = async (count: number): Promise<void> => {
    try {
      announceConflicts(count > 0 ? (await status()).conflicts : []);
    } catch {
      // The notice must never fail a run.
    }
  };
  const controller = new CloudAutoSyncController({
    ready: async () => {
      const current = await status();
      // Not set up here, or set up but missing its key: nothing to run until
      // the person finishes it in Settings.
      return current.available && current.configured && current.hasSecretKey;
    },
    sync: async () => {
      try {
        const running = syncNow();
        // The host marks the run as going as soon as it is asked.
        announceStart();
        const result = await running;
        announce(result, null);
        await noticeConflicts(result.conflicts);
      } catch (error) {
        announce(null, error);
        throw error;
      }
    },
    online: environment.online,
    active: environment.active,
    debounceMs: timings.debounceMs ?? S3_AUTO_SYNC_DEBOUNCE_MS,
    intervalMs: timings.intervalMs ?? S3_AUTO_SYNC_INTERVAL_MS,
    retryDelaysMs: timings.retryDelaysMs,
    onError: reportError,
  });

  const unsubscribeVault = bridge.onVaultChange((event) => {
    if (isCloudSyncableVaultChange(event)) controller.request("local-change");
  });
  const unsubscribeOnline = environment.onOnline(() =>
    controller.request("online"),
  );
  const unsubscribeForeground = environment.onForeground(() =>
    controller.request("foreground"),
  );

  controller.start();

  return {
    request: (reason) => controller.request(reason),
    stop() {
      controller.stop();
      unsubscribeVault();
      unsubscribeOnline();
      unsubscribeForeground();
    },
  };
}

let installed: CloudAutoSyncRuntime | null = null;

/** This window's automatic S3 sync, beside Cloud's (only one of the two has
 *  a vault to sync: a vault that syncs with S3 cannot link to Cloud). */
export function ensureS3AutoSyncStarted(): void {
  installed ??= startS3AutoSync(getZenBridge());
}

export function stopS3AutoSync(): void {
  installed?.stop();
  installed = null;
}

export function requestS3AutoSync(reason: CloudAutoSyncReason): void {
  installed?.request(reason);
}

function logAutomaticS3SyncError(error: unknown, retryInMs: number): void {
  const message = error instanceof Error ? error.message : String(error);
  console.warn(
    `[s3-sync] Automatic sync failed; retrying in ${retryInMs}ms: ${message}`,
  );
}
