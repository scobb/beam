import { Hono } from 'hono'
import type { Env, AuthUser } from '../types'
import { dashboardPage, escHtml } from './dashboard'
import { createApiKey, hashApiKey } from '../lib/apiKeys'
import { getPublicBaseUrl } from '../lib/publicUrl'
import { normalizeLaunchOfferCode, resolveLaunchOffer } from '../lib/launchOffers'
import { describeSubscriptionPrice, parseBillingInterval, proPriceId, PRO_ANNUAL_USD, PRO_MONTHLY_USD } from '../lib/pricing'
import {
  applySubscriptionChange, closeOpenCheckouts, ensureCustomer, listSubscriptions, needsSettling, pickLiveSubscription,
  recordPaidCheckout, reportStripeFailure, savePlan, stripeRequest,
} from '../lib/stripeBilling'

const billing = new Hono<{ Bindings: Env; Variables: { user: AuthUser } }>()

function offerErrorMessage(error: string): string {
  if (error === 'invalid') return 'This launch offer code is not recognized. Please review the offer details and try again.'
  if (error === 'expired') return `This launch offer has expired. You can still upgrade to Pro at the standard price: $${PRO_MONTHLY_USD}/month or $${PRO_ANNUAL_USD}/year.`
  return ''
}

// The portal route used to redirect back here without a word when it failed, so
// "Manage Subscription" looked like a dead button. Always say what went wrong.
function portalErrorMessage(error: string): string {
  if (error === 'no_customer') return 'This account has no Stripe subscription on file, so there is nothing to manage here. If you are being billed for Beam, please contact support and we will sort it out.'
  if (error === 'stripe') return 'We could not open the subscription portal just now. Please try again in a moment, or contact support if you need to change or cancel your subscription.'
  return ''
}

// Stripe's own error text can name the account and the API key, so customers
// get a fixed sentence and the detail goes to the logs and Sentry.
function checkoutErrorMessage(error: string): string {
  if (error === 'stripe') return 'We could not start checkout just now. Please try again in a moment, or contact support if the problem continues.'
  if (error === 'already_pro') return 'This account is already on Pro, so there is nothing to upgrade.'
  if (error === 'unsettled') return 'You already have a Beam subscription with an unpaid bill. Use Manage Subscription to pay or cancel it before starting a new one.'
  if (error === 'interval') return 'Please choose monthly or yearly billing to upgrade.'
  return ''
}

// ── Billing page (/dashboard/billing) ────────────────────────────────────────

