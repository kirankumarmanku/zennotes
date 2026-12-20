import { useCallback, useEffect, useState } from 'react'
import type {
  S3SyncConflictChoice,
  S3SyncProgress,
  S3SyncSettingsInput,
  S3SyncStatus
} from '@zennotes/bridge-contract/s3-sync'
import { Button } from './ui/Button'
import { onS3AutoSyncRun, onS3AutoSyncStart } from '../lib/s3-auto-sync'

/** Whether this host can sync a vault with S3 (the desktop app). */
export function s3SyncSupported(): boolean {
  return typeof window.zen?.s3SyncStatus === 'function'
}

type Tone = 'ok' | 'error'
interface Message {
  tone: Tone
  text: string
}

const FIELD =
  'w-full min-w-0 rounded-xl border border-paper-300/70 bg-paper-100/80 px-3 py-2 text-sm text-ink-900 outline-none placeholder:text-ink-400 focus:border-accent/45'

function blankDraft(status: S3SyncStatus | null, vaultName: string): S3SyncSettingsInput {
  return {
    bucket: status?.bucket ?? '',
    region: status?.region ?? 'us-east-1',
    endpoint: status?.endpoint ?? null,
    prefix: status?.prefix ?? 'zotly/',
    forcePathStyle: status?.forcePathStyle ?? false,
    accessKeyId: status?.accessKeyId ?? '',
    secretAccessKey: null,
    vaultName: status?.vaultName ?? vaultName
  }
}

function errorText(error: unknown): string {
  const raw = error instanceof Error ? error.message : String(error)
  // Electron prefixes rejected invoke errors with the channel.
  return raw.replace(/^Error invoking remote method '[^']+': (Error: )?/, '')
}

/** How often the page asks for a running sync's file count. */
export const S3_SYNC_PROGRESS_POLL_MS = 1_000

/** "Receiving files: 120 of 1,840." for a running sync, or null before files move. */
export function s3SyncProgressText(progress: S3SyncProgress | null | undefined): string | null {
  if (!progress || progress.total <= 0) return null
  const count = (n: number) => n.toLocaleString()
  if (progress.stage === 'reading') {
    return `Reading files on this device: ${count(progress.done)} of ${count(progress.total)}.`
  }
  const verb = progress.stage === 'sending' ? 'Sending' : 'Receiving'
  return `${verb} files: ${count(progress.done)} of ${count(progress.total)}.`
}

/** A run counts as long once it has gone on this long: Settings then says
 *  when it started, so a run that never ends is plain to see. */
export const S3_SYNC_LONG_RUN_MS = 2 * 60_000

/**
 * The settings' one status line. A run going now, started here or on its own,
 * comes first, even before it has moved a file: the screen used to show the
 * last good sync's time while a run was still checking the vault, which read
 * as if nothing were happening. A failed run's reason comes with the time of
 * the last sync that worked.
 */
export function s3SyncStatusLine(input: {
  busy: string | null
  status: Pick<
    S3SyncStatus,
    'configured' | 'hasSecretKey' | 'lastSyncedAt' | 'lastError' | 'syncing' | 'progress' | 'syncingSince' | 'device'
  > | null
  message: string | null
  now?: number
  formatTime?: (at: number) => string
}): string {
  const { busy, status, message } = input
  const formatTime = input.formatTime ?? ((at: number) => new Date(at).toLocaleString())
  const syncing = busy !== null || status?.syncing === true
  const progressText = syncing ? s3SyncProgressText(status?.progress) : null
  if (busy !== null) return progressText ? `${busy} ${progressText}` : busy
  if (status?.syncing) {
    const since = status.syncingSince ?? null
    const now = input.now ?? Date.now()
    const started = since !== null && now - since >= S3_SYNC_LONG_RUN_MS ? ` Started ${formatTime(since)}.` : ''
    return `Syncing… ${progressText ?? 'Checking for changes.'}${started}`
  }
  if (message) return message
  if (!status?.configured) return 'Not connected.'
  const lastSynced = status.lastSyncedAt ? `Last synced ${formatTime(status.lastSyncedAt)}.` : null
  if (!status.hasSecretKey) {
    // Automatic sync waits for the key without a run to fail, so say so here.
    const missing = `The secret access key is missing from this ${status.device ?? 'device'}, so this vault isn’t syncing. Paste it again above and press Save and sync.`
    return lastSynced ? `${missing} ${lastSynced}` : missing
  }
  if (status.lastError) return lastSynced ? `${status.lastError} ${lastSynced}` : status.lastError
  return lastSynced ?? 'Connected. Not synced yet.'
}

function notes(count: number): string {
  return count === 1 ? '1 note' : `${count} notes`
}

/** What a run did with the older Zotly app's notes, or ''. */
function legacyImportText(imported: number | undefined, locked: number | undefined): string {
  const parts: string[] = []
  if (imported) parts.push(`Brought in ${notes(imported)} from the older Zotly app.`)
  if (locked) {
    parts.push(
      `${notes(locked)} the older Zotly app had locked ${locked === 1 ? 'stays' : 'stay'} in the bucket and ${locked === 1 ? 'was' : 'were'} not copied here.`
    )
  }
  return parts.join(' ')
}

