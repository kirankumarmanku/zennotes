import type { ZenBridge } from "@zennotes/bridge-contract/bridge";
import { getZenBridge } from "@zennotes/bridge-contract/bridge";
import type { GoogleDriveSyncRunResult } from "@zennotes/bridge-contract/google-drive-sync";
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
import { S3_AUTO_SYNC_DEBOUNCE_MS, S3_AUTO_SYNC_INTERVAL_MS } from "./s3-auto-sync";

/**
 * Automatic Google Drive sync for the open vault, on the same schedule as
 * S3's (lib/s3-auto-sync.ts): on open, when the app comes back or the
 * network returns, a few seconds after a note changes, and every minute.
 *
 * A vault can sync with a bucket and a Drive folder at once. The two
 * controllers run side by side and the host runs their syncs one after the
 * other on the vault (SyncTargetLock), so a note that arrives from the
 * bucket is a vault change here and goes on to Drive on the next run, and
 * the other way round.
 */

export type GoogleDriveAutoSyncBridge = Partial<
  Pick<ZenBridge, "googleDriveSyncStatus" | "googleDriveSyncNow">
> &
  Pick<ZenBridge, "onVaultChange">;

type Timings = Pick<
  CloudAutoSyncControllerOptions,
  "debounceMs" | "intervalMs" | "retryDelaysMs" | "onError"
>;

type RunListener = (result: GoogleDriveSyncRunResult | null, error: unknown) => void;
const runListeners = new Set<RunListener>();
const startListeners = new Set<() => void>();

export function onGoogleDriveAutoSyncRun(listener: RunListener): () => void {
  runListeners.add(listener);
  return () => {
    runListeners.delete(listener);
  };
}

export function onGoogleDriveAutoSyncStart(listener: () => void): () => void {
  startListeners.add(listener);
  return () => {
    startListeners.delete(listener);
  };
}

function each<T extends unknown[]>(listeners: Iterable<(...args: T) => void>, ...args: T): void {
  for (const listener of [...listeners]) {
    try {
      listener(...args);
    } catch {
      // A listener's failure is its own.
    }
  }
}

export function startGoogleDriveAutoSync(
  bridge: GoogleDriveAutoSyncBridge,
  environment: CloudAutoSyncEnvironment = defaultCloudAutoSyncEnvironment(),
  timings: Timings = {},
): CloudAutoSyncRuntime {
  const status = bridge.googleDriveSyncStatus;
  const syncNow = bridge.googleDriveSyncNow;
  if (!status || !syncNow) return { request: () => {}, stop: () => {} };

  const controller = new CloudAutoSyncController({
    ready: async () => {
      const current = await status();
      return current.available && current.configured && current.signedIn;
    },
    sync: async () => {
      try {
        const running = syncNow();
        each(startListeners);
        each(runListeners, await running, null);
      } catch (error) {
        each(runListeners, null, error);
        throw error;
      }
    },
    online: environment.online,
    active: environment.active,
    debounceMs: timings.debounceMs ?? S3_AUTO_SYNC_DEBOUNCE_MS,
    intervalMs: timings.intervalMs ?? S3_AUTO_SYNC_INTERVAL_MS,
    retryDelaysMs: timings.retryDelaysMs,
    onError: timings.onError ?? logAutomaticDriveSyncError,
  });

  const unsubscribeVault = bridge.onVaultChange((event) => {
    if (isCloudSyncableVaultChange(event)) controller.request("local-change");
  });
  const unsubscribeOnline = environment.onOnline(() => controller.request("online"));
  const unsubscribeForeground = environment.onForeground(() => controller.request("foreground"));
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

export function ensureGoogleDriveAutoSyncStarted(): void {
  installed ??= startGoogleDriveAutoSync(getZenBridge());
}

export function stopGoogleDriveAutoSync(): void {
  installed?.stop();
  installed = null;
}

export function requestGoogleDriveAutoSync(reason: CloudAutoSyncReason): void {
  installed?.request(reason);
}

function logAutomaticDriveSyncError(error: unknown, retryInMs: number): void {
  const message = error instanceof Error ? error.message : String(error);
  console.warn(`[google-drive-sync] Automatic sync failed; retrying in ${retryInMs}ms: ${message}`);
}
