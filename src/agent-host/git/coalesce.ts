// At most one run at a time, distinguishing read-only joins from change-triggered invalidations.

export interface Coalescer<T> {
  /**
   * Change-triggered refresh: advances the version.
   * Starts immediately if idle, or schedules a single follow-up run after the current one so
   * callers always see changes that happened before the call.
   */
  invalidateAndRun(): Promise<T>
  /**
   * Read-only join: does not advance the version.
   * Joins the in-flight run directly if no invalidation occurred since it started; otherwise joins
   * or schedules the follow-up run so stale results are never returned.
   */
  joinOrRun(): Promise<T>
  /** Alias for `invalidateAndRun()`. */
  request(): Promise<T>
}

export function createCoalescer<T>(run: () => Promise<T>): Coalescer<T> {
  let version = 0
  let inFlight: Promise<T> | null = null
  let inFlightVersion = 0
  let followUp: Promise<T> | null = null
  let resolveFollowUp: ((value: T) => void) | null = null
  let rejectFollowUp: ((reason: unknown) => void) | null = null

  function invokeRun(): Promise<T> {
    try {
      return run()
    } catch (error) {
      return Promise.reject(error)
    }
  }

  function onSettled(current: Promise<T>): void {
    if (inFlight !== current) return
    if (followUp !== null) {
      // Hand off synchronously before clearing inFlight so no microtask gap starts two runs.
      const resolve = resolveFollowUp!
      const reject = rejectFollowUp!
      followUp = null
      resolveFollowUp = null
      rejectFollowUp = null
      start().then(resolve, reject)
    } else {
      inFlight = null
    }
  }

  function start(): Promise<T> {
    inFlightVersion = version
    const current = invokeRun().then(
      (value) => {
        onSettled(current)
        return value
      },
      (error: unknown) => {
        onSettled(current)
        throw error
      },
    )
    inFlight = current
    return current
  }

  function ensureFollowUp(): Promise<T> {
    if (!followUp) {
      followUp = new Promise<T>((resolve, reject) => {
        resolveFollowUp = resolve
        rejectFollowUp = reject
      })
    }
    return followUp
  }

  function invalidateAndRun(): Promise<T> {
    version += 1
    if (!inFlight) return start()
    return ensureFollowUp()
  }

  function joinOrRun(): Promise<T> {
    if (!inFlight) return start()
    if (version === inFlightVersion) return inFlight
    return ensureFollowUp()
  }

  return {
    invalidateAndRun,
    joinOrRun,
    request: invalidateAndRun,
  }
}
