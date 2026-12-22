/** A value VISITOR_ID_FROM was given, and when that reached the branch (ms). */
export type DateChange = { value: string; at: number }

/**
 * Whether the switch date is safe to ship, given every value it has had, oldest
 * first. Returns null if so, otherwise what to do about it.
 *
 * A change is safe if neither the new date nor the one it replaces had begun.
 * CI blocks the deploy of an unsafe change, so such a value never counts as
 * live: a late date can still be moved later, and a wrong move can be undone.
 */
export function switchDateProblem(changes: DateChange[]): string | null {
  let live: string | null = null
  const begun = (value: string, at: number) => at >= Date.parse(value)
  let problem: string | null = null
  for (const { value, at } of changes) {
    if (value === live) {
      problem = null
    } else if (live && begun(live, at)) {
      problem = `VISITOR_ID_FROM was changed from ${live} to ${value} after ${live} had already begun. Never move a date that has taken effect in production: it changes visitor numbers customers have already seen. Put it back to ${live}.`
    } else if (begun(value, at)) {
      problem = `VISITOR_ID_FROM (${value}) had already begun when it was merged, so shipping it would change visitor numbers customers have already seen. If it is not live in production, move it to a later UTC day. If it is already live, never move it: fix this check instead.`
    } else {
      live = value
      problem = null
    }
  }
  return problem
}