billing.get('/dashboard/billing', async (c) => {
  const user = c.get('user')
  const apiKeyFlashId = c.req.query('api_key_flash') ?? ''
  const apiKeyRevoked = c.req.query('api_key_revoked') === '1'
  const requestedOfferCode = normalizeLaunchOfferCode(c.req.query('offer'))
  const offerError = offerErrorMessage(c.req.query('offer_error') ?? '')
  const portalError = portalErrorMessage(c.req.query('portal_error') ?? '')
    || checkoutErrorMessage(c.req.query('checkout_error') ?? '')
  let generatedApiKey: string | null = null

  // Fetch fresh plan + subscription data from DB (JWT may be stale after upgrade)
  const dbUser = await c.env.DB.prepare(
    'SELECT plan, stripe_customer_id, stripe_subscription_id, api_key, first_touch_offer_code, checkout_offer_status FROM users WHERE id = ?'
  ).bind(user.sub).first<{
    plan: string
    stripe_customer_id: string | null
    stripe_subscription_id: string | null
    api_key: string | null
    first_touch_offer_code: string | null
    checkout_offer_status: string | null
  }>()

  let plan = dbUser?.plan ?? 'free'
  const stripeCustomerId = dbUser?.stripe_customer_id ?? null
  const hasApiKey = dbUser?.api_key !== null && dbUser?.api_key !== undefined
  const checkoutOfferStatus = dbUser?.checkout_offer_status ?? null

  if (apiKeyFlashId) {
    const flashKey = `billing:api-key:${user.sub}:${apiKeyFlashId}`
    const flashValue = await c.env.KV.get(flashKey)
    if (flashValue) {
      generatedApiKey = flashValue
      await c.env.KV.delete(flashKey)
    }
  }

  // Sync plan from Stripe if user has a customer ID (handles stale DB state when webhook is not configured)
  let subscriptionPrice: string | null = null
  let hasUnsettledSubscription = false
  const subscriptions = stripeCustomerId ? await listSubscriptions(c.env, stripeCustomerId) : null
  if (subscriptions) { // null: Stripe couldn't say, so keep the plan on record
    const live = pickLiveSubscription(subscriptions, dbUser?.stripe_subscription_id)
    subscriptionPrice = describeSubscriptionPrice(live?.items?.data?.[0]?.price)
    hasUnsettledSubscription = !live && subscriptions.some(sub => needsSettling(sub.status))
    // Pro with no subscription on record was granted by hand, so nothing has ended.
    const grantedPro = plan === 'pro' && !dbUser?.stripe_subscription_id
    if (live ? plan !== 'pro' : plan === 'pro' && !grantedPro) {
      await savePlan(c.env, user.sub, live?.id ?? null)
      plan = live ? 'pro' : 'free'
    }
  }

  const isPro = plan === 'pro'

  // Monthly pageview count across all user sites
  const now = new Date()
  const monthStart = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1)).toISOString()
  const monthEnd = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 1)).toISOString()

  const sites = await c.env.DB.prepare(
    'SELECT id FROM sites WHERE user_id = ?'
  ).bind(user.sub).all<{ id: string }>()

  let monthlyPageviews = 0
  const siteIds = (sites.results ?? []).map(s => s.id)
  if (siteIds.length > 0) {
    const placeholders = siteIds.map(() => '?').join(',')
    const countResult = await c.env.DB.prepare(
      `SELECT COUNT(*) as count FROM pageviews WHERE site_id IN (${placeholders}) AND timestamp >= ? AND timestamp < ?`
    ).bind(...siteIds, monthStart, monthEnd).first<{ count: number }>()
    monthlyPageviews = countResult?.count ?? 0
  }

  const limit = isPro ? 500000 : 50000
  const pct = Math.min(100, Math.round((monthlyPageviews / limit) * 100))
  const barColor = pct >= 95 ? 'bg-red-500' : pct >= 80 ? 'bg-yellow-400' : 'bg-green-500'
  const storedOfferCode = normalizeLaunchOfferCode(dbUser?.first_touch_offer_code)
  const resolvedOffer = resolveLaunchOffer(requestedOfferCode ?? storedOfferCode)
  const activeOffer = resolvedOffer.status === 'valid' ? resolvedOffer.offer : null
  const offerHiddenInput = activeOffer
    ? `<input type="hidden" name="offer" value="${escHtml(activeOffer.code)}" />`
    : ''

  const content = `
    <div class="p-4 sm:p-8 max-w-2xl">
      <h1 class="text-2xl font-bold text-gray-900 mb-6">Billing</h1>

      ${portalError ? `
        <div role="alert" class="mb-4 rounded-xl border border-red-200 bg-red-50 px-4 py-3 text-sm text-red-900">
          ${escHtml(portalError)}
        </div>
      ` : ''}

      ${offerError ? `
        <div class="mb-4 rounded-xl border border-amber-200 bg-amber-50 px-4 py-3 text-sm text-amber-900">
          ${escHtml(offerError)}
        </div>
      ` : ''}

      ${(!isPro && activeOffer) ? `
        <div class="mb-4 rounded-xl border border-fuchsia-200 bg-fuchsia-50 px-4 py-4">
          <p class="text-sm font-semibold text-fuchsia-900">${escHtml(activeOffer.headline)}: ${escHtml(activeOffer.discountSummary)}</p>
          <p class="mt-1 text-sm text-fuchsia-800">${escHtml(activeOffer.termsSummary)}</p>
          <p class="mt-1 text-xs text-fuchsia-700">Promo code for checkout: <code class="rounded bg-fuchsia-100 px-1.5 py-0.5">${escHtml(activeOffer.promoCode)}</code></p>
          ${(checkoutOfferStatus === 'pending_manual') ? '<p class="mt-2 text-xs text-fuchsia-700">If Stripe does not apply it automatically, enter this promo code in checkout.</p>' : ''}
        </div>
      ` : ''}

      <!-- Current plan card -->
      <div class="bg-white rounded-xl border border-gray-200 p-6 mb-4">
        <div class="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-4 mb-5">
          <div>
            <p class="text-sm text-gray-500">Current Plan</p>
            <p class="text-xl font-bold text-gray-900 mt-0.5">${isPro ? 'Pro' : 'Free'}</p>
            ${isPro
              ? `<p class="text-sm text-gray-500">${subscriptionPrice ? `${escHtml(subscriptionPrice)} · ` : ''}Unlimited sites · 500K pageviews/mo</p>`
              : '<p class="text-sm text-gray-500">1 site · 50,000 pageviews/mo</p>'}
          </div>
          ${(isPro || hasUnsettledSubscription) ? `
            <form method="POST" action="/dashboard/billing/portal">
              <button type="submit" class="text-sm text-indigo-600 border border-indigo-200 px-4 py-2 rounded-lg hover:bg-indigo-50 transition">
                Manage Subscription
              </button>
            </form>
          ` : `
            <a href="#upgrade" class="bg-indigo-600 text-white px-5 py-2 rounded-lg text-sm font-medium hover:bg-indigo-700 transition text-center">
              Upgrade to Pro
            </a>
          `}
        </div>

        <!-- Usage bar -->
        <div>
          <div class="flex justify-between text-sm mb-1">
            <span class="text-gray-600">Pageviews this month</span>
            <span class="font-medium text-gray-900">${monthlyPageviews.toLocaleString()} / ${limit.toLocaleString()}</span>
          </div>
          <div class="w-full bg-gray-100 rounded-full h-2">
            <div class="${barColor} h-2 rounded-full" style="width: ${pct}%"></div>
          </div>
          ${!isPro && pct >= 90 ? `
            <p class="text-sm text-yellow-700 bg-yellow-50 border border-yellow-200 rounded-lg px-3 py-2 mt-3">
              You're at ${pct}% of your monthly limit.
              <a href="/dashboard/billing" class="font-medium underline">Upgrade to Pro</a> for 500K pageviews/month.
            </p>
          ` : ''}
        </div>
      </div>

      ${isPro ? `
        <div class="bg-white rounded-xl border border-gray-200 p-6 mb-4">
          <div class="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-3">
            <div>
              <h2 class="text-lg font-semibold text-gray-900">API Access</h2>
              <p class="text-sm text-gray-500 mt-1">Use Beam's JSON API for scripted reporting and custom dashboards.</p>
            </div>
            <a href="/docs/api" class="text-sm text-indigo-600 hover:underline">View API docs</a>
          </div>

          ${generatedApiKey ? `
            <div class="mt-4 rounded-lg border border-green-200 bg-green-50 p-4">
              <p class="text-sm font-medium text-green-900">Your new API key (shown once):</p>
              <code class="block mt-2 overflow-x-auto rounded bg-green-100 px-3 py-2 text-xs text-green-950">${escHtml(generatedApiKey)}</code>
              <p class="mt-2 text-xs text-green-800">Store this key now. For security, Beam only shows it once.</p>
            </div>
          ` : ''}

          ${apiKeyRevoked ? `
            <p class="mt-4 rounded-lg border border-gray-200 bg-gray-50 px-3 py-2 text-sm text-gray-700">
              API key revoked. Generate a new key when you are ready.
            </p>
          ` : ''}

          <p class="mt-4 text-sm text-gray-600">
            Status:
            <span class="font-medium text-gray-900">${hasApiKey ? 'Active API key on file' : 'No API key generated yet'}</span>
          </p>

          <div class="mt-4 flex flex-col sm:flex-row sm:items-center gap-3">
            <form method="POST" action="/dashboard/billing/api-key/generate">
              <button type="submit" class="bg-indigo-600 text-white px-4 py-2 rounded-lg text-sm font-medium hover:bg-indigo-700 transition">
                ${hasApiKey ? 'Regenerate API Key' : 'Generate API Key'}
              </button>
            </form>
            ${hasApiKey ? `
              <form method="POST" action="/dashboard/billing/api-key/revoke">
                <button type="submit" class="text-sm text-red-600 border border-red-200 px-4 py-2 rounded-lg hover:bg-red-50 transition">
                  Revoke API Key
                </button>
              </form>
            ` : ''}
          </div>
        </div>
      ` : ''}

      <!-- Upgrade CTA (free users only) -->
      ${!isPro ? `
        <div id="upgrade" class="bg-gradient-to-br from-indigo-50 to-purple-50 rounded-xl border border-indigo-100 p-6">
          <h2 class="text-lg font-semibold text-gray-900 mb-1">Upgrade to Pro</h2>
          <p class="text-sm text-gray-500 mb-4">Unlock unlimited sites and 500K pageviews/month for $${PRO_MONTHLY_USD}/month, or $${PRO_ANNUAL_USD}/year (2 months free).</p>
          <ul class="text-sm text-gray-700 space-y-1.5 mb-5">
            <li>&#10003; Unlimited sites</li>
            <li>&#10003; 500,000 pageviews / month</li>
            <li>&#10003; Priority support</li>
            <li>&#10003; Cancel anytime</li>
          </ul>
          <div class="flex flex-col sm:flex-row gap-3">
            <form method="POST" action="/dashboard/billing/checkout">
              ${offerHiddenInput}
              <input type="hidden" name="interval" value="month" />
              <button type="submit" class="w-full bg-indigo-600 text-white hover:bg-indigo-700 px-6 py-2.5 rounded-lg text-sm font-semibold transition">
                Pay monthly: $${PRO_MONTHLY_USD}/month
              </button>
            </form>
            <form method="POST" action="/dashboard/billing/checkout">
              ${offerHiddenInput}
              <input type="hidden" name="interval" value="year" />
              <button type="submit" class="w-full bg-white border border-indigo-600 text-indigo-700 hover:bg-indigo-50 px-6 py-2.5 rounded-lg text-sm font-semibold transition">
                Pay yearly: $${PRO_ANNUAL_USD}/year
              </button>
            </form>
          </div>
          <p class="text-xs text-gray-500 mt-2">Cancel anytime. You keep Pro until the end of the month or year you paid for.</p>
        </div>
      ` : ''}
    </div>`

  return dashboardPage(c, 'Billing', '/dashboard/billing', content)
})

