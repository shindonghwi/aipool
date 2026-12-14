// Upstream's word for an account's plan, and the one reading of it that
// routing, status and the prefer list share: whether the plan is over.
//
// One definition because the three have to agree. Status called an account
// `subscription ended` and the prefer list said its requests were refused,
// while routing, which read neither, went on sending new sessions to it for as
// long as it was the operator's pick.

// What upstream's word for a plan means for whoever is reading: `active` is a
// plan that is running, these are one that has ended, and anything else is a
// plan that still exists and wants attention (a payment that failed, a pause).
export const STANDING_ENDED = new Set(['canceled', 'cancelled', 'unpaid', 'incomplete_expired']);

/**
 * Whether upstream says this account's plan is over. Only on its word: an
 * account whose standing was never read is not judged.
 * @param {Record<string, any>|null|undefined} account
 */
export function planEnded(account) {
  return typeof account?.subscriptionStatus === 'string' && STANDING_ENDED.has(account.subscriptionStatus);
}
