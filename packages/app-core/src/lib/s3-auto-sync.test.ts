import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { VaultChangeEvent } from "@shared/ipc";
import type { S3SyncRunResult, S3SyncStatus } from "@zennotes/bridge-contract/s3-sync";
import type { CloudAutoSyncEnvironment } from "./cloud-auto-sync";
import {
  onS3AutoSyncRun,
  onS3AutoSyncStart,
  S3_AUTO_SYNC_DEBOUNCE_MS,
  S3_AUTO_SYNC_INTERVAL_MS,
  startS3AutoSync,
} from "./s3-auto-sync";

function status(overrides: Partial<S3SyncStatus> = {}): S3SyncStatus {
  return {
    available: true,
    unavailableReason: null,
    configured: true,
    bucket: "notes-bucket",
    region: "us-east-1",
    endpoint: null,
    prefix: "zotly/",
    forcePathStyle: false,
    accessKeyId: "AKIAEXAMPLE",
    vaultName: "Notes",
    hasSecretKey: true,
    canStoreSecurely: true,
    lastSyncedAt: null,
    lastError: null,
    syncing: false,
    conflicts: [],
    ...overrides,
  };
}

const done: S3SyncRunResult = { pulled: 0, pushed: 0, conflicts: 0 };

function setup(initial: S3SyncStatus = status()) {
  let current = initial;
  let vaultListener: ((event: VaultChangeEvent) => void) | null = null;
  let onlineListener: (() => void) | null = null;
  let foregroundListener: (() => void) | null = null;
  let online = true;
  let active = true;
  const s3SyncNow = vi.fn(async (): Promise<S3SyncRunResult> => done);
  const bridge = {
    s3SyncStatus: async () => current,
    s3SyncNow,
    onVaultChange(listener: (event: VaultChangeEvent) => void) {
      vaultListener = listener;
      return () => {
        vaultListener = null;
      };
    },
  };
  const environment: CloudAutoSyncEnvironment = {
    online: () => online,
    active: () => active,
    onOnline(listener) {
      onlineListener = listener;
      return () => {
        onlineListener = null;
      };
    },
    onForeground(listener) {
      foregroundListener = listener;
      return () => {
        foregroundListener = null;
      };
    },
  };
  return {
    bridge,
    environment,
    s3SyncNow,
    setStatus(next: S3SyncStatus) {
      current = next;
    },
    setOnline(next: boolean) {
      online = next;
      if (next) onlineListener?.();
    },
    setActive(next: boolean) {
      active = next;
      if (next) foregroundListener?.();
    },
    edit(path = "inbox/plan.md") {
      vaultListener?.({ kind: "change", path, folder: "inbox" } as VaultChangeEvent);
    },
    hasListeners: () => vaultListener !== null || onlineListener !== null || foregroundListener !== null,
  };
}

const quiet = { onError: () => {} };