billing.post('/dashboard/billing/api-key/generate', async (c) => {
  const user = c.get('user')
  const dbUser = await c.env.DB.prepare(
    'SELECT plan FROM users WHERE id = ?'
  ).bind(user.sub).first<{ plan: string }>()

  if ((dbUser?.plan ?? 'free') !== 'pro') {
    return c.redirect('/dashboard/billing', 303)
  }

  const rawApiKey = createApiKey()
  const hashedApiKey = await hashApiKey(rawApiKey)
  const now = new Date().toISOString()

  await c.env.DB.prepare(
    'UPDATE users SET api_key = ?, updated_at = ? WHERE id = ?'
  ).bind(hashedApiKey, now, user.sub).run()

  const flashId = crypto.randomUUID()
  await c.env.KV.put(`billing:api-key:${user.sub}:${flashId}`, rawApiKey, { expirationTtl: 300 })

  return c.redirect(`/dashboard/billing?api_key_flash=${encodeURIComponent(flashId)}`, 303)
})

billing.post('/dashboard/billing/api-key/revoke', async (c) => {
  const user = c.get('user')
  const now = new Date().toISOString()
  await c.env.DB.prepare(
    'UPDATE users SET api_key = NULL, updated_at = ? WHERE id = ?'
  ).bind(now, user.sub).run()

  return c.redirect('/dashboard/billing?api_key_revoked=1', 303)
})

