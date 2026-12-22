import { Hono } from 'hono'
import type { Env, AuthUser } from '../types'
import { PRO_ANNUAL_USD, PRO_MONTHLY_USD } from '../lib/pricing'
import { getPublicBaseUrl, publicHost } from '../lib/publicUrl'

const BEAM_SITE_ID_FALLBACK = 'dfa32f6b-0775-43df-a2c4-eb23787e5f03'

const app = new Hono<{ Bindings: Env; Variables: { user: AuthUser } }>()

function nav(): string {
  return `
  <nav class="border-b border-gray-100">
    <div class="max-w-3xl mx-auto px-6 py-4 flex items-center justify-between">
      <a href="/" class="text-xl font-bold text-indigo-600">Beam</a>
      <div class="flex items-center gap-4">
        <a href="/login" class="text-sm text-gray-600 hover:text-gray-900">Log in</a>
        <a href="/signup" class="text-sm bg-indigo-600 text-white px-4 py-2 rounded-lg hover:bg-indigo-700">Get Started</a>
      </div>
    </div>
  </nav>`
}

function footer(): string {
  return `
  <footer class="border-t border-gray-100 py-10">
    <div class="max-w-3xl mx-auto px-6 flex flex-col md:flex-row items-center justify-between gap-4 text-sm text-gray-400">
      <span>&copy; ${new Date().getFullYear()} Keylight Digital LLC. All rights reserved.</span>
      <div class="flex flex-wrap items-center justify-center md:justify-end gap-x-6 gap-y-2">
        <a href="/about" class="hover:text-gray-600">About</a>
        <a href="/privacy" class="hover:text-gray-600">Privacy Policy</a>
        <a href="/terms" class="hover:text-gray-600">Terms</a>
        <a href="/signup" class="hover:text-gray-600">Sign up</a>
        <a href="/login" class="hover:text-gray-600">Log in</a>
      </div>
    </div>
  </footer>`
}

