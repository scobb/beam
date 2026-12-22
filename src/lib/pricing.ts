import type { Env } from '../types'

/**
 * Pro pricing for new subscriptions. Customers who subscribed earlier stay on
 * the price they signed up for, so pages about an existing subscription must
 * show the amount Stripe reports (see describeSubscriptionPrice), not these.
 *
 * test/public-pricing-copy.test.ts fails if a public page still quotes the old price.
 */
export const PRO_MONTHLY_USD = 9
export const PRO_ANNUAL_USD = 90

export type BillingInterval = 'month' | 'year'

export const LIVE_PRICE_IDS: Record<BillingInterval, string> = {
  month: 'price_1UpHVBRhEblTFzoxXJsYDebb',
  year: 'price_1UpHVCRhEblTFzox0sUg690U',
}

/** Live Stripe prices. Outside production, the environment may name its own test-mode ones. */
export function proPriceId(env: Env, interval: BillingInterval): string {
  if (env.ENVIRONMENT === 'production') return LIVE_PRICE_IDS[interval]
  const override = interval === 'year' ? env.STRIPE_PRO_ANNUAL_PRICE_ID : env.STRIPE_PRO_MONTHLY_PRICE_ID
  return override?.trim() || LIVE_PRICE_IDS[interval]
}

/**
 * Null unless the customer picked one. A missing choice counts as none: billing
 * pages opened before December 2026 send none and promised $5/month.
 */
export function parseBillingInterval(raw: unknown): BillingInterval | null {
  return raw === 'month' || raw === 'year' ? raw : null
}

export interface StripePrice {
  unit_amount?: number | null
  currency?: string
  recurring?: { interval?: string } | null
}

/** What an existing subscriber pays, e.g. "$5/month"; null if Stripe didn't say. */
export function describeSubscriptionPrice(price: StripePrice | undefined): string | null {
  const interval = price?.recurring?.interval
  if (typeof price?.unit_amount !== 'number' || !price.currency || !interval) return null
  const amount = price.unit_amount / 100
  const formatted = new Intl.NumberFormat('en-US', {
    style: 'currency',
    currency: price.currency.toUpperCase(),
    minimumFractionDigits: Number.isInteger(amount) ? 0 : 2,
  }).format(amount)
  return `${formatted}/${interval}`
}