describe("automatic S3 sync", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it("syncs when the window opens on a vault that syncs with S3", async () => {
    const host = setup();
    const runtime = startS3AutoSync(host.bridge, host.environment, quiet);
    await vi.advanceTimersByTimeAsync(1);
    expect(host.s3SyncNow).toHaveBeenCalledTimes(1);
    runtime.stop();
  });

  it("does nothing for a vault that is not set up, or has no key here", async () => {
    const host = setup(status({ configured: false }));
    const runtime = startS3AutoSync(host.bridge, host.environment, quiet);
    await vi.advanceTimersByTimeAsync(1);
    host.setStatus(status({ hasSecretKey: false }));
    host.edit();
    await vi.advanceTimersByTimeAsync(S3_AUTO_SYNC_DEBOUNCE_MS + 1);
    host.setStatus(status({ available: false, unavailableReason: "Open a vault." }));
    await vi.advanceTimersByTimeAsync(S3_AUTO_SYNC_INTERVAL_MS);
    expect(host.s3SyncNow).not.toHaveBeenCalled();
    runtime.stop();
  });

  it("is a no-op on a host without S3 sync", () => {
    const host = setup();
    const runtime = startS3AutoSync({ onVaultChange: host.bridge.onVaultChange }, host.environment, quiet);
    expect(host.hasListeners()).toBe(false);
    runtime.stop();
  });

  it("syncs once a few seconds after a burst of edits", async () => {
    const host = setup();
    const runtime = startS3AutoSync(host.bridge, host.environment, quiet);
    await vi.advanceTimersByTimeAsync(1);
    host.s3SyncNow.mockClear();

    host.edit();
    await vi.advanceTimersByTimeAsync(1_000);
    host.edit();
    await vi.advanceTimersByTimeAsync(1_000);
    host.edit();
    await vi.advanceTimersByTimeAsync(S3_AUTO_SYNC_DEBOUNCE_MS - 1);
    expect(host.s3SyncNow).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(2);
    expect(host.s3SyncNow).toHaveBeenCalledTimes(1);
    runtime.stop();
  });

  it("ignores changes outside the notes (the app's own folders, rescans)", async () => {
    const host = setup();
    const runtime = startS3AutoSync(host.bridge, host.environment, quiet);
    await vi.advanceTimersByTimeAsync(1);
    host.s3SyncNow.mockClear();
    host.edit(".zennotes/state.json");
    await vi.advanceTimersByTimeAsync(S3_AUTO_SYNC_DEBOUNCE_MS + 1);
    expect(host.s3SyncNow).not.toHaveBeenCalled();
    runtime.stop();
  });

  it("looks for other devices' notes every minute while on screen", async () => {
    const host = setup();
    const runtime = startS3AutoSync(host.bridge, host.environment, quiet);
    await vi.advanceTimersByTimeAsync(1);
    expect(host.s3SyncNow).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(S3_AUTO_SYNC_INTERVAL_MS);
    expect(host.s3SyncNow).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(S3_AUTO_SYNC_INTERVAL_MS);
    expect(host.s3SyncNow).toHaveBeenCalledTimes(3);
    runtime.stop();
    await vi.advanceTimersByTimeAsync(S3_AUTO_SYNC_INTERVAL_MS * 3);
    expect(host.s3SyncNow).toHaveBeenCalledTimes(3);
  });

  it("waits while the app is off screen and syncs when it comes back", async () => {
    const host = setup();
    const runtime = startS3AutoSync(host.bridge, host.environment, quiet);
    await vi.advanceTimersByTimeAsync(1);
    host.s3SyncNow.mockClear();

    host.setActive(false);
    await vi.advanceTimersByTimeAsync(S3_AUTO_SYNC_INTERVAL_MS * 2);
    expect(host.s3SyncNow).not.toHaveBeenCalled();
    host.setActive(true);
    await vi.advanceTimersByTimeAsync(1);
    expect(host.s3SyncNow).toHaveBeenCalledTimes(1);
    runtime.stop();
  });

  it("syncs when the network comes back", async () => {
    const host = setup();
    host.setOnline(false);
    const runtime = startS3AutoSync(host.bridge, host.environment, quiet);
    await vi.advanceTimersByTimeAsync(1);
    expect(host.s3SyncNow).not.toHaveBeenCalled();
    host.setOnline(true);
    await vi.advanceTimersByTimeAsync(1);
    expect(host.s3SyncNow).toHaveBeenCalledTimes(1);
    runtime.stop();
  });

  it("never starts a run while one is going, and catches up once after", async () => {
    const host = setup();
    let finish!: () => void;
    host.s3SyncNow.mockImplementationOnce(
      () => new Promise<S3SyncRunResult>((resolve) => {
        finish = () => resolve(done);
      }),
    );
    const runtime = startS3AutoSync(host.bridge, host.environment, quiet);
    await vi.advanceTimersByTimeAsync(1);
    expect(host.s3SyncNow).toHaveBeenCalledTimes(1);

    host.edit();
    host.setActive(true);
    await vi.advanceTimersByTimeAsync(S3_AUTO_SYNC_INTERVAL_MS + 1);
    expect(host.s3SyncNow).toHaveBeenCalledTimes(1);

    finish();
    await vi.advanceTimersByTimeAsync(1);
    expect(host.s3SyncNow).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(S3_AUTO_SYNC_DEBOUNCE_MS + 1);
    expect(host.s3SyncNow).toHaveBeenCalledTimes(2);
    runtime.stop();
  });

  it("backs off after a failed run and tells Settings about each run", async () => {
    const host = setup();
    const errors: number[] = [];
    const heard: Array<S3SyncRunResult | null> = [];
    const stopListening = onS3AutoSyncRun((result) => heard.push(result));
    host.s3SyncNow.mockRejectedValueOnce(new Error("Another device is syncing this vault right now."));
    const runtime = startS3AutoSync(host.bridge, host.environment, {
      retryDelaysMs: [5_000],
      onError: (_error, retryInMs) => errors.push(retryInMs),
    });
    await vi.advanceTimersByTimeAsync(1);
    expect(errors).toEqual([5_000]);
    expect(heard).toEqual([null]);

    host.edit();
    await vi.advanceTimersByTimeAsync(S3_AUTO_SYNC_DEBOUNCE_MS + 1);
    expect(host.s3SyncNow).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(host.s3SyncNow).toHaveBeenCalledTimes(2);
    expect(heard).toEqual([null, done]);
    stopListening();
    runtime.stop();
  });

  it("tells Settings when a run starts, before it ends", async () => {
    const host = setup();
    let finish!: (result: S3SyncRunResult) => void;
    host.s3SyncNow.mockImplementation(
      () => new Promise<S3SyncRunResult>((resolve) => {
        finish = resolve;
      }),
    );
    const started: number[] = [];
    const ended: Array<S3SyncRunResult | null> = [];
    const stopStart = onS3AutoSyncStart(() => started.push(1));
    const stopRun = onS3AutoSyncRun((result) => ended.push(result));
    const runtime = startS3AutoSync(host.bridge, host.environment, quiet);
    await vi.advanceTimersByTimeAsync(1);
    expect(started).toHaveLength(1);
    expect(ended).toHaveLength(0);
    finish(done);
    await vi.advanceTimersByTimeAsync(1);
    expect(ended).toEqual([done]);
    stopStart();
    stopRun();
    runtime.stop();
  });
});