function summary(result: {
  pulled: number
  pushed: number
  conflicts: number
  imported?: number
  importedLocked?: number
}): string {
  const parts = [`Sent ${result.pushed}`, `received ${result.pulled}`]
  const conflicts = result.conflicts
    ? ` ${result.conflicts === 1 ? '1 note needs' : `${result.conflicts} notes need`} you to pick a version below.`
    : ''
  const legacy = legacyImportText(result.imported, result.importedLocked)
  return `Synced. ${parts.join(', ')}.${conflicts}${legacy ? ` ${legacy}` : ''}`
}

/**
 * Settings → S3 sync. The open vault syncs straight with a bucket the person
 * owns: Amazon S3, Cloudflare R2, MinIO or anything else that speaks S3 with
 * conditional writes. The secret key field is write-only: the host keeps it
 * in system storage and this page hears only whether one is saved.
 */
export function S3SyncSettings({ localVaultName }: { localVaultName: string }): JSX.Element {
  const [status, setStatus] = useState<S3SyncStatus | null>(null)
  const [draft, setDraft] = useState<S3SyncSettingsInput>(() => blankDraft(null, localVaultName))
  const [secret, setSecret] = useState('')
  const [busy, setBusy] = useState<string | null>(null)
  const [message, setMessage] = useState<Message | null>(null)

  const refresh = useCallback(async (resetDraft: boolean) => {
    const get = window.zen?.s3SyncStatus
    if (!get) return
    const next = await get()
    setStatus(next)
    if (resetDraft) setDraft(blankDraft(next, localVaultName))
  }, [localVaultName])

  useEffect(() => {
    void refresh(true)
  }, [refresh])

  // The vault also syncs on its own (lib/s3-auto-sync.ts): show each run's
  // time, error or new conflicts without reopening Settings.
  useEffect(() => {
    const update = (): void => {
      void refresh(false).catch(() => undefined)
    }
    // Its start too, so the line says it is syncing while it checks the vault.
    // The host takes a moment to mark the run as going, so look again soon.
    const stopStart = onS3AutoSyncStart(() => {
      update()
      window.setTimeout(update, S3_SYNC_PROGRESS_POLL_MS)
    })
    const stopRun = onS3AutoSyncRun(update)
    return () => {
      stopStart()
      stopRun()
    }
  }, [refresh])

  // While a run is going, here or on its own, show how many files it has
  // moved so far: a large vault's first sync can take a while.
  const syncing = busy !== null || status?.syncing === true
  useEffect(() => {
    if (!syncing) return
    const timer = window.setInterval(() => {
      void refresh(false).catch(() => undefined)
    }, S3_SYNC_PROGRESS_POLL_MS)
    return () => window.clearInterval(timer)
  }, [syncing, refresh])

  const run = async (label: string, task: () => Promise<Message>): Promise<void> => {
    if (busy) return
    setBusy(label)
    try {
      setMessage(await task())
    } catch (error) {
      setMessage({ tone: 'error', text: errorText(error) })
    } finally {
      await refresh(false).catch(() => undefined)
      setBusy(null)
    }
  }

  const save = (): void => {
    const call = window.zen?.s3SyncSave
    if (!call) return
    void run('Checking the bucket and syncing…', async () => {
      const result = await call({ ...draft, secretAccessKey: secret.trim() || null })
      setSecret('')
      return { tone: 'ok', text: summary(result) }
    })
  }

  const syncNow = (): void => {
    const call = window.zen?.s3SyncNow
    if (call) void run('Syncing…', async () => ({ tone: 'ok', text: summary(await call()) }))
  }

  const disconnect = (): void => {
    const call = window.zen?.s3SyncDisconnect
    if (!call) return
    void run('Disconnecting…', async () => {
      await call()
      setDraft(blankDraft(null, localVaultName))
      return { tone: 'ok', text: 'Disconnected. Your notes here and the copy in the bucket both stay as they are.' }
    })
  }

  const resolve = (conflictId: string, choice: S3SyncConflictChoice): void => {
    const call = window.zen?.s3SyncResolveConflict
    if (!call) return
    void run('Saving your choice…', async () => {
      await call(conflictId, choice)
      return { tone: 'ok', text: 'Done. The next sync sends your choice to the bucket.' }
    })
  }

  if (status && !status.available) {
    return (
      <div className="px-5 py-4 text-sm text-ink-600" data-settings-search-id="s3-sync">
        {status.unavailableReason}
      </div>
    )
  }

  const set = <K extends keyof S3SyncSettingsInput>(key: K, value: S3SyncSettingsInput[K]): void =>
    setDraft((current) => ({ ...current, [key]: value }))
  const canSave = !!draft.bucket.trim() && !!draft.accessKeyId.trim() && !!draft.vaultName.trim() &&
    (status?.hasSecretKey || !!secret.trim())
  const device = status?.device ?? 'computer'

  return (
    <div data-settings-search-id="s3-sync" aria-busy={busy !== null} className="space-y-4 px-5 py-4">
      <div className="text-xs leading-5 text-ink-500">
        Sync this vault with a bucket you own on Amazon S3, Cloudflare R2, MinIO or another S3-compatible store.
        Each {device === 'computer' ? 'computer' : 'device'} reads and writes the bucket directly. Use keys that can only read and write this bucket’s
        folder: the S3 sync guide in the docs has a policy you can copy. The secret key stays in{' '}
        {status?.canStoreSecurely === false ? `nowhere safe on this ${device} yet` : `this ${device}’s secure storage`}.
      </div>

      <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
        <label className="space-y-1 text-xs text-ink-600">
          <span>Bucket</span>
          <input className={FIELD} value={draft.bucket} placeholder="my-notes-bucket" spellCheck={false}
            onChange={(e) => set('bucket', e.target.value)} />
        </label>
        <label className="space-y-1 text-xs text-ink-600">
          <span>Region</span>
          <input className={FIELD} value={draft.region} placeholder="us-east-1" spellCheck={false}
            onChange={(e) => set('region', e.target.value)} />
        </label>
        <label className="space-y-1 text-xs text-ink-600">
          <span>Folder in the bucket</span>
          <input className={FIELD} value={draft.prefix} placeholder="zotly/" spellCheck={false}
            onChange={(e) => set('prefix', e.target.value)} />
        </label>
        <label className="space-y-1 text-xs text-ink-600">
          <span>Vault name in the bucket</span>
          <input className={FIELD} value={draft.vaultName} placeholder="Notes" spellCheck={false}
            disabled={status?.configured}
            onChange={(e) => set('vaultName', e.target.value)} />
        </label>
        <label className="space-y-1 text-xs text-ink-600 sm:col-span-2">
          <span>Endpoint (leave empty for Amazon S3)</span>
          <input className={FIELD} value={draft.endpoint ?? ''} spellCheck={false}
            placeholder="https://<account>.r2.cloudflarestorage.com"
            onChange={(e) => set('endpoint', e.target.value.trim() ? e.target.value : null)} />
        </label>
        <label className="space-y-1 text-xs text-ink-600">
          <span>Access key ID</span>
          <input className={FIELD} value={draft.accessKeyId} spellCheck={false} autoComplete="off"
            data-1p-ignore="" data-lpignore="true"
            onChange={(e) => set('accessKeyId', e.target.value)} />
        </label>
        <label className="space-y-1 text-xs text-ink-600">
          <span>Secret access key</span>
          <input className={FIELD} type="password" value={secret} spellCheck={false} autoComplete="off"
            data-1p-ignore="" data-lpignore="true"
            placeholder={status?.hasSecretKey ? 'Saved. Paste a new one to replace it' : 'Paste the secret'}
            onChange={(e) => setSecret(e.target.value)} />
        </label>
      </div>
      <label className="flex items-center gap-2 text-xs text-ink-600">
        <input type="checkbox" checked={draft.forcePathStyle || !!draft.endpoint}
          disabled={!!draft.endpoint}
          onChange={(e) => set('forcePathStyle', e.target.checked)} />
        Put the bucket in the path (custom endpoints always do)
      </label>

      <div className="flex flex-wrap items-center gap-2">
        <Button variant="primary" disabled={!canSave} onClick={save}>
          {status?.configured ? 'Save and sync' : 'Connect and sync'}
        </Button>
        <Button disabled={!status?.configured} onClick={syncNow}>
          Sync now
        </Button>
        <Button variant="ghost" disabled={!status?.configured} onClick={disconnect}>
          Disconnect
        </Button>
      </div>

      {status?.configured && (
        <div className="text-xs leading-5 text-ink-500">
          This vault syncs on its own: when the app opens, a few seconds after you change a note, and every minute
          while it’s open. Sync now runs one right away.
        </div>
      )}

      <div role="status" aria-live="polite"
        className={`text-xs leading-5 ${message?.tone === 'error' ? 'text-[color:rgb(var(--z-red))]' : 'text-ink-700'}`}>
        {s3SyncStatusLine({ busy, status, message: message?.text ?? null })}
      </div>

      {status && status.conflicts.length > 0 && (
        <div className="space-y-2">
          <div className="text-sm font-medium text-ink-900">Notes changed in two places</div>
          <div className="text-xs leading-5 text-ink-500">
            Your version here is untouched until you pick. Keep both saves this {device}’s version beside the
            other as “(this {device})”.
          </div>
          {status.conflicts.map((conflict) => (
            <div key={conflict.id} className="flex flex-wrap items-center gap-2 rounded-xl border border-paper-300/70 px-3 py-2">
              <span className="min-w-0 flex-1 truncate text-sm text-ink-800" title={conflict.path}>{conflict.path}</span>
              <Button size="sm" onClick={() => resolve(conflict.id, 'local')}>Keep this {device}’s</Button>
              <Button size="sm" onClick={() => resolve(conflict.id, 'remote')}>Use the bucket’s</Button>
              <Button size="sm" variant="ghost" onClick={() => resolve(conflict.id, 'both')}>Keep both</Button>
            </div>
          ))}
        </div>
      )}
    </div>
  )
}
