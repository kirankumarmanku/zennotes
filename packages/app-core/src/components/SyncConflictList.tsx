import { useCallback, useEffect, useRef, useState } from 'react'
import type { S3SyncConflictChoice, S3SyncConflictPreview, S3SyncConflictSummary } from '@zennotes/bridge-contract/s3-sync'
import { Button } from './ui/Button'

/** The choices one save can make; `remote` takes the other side's version. */
export type SyncConflictChoice = S3SyncConflictChoice

interface Failure {
  path: string
  text: string
}

function errorText(error: unknown): string {
  const raw = error instanceof Error ? error.message : String(error)
  return raw.replace(/^Error invoking remote method '[^']+': (Error: )?/, '')
}

function sizeText(bytes: number): string {
  if (bytes < 1024) return `${bytes} bytes`
  if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)} KB`
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`
}

/**
 * Each line of `text`, marked when the other side has no such line, so the
 * preview shows at a glance what differs.
 */
export function syncConflictLines(text: string, other: string | null): Array<{ line: string; differs: boolean }> {
  const theirs = new Set((other ?? '').split('\n'))
  return text.split('\n').map((line) => ({ line, differs: other !== null && !theirs.has(line) }))
}

/** The picks still to save, in order; a newer pick for a note replaces the older. */
export function queueSyncConflictChoices(
  queue: Array<{ id: string; choice: SyncConflictChoice }>,
  picks: Array<{ id: string; choice: SyncConflictChoice }>
): Array<{ id: string; choice: SyncConflictChoice }> {
  const next = queue.filter((item) => !picks.some((pick) => pick.id === item.id))
  return [...next, ...picks]
}

function Side({
  title,
  version,
  other
}: {
  title: string
  version: S3SyncConflictPreview['local']
  other: S3SyncConflictPreview['local']
}): JSX.Element {
  return (
    <div className="min-w-0 flex-1 space-y-1">
      <div className="text-xs font-medium text-ink-700">{title}</div>
      {version.deleted ? (
        <div className="rounded-lg bg-paper-100/80 px-2 py-1 text-xs text-ink-500">Deleted here.</div>
      ) : version.text === null ? (
        <div className="rounded-lg bg-paper-100/80 px-2 py-1 text-xs text-ink-500">
          Not a text note to show ({sizeText(version.byteLength)}).
        </div>
      ) : (
        <pre className="max-h-64 overflow-auto whitespace-pre-wrap break-words rounded-lg bg-paper-100/80 px-2 py-1 font-mono text-[11px] leading-4 text-ink-800">
          {syncConflictLines(version.text, other.deleted ? null : other.text).map((part, index) => (
            <div key={index} className={part.differs ? 'bg-accent/15' : undefined}>
              {part.line || '\u00a0'}
            </div>
          ))}
        </pre>
      )}
    </div>
  )
}

/**
 * Settings' list of notes changed in two places, for S3 and Drive sync. A
 * pick returns at once: the note leaves the list and the save runs in the
 * background, one at a time, so a run going on doesn't hold up the screen.
 * A save that fails puts the note back with the reason.
 */
