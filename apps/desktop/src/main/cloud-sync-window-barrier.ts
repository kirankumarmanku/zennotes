import { randomUUID } from 'node:crypto'
import type {
  CloudSyncRunSummary,
  CloudSyncWindowEvent,
  CloudSyncWindowSource
} from '@zennotes/bridge-contract/cloud-sync'
import { describeCloudError, encodeCloudErrorMessage } from '@zennotes/shared-domain/cloud-error-copy'

interface Participant {
  id: number
  send(event: CloudSyncWindowEvent): void
}

/** Flush outside the vault's exclusive lock: saving a draft needs that lock. */
export class CloudSyncWindowBarrier {
  private reviews = new Map<string, { owner: number; conflictId: string; reviewId: string }>()
  private pending = new Map<
    string,
    {
      waiting: Set<number>
      resolve(): void
      reject(error: Error): void
    }
  >()

  constructor(
    private readonly options: {
      participants(root: string): Participant[]
      timeoutMs?: number
    }
  ) {}

  claimReview(owner: number, root: string, conflictId: string, reviewId: string): void {
    const key = JSON.stringify([root, conflictId])
    const current = this.reviews.get(key)
    if (current && (current.owner !== owner || current.reviewId !== reviewId)) {
      throw new Error(
        'This file is already being reviewed in another ZenNotes window. Finish that review first.'
      )
    }
    this.reviews.set(key, { owner, conflictId, reviewId })
  }

  releaseReview(owner: number, conflictId?: string, reviewId?: string): void {
    for (const [key, review] of this.reviews) {
      if (
        review.owner === owner &&
        (conflictId === undefined || review.conflictId === conflictId) &&
        (reviewId === undefined || review.reviewId === reviewId)
      ) {
        this.reviews.delete(key)
      }
    }
  }

  acknowledge(senderId: number, requestId: string, error: string | null): void {
    const pending = this.pending.get(requestId)
    if (!pending?.waiting.delete(senderId)) return
    if (error !== null) pending.reject(new Error(error))
    else if (pending.waiting.size === 0) pending.resolve()
  }

  /** `source` says whose run it is: Cloud's (left out) or S3's or Drive's,
   *  whose result the windows keep out of Cloud's status. */
  async run(
    root: string,
    work: () => Promise<CloudSyncRunSummary>,
    source?: CloudSyncWindowSource
  ): Promise<CloudSyncRunSummary> {
    const participants = this.options.participants(root)
    const requestId = randomUUID()
    let timer: ReturnType<typeof setTimeout> | undefined
    let summary: CloudSyncRunSummary | null = null
    let error: string | null = null
    try {
      if (participants.length > 0) {
        await new Promise<void>((resolve, reject) => {
          this.pending.set(requestId, {
            waiting: new Set(participants.map((participant) => participant.id)),
            resolve,
            reject
          })
          timer = setTimeout(
            () =>
              reject(
                new Error(
                  "Another ZenNotes window couldn't save the review you were working on, so sync waited. Try again."
                )
              ),
            this.options.timeoutMs ?? 10_000
          )
          for (const participant of participants) participant.send({ phase: 'prepare', requestId })
        })
      }
      clearTimeout(timer)
      const current = this.options.participants(root)
      if (
        current.length !== participants.length ||
        current.some(
          (candidate) => !participants.some((participant) => participant.id === candidate.id)
        )
      )
        throw new Error('A ZenNotes window opened or closed while sync was starting. Choose Sync now to try again.')
      summary = await work()
      return summary
    } catch (cause) {
      // The other windows show this text: word it here, where the error
      // still carries its status and code.
      error = encodeCloudErrorMessage(describeCloudError(cause))
      throw cause
    } finally {
      clearTimeout(timer)
      this.pending.delete(requestId)
      for (const participant of participants) {
        try {
          participant.send({ phase: 'finished', requestId, summary, error, ...(source ? { source } : {}) })
        } catch {
          /* A closed window must not prevent releasing the others. */
        }
      }
    }
  }
}
