/**
 * Shutdown ownership: durable work settles before storage and the writer lease are released.
 * @module @deepseek-ai/dsh-experimental-im-feishu/shutdown-barrier
 */

interface Quiescence {
  readonly ok: true
}
interface QuiescenceFailure {
  readonly ok: false
  readonly error: unknown
}

/**
 * Wait for owned work, then run storage cleanup only after that work has settled.
 * A deadline leaves the storage connection and writer lease held, because the
 * work may still write. A failure that arrives after the deadline is reported
 * through `onLateFailure` and does not replace the deadline error.
 * @param quiesce - Drain, flush and settle owned work.
 * @param release - Close storage and release the writer lease, in that order.
 * @param timeoutMs - Maximum wait before the work is treated as still active.
 * @param deadlineMessage - Error text when the wait expires.
 * @param onLateFailure - Observer for a quiesce failure that loses the race to the deadline.
 * @returns Resolves after a settled release.
 * @throws the quiesce, deadline or release error; both a failed release and a failed quiesce stay present when both ran.
 */
export async function releaseAfterQuiescence(
  quiesce: () => Promise<void>,
  release: () => Promise<void>,
  timeoutMs: number,
  deadlineMessage: string,
  onLateFailure: (error: unknown) => void,
): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined
  let outcome: Quiescence | QuiescenceFailure | undefined
  const done = quiesce().then(() => {
    outcome = { ok: true }
  }, (error: unknown) => {
    outcome = { ok: false, error }
  })
  const failures: unknown[] = []
  try {
    await Promise.race([done, new Promise<never>((_, reject) => {
      timer = setTimeout(() => { reject(new Error(deadlineMessage)) }, timeoutMs)
    })])
  } catch (error) {
    failures.push(error)
  } finally {
    clearTimeout(timer)
  }
  if (outcome === undefined) {
    void done.then(() => {
      const settled = outcome
      if (settled?.ok === false) onLateFailure(settled.error)
    })
  } else if (!outcome.ok) {
    failures.push(outcome.error)
  } else {
    try {
      await release()
    } catch (error) {
      failures.push(error)
    }
  }
  if (failures.length === 1) {
    const primary = failures[0]
    if (primary instanceof Error) throw primary
    throw new Error(deadlineMessage, { cause: primary })
  }
  if (failures.length > 1) throw new AggregateError(failures, deadlineMessage)
}
