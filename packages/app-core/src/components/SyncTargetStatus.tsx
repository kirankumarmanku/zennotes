import { useEffect, useState } from "react";
import type { SyncTarget } from "../lib/sync-target-conflict-notice";
import {
  pressSyncTarget,
  SYNC_TARGETS,
  syncTargetNeedsUser,
  syncTargetView,
  type SyncTargetPhase,
  type SyncTargetView,
  useSyncTargetStatusStore,
} from "../lib/sync-target-status";

const TONE: Record<SyncTargetPhase, string> = {
  ready: "text-success",
  syncing: "text-accent",
  conflict: "text-warning",
  access: "text-warning",
  "copy-error": "text-warning",
  error: "text-danger",
};

/** One entry for each of S3 and Google Drive sync that is on for this vault. */
function useSyncTargetViews(): Array<{ target: SyncTarget; view: SyncTargetView }> {
  const state = useSyncTargetStatusStore();
  const [now, setNow] = useState(() => Date.now());
  const shown = SYNC_TARGETS.some((target) => syncTargetView(target, state[target]) !== null);
  useEffect(() => {
    if (!shown) return undefined;
    const interval = window.setInterval(() => setNow(Date.now()), 30_000);
    return () => window.clearInterval(interval);
  }, [shown]);
  // A run that ended after the last tick is newer than `now`, which reads as
  // "just now" all the same.
  return SYNC_TARGETS.flatMap((target) => {
    const view = syncTargetView(target, state[target], now);
    return view ? [{ target, view }] : [];
  });
}

/**
 * S3 and Google Drive sync in the status bar, beside Cloud's status and
 * never mixed with it. The whole entry is the button: synced, a press syncs
 * now; otherwise it opens that sync's Settings page.
 *
 * `data-sync-target-status` is the hook the phone shells keep the bar for.
 */
export function SyncTargetStatuses({ separated }: { separated: boolean }): JSX.Element | null {
  const entries = useSyncTargetViews();
  if (!entries.length) return null;
  return (
    <div
      data-sync-targets
      className={`flex min-w-0 items-center gap-1 sm:gap-2 lg:shrink-0 ${
        separated ? "lg:border-r lg:border-paper-300/70 lg:pr-4" : ""
      }`}
    >
      {entries.map(({ target, view }) => (
        <button
          key={target}
          type="button"
          data-sync-target-status={target}
          data-sync-target-phase={view.phase}
          title={view.title}
          aria-label={view.title}
          onClick={() => pressSyncTarget(target, view)}
          className="flex items-center gap-1.5 rounded-md px-1.5 py-0.5 text-ink-500 transition-colors hover:bg-paper-200/60 hover:text-ink-800 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent/50"
        >
          <span className={`shrink-0 ${TONE[view.phase]}`}>
            <PhaseIcon phase={view.phase} />
          </span>
          {/* One line high: a detail with no room for it wraps under the line
              and out of sight, rather than showing as half a number. The
              label is the least an entry takes, so details go first. */}
          <span className="flex h-5 min-w-0 flex-wrap gap-x-1 overflow-hidden text-left leading-5">
            <span
              className={`max-w-full truncate font-medium ${
                view.phase === "ready" || view.phase === "syncing" ? "" : TONE[view.phase]
              }`}
            >
              {view.label}
            </span>
            {view.detail && <span className="whitespace-nowrap tabular-nums">{view.detail}</span>}
          </span>
        </button>
      ))}
    </div>
  );
}

/**
 * The same two in the minimal interface: an icon each, the words in the
 * hover. They stand aside while one needs the person, because the status bar
 * comes back to say so in full.
 */
export function CompactSyncTargetStatuses(): JSX.Element | null {
  const entries = useSyncTargetViews();
  const needsUser = useSyncTargetStatusStore(syncTargetNeedsUser);
  if (needsUser || !entries.length) return null;
  return (
    <>
      {entries.map(({ target, view }) => (
        <button
          key={target}
          type="button"
          data-sync-target-compact={target}
          data-sync-target-phase={view.phase}
          title={view.title}
          aria-label={view.title}
          onClick={() => pressSyncTarget(target, view)}
          className={`no-drag flex h-7 w-7 shrink-0 items-center justify-center rounded-md transition-colors hover:bg-paper-200/60 ${
            view.phase === "ready" ? "text-ink-500" : TONE[view.phase]
          }`}
        >
          {view.phase === "syncing" ? <PhaseIcon phase="syncing" /> : <TargetIcon target={target} />}
        </button>
      ))}
    </>
  );
}

function PhaseIcon({ phase }: { phase: SyncTargetPhase }): JSX.Element {
  if (phase === "syncing") {
    return (
      <svg aria-hidden="true" viewBox="0 0 20 20" fill="none" className="h-3.5 w-3.5 animate-spin">
        <path
          d="M16.5 10a6.5 6.5 0 1 1-1.9-4.6M16.5 3.8v4h-4"
          stroke="currentColor"
          strokeWidth="1.6"
          strokeLinecap="round"
          strokeLinejoin="round"
        />
      </svg>
    );
  }
  return (
    <svg aria-hidden="true" viewBox="0 0 20 20" fill="none" className="h-3.5 w-3.5">
      <circle cx="10" cy="10" r="7" stroke="currentColor" strokeWidth="1.6" />
      <path
        d={phase === "ready" ? "m6.8 10 2.1 2.1 4.4-4.5" : "M10 6.5v4.2M10 13.8v.1"}
        stroke="currentColor"
        strokeWidth="1.7"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  );
}

/** A bucket for S3, a folder for Google Drive. */
function TargetIcon({ target }: { target: SyncTarget }): JSX.Element {
  return (
    <svg aria-hidden="true" viewBox="0 0 20 20" fill="none" className="h-4 w-4">
      <path
        d={
          target === "s3"
            ? "M4 5.5 5.6 16c.1.6.6 1 1.2 1h6.4c.6 0 1.1-.4 1.2-1L16 5.5M4 5.5C4 4.4 6.7 3.5 10 3.5s6 .9 6 2-2.7 2-6 2-6-.9-6-2Z"
            : "M3 15V5.5A1.5 1.5 0 0 1 4.5 4h3.2l1.8 2h6A1.5 1.5 0 0 1 17 7.5V15a1.5 1.5 0 0 1-1.5 1.5h-11A1.5 1.5 0 0 1 3 15Z"
        }
        stroke="currentColor"
        strokeWidth="1.4"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  );
}
