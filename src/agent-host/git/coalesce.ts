// One run at a time; requests that arrive during a run share a single follow-up run.

export interface Coalescer<T> {
  request(): Promise<T>
  /** Joins an already-running execution when present, otherwise starts one. */
  join(): Promise<T>
}

/**
 * `request()` resolves with the result of a run that started after the call, so a
 * caller that changed something and then asks always sees it reflected.
 * `join()` shares the run already in flight when no newer refresh was requested.
 */
export function createCoalescer<T>(run: () => Promise<T>): Coalescer<T> {
  let inFlight: Promise<T> | null = null
  let followUp: Promise<T> | null = null

  function start(): Promise<T> {
    const current = run().finally(() => {
      if (inFlight === current) inFlight = null
    })
    inFlight = current
    return current
  }

  return {
    request() {
      if (!inFlight) return start()
      followUp ??= inFlight
        .catch(() => undefined)
        .then(() => {
          followUp = null
          return start()
        })
      return followUp
    },
    join() {
      if (followUp) return followUp
      if (inFlight) return inFlight
      return start()
    },
  }
}
