/**
 * Per-stream chunk serializer that coalesces chunks arriving while an earlier
 * batch is still being processed into the next batch.
 *
 * Drop-in for `chain = chain.then(() => process(chunk))`: batches run one at
 * a time in arrival order, and the returned promise settles once the batch
 * that holds `chunk` has been processed, so awaiting the most recent one
 * drains the stream. With synchronous processing each batch finishes in a
 * microtask, so batching changes nothing; with async per-chunk work, chunks
 * that arrive meanwhile join the next batch.
 *
 * `process` must be the same logic on every push; the most recently pushed
 * one runs for a batch.
 */
export function createChunkBatcher(): (
  chunk: string,
  process: (batch: string) => Promise<void>,
) => Promise<void> {
  let pending: { text: string; process: (batch: string) => Promise<void>; promise: Promise<void> } | null = null
  let tail: Promise<void> = Promise.resolve()
  return (chunk, process) => {
    if (pending) {
      pending.text += chunk
      pending.process = process
      return pending.promise
    }
    const batch = { text: chunk, process, promise: Promise.resolve() }
    batch.promise = tail.then(() => {
      // From here on new chunks start the next batch.
      if (pending === batch) pending = null
      return batch.process(batch.text)
    })
    pending = batch
    // A failed batch must not stall the ones behind it; the caller still sees
    // the rejection on the promise returned for its chunks.
    tail = batch.promise.catch(() => {})
    return batch.promise
  }
}