// ── Create Stripe Checkout Session (/dashboard/billing/checkout) ──────────────

billing.post('/dashboard/billing/checkout', async (c) => {
  const user = c.get('user')
  const baseUrl = getPublicBaseUrl(c.env)
  const nowIso = new Date().toISOString()
  const dbUser = await c.env.DB.prepare(
    'SELECT plan, stripe_customer_id, stripe_subscription_id, first_touch_offer_code FROM users WHERE id = ?'
  ).bind(user.sub).first<{ plan: string; stripe_customer_id: string | null; stripe_subscription_id: string | null; first_touch_offer_code: string | null }>()

  // Pro with no subscription on record was granted by hand; there is nothing to buy.
  if (dbUser?.plan === 'pro' && !dbUser.stripe_subscription_id) return c.redirect('/dashboard/billing?checkout_error=already_pro', 303)

  const body = await c.req.parseBody()
  const interval = parseBillingInterval(body.interval)
  if (!interval) return c.redirect('/dashboard/billing?checkout_error=interval', 303)

  const requestedOfferCode = normalizeLaunchOfferCode(typeof body.offer === 'string' ? body.offer : null)
  const fallbackOfferCode = normalizeLaunchOfferCode(dbUser?.first_touch_offer_code)
  const offer = resolveLaunchOffer(requestedOfferCode ?? fallbackOfferCode)

  // Only an offer sent with this request can stop checkout. One remembered from
  // signup that has since ended is ignored, or that account could never upgrade.
  if (requestedOfferCode && (offer.status === 'invalid' || offer.status === 'expired')) {
    await c.env.DB.prepare(
      'UPDATE users SET checkout_offer_code = ?, checkout_offer_status = ?, checkout_offer_applied_at = ?, updated_at = ? WHERE id = ?'
    ).bind(offer.code, offer.status, nowIso, nowIso, user.sub).run()
    return c.redirect(`/dashboard/billing?offer_error=${offer.status}`, 303)
  }

  // One person, one subscription. Ask Stripe, because the plan on record can lag
  // behind it, and close checkouts left open in other tabs so they can't be paid too.
  let customerId = await ensureCustomer(c.env, { id: user.sub, email: user.email }, dbUser?.stripe_customer_id ?? null)
  if (customerId === undefined) return c.redirect('/dashboard/billing?checkout_error=stripe', 303)
  if (customerId) {
    if (!await closeOpenCheckouts(c.env, customerId)) return c.redirect('/dashboard/billing?checkout_error=stripe', 303)
    const subscriptions = await listSubscriptions(c.env, customerId)
    if (!subscriptions) {
      reportStripeFailure('subscription lookup', 'could not check for an existing subscription before checkout')
      return c.redirect('/dashboard/billing?checkout_error=stripe', 303)
    }
    const live = pickLiveSubscription(subscriptions, dbUser?.stripe_subscription_id)
    if (live) {
      await savePlan(c.env, user.sub, live.id)
      return c.redirect('/dashboard/billing?checkout_error=already_pro', 303)
    }
    if (subscriptions.some(sub => needsSettling(sub.status))) return c.redirect('/dashboard/billing?checkout_error=unsettled', 303)
    if (dbUser?.plan === 'pro') await savePlan(c.env, user.sub, null) // Beam missed it ending
  }

  const params = new URLSearchParams({
    'mode': 'subscription',
    'line_items[0][price]': proPriceId(c.env, interval),
    'line_items[0][quantity]': '1',
    'client_reference_id': user.sub,
    'success_url': `${baseUrl}/dashboard/billing/success?session_id={CHECKOUT_SESSION_ID}`,
    'cancel_url': `${baseUrl}/dashboard/billing`,
    // The Stripe account is shared with other products and has another name.
    'branding_settings[display_name]': 'Beam',
  })

  // Null means the key may not create customers (already reported). Still sell.
  const setCustomer = () => customerId ? params.set('customer', customerId) : params.set('customer_email', user.email)
  setCustomer()

  let checkoutOfferStatus: string | null = null
  if (offer.status === 'valid' && offer.offer) {
    params.set('metadata[launch_offer_code]', offer.offer.code)
    params.set('metadata[launch_offer_promo_code]', offer.offer.promoCode)

    const autoApplyPromotionId = (c.env.STRIPE_LAUNCH_PROMOTION_CODE_ID ?? '').trim()
    if (autoApplyPromotionId) {
      params.set('discounts[0][promotion_code]', autoApplyPromotionId)
      checkoutOfferStatus = 'applied'
    } else {
      params.set('allow_promotion_codes', 'true')
      params.set('custom_text[submit][message]', `Launch offer: enter promo code ${offer.offer.promoCode} if Stripe does not auto-apply the discount.`)
      checkoutOfferStatus = 'pending_manual'
    }
  }

  const createSession = () => stripeRequest<{ url: string }>(c.env, 'checkout/sessions', { method: 'POST', params })
  let session = await createSession()
  if (session.customerMissing && customerId) {
    customerId = await ensureCustomer(c.env, { id: user.sub, email: user.email }, customerId, true)
    if (customerId === undefined) return c.redirect('/dashboard/billing?checkout_error=stripe', 303)
    params.delete('customer')
    setCustomer()
    session = await createSession()
  }
  const checkoutUrl = session.ok ? session.body.url : undefined
  if (!checkoutUrl) {
    reportStripeFailure('checkout session', session.failure)
    return c.redirect('/dashboard/billing?checkout_error=stripe', 303)
  }

  if (offer.status === 'valid' && offer.offer) {
    await c.env.DB.prepare(
      'UPDATE users SET checkout_offer_code = ?, checkout_offer_status = ?, checkout_offer_applied_at = ?, updated_at = ? WHERE id = ?'
    ).bind(offer.offer.code, checkoutOfferStatus, nowIso, nowIso, user.sub).run()
  }

  return c.redirect(checkoutUrl, 303)
})

