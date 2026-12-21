import { useCallback, useEffect, useRef, useState } from 'react'
import type {
  GoogleDriveFolder,
  GoogleDriveSyncConflictChoice,
  GoogleDriveSyncStatus
} from '@zennotes/bridge-contract/google-drive-sync'
import { Button } from './ui/Button'
import { onGoogleDriveAutoSyncRun, onGoogleDriveAutoSyncStart } from '../lib/google-drive-auto-sync'
import { s3SyncProgressText, S3_SYNC_LONG_RUN_MS, S3_SYNC_PROGRESS_POLL_MS } from './S3SyncSettings'

/** Whether this host can sync a vault with Google Drive. */
export function googleDriveSyncSupported(): boolean {
  return typeof window.zen?.googleDriveSyncStatus === 'function'
}

interface Message {
  tone: 'ok' | 'error'
  text: string
}

function errorText(error: unknown): string {
  const raw = error instanceof Error ? error.message : String(error)
  return raw.replace(/^Error invoking remote method '[^']+': (Error: )?/, '')
}

function summary(result: { pulled: number; pushed: number; conflicts: number }): string {
  const conflicts = result.conflicts
    ? ` ${result.conflicts === 1 ? '1 note needs' : `${result.conflicts} notes need`} you to pick a version below.`
    : ''
  return `Synced with Google Drive. Sent ${result.pushed}, received ${result.pulled}.${conflicts}`
}

/** The page's one status line, like S3 sync's. */
export function googleDriveSyncStatusLine(input: {
  busy: string | null
  status: GoogleDriveSyncStatus | null
  message: string | null
  now?: number
}): string {
  const { busy, status, message } = input
  const progress = busy !== null || status?.syncing ? s3SyncProgressText(status?.progress) : null
  if (busy !== null) return progress ? `${busy} ${progress}` : busy
  if (status?.syncing) {
    const since = status.syncingSince ?? null
    const now = input.now ?? Date.now()
    const started = since !== null && now - since >= S3_SYNC_LONG_RUN_MS ? ` Started ${new Date(since).toLocaleString()}.` : ''
    return `Syncing… ${progress ?? 'Checking for changes.'}${started}`
  }
  if (message) return message
  if (!status?.configured) return status?.signedIn ? 'Signed in. Pick a folder to start syncing.' : 'Not connected.'
  const last = status.lastSyncedAt ? `Last synced ${new Date(status.lastSyncedAt).toLocaleString()}.` : null
  if (!status.signedIn) {
    const missing = `The Google sign-in is missing from this ${status.device ?? 'device'}, so this vault isn’t syncing with Drive. Sign in to Google again.`
    return last ? `${missing} ${last}` : missing
  }
  if (status.lastError) return last ? `${status.lastError} ${last}` : status.lastError
  return last ?? 'Connected. Not synced yet.'
}

/**
 * Settings → Google Drive sync. The open vault syncs with a folder the person
 * picks in their Google Drive, alone or beside S3 sync. Inside the folder
 * Zotly keeps one folder, "zotly", with the same change log a bucket holds.
 */