app.get('/privacy', (c) => {
  const BEAM_SITE_ID = c.env.BEAM_SELF_SITE_ID ?? BEAM_SITE_ID_FALLBACK
  const baseUrl = getPublicBaseUrl(c.env)
  const baseHost = publicHost(baseUrl)
  const html = `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>Privacy Policy — Beam</title>
  <meta name="description" content="Beam's privacy policy: what data we collect, what we don't collect, and how we keep your visitors' data private." />
  <meta property="og:title" content="Privacy Policy — Beam" />
  <meta property="og:description" content="Beam's privacy policy: what data we collect, what we don't collect, and how we keep your visitors' data private." />
  <meta property="og:type" content="website" />
  <meta property="og:url" content="${baseUrl}/privacy" />
  <meta name="robots" content="index, follow" />
  <link rel="canonical" href="${baseUrl}/privacy" />
  <script src="https://cdn.tailwindcss.com"></script>
  <script defer src="${baseUrl}/js/beam.js" data-site-id="${BEAM_SITE_ID}"></script>
</head>
<body class="bg-white text-gray-900 antialiased">

${nav()}

<main class="max-w-3xl mx-auto px-6 py-16">
  <h1 class="text-4xl font-extrabold mb-3">Privacy Policy</h1>
  <p class="text-gray-500 text-sm mb-12">Effective date: December 22, 2026 &middot; Keylight Digital LLC</p>

  <div class="prose prose-gray max-w-none space-y-10 text-gray-700 leading-relaxed">

    <section>
      <h2 class="text-2xl font-bold text-gray-900 mb-4">The short version</h2>
      <p>Beam is a privacy-first analytics service. We built it specifically to avoid the privacy problems that come with tools like Google Analytics. Here's what that means in practice:</p>
      <ul class="mt-4 space-y-2 list-disc list-inside">
        <li>We <strong>set no cookies on your site</strong>. Our own website uses two, <a href="#cookies" class="text-indigo-600 hover:underline">described below</a>.</li>
        <li>Beam's analytics <strong>never store IP addresses</strong>. They keep a one-way visitor hash that changes every day instead. Separately, our error and performance monitoring keeps technical details of some requests, including IP addresses, <a href="#monitoring" class="text-indigo-600 hover:underline">as described below</a>.</li>
        <li>Beam's analytics <strong>cannot follow a visitor</strong> from one day to the next, or from one website to another.</li>
        <li>We <strong>do not sell data</strong> to anyone, ever.</li>
        <li>Your site's analytics data belongs to you.</li>
      </ul>
    </section>

    <section>
      <h2 class="text-2xl font-bold text-gray-900 mb-4">What Beam collects from your visitors</h2>
      <p>When a visitor loads a page on your site with the Beam snippet installed, the following data is sent to our servers and stored in your analytics:</p>
      <ul class="mt-4 space-y-2 list-disc list-inside">
        <li><strong>Page path</strong> — the URL path visited (e.g., <code>/blog/my-post</code>), not the full URL</li>
        <li><strong>Referrer</strong> — the address of the page the visitor came from (e.g., <code>https://www.google.com/</code>), if the browser provides it</li>
        <li><strong>Campaign tags</strong> — the <code>utm_source</code>, <code>utm_medium</code>, and <code>utm_campaign</code> values in the page URL, if present</li>
        <li><strong>Country</strong> — derived from Cloudflare's edge network header; never from IP geolocation we perform ourselves</li>
        <li><strong>Device type</strong> — mobile, tablet, or desktop, derived from the User-Agent header</li>
        <li><strong>Browser family</strong> — derived from the User-Agent header (e.g., Chrome, Firefox)</li>
        <li><strong>Screen width</strong> — the raw pixel width from <code>screen.width</code></li>
        <li><strong>Language</strong> — the browser's preferred language (e.g., <code>en-US</code>)</li>
        <li><strong>Timestamp</strong> — when the pageview occurred (UTC)</li>
        <li><strong>Visitor hash</strong> — a one-way hash used to count unique visitors; see "How unique visitors are counted" below</li>
        <li><strong>Custom events</strong> — only if you add them to your site: the event name and any properties you choose to send, along with the page path, referrer, country, browser family, screen width, timestamp, and visitor hash. Please don't send personal information in event properties.</li>
      </ul>
      <p class="mt-4">The snippet reads the screen width, language, time zone, and Do Not Track setting from the browser, and sends no analytics if Do Not Track is on. The time zone is sent with each request but is not stored in your analytics.</p>
      <p class="mt-4">IP addresses are never stored in your analytics. Country is extracted by Cloudflare's infrastructure before the request reaches our application code.</p>
    </section>

    <section id="monitoring">
      <h2 class="text-2xl font-bold text-gray-900 mb-4">Error and performance monitoring</h2>
      <p>To find and fix problems, we use <a href="https://sentry.io" class="text-indigo-600 hover:underline">Sentry</a>, a monitoring service. When something goes wrong, and for a sample of ordinary requests, Sentry receives technical details of the request. These can include the IP address, the browser's User-Agent and other request headers, the address requested on our servers (including anything after the <code>?</code>), the address of the page that made the request, and, on our own website, the <code>beam_first_touch</code> cookie. They do not include your login cookie or the contents of analytics events. This covers loading the Beam script and the requests it sends from your site, as well as visits to our own website.</p>
      <p class="mt-3">This information is kept in Sentry, separately from your analytics. It never appears in your dashboard, and we use it only to keep Beam working and secure, not to count, profile, or follow visitors.</p>
      <p class="mt-3">If Beam records far fewer visits than usual, we also send Sentry pageview totals across all sites, for the browsers we recognize together and for each browser family, and the number of active sites, but no site names, addresses, or visitor details.</p>
    </section>

    <section>
      <h2 class="text-2xl font-bold text-gray-900 mb-4">What Beam's analytics do NOT store</h2>
      <ul class="mt-4 space-y-2 list-disc list-inside">
        <li>IP addresses (used to compute the daily visitor hash and, briefly in memory, to limit abusive traffic; our <a href="#monitoring" class="text-indigo-600 hover:underline">monitoring</a> is separate)</li>
        <li>Cookies, or any identifier that links a visitor from one day to the next</li>
        <li>Names, email addresses, or other contact details. We don't ask for or look for these, but page paths, referrers, campaign tags, and event properties are stored as sent, so please keep personal information out of them.</li>
        <li>Cross-site tracking data</li>
        <li>Mouse movements, clicks, or session recordings, other than custom events you add yourself</li>
        <li>Form inputs or on-page behavior beyond the pageview, other than custom events you add yourself</li>
      </ul>
      <p class="mt-4">Because we set no cookies on your site, and the visitor hash changes every day and differs for every site, Beam's analytics cannot follow an individual visitor from one day to the next or across sites. This is a design choice, not a limitation.</p>
    </section>

    <section>
      <h2 class="text-2xl font-bold text-gray-900 mb-4">How unique visitors are counted</h2>
      <p>To count unique visitors, Beam combines the visitor's IP address and browser User-Agent with your site's ID and a random value that changes every day, and keeps only a one-way hash of the result. The IP address and User-Agent are used to compute this hash and are not stored with your analytics.</p>
      <p class="mt-3">The daily random value is deleted after its day ends. Encrypted database backups may retain it for up to 30 days. Because the value changes daily and your site's ID is part of the input, the same person produces a different hash each day and on each website.</p>
    </section>

    <section>
      <h2 class="text-2xl font-bold text-gray-900 mb-4">How data is stored</h2>
      <p>Pageview data is stored in <a href="https://developers.cloudflare.com/d1/" class="text-indigo-600 hover:underline">Cloudflare D1</a>, a serverless SQLite database that runs on Cloudflare's global network. Cloudflare encrypts data at rest and in transit.</p>
      <p class="mt-3">All infrastructure is managed by Keylight Digital LLC. These service providers help us run Beam:</p>
      <ul class="mt-4 space-y-2 list-disc list-inside">
        <li><strong>Cloudflare</strong> — hosting, network, and storage</li>
        <li><strong>Sentry</strong> — <a href="#monitoring" class="text-indigo-600 hover:underline">error and performance monitoring</a></li>
        <li><strong>Resend</strong> — email delivery, including traffic alerts</li>
        <li><strong>Stripe</strong> — payments for Pro subscriptions; receives your email address and account ID</li>
      </ul>
      <p class="mt-4">Pages on our own website also load scripts from the Tailwind and jsDelivr content delivery networks, which receive the IP address of anyone viewing those pages. The Beam snippet on your site does not load them.</p>
    </section>

    <section>
      <h2 class="text-2xl font-bold text-gray-900 mb-4">Data retention</h2>
      <p>We keep your analytics data until you delete the site or close your account. If you request account closure, we will delete the associated analytics data within 30 days. Encrypted database backups may keep copies for up to 30 more days.</p>
      <p class="mt-3">To keep automated traffic out of analytics, we record each pageview or event request that looks automated or lacks details browsers normally send, and keep that record for three months even if the site is deleted: the site's ID, the time, the reason it was flagged, whether it was a pageview or an event, whether we left it out of the analytics, the browser family, and Cloudflare's category for known bots, but no IP address, User-Agent, page address, or visitor hash.</p>
      <p class="mt-3">Pro users can export pageview data from the dashboard. If you are on the free plan and need a copy of your data, email us and we will help.</p>
    </section>

    <section>
      <h2 class="text-2xl font-bold text-gray-900 mb-4">GDPR, CCPA, and PECR compliance</h2>
      <p>Because Beam sets no cookies on your website, stores nothing on the visitor's device, keeps IP addresses out of your analytics, and does not build profiles of individual users, we believe using Beam on your website does not require:</p>
      <ul class="mt-4 space-y-2 list-disc list-inside">
        <li>A cookie consent banner</li>
        <li>A GDPR consent mechanism for analytics</li>
        <li>A PECR opt-out for tracking</li>
      </ul>
      <p class="mt-4">Your analytics contain pageviews, any custom events you add, and a visitor hash that changes daily. They do not contain IP addresses or any identifier that links a visitor across days. The rules that apply to you depend on your site and location, so please check them for your own situation, and take our <a href="#monitoring" class="text-indigo-600 hover:underline">monitoring</a> into account.</p>
      <p class="mt-3">For EU residents using Beam's dashboard (i.e., site owners who have accounts with us): Keylight Digital LLC is the data controller for your account information (listed below). You have the right to access, correct, or delete your account data at any time by contacting us.</p>
    </section>

    <section>
      <h2 class="text-2xl font-bold text-gray-900 mb-4">Account data (for site owners)</h2>
      <p>When you create a Beam account, we collect and store:</p>
      <ul class="mt-4 space-y-2 list-disc list-inside">
        <li>Your email address (used to log in and send service emails)</li>
        <li>A hashed password (we never store plaintext passwords)</li>
        <li>Your sites, goals, settings, API key (hashed), and any historical traffic totals you import, with the file name</li>
        <li>Your Stripe customer and subscription IDs (if you subscribe to Pro; Stripe handles payment data)</li>
        <li>Your subscription status, plan, and any offer used at checkout</li>
        <li>How you first reached our website: the referring site, any referral, campaign, and offer codes in the link, the landing page, and the time of that visit</li>
        <li>Your IP address when you sign up or log in, for up to one hour after your last attempt, to limit repeated attempts</li>
      </ul>
      <p class="mt-4">We use <a href="https://stripe.com" class="text-indigo-600 hover:underline">Stripe</a> to process payments for Pro subscriptions. Stripe does not receive your visitors' analytics data. Resend delivers our emails. Traffic alerts contain your site's name, pageview totals, dates, and top referrer, but not individual visitor records. We do not send weekly summaries. In December 2026 we tested them by sending them to ourselves instead of you; they contained your email address, site names, totals, top page paths, top referrers, and short insights such as goal conversion rates, but not individual visitor records. We are also emailed when you sign up, add your first site, and record your first pageview or event.</p>
    </section>

    <section id="cookies">
      <h2 class="text-2xl font-bold text-gray-900 mb-4">Cookies on ${baseHost}</h2>
      <p>Our own website sets two first-party cookies. Neither is set on your site or your visitors' devices by the Beam snippet.</p>
      <ul class="mt-4 space-y-2 list-disc list-inside">
        <li><code>beam_session</code> — keeps you logged in to the dashboard. It is strictly necessary for authentication.</li>
        <li><code>beam_first_touch</code> — remembers how you first reached our website (referring site, any referral, campaign, and offer codes in the link, landing page, and time) for 30 days. If you create an account, we save it with your account so we know which channels bring people to Beam.</li>
      </ul>
      <p class="mt-4">We set no third-party cookies.</p>
    </section>

    <section>
      <h2 class="text-2xl font-bold text-gray-900 mb-4">Data requests</h2>
      <p>To request a copy of your data, request deletion, or ask any privacy-related questions, contact us at:</p>
      <p class="mt-3"><strong>Email:</strong> <a href="mailto:support@beam-privacy.com" class="text-indigo-600 hover:underline">support@beam-privacy.com</a></p>
      <p class="mt-1"><strong>Company:</strong> Keylight Digital LLC</p>
      <p class="mt-3">We will respond within 30 days.</p>
    </section>

    <section>
      <h2 class="text-2xl font-bold text-gray-900 mb-4">Changes to this policy</h2>
      <p>If we make material changes to this policy, we will update the effective date at the top of this page and notify account holders by email. Continuing to use Beam after changes are posted constitutes acceptance of the updated policy.</p>
    </section>

  </div>
</main>

${footer()}

</body>
</html>`
  return c.html(html)
})

