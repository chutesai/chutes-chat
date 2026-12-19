/**
 * How many leading entries of `historyIds` a cached summary covers.
 *
 * The server only applies a cached summary whose message ids are a prefix
 * of the active path, so coverage counts only when the covered entries form
 * one leading run of the history; a summary built on another branch (some
 * shared ancestors, then a gap) returns 0. Ids the summary lists but the
 * history doesn't show are ignored.
 */
export function summaryPrefixCoverage(
  historyIds: ReadonlyArray<string | undefined>,
  summaryIds: ReadonlyArray<string> | null | undefined,
): number {
  if (!summaryIds || summaryIds.length === 0) return 0
  const covered = new Set(summaryIds)
  let run = 0
  while (run < historyIds.length && historyIds[run] && covered.has(historyIds[run] as string)) {
    run += 1
  }
  for (let i = run; i < historyIds.length; i += 1) {
    const id = historyIds[i]
    if (id && covered.has(id)) return 0
  }
  return run
}