// ── Stripe Billing Portal (manage subscription) ───────────────────────────────

billing.post('/dashboard/billing/portal', async (c) => {
  const user = c.get('user')
  const baseUrl = getPublicBaseUrl(c.env)

  const dbUser = await c.env.DB.prepare(
    'SELECT stripe_customer_id FROM users WHERE id = ?'
  ).bind(user.sub).first<{ stripe_customer_id: string | null }>()

  if (!dbUser?.stripe_customer_id) {
    return c.redirect('/dashboard/billing?portal_error=no_customer', 303)
  }

  const params = new URLSearchParams({
    'customer': dbUser.stripe_customer_id,
    'return_url': `${baseUrl}/dashboard/billing`,
  })

  const portal = await stripeRequest<{ url: string }>(c.env, 'billing_portal/sessions', { method: 'POST', params })
  const portalUrl = portal.ok ? portal.body.url : undefined
  if (!portalUrl) {
    // Stripe's message names the cause (e.g. a restricted key missing a
    // permission), so make sure it reaches the logs and Sentry.
    reportStripeFailure('billing portal session', portal.failure)
    return c.redirect('/dashboard/billing?portal_error=stripe', 303)
  }

  return c.redirect(portalUrl, 303)
})

// ── Success page (/dashboard/billing/success) ────────────────────────────────