export function GoogleDriveSyncSettings({
  localVaultName
}: {
  /** Names the vault only when this device starts one in an empty folder. */
  localVaultName: string
  /** No longer used: the picked folder is the vault, whatever it is called. */
  suggestedVaultName?: string | null
}): JSX.Element {
  const [status, setStatus] = useState<GoogleDriveSyncStatus | null>(null)
  const [busy, setBusy] = useState<string | null>(null)
  const [message, setMessage] = useState<Message | null>(null)
  const [trail, setTrail] = useState<GoogleDriveFolder[]>([{ id: 'root', name: 'My Drive' }])
  const [folders, setFolders] = useState<GoogleDriveFolder[] | null>(null)
  const listing = useRef(0)
  /** Bumped by Disconnect, so a run it stopped doesn't report over it. */
  const generation = useRef(0)

  const refresh = useCallback(async () => {
    const get = window.zen?.googleDriveSyncStatus
    if (!get) return
    setStatus(await get())
  }, [])

  useEffect(() => {
    void refresh()
  }, [refresh])

  useEffect(() => {
    const update = (): void => {
      void refresh().catch(() => undefined)
    }
    const stopStart = onGoogleDriveAutoSyncStart(() => {
      update()
      window.setTimeout(update, S3_SYNC_PROGRESS_POLL_MS)
    })
    const stopRun = onGoogleDriveAutoSyncRun(update)
    return () => {
      stopStart()
      stopRun()
    }
  }, [refresh])

  // While a run goes or a phone waits for Google to send the person back.
  const waiting = busy !== null || status?.syncing === true || status?.signInPending === true
  useEffect(() => {
    if (!waiting) return
    const timer = window.setInterval(() => {
      void refresh().catch(() => undefined)
    }, status?.signInPending ? 2_000 : S3_SYNC_PROGRESS_POLL_MS)
    return () => window.clearInterval(timer)
  }, [waiting, status?.signInPending, refresh])

  const current = trail[trail.length - 1]
  const choosing = !!status?.signedIn && !status.configured

  useEffect(() => {
    if (!choosing) return
    const call = window.zen?.googleDriveListFolders
    if (!call) return
    const ticket = ++listing.current
    setFolders(null)
    call(current.id)
      .then((found) => {
        if (listing.current === ticket) setFolders(found)
      })
      .catch((error: unknown) => {
        if (listing.current !== ticket) return
        setFolders([])
        setMessage({ tone: 'error', text: errorText(error) })
      })
  }, [choosing, current.id])

  const run = async (label: string, task: () => Promise<Message | null>): Promise<void> => {
    if (busy) return
    const ticket = generation.current
    setBusy(label)
    try {
      const next = await task()
      if (next && generation.current === ticket) setMessage(next)
    } catch (error) {
      if (generation.current === ticket) setMessage({ tone: 'error', text: errorText(error) })
    } finally {
      if (generation.current === ticket) {
        await refresh().catch(() => undefined)
        setBusy(null)
      }
    }
  }

  const signIn = (): void => {
    const call = window.zen?.googleDriveSignIn
    if (!call) return
    setMessage(null)
    void run('Waiting for Google in your browser…', async () => {
      await call()
      return null
    })
  }

  const connect = (): void => {
    const call = window.zen?.googleDriveConnect
    if (!call) return
    void run(`Setting up ${current.name} and syncing…`, async () => ({
      tone: 'ok',
      text: summary(await call({ folderId: current.id, vaultName: localVaultName }))
    }))
  }

  const syncNow = (): void => {
    const call = window.zen?.googleDriveSyncNow
    if (call) void run('Syncing…', async () => ({ tone: 'ok', text: summary(await call()) }))
  }

  // Works while a sync runs: it stops that sync first, then signs out.
  const disconnect = (): void => {
    const call = window.zen?.googleDriveDisconnect
    if (!call || busy === 'Disconnecting…') return
    const ticket = ++generation.current
    setBusy('Disconnecting…')
    void (async () => {
      try {
        await call()
        setTrail([{ id: 'root', name: 'My Drive' }])
        setMessage({
          tone: 'ok',
          text: 'Disconnected and signed out of Google here. Your notes here and the copy in Drive both stay as they are.'
        })
      } catch (error) {
        setMessage({ tone: 'error', text: errorText(error) })
      } finally {
        await refresh().catch(() => undefined)
        if (generation.current === ticket) setBusy(null)
      }
    })()
  }

  const resolve = (conflictId: string, choice: GoogleDriveSyncConflictChoice): void => {
    const call = window.zen?.googleDriveResolveConflict
    if (!call) return
    void run('Saving your choice…', async () => {
      await call(conflictId, choice)
      return { tone: 'ok', text: 'Done. The next sync sends your choice to Google Drive.' }
    })
  }

  if (status && !status.available) {
    return (
      <div className="px-5 py-4 text-sm text-ink-600" data-settings-search-id="google-drive-sync">
        {status.unavailableReason}
      </div>
    )
  }

  const device = status?.device ?? 'computer'

  return (
    <div data-settings-search-id="google-drive-sync" aria-busy={busy !== null} className="space-y-4 px-5 py-4">
      <div className="text-xs leading-5 text-ink-500">
        Sync this vault with a folder in your Google Drive. It works on its own or beside S3 sync: with both on,
        each sync carries the other’s changes along. Inside the folder you pick, Zotly keeps one folder named
        “zotly” with its sync data. The Google sign-in stays in this {device}’s secure storage.
      </div>

      {!status?.signedIn && (
        <div className="flex flex-wrap items-center gap-2">
          <Button variant="primary" disabled={busy !== null && !status?.signInPending} onClick={signIn}>
            {status?.signInPending ? 'Start sign-in again' : 'Sign in with Google'}
          </Button>
          {status?.signInPending && (
            <span className="text-xs text-ink-500">Finish signing in to Google in the browser, then come back here.</span>
          )}
        </div>
      )}

      {status?.signedIn && (
        <div className="text-xs leading-5 text-ink-600">
          Signed in as {status.account}.
          {status.configured && status.folderName ? ` Syncing with the folder ${status.folderName}.` : ''}
        </div>
      )}

      {choosing && (
        <div className="space-y-3">
          <div className="flex flex-wrap items-center gap-1 text-xs text-ink-600" aria-label="Folder path">
            {trail.map((folder, index) => (
              <span key={folder.id} className="flex items-center gap-1">
                {index > 0 && <span className="text-ink-400">›</span>}
                <button type="button" className="rounded px-1 hover:bg-paper-200 disabled:font-medium"
                  disabled={index === trail.length - 1}
                  onClick={() => setTrail(trail.slice(0, index + 1))}>
                  {folder.name}
                </button>
              </span>
            ))}
          </div>
          <div className="max-h-56 overflow-y-auto rounded-xl border border-paper-300/70">
            {folders === null && <div className="px-3 py-2 text-xs text-ink-500">Loading folders…</div>}
            {folders !== null && folders.length === 0 && (
              <div className="px-3 py-2 text-xs text-ink-500">No folders in {current.name}.</div>
            )}
            {folders?.map((folder) => (
              <button key={folder.id} type="button"
                className="block w-full truncate px-3 py-2 text-left text-sm text-ink-800 hover:bg-paper-200"
                onClick={() => setTrail([...trail, folder])}>
                {folder.name}
              </button>
            ))}
          </div>
          <div className="text-xs leading-5 text-ink-500">
            The folder you pick is the vault: every device that picks it gets the same notes, whatever each calls
            its vault. If another device already syncs with it, this {device} joins in and keeps its own edits.
          </div>
        </div>
      )}

      <div className="flex flex-wrap items-center gap-2">
        {choosing && (
          <Button variant="primary" disabled={busy !== null} onClick={connect}>
            Sync with {current.name}
          </Button>
        )}
        {status?.configured && (
          <Button disabled={busy !== null} onClick={syncNow}>
            Sync now
          </Button>
        )}
        {status?.configured && !status.signedIn && (
          <Button variant="primary" disabled={busy !== null} onClick={signIn}>
            Sign in with Google
          </Button>
        )}
        {(status?.signedIn || status?.configured) && (
          <Button variant="ghost" disabled={busy === 'Disconnecting…'} onClick={disconnect}>
            {status?.syncing || (busy !== null && busy !== 'Disconnecting…') ? 'Stop and disconnect' : 'Disconnect'}
          </Button>
        )}
      </div>

      {status?.configured && (
        <div className="text-xs leading-5 text-ink-500">
          This vault syncs with Drive on its own, on the same schedule as S3 sync. Sync now runs one right away.
        </div>
      )}

      <div role="status" aria-live="polite"
        className={`text-xs leading-5 ${message?.tone === 'error' ? 'text-[color:rgb(var(--z-red))]' : 'text-ink-700'}`}>
        {googleDriveSyncStatusLine({ busy, status, message: message?.text ?? null })}
      </div>

      {status && status.conflicts.length > 0 && (
        <div className="space-y-2">
          <div className="text-sm font-medium text-ink-900">Notes changed in two places</div>
          <div className="text-xs leading-5 text-ink-500">
            Your version here is untouched until you pick. Keep both saves this {device}’s version beside Drive’s
            as “(this {device})”.
          </div>
          {status.conflicts.map((conflict) => (
            <div key={conflict.id} className="flex flex-wrap items-center gap-2 rounded-xl border border-paper-300/70 px-3 py-2">
              <span className="min-w-0 flex-1 truncate text-sm text-ink-800" title={conflict.path}>{conflict.path}</span>
              <Button size="sm" onClick={() => resolve(conflict.id, 'local')}>Keep this {device}’s</Button>
              <Button size="sm" onClick={() => resolve(conflict.id, 'remote')}>Use Drive’s</Button>
              <Button size="sm" variant="ghost" onClick={() => resolve(conflict.id, 'both')}>Keep both</Button>
            </div>
          ))}
        </div>
      )}
    </div>
  )
}
