// @vitest-environment jsdom

import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { GoogleDriveSyncStatus } from "@zennotes/bridge-contract/google-drive-sync";
import type { S3SyncStatus } from "@zennotes/bridge-contract/s3-sync";
import { consumeSettingsTarget } from "../lib/settings-navigation";
import {
  publishGoogleDriveSyncStatus,
  publishS3SyncStatus,
  refreshSyncTargetStatus,
  startSyncTargetStatus,
  stopSyncTargetStatus,
  syncTargetNeedsUser,
  syncTargetView,
  syncTargetsShown,
  type SyncTargetHostStatus,
  useSyncTargetStatusStore,
} from "../lib/sync-target-status";
import { useCloudSyncStatusStore } from "../lib/cloud-auto-sync";
import { startS3AutoSync } from "../lib/s3-auto-sync";
import { CompactSyncStatus, StatusBar } from "./StatusBar";

const bridge = vi.hoisted(() => ({
  s3SyncStatus: vi.fn(),
  s3SyncNow: vi.fn(),
  googleDriveSyncStatus: vi.fn(),
  googleDriveSyncNow: vi.fn(),
}));

vi.mock("@zennotes/bridge-contract/bridge", () => ({ getZenBridge: () => bridge }));

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const NOW = Date.now();
const CONFLICT = { id: "c1", path: "Plan.md", kind: "edit" as const };

const s3 = (over: Partial<S3SyncStatus> = {}): S3SyncStatus =>
  ({
    available: true,
    configured: true,
    hasSecretKey: true,
    lastSyncedAt: NOW - 5 * 60_000,
    lastError: null,
    syncing: false,
    progress: null,
    conflicts: [],
    ...over,
  }) as S3SyncStatus;

const drive = (over: Partial<GoogleDriveSyncStatus> = {}): GoogleDriveSyncStatus =>
  ({
    available: true,
    configured: true,
    signedIn: true,
    lastSyncedAt: NOW,
    lastError: null,
    syncing: false,
    progress: null,
    conflicts: [],
    ...over,
  }) as GoogleDriveSyncStatus;

let root: Root;
let host: HTMLElement;

const settle = (): Promise<void> => act(async () => { await vi.advanceTimersByTimeAsync(0); });
const entry = (target: string): HTMLButtonElement | null =>
  host.querySelector(`[data-sync-target-status="${target}"]`);
const text = (target: string): string | undefined => entry(target)?.textContent ?? undefined;

async function open(): Promise<void> {
  startSyncTargetStatus();
  act(() => root.render(createElement(StatusBar, { note: null })));
  await settle();
}

beforeEach(() => {
  vi.useFakeTimers({ now: NOW });
  useCloudSyncStatusStore.setState({ phase: "hidden", lastSummary: null, error: null });
  bridge.s3SyncStatus.mockReset().mockResolvedValue(s3());
  bridge.googleDriveSyncStatus.mockReset().mockResolvedValue(drive());
  bridge.s3SyncNow.mockReset().mockResolvedValue({ pulled: 0, pushed: 0, conflicts: 0 });
  bridge.googleDriveSyncNow.mockReset().mockResolvedValue({ pulled: 0, pushed: 0, conflicts: 0 });
  consumeSettingsTarget();
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
  stopSyncTargetStatus();
  vi.useRealTimers();
});

