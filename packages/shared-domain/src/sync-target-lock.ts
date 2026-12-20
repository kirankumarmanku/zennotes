/**
 * One sync run at a time per vault, across sync targets. A vault that syncs
 * with an S3 bucket and a Google Drive folder runs the two one after the
 * other: each engine compares the vault's files with its own last record,
 * and two engines writing the same files at once would each read the other's
 * half-written run as an edit.
 */
export class SyncTargetLock {
  private readonly tails = new Map<string, Promise<unknown>>()

  run<T>(key: string, operation: () => Promise<T>): Promise<T> {
    const previous = this.tails.get(key) ?? Promise.resolve()
    const current = previous.catch(() => undefined).then(operation)
    const tail = current.catch(() => undefined)
    this.tails.set(key, tail)
    void tail.then(() => {
      if (this.tails.get(key) === tail) this.tails.delete(key)
    })
    return current
  }
}
