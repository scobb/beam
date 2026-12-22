import { captureException } from '@sentry/cloudflare'
import type { Env } from '../types'
import type { StripePrice } from './pricing'

/**
 * Each Beam user has at most one Stripe customer, created before their first
 * checkout. That lets Stripe itself answer "is this person already paying?",
 * and means the billing portal shows everything they pay for.
 */

export interface StripeSubscription {
  id: string
  status: string
  items?: { data?: Array<{ price?: StripePrice }> }
}

interface StripeResult<T> {
  ok: boolean
  /** 0 if Stripe couldn't be reached. */
  status: number
  body: Partial<T>
  /** For logs only: Stripe's text can name the account and the key. */
  failure: string
  /** Stripe has no such customer: deleted, or from another Stripe mode. */
  customerMissing: boolean
}

export function reportStripeFailure(what: string, failure: string): void {
  console.error(`Stripe ${what} failed: ${failure}`)
  captureException(new Error(`Stripe ${what} failed: ${failure}`))
}

/** Empty if unset. Staging never gets to use a live key, whatever its secret holds. */
export function stripeSecretKey(env: Env): string {
  const key = env.STRIPE_SECRET_KEY?.trim() ?? ''
  if (env.ENVIRONMENT === 'staging' && !/^(sk|rk)_test_/.test(key)) return ''
  return key
}

export async function stripeRequest<T>(
  env: Env,
  path: string,
  options: { params?: URLSearchParams; method?: 'GET' | 'POST' } = {}
): Promise<StripeResult<T>> {
  try {
    const res = await fetch(`https://api.stripe.com/v1/${path}`, {
      method: options.method ?? 'GET',
      headers: {
        'Authorization': `Bearer ${stripeSecretKey(env)}`,
        ...(options.method === 'POST' ? { 'Content-Type': 'application/x-www-form-urlencoded' } : {}),
      },
      ...(options.params ? { body: options.params.toString() } : {}),
    })
    const body = await res.json() as Partial<T> & { error?: { message?: string; code?: string; param?: string } }
    return {
      ok: res.ok,
      status: res.status,
      body,
      failure: `HTTP ${res.status}: ${body.error?.message ?? 'unexpected response'}`,
      customerMissing: body.error?.code === 'resource_missing' && body.error.param === 'customer',
    }
  } catch (err) {
    return { ok: false, status: 0, body: {}, failure: err instanceof Error ? err.message : String(err), customerMissing: false }
  }
}

/**
 * `past_due` means a renewal charge failed and Stripe is still retrying it, for
 * days. Treating that as free dropped a paying customer to free-tier collection
 * caps — their pageviews were rejected with 402 while Stripe was still trying to
 * collect. Only `canceled`, `unpaid` and `incomplete_expired` end Pro.
 * (`incomplete` never had Pro: checkout grants it only on a completed session.)
 */
const PRO_SUBSCRIPTION_STATUSES = new Set(['active', 'trialing', 'past_due'])

export function subscriptionKeepsPro(status: string): boolean {
  return PRO_SUBSCRIPTION_STATUSES.has(status)
}

/** Not Pro, but can start charging again once the customer settles it in the portal. */
export function needsSettling(status: string): boolean {
  return status === 'unpaid' || status === 'paused'
}

/** Every subscription that isn't canceled; null if Stripe couldn't say. */
export async function listSubscriptions(env: Env, customerId: string): Promise<StripeSubscription[] | null> {
  if (!stripeSecretKey(env)) return null
  const res = await stripeRequest<{ data: StripeSubscription[] }>(env, `subscriptions?customer=${encodeURIComponent(customerId)}&limit=100`)
  if (res.customerMissing) return []
  if (!res.ok || !Array.isArray(res.body.data)) return null
  return res.body.data
}

/** The subscription Beam should track: the recorded one while it is live, else any live one. */
export function pickLiveSubscription(subscriptions: StripeSubscription[], recordedId: string | null | undefined): StripeSubscription | undefined {
  const live = subscriptions.filter(sub => subscriptionKeepsPro(sub.status))
  return live.find(sub => sub.id === recordedId) ?? live[0]
}

export async function savePlan(env: Env, userId: string, subscriptionId: string | null): Promise<void> {
  await env.DB.prepare(
    'UPDATE users SET plan = ?, stripe_subscription_id = ?, updated_at = ? WHERE id = ?'
  ).bind(subscriptionId ? 'pro' : 'free', subscriptionId, new Date().toISOString(), userId).run()
}

/**
 * The user's Stripe customer, created if they have none. `replacing` means
 * Stripe no longer has the recorded one. Null: the key isn't allowed to create
 * customers. Undefined: it failed, so whether they already pay is unknown.
 */
