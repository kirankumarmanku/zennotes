import { describe, expect, it } from 'vitest'
import { SyncTargetLock } from './sync-target-lock'

describe('SyncTargetLock', () => {
  it('runs one operation at a time per key, in order, even after a failure', async () => {
    const lock = new SyncTargetLock()
    const order: string[] = []
    const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))
    const first = lock.run('v', async () => {
      order.push('s3 start')
      await wait(10)
      order.push('s3 end')
      throw new Error('bucket down')
    })
    const second = lock.run('v', async () => {
      order.push('drive start')
      order.push('drive end')
      return 2
    })
    const other = lock.run('w', async () => {
      order.push('other vault')
    })
    await expect(first).rejects.toThrow('bucket down')
    expect(await second).toBe(2)
    await other
    expect(order.indexOf('drive start')).toBeGreaterThan(order.indexOf('s3 end'))
    expect(order.indexOf('other vault')).toBeLessThan(order.indexOf('s3 end'))
  })
})
