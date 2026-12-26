import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  announceSyncTargetConflicts,
  freshSyncTargetConflicts,
  resetSyncTargetConflictNotices,
} from "./sync-target-conflict-notice";
import { startGoogleDriveAutoSync } from "./google-drive-auto-sync";
import { useToastStore } from "./toast";

const plan = { id: "plan", path: "Meetings/Plan.md", kind: "edit" as const };
const trip = { id: "trip", path: "Trip.md", kind: "edit" as const };
const toasts = () => useToastStore.getState().toasts;

beforeEach(() => {
  resetSyncTargetConflictNotices();
  useToastStore.setState({ toasts: [] });
});
afterEach(() => {
  useToastStore.setState({ toasts: [] });
  vi.useRealTimers();
});

describe("the S3 and Drive conflict notice", () => {
  it("announces each conflict once under its target's name, run after run", () => {
    announceSyncTargetConflicts("google-drive", [plan]);
    announceSyncTargetConflicts("google-drive", [plan]);
    announceSyncTargetConflicts("google-drive", [plan]);
    expect(toasts().map((toast) => toast.message)).toEqual([
      "“Plan” changed on this device and in Google Drive. Pick which version to keep.",
    ]);
    expect(toasts()[0].action?.label).toBe("Review");

    announceSyncTargetConflicts("google-drive", [plan, trip]);
    expect(toasts().at(-1)?.message).toBe(
      "“Trip” changed on this device and in Google Drive. Pick which version to keep.",
    );
    announceSyncTargetConflicts("s3", [plan, trip]);
    expect(toasts().at(-1)?.message).toBe(
      "2 notes changed on this device and in the S3 bucket. Pick which version to keep for each.",
    );
  });

  it("announces a conflict again only after it was settled and raised anew", () => {
    expect(freshSyncTargetConflicts("s3", [plan])).toEqual([plan]);
    expect(freshSyncTargetConflicts("s3", [plan])).toEqual([]);
    expect(freshSyncTargetConflicts("s3", [])).toEqual([]);
    expect(freshSyncTargetConflicts("s3", [plan])).toEqual([plan]);
  });

  it("hears a Drive run's waiting conflicts after each automatic run", async () => {
    vi.useFakeTimers();
    const seen: string[][] = [];
    const runtime = startGoogleDriveAutoSync(
      {
        googleDriveSyncStatus: async () => ({ available: true, configured: true, signedIn: true, conflicts: [plan] }) as never,
        googleDriveSyncNow: async () => ({ pulled: 0, pushed: 0, conflicts: 1 }),
        onVaultChange: () => () => {},
      },
      { online: () => true, active: () => true, onOnline: () => () => {}, onForeground: () => () => {} } as never,
      { intervalMs: 60_000, onConflicts: (conflicts) => seen.push(conflicts.map((conflict) => conflict.id)) },
    );
    try {
      await vi.advanceTimersByTimeAsync(1);
      await vi.advanceTimersByTimeAsync(60_000);
      await vi.advanceTimersByTimeAsync(60_000);
      expect(seen.length).toBeGreaterThanOrEqual(3);
      expect(seen.every((ids) => ids.join() === "plan")).toBe(true);
    } finally {
      runtime.stop();
    }
  });
});