export async function ensureCustomer(env: Env, user: { id: string; email: string }, recorded: string | null, replacing = false): Promise<string | null | undefined> {
  if (recorded && !replacing) return recorded
  const res = await stripeRequest<{ id: string }>(env, 'customers', {
    method: 'POST',
    params: new URLSearchParams({ email: user.email, 'metadata[beam_user_id]': user.id }),
  })
  if (!res.ok || !res.body.id) {
    reportStripeFailure('customer creation', res.failure)
    return res.status === 403 ? null : undefined
  }
  // Two tabs at once each create one. The first recorded wins and both use it;
  // the other stays unused in Stripe.
  await env.DB.prepare(
    'UPDATE users SET stripe_customer_id = ?, updated_at = ? WHERE id = ? AND stripe_customer_id IS ?'
  ).bind(res.body.id, new Date().toISOString(), user.id, recorded).run()
  const row = await env.DB.prepare('SELECT stripe_customer_id FROM users WHERE id = ?').bind(user.id).first<{ stripe_customer_id: string | null }>()
  return row?.stripe_customer_id ?? undefined
}

/**
 * Closes the customer's open checkouts so only the next one can be paid. False
 * if one may still be payable. Run this before listing subscriptions: a
 * checkout that was paid a moment ago can't be closed, but it shows up there.
 */
export async function closeOpenCheckouts(env: Env, customerId: string): Promise<boolean> {
  const open = await stripeRequest<{ data: Array<{ id: string }> }>(env, `checkout/sessions?customer=${encodeURIComponent(customerId)}&status=open&limit=100`)
  if (open.customerMissing) return true
  if (!open.ok || !Array.isArray(open.body.data)) {
    reportStripeFailure('open checkout lookup', open.failure)
    return false
  }
  const closed = await Promise.all(open.body.data.map(async ({ id }) => {
    const path = `checkout/sessions/${encodeURIComponent(id)}`
    const res = await stripeRequest(env, `${path}/expire`, { method: 'POST' })
    if (res.ok) return true
    const now = await stripeRequest<{ status: string }>(env, path)
    if (now.ok && now.body.status !== 'open') return true
    reportStripeFailure('closing an open checkout', res.failure)
    return false
  }))
  return closed.every(Boolean)
}

/**
 * Records a paid checkout. Returns 'ended' without changing anything if that
 * subscription is no longer live (an old success link, or a late webhook) or
 * the user isn't Beam's: other products share this Stripe account. 'unknown'
 * means Stripe couldn't confirm it, and nothing was changed. A signed webhook
 * is trusted without that, unless another customer is already on record.
 */
export async function recordPaidCheckout(
  env: Env,
  paid: { userId: string; customerId: string; subscriptionId: string },
  trusted: boolean
): Promise<'pro' | 'ended' | 'unknown'> {
  const user = await env.DB.prepare('SELECT stripe_customer_id FROM users WHERE id = ?')
    .bind(paid.userId).first<{ stripe_customer_id: string | null }>()
  if (!user) return 'ended'

  const subscriptions = await listSubscriptions(env, paid.customerId)
  if (!subscriptions && !trusted) return 'unknown'
  const live = subscriptions?.filter(sub => subscriptionKeepsPro(sub.status))
  if (live && !live.some(sub => sub.id === paid.subscriptionId)) return 'ended'
  const duplicate = (live?.length ?? 0) > 1

  // A checkout opened before customers were shared can belong to a second one.
  // Keep the first if it is still paying, or it would vanish from Beam.
  const recorded = user.stripe_customer_id
  if (recorded && recorded !== paid.customerId) {
    const recordedSubscriptions = await listSubscriptions(env, recorded)
    if (!recordedSubscriptions) {
      reportStripeFailure('subscription lookup', `could not check user ${paid.userId} for another subscription`)
      return 'unknown'
    }
    const other = pickLiveSubscription(recordedSubscriptions, null)
    if (other) {
      reportStripeFailure('single-subscription check', `user ${paid.userId} pays for ${other.id} and ${paid.subscriptionId}`)
      await savePlan(env, paid.userId, other.id)
      return 'pro'
    }
  }
  if (duplicate) reportStripeFailure('single-subscription check', `user ${paid.userId} pays for ${live!.map(sub => sub.id).join(' and ')}`)

  await env.DB.prepare(
    'UPDATE users SET plan = ?, stripe_customer_id = ?, stripe_subscription_id = ?, updated_at = ? WHERE id = ?'
  ).bind('pro', paid.customerId, paid.subscriptionId, new Date().toISOString(), paid.userId).run()
  return 'pro'
}

/** A subscription changed or ended: set the plan from what the customer still pays for. */
export async function applySubscriptionChange(env: Env, changed: { id: string; customer: string; status: string }): Promise<void> {
  const user = await env.DB.prepare('SELECT id, stripe_subscription_id FROM users WHERE stripe_customer_id = ?')
    .bind(changed.customer).first<{ id: string; stripe_subscription_id: string | null }>()
  if (!user) return

  const subscriptions = await listSubscriptions(env, changed.customer)
  if (subscriptions) return savePlan(env, user.id, pickLiveSubscription(subscriptions, user.stripe_subscription_id)?.id ?? null)

  // Stripe can't be asked, so go by the event, unless it ends a subscription
  // other than the one on record.
  if (subscriptionKeepsPro(changed.status)) return savePlan(env, user.id, changed.id)
  if (!user.stripe_subscription_id || user.stripe_subscription_id === changed.id) return savePlan(env, user.id, null)
}