billing.get('/dashboard/billing/success', async (c) => {
  const user = c.get('user')
  const sessionId = c.req.query('session_id')
  let syncedToPro = false

  if (sessionId) {
    const { ok, body: session } = await stripeRequest<{
      payment_status: string
      customer: string | null
      subscription: string | null
      client_reference_id: string | null
    }>(c.env, `checkout/sessions/${encodeURIComponent(sessionId)}`)
    if (ok && session.payment_status === 'paid' && session.client_reference_id && session.customer && session.subscription) {
      const result = await recordPaidCheckout(c.env, {
        // Beam always sets this. Other products share the account and may not.
        userId: session.client_reference_id,
        customerId: session.customer,
        subscriptionId: session.subscription,
      }, false)
      // An old link: that subscription has ended, so don't claim it is active.
      if (result === 'ended') return c.redirect('/dashboard/billing', 303)
      syncedToPro = result === 'pro'
    }
  }

  const content = `
    <div class="p-8 max-w-lg">
      <div class="bg-white rounded-xl border border-gray-200 p-10 text-center">
        <div class="text-5xl mb-4">&#127881;</div>
        <h1 class="text-2xl font-bold text-gray-900 mb-2">You're on Pro!</h1>
        <p class="text-gray-500 mb-6">
          ${syncedToPro
            ? 'Your subscription is active and your plan has been upgraded. Enjoy unlimited sites and 500K pageviews/month.'
            : 'Your payment was received. Your plan should update shortly — refresh the billing page if it hasn\'t changed.'}
        </p>
        <a href="/dashboard" class="bg-indigo-600 text-white px-6 py-2.5 rounded-lg text-sm font-semibold hover:bg-indigo-700 transition">
          Go to Dashboard
        </a>
      </div>
    </div>`
  return dashboardPage(c, 'Welcome to Pro!', '/dashboard/billing', content)
})