export function SyncConflictList({
  conflicts,
  device,
  remoteName,
  resolve,
  preview,
  onSaved
}: {
  conflicts: S3SyncConflictSummary[]
  /** "iPhone", "computer". */
  device: string
  /** The other side in a button: "Drive", "the bucket". */
  remoteName: string
  resolve: (conflictId: string, choice: SyncConflictChoice) => Promise<void>
  preview?: (conflictId: string) => Promise<S3SyncConflictPreview>
  /** After each save, so the status (and the list) is read again. */
  onSaved: () => Promise<void> | void
}): JSX.Element | null {
  const [queued, setQueued] = useState<Array<{ id: string; choice: SyncConflictChoice }>>([])
  const [saving, setSaving] = useState<string | null>(null)
  const [failures, setFailures] = useState<Failure[]>([])
  const [open, setOpen] = useState<string | null>(null)
  const [previews, setPreviews] = useState<Record<string, S3SyncConflictPreview | { error: string } | null>>({})
  const working = useRef(false)
  const queueRef = useRef(queued)
  queueRef.current = queued
  const live = useRef(true)
  useEffect(() => () => {
    live.current = false
  }, [])

  const paths = useRef(new Map<string, string>())
  for (const conflict of conflicts) paths.current.set(conflict.id, conflict.path)

  const drain = useCallback(async () => {
    if (working.current) return
    working.current = true
    try {
      for (;;) {
        const next = queueRef.current[0]
        if (!next) break
        setSaving(next.id)
        try {
          await resolve(next.id, next.choice)
        } catch (error) {
          const text = errorText(error)
          // Settled already (another device, or a run): nothing to put back.
          if (!/already settled|not one this vault has/i.test(text) && live.current) {
            setFailures((current) => [...current, { path: paths.current.get(next.id) ?? next.id, text }])
          }
        }
        // Read the status first, so the saved note leaves the list for good
        // and a failed one comes straight back.
        await Promise.resolve(onSaved()).catch(() => undefined)
        queueRef.current = queueRef.current.filter((item) => item !== next)
        if (live.current) setQueued(queueRef.current)
      }
    } finally {
      working.current = false
      if (live.current) setSaving(null)
    }
  }, [resolve, onSaved])

  const pick = (picks: Array<{ id: string; choice: SyncConflictChoice }>): void => {
    if (!picks.length) return
    setFailures([])
    queueRef.current = queueSyncConflictChoices(queueRef.current, picks)
    setQueued(queueRef.current)
    void drain()
  }

  const toggle = (conflictId: string): void => {
    if (open === conflictId) {
      setOpen(null)
      return
    }
    setOpen(conflictId)
    if (!preview || previews[conflictId]) return
    setPreviews((current) => ({ ...current, [conflictId]: null }))
    preview(conflictId)
      .then((found) => {
        if (live.current) setPreviews((current) => ({ ...current, [conflictId]: found }))
      })
      .catch((error: unknown) => {
        if (live.current) setPreviews((current) => ({ ...current, [conflictId]: { error: errorText(error) } }))
      })
  }

  const waiting = new Set(queued.map((item) => item.id))
  const shown = conflicts.filter((conflict) => !waiting.has(conflict.id))
  if (!shown.length && !queued.length && !failures.length) return null

  return (
    <div className="space-y-2">
      <div className="text-sm font-medium text-ink-900">Notes changed in two places</div>
      <div className="text-xs leading-5 text-ink-500">
        Your version here is untouched until you pick. Keep both saves this {device}’s version beside the other as
        “(this {device})”. Preview shows both versions, with lines only one side has marked.
      </div>
      {shown.length > 1 && (
        <div className="flex flex-wrap items-center gap-2">
          <Button size="sm" onClick={() => pick(shown.map((conflict) => ({ id: conflict.id, choice: 'remote' })))}>
            Keep all from {remoteName}
          </Button>
          <Button size="sm" onClick={() => pick(shown.map((conflict) => ({ id: conflict.id, choice: 'local' })))}>
            Keep all from this {device}
          </Button>
        </div>
      )}
      {queued.length > 0 && (
        <div role="status" aria-live="polite" className="text-xs leading-5 text-ink-600">
          Saving {queued.length === 1 ? 'your choice' : `${queued.length} choices`} in the background
          {saving && paths.current.get(saving) ? ` (now ${paths.current.get(saving)})` : ''}. You can keep going.
        </div>
      )}
      {failures.length > 0 && (
        <div role="alert" className="space-y-1 text-xs leading-5 text-[color:rgb(var(--z-red))]">
          {failures.map((failure, index) => (
            <div key={index}>
              Couldn’t save the choice for {failure.path}: {failure.text} It’s back in the list.
            </div>
          ))}
        </div>
      )}
      {shown.map((conflict) => {
        const found = previews[conflict.id]
        return (
          <div key={conflict.id} className="space-y-2 rounded-xl border border-paper-300/70 px-3 py-2">
            <div className="flex flex-wrap items-center gap-2">
              <span className="min-w-0 flex-1 truncate text-sm text-ink-800" title={conflict.path}>{conflict.path}</span>
              {preview && (
                <Button size="sm" variant="ghost" aria-expanded={open === conflict.id} onClick={() => toggle(conflict.id)}>
                  {open === conflict.id ? 'Hide preview' : 'Preview'}
                </Button>
              )}
              <Button size="sm" onClick={() => pick([{ id: conflict.id, choice: 'local' }])}>Keep this {device}’s</Button>
              <Button size="sm" onClick={() => pick([{ id: conflict.id, choice: 'remote' }])}>Use {remoteName}’s</Button>
              <Button size="sm" variant="ghost" onClick={() => pick([{ id: conflict.id, choice: 'both' }])}>Keep both</Button>
            </div>
            {open === conflict.id && (
              <div className="flex flex-col gap-2 sm:flex-row">
                {found === null || found === undefined ? (
                  <div className="text-xs text-ink-500">Reading both versions…</div>
                ) : 'error' in found ? (
                  <div className="text-xs text-[color:rgb(var(--z-red))]">{found.error}</div>
                ) : (
                  <>
                    <Side title={`This ${device}`} version={found.local} other={found.remote} />
                    <Side title={remoteName.replace(/^the /, '').replace(/^./, (c) => c.toUpperCase())} version={found.remote} other={found.local} />
                  </>
                )}
              </div>
            )}
          </div>
        )
      })}
    </div>
  )
}