app.get('/terms', (c) => {
  const BEAM_SITE_ID = c.env.BEAM_SELF_SITE_ID ?? BEAM_SITE_ID_FALLBACK
  const baseUrl = getPublicBaseUrl(c.env)
  const html = `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>Terms of Service — Beam</title>
  <meta name="description" content="Beam's terms of service: account terms, payment terms, data ownership, acceptable use, and more." />
  <meta property="og:title" content="Terms of Service — Beam" />
  <meta property="og:description" content="Beam's terms of service: account terms, payment terms, data ownership, acceptable use, and more." />
  <meta property="og:type" content="website" />
  <meta property="og:url" content="${baseUrl}/terms" />
  <meta name="robots" content="index, follow" />
  <link rel="canonical" href="${baseUrl}/terms" />
  <script src="https://cdn.tailwindcss.com"></script>
  <script defer src="${baseUrl}/js/beam.js" data-site-id="${BEAM_SITE_ID}"></script>
</head>
<body class="bg-white text-gray-900 antialiased">

${nav()}

<main class="max-w-3xl mx-auto px-6 py-16">
  <h1 class="text-4xl font-extrabold mb-3">Terms of Service</h1>
  <p class="text-gray-500 text-sm mb-12">Effective date: December 7, 2026 &middot; Keylight Digital LLC</p>

  <div class="prose prose-gray max-w-none space-y-10 text-gray-700 leading-relaxed">

    <section>
      <h2 class="text-2xl font-bold text-gray-900 mb-4">1. Service description</h2>
      <p>Beam is a privacy-first web analytics service operated by Keylight Digital LLC ("we", "us", "our"). Beam allows website owners ("you", "the site owner") to collect aggregate pageview data from their websites using a lightweight JavaScript snippet.</p>
      <p class="mt-3">By creating an account or using Beam, you agree to these Terms of Service.</p>
    </section>

    <section>
      <h2 class="text-2xl font-bold text-gray-900 mb-4">2. Account terms</h2>
      <ul class="space-y-3 list-disc list-inside">
        <li>You must be at least 18 years old to create an account.</li>
        <li>You are responsible for maintaining the security of your account credentials.</li>
        <li>You are responsible for all activity that occurs under your account.</li>
        <li>You must provide a valid email address. We may use it to send service-critical notifications.</li>
        <li>One person or legal entity may not maintain more than one free account.</li>
        <li>You may not share your account credentials with others.</li>
      </ul>
    </section>

    <section>
      <h2 class="text-2xl font-bold text-gray-900 mb-4">3. Acceptable use</h2>
      <p>You agree not to use Beam to:</p>
      <ul class="mt-4 space-y-2 list-disc list-inside">
        <li>Collect analytics on websites you do not own or have authorization to instrument</li>
        <li>Attempt to identify individual visitors using any combination of data fields Beam provides</li>
        <li>Abuse, overload, or attempt to attack Beam's infrastructure</li>
        <li>Resell or sublicense Beam as a white-label service without written permission</li>
        <li>Violate any applicable laws or regulations</li>
      </ul>
      <p class="mt-4">We reserve the right to terminate accounts that violate these terms without refund.</p>
    </section>

    <section>
      <h2 class="text-2xl font-bold text-gray-900 mb-4">4. Payment terms</h2>
      <p><strong>Free plan:</strong> No payment required. Limited to 1 site and 50,000 pageviews per month. Free plan features may change with reasonable notice.</p>
      <p class="mt-3"><strong>Pro plan ($${PRO_MONTHLY_USD}/month or $${PRO_ANNUAL_USD}/year for new subscriptions):</strong> Billed monthly or yearly via Stripe. Includes unlimited sites and up to 500,000 pageviews per month.</p>
      <ul class="mt-4 space-y-2 list-disc list-inside">
        <li>Payments are processed by Stripe. Keylight Digital LLC never stores your card details.</li>
        <li>Subscriptions renew automatically each month or year, depending on the billing you chose, until cancelled.</li>
        <li>You may cancel at any time from your dashboard. Access continues until the end of the billing period.</li>
        <li>Refunds are handled on a case-by-case basis. Contact us within 30 days of a charge if you believe there was an error.</li>
        <li>We reserve the right to change pricing with 30 days' notice to existing subscribers.</li>
      </ul>
    </section>

    <section>
      <h2 class="text-2xl font-bold text-gray-900 mb-4">5. Data ownership</h2>
      <p>You own your analytics data. Keylight Digital LLC does not claim ownership of the pageview data collected from your websites.</p>
      <p class="mt-3">We will not sell, share, or use your site's analytics data for our own commercial purposes. Aggregate, anonymized, cross-account statistics (e.g., "Beam processes X pageviews per day") may be used for marketing purposes but will never identify your site or your visitors.</p>
      <p class="mt-3">When you delete your account, your analytics data is deleted within 30 days. Encrypted database backups may keep copies for up to 30 more days.</p>
    </section>

    <section>
      <h2 class="text-2xl font-bold text-gray-900 mb-4">6. Service availability</h2>
      <p>Beam runs on Cloudflare's global infrastructure, which provides high availability. However, we provide Beam on a best-effort basis and do not guarantee any specific uptime, and no plan includes a service level agreement (SLA).</p>
      <p class="mt-3">We will make reasonable efforts to maintain service continuity and provide advance notice of planned maintenance. Unplanned outages may occur.</p>
    </section>

    <section>
      <h2 class="text-2xl font-bold text-gray-900 mb-4">7. Termination</h2>
      <p>You may terminate your account at any time by contacting us and requesting account closure.</p>
      <p class="mt-3">We may suspend or terminate your account if you violate these terms, if we are required to do so by law, or if the service is discontinued. In the case of service discontinuation, we will provide at least 30 days' notice and a data export mechanism.</p>
    </section>

    <section>
      <h2 class="text-2xl font-bold text-gray-900 mb-4">8. Limitation of liability</h2>
      <p>Beam is provided "as is" without warranties of any kind, either express or implied. To the fullest extent permitted by applicable law, Keylight Digital LLC shall not be liable for any indirect, incidental, special, consequential, or punitive damages arising from your use of or inability to use Beam.</p>
      <p class="mt-3">Our total liability to you for any claim arising from these terms or your use of Beam shall not exceed the amount you paid us in the 12 months prior to the claim.</p>
    </section>

    <section>
      <h2 class="text-2xl font-bold text-gray-900 mb-4">9. Governing law</h2>
      <p>These Terms are governed by the laws of the United States. Any disputes shall be resolved in the courts of competent jurisdiction in the United States.</p>
    </section>

    <section>
      <h2 class="text-2xl font-bold text-gray-900 mb-4">10. Changes to these terms</h2>
      <p>We may update these terms from time to time. Material changes will be communicated via email to account holders with at least 14 days' notice. Continued use of Beam after changes take effect constitutes acceptance.</p>
    </section>

    <section>
      <h2 class="text-2xl font-bold text-gray-900 mb-4">11. Contact</h2>
      <p>Questions about these terms? Contact us:</p>
      <p class="mt-3"><strong>Email:</strong> <a href="mailto:support@beam-privacy.com" class="text-indigo-600 hover:underline">support@beam-privacy.com</a></p>
      <p class="mt-1"><strong>Company:</strong> Keylight Digital LLC</p>
    </section>

  </div>
</main>

${footer()}

</body>
</html>`
  return c.html(html)
})

export { app as legal }