// ── Stripe webhook (/api/webhooks/stripe) ─────────────────────────────────────

billing.post('/api/webhooks/stripe', async (c) => {
  const signature = c.req.header('stripe-signature') ?? ''
  const webhookSecret = c.env.STRIPE_WEBHOOK_SECRET
  const body = await c.req.text()

  // Require webhook secret — fail closed if not configured
  if (!webhookSecret) {
    return new Response('Webhook not configured', { status: 500 })
  }
  const valid = await verifyStripeSignature(body, signature, webhookSecret)
  if (!valid) {
    return new Response('Invalid signature', { status: 400 })
  }

  let event: StripeEvent
  try {
    event = JSON.parse(body) as StripeEvent
  } catch {
    return new Response('Invalid JSON', { status: 400 })
  }

  if (event.type === 'checkout.session.completed') {
    const session = event.data.object as CheckoutSession
    const userId = session.client_reference_id
    const customerId = session.customer
    const subscriptionId = session.subscription

    if (userId && customerId && subscriptionId) {
      const result = await recordPaidCheckout(c.env, { userId, customerId, subscriptionId }, true)
      if (result === 'unknown') return new Response('Try again later', { status: 503 }) // Stripe resends it
    }
  } else if (event.type === 'customer.subscription.deleted' || event.type === 'customer.subscription.updated') {
    const sub = event.data.object as Subscription
    await applySubscriptionChange(c.env, { ...sub, status: event.type === 'customer.subscription.deleted' ? 'canceled' : sub.status })
  }

  return new Response(null, { status: 200 })
})

// ── Stripe HMAC-SHA256 signature verification ─────────────────────────────────

async function verifyStripeSignature(body: string, signature: string, secret: string): Promise<boolean> {
  const parts = signature.split(',')
  const t = parts.find(p => p.startsWith('t='))?.slice(2)
  const v1 = parts.find(p => p.startsWith('v1='))?.slice(3)
  if (!t || !v1) return false

  // Reject events older than 300 seconds to prevent replay attacks
  const eventTime = parseInt(t, 10)
  if (isNaN(eventTime) || Math.abs(Math.floor(Date.now() / 1000) - eventTime) > 300) return false

  const payload = `${t}.${body}`
  const encoder = new TextEncoder()
  const key = await crypto.subtle.importKey(
    'raw',
    encoder.encode(secret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['verify']
  )
  // Decode v1 hex to bytes for timing-safe verify
  const expectedBytes = new Uint8Array(v1.match(/.{2}/g)?.map(h => parseInt(h, 16)) ?? [])
  return crypto.subtle.verify('HMAC', key, expectedBytes, encoder.encode(payload))
}

// ── Stripe event types ────────────────────────────────────────────────────────

interface StripeEvent {
  type: string
  data: { object: unknown }
}

interface CheckoutSession {
  client_reference_id: string | null
  customer: string | null
  subscription: string | null
}

interface Subscription {
  id: string
  customer: string
  status: string
}

export { billing }