describe("S3 and Google Drive in the status bar", () => {
  it("shows each sync that is on, in its own words", async () => {
    await open();
    expect(text("s3")).toBe("S3 synced5m ago");
    expect(text("google-drive")).toBe("Drive syncedjust now");
    expect(entry("s3")?.title).not.toMatch(/drive/i);
    expect(entry("google-drive")?.title).not.toMatch(/S3|bucket/i);
  });

  it("shows only the one that is on, and nothing with both off", async () => {
    bridge.s3SyncStatus.mockResolvedValue(s3({ configured: false }));
    await open();
    expect(entry("s3")).toBeNull();
    expect(entry("google-drive")).not.toBeNull();
    // Disconnecting in Settings takes the entry away at once.
    act(() => publishGoogleDriveSyncStatus(drive({ configured: false, signedIn: false })));
    expect(host.querySelector("[data-sync-targets]")).toBeNull();
    expect(syncTargetsShown(useSyncTargetStatusStore.getState())).toBe(false);
    act(() => publishS3SyncStatus(s3()));
    expect(entry("s3")).not.toBeNull();
  });

  it("says nothing on a host without either sync", async () => {
    bridge.s3SyncStatus.mockResolvedValue(s3({ available: false }));
    bridge.googleDriveSyncStatus.mockRejectedValue(new Error("no"));
    await open();
    expect(host.querySelector("[data-sync-targets]")).toBeNull();
  });

  it("syncs one of them on a press, counts files while it runs, then shows the new time", async () => {
    await open();
    let finish = (_: unknown): void => undefined;
    bridge.s3SyncNow.mockReturnValue(new Promise((resolve) => (finish = resolve)));
    act(() => entry("s3")!.click());
    // Before the host has marked the run as going.
    expect(text("s3")).toBe("S3 syncing…");
    expect(bridge.googleDriveSyncNow).not.toHaveBeenCalled();
    expect(text("google-drive")).toBe("Drive syncedjust now");

    bridge.s3SyncStatus.mockResolvedValue(s3({ syncing: true, progress: { stage: "sending", done: 120, total: 1840 } }));
    await act(async () => { await vi.advanceTimersByTimeAsync(1_000); });
    expect(text("s3")).toBe("S3 syncing…120 of 1,840");

    bridge.s3SyncStatus.mockResolvedValue(s3({ lastSyncedAt: NOW + 1_000 }));
    await act(async () => { finish({ pulled: 0, pushed: 1, conflicts: 0 }); await vi.advanceTimersByTimeAsync(0); });
    expect(text("s3")).toBe("S3 syncedjust now");
    // Idle again: no more reads until the minute's.
    const reads = bridge.s3SyncStatus.mock.calls.length;
    await act(async () => { await vi.advanceTimersByTimeAsync(10_000); });
    expect(bridge.s3SyncStatus.mock.calls.length).toBe(reads);
  });

  it("takes Cloud's room in a narrow window until Cloud needs the person", async () => {
    useCloudSyncStatusStore.setState({ phase: "disconnected" });
    await open();
    const room = (): string | undefined =>
      host.querySelector("[data-cloud-sync-status]")?.parentElement?.parentElement?.className;
    expect(room()).toBe("hidden min-[900px]:contents");
    act(() => useCloudSyncStatusStore.setState({ phase: "connecting" }));
    expect(room()).toBe("contents");
    act(() => useCloudSyncStatusStore.setState({ phase: "error" }));
    expect(room()).toBe("contents");
    act(() => {
      publishS3SyncStatus(s3({ configured: false }));
      publishGoogleDriveSyncStatus(drive({ configured: false }));
      useCloudSyncStatusStore.setState({ phase: "disconnected" });
    });
    expect(room()).toBe("contents");
  });

  it("notices a sign-in that went away, though that sync runs no more", async () => {
    await open();
    bridge.googleDriveSyncStatus.mockResolvedValue(drive({ signedIn: false }));
    await act(async () => { await vi.advanceTimersByTimeAsync(60_000); });
    expect(text("google-drive")).toBe("Drive signed out");
    bridge.googleDriveSyncStatus.mockResolvedValue(drive());
    act(() => { window.dispatchEvent(new Event("focus")); });
    await settle();
    expect(text("google-drive")).toMatch(/^Drive synced/);
  });

  it("follows the automatic runs, a failed one included", async () => {
    await open();
    bridge.s3SyncNow.mockRejectedValue(new Error("boom"));
    bridge.s3SyncStatus.mockResolvedValue(s3({ lastError: "The bucket refused the key." }));
    const runtime = startS3AutoSync(
      { ...bridge, onVaultChange: () => () => undefined } as never,
      { online: () => true, active: () => true, onOnline: () => () => undefined, onForeground: () => () => undefined } as never,
      { onError: () => undefined },
    );
    await act(async () => { await vi.advanceTimersByTimeAsync(10); });
    runtime.stop();
    expect(text("s3")).toBe("S3 sync failed");
    expect(entry("s3")?.title).toContain("The bucket refused the key.");
    act(() => entry("s3")!.click());
    expect(consumeSettingsTarget()).toBe("s3");
  });

  it("a waiting conflict outranks a run and opens that sync's own page", async () => {
    bridge.googleDriveSyncStatus.mockResolvedValue(drive({ conflicts: [CONFLICT], syncing: true }));
    await open();
    expect(text("google-drive")).toBe("Drive: 1 to review");
    act(() => entry("google-drive")!.click());
    expect(consumeSettingsTarget()).toBe("google-drive");
    expect(bridge.googleDriveSyncNow).not.toHaveBeenCalled();
  });

  it("a slow old read never lands over a newer one, nor in the next vault", async () => {
    await open();
    let late = (_: unknown): void => undefined;
    bridge.s3SyncStatus.mockReturnValueOnce(new Promise((resolve) => (late = resolve)));
    void refreshSyncTargetStatus("s3");
    act(() => publishS3SyncStatus(s3({ configured: false })));
    await act(async () => { late(s3()); await vi.advanceTimersByTimeAsync(0); });
    expect(entry("s3")).toBeNull();

    bridge.s3SyncStatus.mockReturnValueOnce(new Promise((resolve) => (late = resolve)));
    void refreshSyncTargetStatus("s3");
    act(() => stopSyncTargetStatus());
    await act(async () => { late(s3()); await vi.advanceTimersByTimeAsync(0); });
    expect(host.querySelector("[data-sync-targets]")).toBeNull();
  });

  it("the minimal interface has an icon each, and leaves trouble to the bar", async () => {
    startSyncTargetStatus();
    act(() => root.render(createElement(CompactSyncStatus, {})));
    await settle();
    const icons = [...host.querySelectorAll("[data-sync-target-compact]")];
    expect(icons.map((icon) => icon.getAttribute("aria-label"))).toEqual([
      "S3 sync: synced 5m ago. Click to sync now.",
      "Google Drive sync: synced just now. Click to sync now.",
    ]);
    act(() => publishS3SyncStatus(s3({ lastError: "No." })));
    expect(host.querySelector("[data-sync-target-compact]")).toBeNull();
  });
});

