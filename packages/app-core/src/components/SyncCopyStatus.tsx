import type { SyncCopyProblem, SyncCopyStatus as CopyStatus } from '@zennotes/bridge-contract/s3-sync'

/**
 * The readable copy's own lines under a sync's status (shared-domain
 * readable-copy.ts). The copy follows each sync by itself, so there is
 * nothing to press: this says where it is, how far it has come and what it
 * left alone.
 */
export type SyncCopyTarget = 'drive' | 'bucket'

const count = (n: number): string => n.toLocaleString()

export function syncCopyLine(copy: CopyStatus, target: SyncCopyTarget, formatTime = (at: number) => new Date(at).toLocaleString()): string {
  const where = copy.location ?? (target === 'drive' ? 'your Drive folder' : 'the bucket')
  const last = copy.finishedAt ? ` Last up to date ${formatTime(copy.finishedAt)}.` : ''
  if (copy.state === 'unavailable') return copy.error ?? 'There is no readable copy here.'
  if (copy.state === 'copying') return `Readable copy: copying to ${where}, ${count(copy.done)} of ${count(copy.total)} files.`
  if (copy.state === 'error') {
    return `Readable copy: the last try didn’t finish. ${copy.error ?? ''} Your notes still sync, and it will try again.${last}`.replace('  ', ' ')
  }
  if (copy.state === 'partial') return `Readable copy: ${count(copy.files)} files in ${where} so far, more to come.`
  if (copy.state === 'waiting' && !copy.finishedAt) return `Readable copy: your folders and notes will appear in ${where} after the next sync.`
  return `Readable copy: ${count(copy.files)} ${copy.files === 1 ? 'file' : 'files'} in ${where}.${last}`
}

function files(problem: SyncCopyProblem): string {
  const more = problem.count - problem.paths.length
  const names = problem.paths.join(', ')
  return more > 0 ? `${names} and ${count(more)} more` : names
}

/** What the copy left alone, each with what the person can do about it. */
export function syncCopyNotices(copy: CopyStatus, target: SyncCopyTarget): string[] {
  const problems = copy.problems
  if (!problems) return []
  const place = target === 'drive' ? 'Google Drive' : 'the bucket'
  const n = (problem: SyncCopyProblem) => (problem.count === 1 ? '1 file' : `${count(problem.count)} files`)
  const out: string[] = []
  if (problems.undeletable.count) {
    out.push(
      target === 'bucket'
        ? `The bucket’s key may not delete, so ${n(problems.undeletable)} from renamed or deleted notes ${problems.undeletable.count === 1 ? 'is' : 'are'} still in the copy: ${files(problems.undeletable)}. Allow s3:DeleteObject on ${copy.location ?? 'the copy’s folder'}* and Zotly will clear them.`
        : `Google Drive wouldn’t let Zotly remove ${n(problems.undeletable)}: ${files(problems.undeletable)}.`
    )
  }
  if (problems.edited.count) {
    out.push(
      `${n(problems.edited)} in the copy ${problems.edited.count === 1 ? 'was' : 'were'} changed in ${place}, so Zotly leaves ${problems.edited.count === 1 ? 'it' : 'them'} alone: ${files(problems.edited)}. Edits made there don’t come back to Zotly. Delete ${problems.edited.count === 1 ? 'it' : 'one'} there to get Zotly’s version again.`
    )
  }
  if (problems.taken.count) {
    out.push(`${n(problems.taken)} could not be copied because ${place} already has a file of that name that Zotly didn’t write: ${files(problems.taken)}.`)
  }
  if (problems.refused.count) {
    out.push(`${n(problems.refused)} could not be copied because ${place} doesn’t accept the name or the file: ${files(problems.refused)}.`)
  }
  if (problems.large.count) {
    out.push(`${n(problems.large)} ${problems.large.count === 1 ? 'is' : 'are'} too large to copy from this phone. Zotly on your computer will copy ${problems.large.count === 1 ? 'it' : 'them'}.`)
  }
  return out
}

export function SyncCopyStatus({ copy, target }: { copy: CopyStatus | null | undefined; target: SyncCopyTarget }): JSX.Element | null {
  if (!copy) return null
  return (
    <div className="space-y-1 text-xs leading-5 text-ink-600" data-sync-copy={copy.state}>
      <div>{syncCopyLine(copy, target)}</div>
      {syncCopyNotices(copy, target).map((notice) => (
        <div key={notice} className="break-words text-ink-500">
          {notice}
        </div>
      ))}
    </div>
  )
}
