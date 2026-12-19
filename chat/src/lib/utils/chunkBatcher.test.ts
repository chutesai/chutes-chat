import { describe, expect, it } from 'vitest'
import { createChunkBatcher } from './chunkBatcher'

function deferred() {
  let resolve!: () => void
  const promise = new Promise<void>((r) => { resolve = r })
  return { promise, resolve }
}

describe('createChunkBatcher', () => {
  it('hands chunks that arrive during an in-flight batch to the next call as one batch', async () => {
    const batchChunk = createChunkBatcher()
    const seen: string[] = []
    const gate = deferred()
    const process = async (batch: string) => {
      seen.push(batch)
      if (seen.length === 1) await gate.promise
    }

    batchChunk('a', process)
    // Let the first batch start and block on its async work.
    await Promise.resolve()
    await Promise.resolve()
    batchChunk('b', process)
    batchChunk('c', process)
    const last = batchChunk('d', process)

    gate.resolve()
    await last

    expect(seen).toEqual(['a', 'bcd'])
  })

  it('keeps batches in arrival order and runs the most recent process for a batch', async () => {
    const batchChunk = createChunkBatcher()
    const order: string[] = []
    batchChunk('1', async (batch) => { order.push(`first:${batch}`) })
    const last = batchChunk('2', async (batch) => { order.push(`second:${batch}`) })
    await last
    // Both pushes landed before the batch started, so they form one batch
    // processed by the latest callback (which carries the latest metadata).
    expect(order).toEqual(['second:12'])
  })

  it('does not let a failed batch stall the ones behind it', async () => {
    const batchChunk = createChunkBatcher()
    const seen: string[] = []
    const failed = batchChunk('x', async () => { throw new Error('boom') })
    await expect(failed).rejects.toThrow('boom')
    await batchChunk('y', async (batch) => { seen.push(batch) })
    expect(seen).toEqual(['y'])
  })
})