describe("syncTargetView", () => {
  const status = (over: Partial<SyncTargetHostStatus> = {}): SyncTargetHostStatus => ({
    available: true, configured: true, hasAccess: true, lastSyncedAt: NOW, lastError: null,
    syncing: false, progress: null, conflicts: [], copy: null, ...over,
  });
  const label = (target: "s3" | "google-drive", over: Partial<SyncTargetHostStatus>): string | undefined =>
    syncTargetView(target, { status: status(over), running: false }, NOW)?.label;

  it("has a word for every state", () => {
    expect(label("s3", { hasAccess: false })).toBe("S3 key missing");
    expect(label("google-drive", { hasAccess: false })).toBe("Drive signed out");
    expect(label("s3", { lastSyncedAt: null })).toBe("S3 not synced yet");
    expect(label("google-drive", { copy: { state: "error" } as never })).toBe("Drive copy failed");
    expect(label("google-drive", { copy: { state: "copying" } as never })).toBe("Drive synced");
  });

  it("needs the person for a failure through its next try, not for a copy that retries itself", () => {
    const needs = (over: Partial<SyncTargetHostStatus>, running = false): boolean =>
      syncTargetNeedsUser({ s3: { status: status(over), running }, "google-drive": { status: null, running: false } });
    expect(needs({})).toBe(false);
    expect(needs({ lastError: "x" }, true)).toBe(true);
    expect(needs({ hasAccess: false })).toBe(true);
    expect(needs({ conflicts: [CONFLICT] })).toBe(true);
    expect(needs({ copy: { state: "error" } as never })).toBe(false);
    expect(needs({ configured: false, lastError: "x" })).toBe(false);
  });
});
