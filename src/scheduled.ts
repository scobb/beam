import type { Env } from './types'
import { ALERT_HISTORY_DAYS, detectSpike, detectTrackingStopped, type TrackingStopped, type TrafficSpike } from './lib/alerts'
import { generateSiteInsights, SMALL_BASELINE, type SiteInsights } from './lib/insights'
import { isInternalOrTestEmail } from './lib/internalTraffic'
import { getPublicBaseUrl } from './lib/publicUrl'
import { signUnsubscribe } from './routes/digest'
import { deleteExpiredSalts } from './lib/visitorHash'
import { PAGEVIEW_VISITOR_KEY_SQL } from './lib/visitorKey'

const FROM_EMAIL = 'Beam <beam@keylightdigital.dev>'
const RESEND_URL = 'https://api.resend.com/emails'
/**
 * The only trigger. There used to be a second, '0 9 * * 1', for the weekly
 * digest, but when two triggers fall on the same minute Cloudflare fires just
 * one of them: on every Monday checked (2026-09-14 through 10-12) only the
 * daily one ran, so no digest was ever sent. Digests now go out from the daily
 * run on Mondays.
 */
const DAILY_CRON = '0 9 * * *'
const DIGEST_DAY_UTC = 1 // Monday

interface DigestUser {
  id: string
  email: string
}

interface PageviewCount {
  count: number
}

interface TopPage {
  path: string
  count: number
}

interface TopReferrer {
  referrer: string
  count: number
}

interface SiteWeek {
  id: string
  name: string
  thisWeekPv: number
  lastWeekPv: number
  thisWeekUv: number
  lastWeekUv: number
  topReferrers: TopReferrer[]
}

/**
 * Addresses at names reserved by RFC 2606/6761, which can never receive mail.
 * Smoke tests sign up as smoke…@example.com; mailing them only produces
 * bounces, which count against Beam's sender reputation.
 */
export function isReservedEmail(email: string): boolean {
  const domain = email.slice(email.lastIndexOf('@') + 1).trim().toLowerCase()
  return /(^|\.)(example\.(com|net|org)|example|test|invalid|localhost)$/.test(domain)
}

interface AlertTarget {
  siteId: string
  siteName: string
  email: string
}

function isoDateOffset(now: Date, daysBack: number): string {
  return new Date(now.getTime() - daysBack * 24 * 60 * 60 * 1000).toISOString()
}

function startOfUtcDay(now: Date): Date {
  return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()))
}

/**
 * Week-over-week change for a digest. On a small baseline a percentage
 * overstates things ("+190%" for 20 to 58, "+33%" for 3 to 4), so below
 * SMALL_BASELINE the digest shows last week's count instead.
 */
function pctChange(current: number, previous: number): string {
  if (previous < SMALL_BASELINE) return `was ${previous.toLocaleString()}`
  const pct = Math.round(((current - previous) / previous) * 100)
  return pct >= 0 ? `+${pct}%` : `${pct}%`
}

/** pctChange with what it compares against: "+12% vs last week", "was 3 last week". */
function changePhrase(current: number, previous: number, period: string, smallPeriod = period): string {
  return previous < SMALL_BASELINE
    ? `${pctChange(current, previous)} ${smallPeriod}`
    : `${pctChange(current, previous)} vs ${period}`
}

/**
 * Sites this quiet in both weeks get only their totals: a top-pages table of 4
 * pageviews is noise. A site that fell from 500 to 10 is not quiet; that is
 * the week its owner most needs the detail.
 */
export const QUIET_WEEK_PAGEVIEWS = 20

function pctColor(current: number, previous: number): string {
  if (previous < SMALL_BASELINE) return '#6b7280'
  if (current >= previous) return '#059669'
  return '#dc2626'
}

function displayReferrer(referrer: string | null | undefined): string {
  const raw = (referrer ?? '').trim()
  if (raw.length === 0) return 'Direct'
  try {
    return new URL(raw).hostname || raw
  } catch {
    return raw
  }
}

function formatBaseline(value: number): string {
  if (value >= 10) return value.toFixed(0)
  return value.toFixed(1)
}

async function sendDigestEmail(
  env: Env,
  user: DigestUser,
  siteName: string,
  siteId: string,
  thisWeekPv: number,
  lastWeekPv: number,
  thisWeekUv: number,
  lastWeekUv: number,
  topPages: TopPage[],
  topReferrers: TopReferrer[],
  siteInsights: SiteInsights,
  quiet = false
): Promise<void> {
  const resendKey = env.RESEND_API_KEY
  if (!resendKey) return
  const baseUrl = getPublicBaseUrl(env)

  const secret = env.BEAM_JWT_SECRET ?? 'dev-secret-changeme'
  const unsubToken = await signUnsubscribe(user.id, secret)
  const unsubUrl = `${baseUrl}/api/digest/unsubscribe?token=${unsubToken}`
  const dashUrl = `${baseUrl}/dashboard/sites/${siteId}`

  const pvChange = changePhrase(thisWeekPv, lastWeekPv, 'last week')
  const pvColor = pctColor(thisWeekPv, lastWeekPv)
  const uvChange = changePhrase(thisWeekUv, lastWeekUv, 'last week')
  const uvColor = pctColor(thisWeekUv, lastWeekUv)

  const topPagesRows = topPages.length > 0
    ? topPages.map(p => `
      <tr>
        <td style="padding:6px 0;font-family:monospace;font-size:13px;color:#374151;border-bottom:1px solid #f3f4f6">${escapeEmailHtml(p.path)}</td>
        <td style="padding:6px 0 6px 16px;text-align:right;font-size:13px;color:#6b7280;border-bottom:1px solid #f3f4f6">${p.count.toLocaleString()}</td>
      </tr>`).join('')
    : '<tr><td colspan="2" style="padding:8px 0;color:#9ca3af;font-size:13px">No pageviews this week</td></tr>'

  const topRefRows = topReferrers.length > 0
    ? topReferrers.map(r => `
      <tr>
        <td style="padding:6px 0;font-size:13px;color:#374151;border-bottom:1px solid #f3f4f6">${escapeEmailHtml(r.referrer || 'Direct / None')}</td>
        <td style="padding:6px 0 6px 16px;text-align:right;font-size:13px;color:#6b7280;border-bottom:1px solid #f3f4f6">${r.count.toLocaleString()}</td>
      </tr>`).join('')
    : '<tr><td colspan="2" style="padding:8px 0;color:#9ca3af;font-size:13px">No referrers this week</td></tr>'

  // Insights only when there are some worth sending; strict mode returns none
  // for a quiet week rather than padding the list.
  const notEnoughHistory = !quiet && !siteInsights.enoughData
  const showInsights = notEnoughHistory || (!quiet && siteInsights.insights.length > 0)
  const NOT_ENOUGH = 'Not enough data yet. Insights appear after 14 full days of analytics history.'
  const insightsRows = notEnoughHistory
    ? `<li style="margin:0;color:#6b7280;font-size:14px;line-height:1.5">${NOT_ENOUGH}</li>`
    : siteInsights.insights
      .map((insight, index) => `<li style="margin:0 0 8px 0;color:#374151;font-size:14px;line-height:1.5">${index + 1}. ${escapeEmailHtml(insight)}</li>`)
      .join('')

  const html = `<!DOCTYPE html>
<html>
<head><meta charset="UTF-8"><meta name="viewport" content="width=device-width,initial-scale=1"></head>
<body style="margin:0;padding:0;background:#f9fafb;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',sans-serif">
  <table width="100%" cellpadding="0" cellspacing="0" style="background:#f9fafb;padding:32px 0">
    <tr><td align="center">
      <table width="560" cellpadding="0" cellspacing="0" style="background:#ffffff;border-radius:12px;overflow:hidden;box-shadow:0 1px 3px rgba(0,0,0,0.1)">

        <!-- Header -->
        <tr><td style="background:#4f46e5;padding:24px 32px">
          <h1 style="margin:0;color:#ffffff;font-size:22px;font-weight:700">Beam</h1>
          <p style="margin:4px 0 0;color:#c7d2fe;font-size:13px">Weekly Analytics Digest</p>
        </td></tr>

        <!-- Site name -->
        <tr><td style="padding:24px 32px 8px">
          <h2 style="margin:0;font-size:18px;font-weight:600;color:#111827">${escapeEmailHtml(siteName)}</h2>
          <p style="margin:4px 0 0;font-size:13px;color:#6b7280">Last 7 days vs previous 7 days</p>
        </td></tr>

        ${showInsights ? `<!-- Weekly Insights -->
        <tr><td style="padding:12px 32px 0">
          <h3 style="margin:0 0 8px;font-size:14px;font-weight:600;color:#4338ca;text-transform:uppercase;letter-spacing:0.05em">Weekly Insights</h3>
          <ol style="margin:0;padding-left:0;list-style:none">
            ${insightsRows}
          </ol>
        </td></tr>` : ''}

        <!-- Stats -->
        <tr><td style="padding:16px 32px">
          <table width="100%" cellpadding="0" cellspacing="0">
            <tr>
              <td width="50%" style="padding:16px;background:#f9fafb;border-radius:8px;text-align:center">
                <div style="font-size:32px;font-weight:700;color:#111827">${thisWeekPv.toLocaleString()}</div>
                <div style="font-size:12px;color:#6b7280;margin-top:2px">Pageviews</div>
                <div style="font-size:13px;font-weight:600;color:${pvColor};margin-top:4px">${pvChange}</div>
              </td>
              <td width="4%"></td>
              <td width="50%" style="padding:16px;background:#f9fafb;border-radius:8px;text-align:center">
                <div style="font-size:32px;font-weight:700;color:#111827">${thisWeekUv.toLocaleString()}</div>
                <div style="font-size:12px;color:#6b7280;margin-top:2px">Unique Visitors</div>
                <div style="font-size:13px;font-weight:600;color:${uvColor};margin-top:4px">${uvChange}</div>
              </td>
            </tr>
          </table>
        </td></tr>

        ${quiet ? '' : `<!-- Top Pages -->
        <tr><td style="padding:8px 32px 0">
          <h3 style="margin:0 0 8px;font-size:14px;font-weight:600;color:#374151;text-transform:uppercase;letter-spacing:0.05em">Top Pages</h3>
          <table width="100%" cellpadding="0" cellspacing="0">
            ${topPagesRows}
          </table>
        </td></tr>

        <!-- Top Referrers -->
        <tr><td style="padding:16px 32px 0">
          <h3 style="margin:0 0 8px;font-size:14px;font-weight:600;color:#374151;text-transform:uppercase;letter-spacing:0.05em">Top Referrers</h3>
          <table width="100%" cellpadding="0" cellspacing="0">
            ${topRefRows}
          </table>
        </td></tr>`}

        <!-- CTA -->
        <tr><td style="padding:24px 32px" align="center">
          <a href="${dashUrl}" style="display:inline-block;background:#4f46e5;color:#ffffff;text-decoration:none;padding:12px 28px;border-radius:8px;font-size:14px;font-weight:600">View Full Dashboard →</a>
        </td></tr>

        <!-- Footer -->
        <tr><td style="padding:16px 32px 24px;border-top:1px solid #f3f4f6;text-align:center">
          <p style="margin:0;font-size:12px;color:#9ca3af">
            You're receiving this because you have a Beam account.<br>
            <a href="${unsubUrl}" style="color:#6366f1;text-decoration:underline">Unsubscribe from weekly digests</a>
          </p>
        </td></tr>

      </table>
    </td></tr>
  </table>
</body>
</html>`

  const insightsText = !showInsights
    ? ''
    : notEnoughHistory
      ? `Weekly Insights:\n  ${NOT_ENOUGH}\n\n`
      : `Weekly Insights:\n${siteInsights.insights.map((insight, index) => `  ${index + 1}. ${insight}`).join('\n')}\n\n`
  const detailText = quiet
    ? ''
    : `Top Pages:
${topPages.map(p => `  ${p.path}: ${p.count.toLocaleString()}`).join('\n') || '  No pageviews this week'}

Top Referrers:
${topReferrers.map(r => `  ${r.referrer || 'Direct'}: ${r.count.toLocaleString()}`).join('\n') || '  None'}

`

  const text = `Beam Weekly Digest — ${siteName}

${insightsText}Last 7 days:
- Pageviews: ${thisWeekPv.toLocaleString()} (${pvChange})
- Unique Visitors: ${thisWeekUv.toLocaleString()} (${uvChange})

${detailText}View your full dashboard: ${dashUrl}

---
Unsubscribe: ${unsubUrl}`

  await deliverDigest(env, { to: user.email, subject: `Your weekly Beam digest — ${siteName}`, html, text, unsubUrl })
}

/**
 * Weekly digests are new, so they start in preview mode: unless DIGEST_MODE is
 * 'live', each digest goes to DIGEST_PREVIEW_TO instead of its owner, tagged
 * with the intended recipient, and with the unsubscribe link removed (clicking
 * it would unsubscribe the real owner). With no preview address nothing is sent.
 *
 * Setup reminders use this too, with their own `live` switch. Returns whether
 * the email provider accepted the message.
 */
async function deliverDigest(
  env: Env,
  mail: { to: string; subject: string; html: string; text: string; unsubUrl?: string; idempotencyKey?: string },
  live = env.DIGEST_MODE === 'live',
): Promise<boolean> {
  if (live) {
    return sendAlertEmail(env, mail.to, mail.subject, mail.html, mail.text, mail.idempotencyKey)
  }
  const previewTo = env.DIGEST_PREVIEW_TO?.trim()
  if (!previewTo) {
    console.log(`[digest] preview mode with no DIGEST_PREVIEW_TO; not sending "${mail.subject}"`)
    return false
  }
  const withoutUnsub = (body: string, replacement: string) =>
    mail.unsubUrl ? body.split(mail.unsubUrl).join(replacement) : body
  return sendAlertEmail(
    env,
    previewTo,
    `[Preview for ${mail.to}] ${mail.subject}`,
    withoutUnsub(mail.html, '#unsubscribe-disabled-in-preview'),
    withoutUnsub(mail.text, '(disabled in preview)'),
    // Its own key, or the provider would drop the real email as a repeat.
    mail.idempotencyKey && `preview/${mail.idempotencyKey}`,
  )
}

async function sendMultiSiteDigestEmail(env: Env, user: DigestUser, sites: SiteWeek[]): Promise<void> {
  const baseUrl = getPublicBaseUrl(env)
  const secret = env.BEAM_JWT_SECRET ?? 'dev-secret-changeme'
  const unsubToken = await signUnsubscribe(user.id, secret)
  const unsubUrl = `${baseUrl}/api/digest/unsubscribe?token=${unsubToken}`
  const dashUrl = `${baseUrl}/dashboard`

  const ranked = [...sites].sort((a, b) => b.thisWeekPv - a.thisWeekPv)
  const totalThis = ranked.reduce((n, s) => n + s.thisWeekPv, 0)
  const totalLast = ranked.reduce((n, s) => n + s.lastWeekPv, 0)
  const topSource = (s: SiteWeek) => displayReferrer(s.topReferrers[0]?.referrer)
  const cell = 'padding:8px 0;font-size:13px;border-bottom:1px solid #f3f4f6'
  const cellChange = (current: number, previous: number) =>
    previous < SMALL_BASELINE ? `(${pctChange(current, previous)})` : pctChange(current, previous)

  const rows = ranked.map(s => `
            <tr>
              <td style="${cell}"><a href="${baseUrl}/dashboard/sites/${s.id}" style="color:#4f46e5;text-decoration:none">${escapeEmailHtml(s.name)}</a></td>
              <td style="${cell};text-align:right;color:#111827">${s.thisWeekPv.toLocaleString()} <span style="color:${pctColor(s.thisWeekPv, s.lastWeekPv)}">${cellChange(s.thisWeekPv, s.lastWeekPv)}</span></td>
              <td style="${cell};text-align:right;color:#111827">${s.thisWeekUv.toLocaleString()} <span style="color:${pctColor(s.thisWeekUv, s.lastWeekUv)}">${cellChange(s.thisWeekUv, s.lastWeekUv)}</span></td>
              <td style="${cell};padding-left:12px;color:#6b7280">${escapeEmailHtml(topSource(s))}</td>
            </tr>`).join('')
  const th = 'padding:0 0 6px;font-size:11px;font-weight:600;color:#6b7280;text-transform:uppercase;letter-spacing:0.05em'

  const html = `<!DOCTYPE html>
<html>
<head><meta charset="UTF-8"><meta name="viewport" content="width=device-width,initial-scale=1"></head>
<body style="margin:0;padding:0;background:#f9fafb;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',sans-serif">
  <table width="100%" cellpadding="0" cellspacing="0" style="background:#f9fafb;padding:32px 0">
    <tr><td align="center">
      <table width="560" cellpadding="0" cellspacing="0" style="background:#ffffff;border-radius:12px;overflow:hidden;box-shadow:0 1px 3px rgba(0,0,0,0.1)">
        <tr><td style="background:#4f46e5;padding:24px 32px">
          <h1 style="margin:0;color:#ffffff;font-size:22px;font-weight:700">Beam</h1>
          <p style="margin:4px 0 0;color:#c7d2fe;font-size:13px">Weekly Analytics Digest</p>
        </td></tr>
        <tr><td style="padding:24px 32px 8px">
          <h2 style="margin:0;font-size:18px;font-weight:600;color:#111827">${totalThis.toLocaleString()} pageviews across ${ranked.length} sites</h2>
          <p style="margin:4px 0 0;font-size:13px;color:#6b7280">Last 7 days (<span style="color:${pctColor(totalThis, totalLast)};font-weight:600">${changePhrase(totalThis, totalLast, 'the previous 7 days', 'in the previous 7 days')}</span>)</p>
        </td></tr>
        <tr><td style="padding:16px 32px 0">
          <table width="100%" cellpadding="0" cellspacing="0">
            <tr>
              <th align="left" style="${th}">Site</th>
              <th align="right" style="${th}">Pageviews</th>
              <th align="right" style="${th}">Visitors</th>
              <th align="left" style="${th};padding-left:12px">Top source</th>
            </tr>${rows}
          </table>
        </td></tr>
        <tr><td style="padding:24px 32px" align="center">
          <a href="${dashUrl}" style="display:inline-block;background:#4f46e5;color:#ffffff;text-decoration:none;padding:12px 28px;border-radius:8px;font-size:14px;font-weight:600">View Dashboard →</a>
        </td></tr>
        <tr><td style="padding:16px 32px 24px;border-top:1px solid #f3f4f6;text-align:center">
          <p style="margin:0;font-size:12px;color:#9ca3af">
            Sites with no pageviews in the last two weeks are left out.<br>
            <a href="${unsubUrl}" style="color:#6366f1;text-decoration:underline">Unsubscribe from weekly digests</a>
          </p>
        </td></tr>
      </table>
    </td></tr>
  </table>
</body>
</html>`

  const text = `Beam Weekly Digest — ${ranked.length} sites

${totalThis.toLocaleString()} pageviews in the last 7 days (${changePhrase(totalThis, totalLast, 'the previous 7 days', 'in the previous 7 days')})

${ranked.map(s => `${s.name}: ${s.thisWeekPv.toLocaleString()} pageviews (${pctChange(s.thisWeekPv, s.lastWeekPv)}), ${s.thisWeekUv.toLocaleString()} visitors (${pctChange(s.thisWeekUv, s.lastWeekUv)}), top source ${topSource(s)}`).join('\n')}

Sites with no pageviews in the last two weeks are left out.
View your dashboard: ${dashUrl}

---
Unsubscribe: ${unsubUrl}`

  await deliverDigest(env, { to: user.email, subject: `Your weekly Beam digest — ${ranked.length} sites`, html, text, unsubUrl })
}

function alertEmailHtml(opts: { color: string; siteName: string; lead: string; rows: Array<[string, string]>; ctaHref: string; ctaLabel: string; footnote?: string }): string {
  const rowsHtml = opts.rows.map(([label, value], i) => {
    const border = i < opts.rows.length - 1 ? ';border-bottom:1px solid #f3f4f6' : ''
    return `<tr>
              <td style="padding:10px 0;font-size:14px;color:#374151${border}">${label}</td>
              <td style="padding:10px 0;font-size:14px;color:#111827;text-align:right${border}">${value}</td>
            </tr>`
  }).join('\n            ')
  return `<!DOCTYPE html>
<html>
<head><meta charset="UTF-8"><meta name="viewport" content="width=device-width,initial-scale=1"></head>
<body style="margin:0;padding:0;background:#f9fafb;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',sans-serif">
  <table width="100%" cellpadding="0" cellspacing="0" style="background:#f9fafb;padding:32px 0">
    <tr><td align="center">
      <table width="560" cellpadding="0" cellspacing="0" style="background:#ffffff;border-radius:12px;overflow:hidden;box-shadow:0 1px 3px rgba(0,0,0,0.1)">
        <tr><td style="background:${opts.color};padding:20px 32px">
          <h1 style="margin:0;color:#ffffff;font-size:22px;font-weight:700">Beam Traffic Alert</h1>
          <p style="margin:4px 0 0;color:#f3f4f6;font-size:13px">${escapeEmailHtml(opts.siteName)}</p>
        </td></tr>

        <tr><td style="padding:20px 32px 8px">
          <p style="margin:0;font-size:15px;color:#111827;line-height:1.45">${opts.lead}</p>
        </td></tr>

        <tr><td style="padding:8px 32px 0">
          <table width="100%" cellpadding="0" cellspacing="0" style="border-collapse:collapse">
            ${rowsHtml}
          </table>
        </td></tr>
${opts.footnote ? `
        <tr><td style="padding:16px 32px 0">
          <p style="margin:0;font-size:13px;color:#6b7280;line-height:1.5">${opts.footnote}</p>
        </td></tr>
` : ''}
        <tr><td style="padding:24px 32px" align="center">
          <a href="${opts.ctaHref}" style="display:inline-block;background:#4f46e5;color:#ffffff;text-decoration:none;padding:12px 28px;border-radius:8px;font-size:14px;font-weight:600">${opts.ctaLabel} →</a>
        </td></tr>
      </table>
    </td></tr>
  </table>
</body>
</html>`
}

function escapeEmailHtml(value: string): string {
  return value.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;')
}

/**
 * Returns whether Resend accepted the message. With an idempotency key, Resend
 * sends at most one message per key in 24 hours, so a request that got no
 * answer is safe to repeat; a 409 means it already has a message for that key.
 */
async function sendAlertEmail(env: Env, to: string, subject: string, html: string, text: string, idempotencyKey?: string): Promise<boolean> {
  const resendKey = env.RESEND_API_KEY
  if (!resendKey) return false
  const res = await fetch(RESEND_URL, {
    method: 'POST',
    headers: {
      'Authorization': `Bearer ${resendKey}`,
      'Content-Type': 'application/json',
      ...(idempotencyKey ? { 'Idempotency-Key': idempotencyKey } : {}),
    },
    ...(idempotencyKey ? { signal: AbortSignal.timeout(10_000) } : {}),
    body: JSON.stringify({
      from: FROM_EMAIL,
      reply_to: 'support@beam-privacy.com',
      to,
      subject,
      html,
      text,
    }),
  })
  return res.ok || (idempotencyKey !== undefined && res.status === 409)
}

async function sendTrackingStoppedEmail(env: Env, target: AlertTarget, stopped: TrackingStopped, lastSeenLabel: string): Promise<void> {
  const siteUrl = `${getPublicBaseUrl(env)}/dashboard/sites/${target.siteId}`
  const days = stopped.quietDays === 1 ? '1 day' : `${stopped.quietDays} days`
  const normalGap = stopped.longestNormalGap === 0
    ? 'it had pageviews every day'
    : `it never went more than ${stopped.longestNormalGap === 1 ? '1 day' : `${stopped.longestNormalGap} days`} without one`
  const subject = `Tracking may have stopped: no pageviews from ${target.siteName} for ${days}`
  const causes = 'Common causes: the Beam script was removed or is blocked, a deploy changed the page template, the domain changed, or the site itself is down.'

  const text = `No pageviews from ${target.siteName} for ${days}

Last pageview: ${lastSeenLabel}
Normal traffic: ~${formatBaseline(stopped.baselineDaily)} pageviews/day
In the 28 days before this, ${normalGap}.

${causes}

Check your installation: ${siteUrl}`

  const html = alertEmailHtml({
    color: '#d97706',
    siteName: target.siteName,
    lead: `Beam hasn't received a pageview from ${escapeEmailHtml(target.siteName)} for ${days} — longer than this site has gone quiet in the last four weeks.`,
    rows: [
      ['Last pageview', lastSeenLabel],
      ['Normal traffic', `~${formatBaseline(stopped.baselineDaily)}/day`],
      ['Longest normal gap', stopped.longestNormalGap === 0 ? 'none' : (stopped.longestNormalGap === 1 ? '1 day' : `${stopped.longestNormalGap} days`)],
    ],
    footnote: causes,
    ctaHref: siteUrl,
    ctaLabel: 'Check installation',
  })

  await sendAlertEmail(env, target.email, subject, html, text)
}

async function sendSpikeEmail(env: Env, target: AlertTarget, spike: TrafficSpike, dayLabel: string, topReferrer: string): Promise<void> {
  const dashUrl = `${getPublicBaseUrl(env)}/dashboard/sites/${target.siteId}/analytics?range=7d`
  const subject = `Traffic spike: ${target.siteName} up ${spike.percent}%`

  const text = `Traffic spike detected for ${target.siteName}

Pageviews on ${dayLabel}: ${spike.pageviews.toLocaleString()}
28-day baseline (daily avg): ${formatBaseline(spike.baselineDaily)}
Change vs baseline: +${spike.percent}%
Top referrer: ${topReferrer}

View dashboard: ${dashUrl}`

  const html = alertEmailHtml({
    color: '#059669',
    siteName: target.siteName,
    lead: `Traffic on ${dayLabel} spiked well above your normal baseline.`,
    rows: [
      [`Pageviews on ${dayLabel}`, spike.pageviews.toLocaleString()],
      ['28-day daily baseline', formatBaseline(spike.baselineDaily)],
      ['Change vs baseline', `+${spike.percent}%`],
      ['Top referrer', escapeEmailHtml(topReferrer)],
    ],
    ctaHref: dashUrl,
    ctaLabel: 'View Dashboard',
  })

  await sendAlertEmail(env, target.email, subject, html, text)
}

async function runWeeklyDigests(env: Env, now: Date): Promise<void> {
  const thisWeekStart = isoDateOffset(now, 7)
  const lastWeekStart = isoDateOffset(now, 14)
  const nowISO = now.toISOString()

  // Get all users with at least one site who haven't opted out
  const usersResult = await env.DB.prepare(`
    SELECT DISTINCT u.id, u.email
    FROM users u
    INNER JOIN sites s ON s.user_id = u.id
    WHERE u.digest_opt_out = 0
  `).all<DigestUser>()

  const users = usersResult.results ?? []

  for (const user of users) {
    if (isReservedEmail(user.email)) continue

    const sitesResult = await env.DB.prepare(
      'SELECT id, name FROM sites WHERE user_id = ?'
    ).bind(user.id).all<{ id: string; name: string }>()

    // A week of zeros is noise, so only sites with traffic in either week make
    // the digest, and a user with none gets no email.
    const active: SiteWeek[] = []
    for (const site of sitesResult.results ?? []) {
      // This week pageviews
      const thisWeekPvRow = await env.DB.prepare(
        'SELECT COUNT(*) as count FROM pageviews WHERE site_id = ? AND timestamp >= ? AND timestamp < ?'
      ).bind(site.id, thisWeekStart, nowISO).first<PageviewCount>()

      // Last week pageviews
      const lastWeekPvRow = await env.DB.prepare(
        'SELECT COUNT(*) as count FROM pageviews WHERE site_id = ? AND timestamp >= ? AND timestamp < ?'
      ).bind(site.id, lastWeekStart, thisWeekStart).first<PageviewCount>()

      const thisWeekPv = thisWeekPvRow?.count ?? 0
      const lastWeekPv = lastWeekPvRow?.count ?? 0
      if (thisWeekPv + lastWeekPv === 0) continue

      // Unique visitors, counted exactly as the dashboard counts them
      const thisWeekUvRow = await env.DB.prepare(`
        SELECT COUNT(DISTINCT ${PAGEVIEW_VISITOR_KEY_SQL}) as count
        FROM pageviews
        WHERE site_id = ? AND timestamp >= ? AND timestamp < ?
      `).bind(site.id, thisWeekStart, nowISO).first<PageviewCount>()

      const lastWeekUvRow = await env.DB.prepare(`
        SELECT COUNT(DISTINCT ${PAGEVIEW_VISITOR_KEY_SQL}) as count
        FROM pageviews
        WHERE site_id = ? AND timestamp >= ? AND timestamp < ?
      `).bind(site.id, lastWeekStart, thisWeekStart).first<PageviewCount>()

      // Top 3 referrers
      const topRefResult = await env.DB.prepare(`
        SELECT COALESCE(referrer, '') as referrer, COUNT(*) as count
        FROM pageviews
        WHERE site_id = ? AND timestamp >= ? AND timestamp < ?
        GROUP BY referrer
        ORDER BY count DESC
        LIMIT 3
      `).bind(site.id, thisWeekStart, nowISO).all<TopReferrer>()

      active.push({
        id: site.id,
        name: site.name,
        thisWeekPv,
        lastWeekPv,
        thisWeekUv: thisWeekUvRow?.count ?? 0,
        lastWeekUv: lastWeekUvRow?.count ?? 0,
        topReferrers: topRefResult.results ?? [],
      })
    }

    if (active.length === 0) continue

    // One email per user. Per-site emails would have sent the paying customer
    // 19 every Monday; several sites get one summary table instead.
    if (active.length > 1) {
      await sendMultiSiteDigestEmail(env, user, active)
      continue
    }

    const site = active[0]!

    if (site.thisWeekPv < QUIET_WEEK_PAGEVIEWS && site.lastWeekPv < QUIET_WEEK_PAGEVIEWS) {
      await sendDigestEmail(env, user, site.name, site.id, site.thisWeekPv, site.lastWeekPv,
        site.thisWeekUv, site.lastWeekUv, [], [], { enoughData: false, historyDays: 0, rangeLabel: '', insights: [] }, true)
      continue
    }

    // Top 5 pages
    const topPagesResult = await env.DB.prepare(`
      SELECT path, COUNT(*) as count
      FROM pageviews
      WHERE site_id = ? AND timestamp >= ? AND timestamp < ?
      GROUP BY path
      ORDER BY count DESC
      LIMIT 5
    `).bind(site.id, thisWeekStart, nowISO).all<TopPage>()

    const goalRows = await env.DB.prepare(
      'SELECT id, name, match_pattern, created_at FROM goals WHERE site_id = ? ORDER BY created_at ASC'
    ).bind(site.id).all<{ id: string; name: string; match_pattern: string; created_at: string }>()
    const siteInsights = await generateSiteInsights({
      db: env.DB,
      kv: env.KV,
      siteId: site.id,
      range: '7d',
      now,
      goals: goalRows.results ?? [],
      strict: true,
    })

    await sendDigestEmail(
      env,
      user,
      site.name,
      site.id,
      site.thisWeekPv,
      site.lastWeekPv,
      site.thisWeekUv,
      site.lastWeekUv,
      topPagesResult.results ?? [],
      site.topReferrers,
      siteInsights
    )
  }
}

/**
 * Evaluates the last *complete* UTC day. Rules and their backtest live in
 * lib/alerts.ts.
 *
 * This used to compare "today" at 09:00 UTC — nine hours of traffic — against a
 * full-day average with a flat -40% threshold. On 2026-10-12, 23 of 25 eligible
 * sites would have alerted, and the paying customer had already turned alerts
 * off on 18 of their 19 sites.
 */
async function runTrafficAlerts(env: Env, now: Date): Promise<void> {
  const historyEnd = startOfUtcDay(now)
  const historyStart = new Date(historyEnd.getTime() - ALERT_HISTORY_DAYS * 24 * 60 * 60 * 1000)
  const historyStartISO = historyStart.toISOString()
  const historyEndISO = historyEnd.toISOString()
  const days: string[] = []
  for (let i = 0; i < ALERT_HISTORY_DAYS; i++) {
    days.push(new Date(historyStart.getTime() + i * 24 * 60 * 60 * 1000).toISOString().slice(0, 10))
  }
  const lastDay = days[days.length - 1]!

  const targetsResult = await env.DB.prepare(`
    SELECT s.id AS siteId, s.name AS siteName, u.email
    FROM sites s
    INNER JOIN users u ON u.id = s.user_id
    WHERE u.digest_opt_out = 0
      AND COALESCE(s.alerts_enabled, 1) = 1
  `).all<AlertTarget>()

  for (const target of targetsResult.results ?? []) {
    // One bounded scan per site replaces three, one of which read the site's
    // entire history every day.
    const rows = await env.DB.prepare(`
      SELECT substr(timestamp, 1, 10) AS day, COUNT(*) AS count
      FROM pageviews
      WHERE site_id = ?
        AND timestamp >= ?
        AND timestamp < ?
      GROUP BY day
    `).bind(target.siteId, historyStartISO, historyEndISO).all<{ day: string; count: number }>()
    const byDay = new Map((rows.results ?? []).map(r => [r.day, r.count]))
    const daily = days.map(d => byDay.get(d) ?? 0)

    const stopped = detectTrackingStopped(daily)
    if (stopped) {
      const lastSeen = days[days.length - 1 - stopped.quietDays] ?? 'unknown'
      await sendTrackingStoppedEmail(env, target, stopped, lastSeen)
      continue
    }

    const spike = detectSpike(daily)
    if (spike) {
      const referrerRow = await env.DB.prepare(`
        SELECT COALESCE(referrer, '') AS referrer, COUNT(*) AS count
        FROM pageviews
        WHERE site_id = ?
          AND timestamp >= ?
          AND timestamp < ?
        GROUP BY referrer
        ORDER BY count DESC
        LIMIT 1
      `).bind(target.siteId, `${lastDay}T00:00:00.000Z`, historyEndISO).first<TopReferrer>()
      await sendSpikeEmail(env, target, spike, lastDay, displayReferrer(referrerRow?.referrer))
    }
  }
}

const HOUR_MS = 60 * 60 * 1000
/** With one run a day, a signup is 20 to 44 hours old at its first run. */
const ACTIVATION_MIN_AGE_MS = 20 * HOUR_MS
/** Leaves about six runs to retry a failed send, or to catch up after a missed one. */
const ACTIVATION_MAX_AGE_MS = 7 * 24 * HOUR_MS
/** Accounts older than this feature never get the reminder, whenever it goes live. Must not be earlier than the merge. */
export const ACTIVATION_SIGNUPS_FROM = '2026-12-24T00:00:00.000Z'
/** Far above normal signups; keeps a burst from using up the Worker's request allowance. */
export const ACTIVATION_MAX_PER_RUN = 50
const ACTIVATION_FAILED_KEY = 'activation-email-failed'

interface ActivationCandidate {
  id: string
  email: string
  siteId: string | null
  siteName: string | null
  siteDomain: string | null
}

function activationEmail(env: Env, user: ActivationCandidate, unsubUrl: string): { subject: string; html: string; text: string } {
  const baseUrl = getPublicBaseUrl(env)
  const guidesUrl = `${baseUrl}/for`
  // Shows the snippet for a site, or the add-site form without one.
  const setupUrl = `${baseUrl}/dashboard/setup${user.siteId ? `?site=${encodeURIComponent(user.siteId)}` : ''}`
  const site = user.siteName === user.siteDomain ? user.siteName : `${user.siteName} (${user.siteDomain})`
  const snippet = user.siteId ? `<script defer src="${baseUrl}/js/beam.js" data-site-id="${user.siteId}"></script>` : null

  const subject = snippet ? 'Beam is still waiting for its first visit from your site' : 'Add your site to Beam'
  const lead = snippet
    ? `Beam hasn't received any data from ${site} yet. Paste this line into the <head> of your site, publish it, then visit your site once:`
    // Also true for someone who added a site and deleted it.
    : 'Your Beam account doesn\'t have a site right now. Enter your website\'s address and Beam gives you one line of code to paste into it.'
  const help = snippet
    ? 'Already added it? Open setup and choose "Verify installation" to see what might be wrong. If someone else looks after your site, forward them this email.'
    : 'There are step-by-step guides for WordPress, Shopify, Webflow and other platforms.'
  const cta = snippet ? 'Open setup' : 'Add your site'
  const footer = 'You\'re receiving this because you signed up for Beam. We only send this reminder once. Questions? Just reply.'
  const unsubLabel = 'Unsubscribe from Beam reminders, alerts and weekly digests'

  const html = `<!DOCTYPE html>
<html>
<head><meta charset="UTF-8"><meta name="viewport" content="width=device-width,initial-scale=1"></head>
<body style="margin:0;padding:0;background:#f9fafb;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',sans-serif">
  <table width="100%" cellpadding="0" cellspacing="0" style="background:#f9fafb;padding:32px 0">
    <tr><td align="center">
      <table width="560" cellpadding="0" cellspacing="0" style="background:#ffffff;border-radius:12px;overflow:hidden;box-shadow:0 1px 3px rgba(0,0,0,0.1)">
        <tr><td style="background:#4f46e5;padding:24px 32px">
          <h1 style="margin:0;color:#ffffff;font-size:22px;font-weight:700">Beam</h1>
        </td></tr>
        <tr><td style="padding:24px 32px 0">
          <p style="margin:0;font-size:15px;color:#111827;line-height:1.5">${escapeEmailHtml(lead)}</p>
          ${snippet ? `<pre style="margin:16px 0 0;padding:14px 16px;background:#f3f4f6;border-radius:8px;font-size:13px;color:#1f2937;white-space:pre-wrap;word-break:break-all">${escapeEmailHtml(snippet)}</pre>` : ''}
          <p style="margin:16px 0 0;font-size:14px;color:#374151;line-height:1.5">${escapeEmailHtml(help)}</p>
        </td></tr>
        <tr><td style="padding:24px 32px" align="center">
          <a href="${setupUrl}" style="display:inline-block;background:#4f46e5;color:#ffffff;text-decoration:none;padding:12px 28px;border-radius:8px;font-size:14px;font-weight:600">${cta} →</a>
          <p style="margin:16px 0 0;font-size:13px"><a href="${guidesUrl}" style="color:#4f46e5">Guides for your platform</a></p>
        </td></tr>
        <tr><td style="padding:16px 32px 24px;border-top:1px solid #f3f4f6;text-align:center">
          <p style="margin:0;font-size:12px;color:#6b7280">${escapeEmailHtml(footer)}<br>
            <a href="${unsubUrl}" style="color:#6366f1;text-decoration:underline">${unsubLabel}</a>
          </p>
        </td></tr>
      </table>
    </td></tr>
  </table>
</body>
</html>`

  const text = `${lead}
${snippet ? `\n${snippet}\n` : ''}
${help}

${cta}: ${setupUrl}
Guides for your platform: ${guidesUrl}

---
${footer}
${unsubLabel}: ${unsubUrl}`

  return { subject, html, text }
}

/**
 * One setup reminder, about a day after signup, to people with no site or whose
 * sites have never received anything.
 *
 * users.activation_email_sent_at is claimed before sending, so overlapping runs
 * can't both send, and released if Resend refuses the email, so the next run
 * retries. If a request got no answer, or the Worker died in between, the email
 * may have gone out, so the claim stays: better one lost than one sent twice.
 *
 * Until ACTIVATION_EMAIL_MODE is 'live', reminders are previews to
 * DIGEST_PREVIEW_TO. A preview is recorded only in KV (so it isn't repeated
 * daily) and never touches the column, so the customer can still get theirs.
 */
async function runActivationEmails(env: Env, now: Date): Promise<void> {
  if (!env.RESEND_API_KEY) return
  const live = env.ACTIVATION_EMAIL_MODE === 'live'
  if (!live && !env.DIGEST_PREVIEW_TO?.trim()) {
    console.log('[activation-email] preview mode with no DIGEST_PREVIEW_TO; nothing sent')
    return
  }

  const nowISO = now.toISOString()
  const windowStart = new Date(now.getTime() - ACTIVATION_MAX_AGE_MS).toISOString()
  const from = windowStart > ACTIVATION_SIGNUPS_FROM ? windowStart : ACTIVATION_SIGNUPS_FROM
  const to = new Date(now.getTime() - ACTIVATION_MIN_AGE_MS).toISOString()

  const candidates = await env.DB.prepare(`
    SELECT u.id, u.email, s.id AS siteId, s.name AS siteName, s.domain AS siteDomain
    FROM users u
    LEFT JOIN sites s ON s.id = (SELECT id FROM sites WHERE user_id = u.id ORDER BY created_at, id LIMIT 1)
    WHERE u.created_at >= ?
      AND u.created_at <= ?
      AND u.activation_email_sent_at IS NULL
      AND u.digest_opt_out = 0
      AND COALESCE(u.first_touch_is_internal, 0) = 0
      AND u.first_activity_alert_sent_at IS NULL
      AND NOT EXISTS (
        SELECT 1 FROM sites own
        WHERE own.user_id = u.id
          AND (EXISTS (SELECT 1 FROM pageviews p WHERE p.site_id = own.id)
            OR EXISTS (SELECT 1 FROM custom_events e WHERE e.site_id = own.id))
      )
    ORDER BY u.created_at
  `).bind(from, to).all<ActivationCandidate>()

  // Oldest first, but anyone who failed last time goes to the back, so people
  // whose email always fails can't use up every run's limit.
  const eligible = (candidates.results ?? []).filter(u => !isReservedEmail(u.email) && !isInternalOrTestEmail(u.email))
  const failedBefore = await readFailedActivationIds(env)
  const queue = [
    ...eligible.filter(u => !failedBefore.includes(u.id)),
    ...failedBefore.flatMap(id => eligible.filter(u => u.id === id)),
  ]
  const stillFailed = new Set(failedBefore.filter(id => eligible.some(u => u.id === id)))

  let attempted = 0
  let failed = 0
  for (const user of queue) {
    if (attempted >= ACTIVATION_MAX_PER_RUN) {
      console.log(`[activation-email] stopped at ${attempted}; the next daily run continues`)
      break
    }
    // One person's failure must not stop the others.
    try {
      const unsubToken = await signUnsubscribe(user.id, unsubscribeSecret(env))
      const unsubUrl = `${getPublicBaseUrl(env)}/api/digest/unsubscribe?token=${unsubToken}`
      const mail = { to: user.email, ...activationEmail(env, user, unsubUrl), unsubUrl, idempotencyKey: `activation-email/${user.id}` }
      if (!live) {
        const previewKey = `activation-email-preview:${user.id}`
        if (await env.KV.get(previewKey)) continue
        attempted++
        const preview = await deliverActivationEmail(env, mail, false)
        if (preview !== 'sent') throw new Error(`preview: ${preview}`)
        await env.KV.put(previewKey, nowISO, { expirationTtl: 2 * ACTIVATION_MAX_AGE_MS / 1000 })
        stillFailed.delete(user.id)
        continue
      }

      attempted++
      const claim = await env.DB.prepare(
        'UPDATE users SET activation_email_sent_at = ? WHERE id = ? AND activation_email_sent_at IS NULL'
      ).bind(nowISO, user.id).run()
      if (Number(claim.meta.changes ?? 0) === 0) continue
      const outcome = await deliverActivationEmail(env, mail, true)
      if (outcome === 'unknown') throw new Error('no answer from the email provider; it may have been sent, so it will not be repeated')
      if (outcome === 'refused') {
        await env.DB.prepare(
          'UPDATE users SET activation_email_sent_at = NULL WHERE id = ? AND activation_email_sent_at = ?'
        ).bind(user.id, nowISO).run()
        throw new Error('refused by the email provider; the next run retries')
      }
      stillFailed.delete(user.id)
    } catch (err) {
      failed++
      stillFailed.delete(user.id) // re-added at the end of the list
      stillFailed.add(user.id)
      console.error(`[activation-email] user ${user.id} failed`, err)
    }
  }
  if (stillFailed.size > 0 || failedBefore.length > 0) {
    await env.KV.put(ACTIVATION_FAILED_KEY, JSON.stringify([...stillFailed]), { expirationTtl: ACTIVATION_MAX_AGE_MS / 1000 })
      .catch(err => { console.error('[activation-email] could not save the retry order', err) })
  }
  if (failed > 0) throw new Error(`${failed} setup reminder(s) failed; see the log for which will be retried`)
}

/** Only affects the order, so an unreadable list counts as empty. */
async function readFailedActivationIds(env: Env): Promise<string[]> {
  try {
    const ids: unknown = JSON.parse(await env.KV.get(ACTIVATION_FAILED_KEY) ?? '[]')
    return Array.isArray(ids) ? [...new Set(ids.filter(id => typeof id === 'string'))] : []
  } catch (err) {
    console.error('[activation-email] could not read the retry order', err)
    return []
  }
}

/**
 * Repeats a request that got no answer; the idempotency key keeps that to one
 * email. Once one has gone unanswered it may have been accepted, so a refusal
 * after that proves nothing: only a success settles it.
 */
async function deliverActivationEmail(env: Env, mail: Parameters<typeof deliverDigest>[1], live: boolean): Promise<'sent' | 'refused' | 'unknown'> {
  let unanswered = false
  for (let attempt = 1; attempt <= 3; attempt++) {
    try {
      if (await deliverDigest(env, mail, live)) return 'sent'
      if (!unanswered) return 'refused'
    } catch (err) {
      unanswered = true
      console.error(`[activation-email] attempt ${attempt} got no answer`, err)
    }
  }
  return 'unknown'
}

/** The secret the unsubscribe route checks against. A link signed with a stand-in would not work. */
function unsubscribeSecret(env: Env): string {
  if (!env.BEAM_JWT_SECRET) throw new Error('BEAM_JWT_SECRET is not set')
  return env.BEAM_JWT_SECRET
}

async function nexusTrace(env: Env, name: string, fn: () => Promise<void>): Promise<void> {
  const apiKey = env.NEXUS_API_KEY
  if (!apiKey) return fn()

  const baseUrl = 'https://nexus.keylightdigital.dev'
  const startedAt = new Date().toISOString()
  let traceId = ''

  try {
    const res = await fetch(`${baseUrl}/api/v1/traces`, {
      method: 'POST',
      headers: { 'Authorization': `Bearer ${apiKey}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ agent_id: 'beam', name, status: 'running', started_at: startedAt }),
    })
    const data = await res.json() as { trace_id?: string }
    traceId = data.trace_id ?? ''
  } catch { /* don't block on trace failure */ }

  try {
    await fn()
    if (traceId) {
      await fetch(`${baseUrl}/api/v1/traces/${traceId}`, {
        method: 'PATCH',
        headers: { 'Authorization': `Bearer ${apiKey}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ status: 'success', ended_at: new Date().toISOString() }),
      }).catch(() => {})
    }
  } catch (err) {
    if (traceId) {
      await fetch(`${baseUrl}/api/v1/traces/${traceId}`, {
        method: 'PATCH',
        headers: { 'Authorization': `Bearer ${apiKey}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ status: 'error', ended_at: new Date().toISOString() }),
      }).catch(() => {})
    }
    throw err
  }
}

export async function handleScheduled(env: Env, cronExpression?: string): Promise<void> {
  const cron = cronExpression?.trim()
  const now = new Date()

  // Backward-compatible: when no cron string is provided (tests/manual calls), run every job.
  const shouldRunWeeklyDigests = !cron || (cron === DAILY_CRON && now.getUTCDay() === DIGEST_DAY_UTC)
  const shouldRunTrafficAlerts = !cron || cron === DAILY_CRON
  const shouldRunActivationEmails = !cron || cron === DAILY_CRON

  if (shouldRunTrafficAlerts) {
    // Backstop for visitor-hash salts: collection deletes old salts when a new
    // day's salt is created, but a quiet day would otherwise leave one behind.
    // Runs before the alerts, which rethrow on failure and would skip it.
    try {
      await deleteExpiredSalts(env.DB, now)
    } catch (err) {
      console.error('[scheduled] deleting expired visitor salts failed', err)
    }
  }

  // Each job runs even if the other fails; the first failure is rethrown at the
  // end so the cron invocation still reports it.
  const failures: unknown[] = []
  if (shouldRunTrafficAlerts) {
    await nexusTrace(env, 'traffic-alerts', () => runTrafficAlerts(env, now)).catch(err => { failures.push(err) })
  }
  if (shouldRunWeeklyDigests) {
    await nexusTrace(env, 'weekly-digest', () => runWeeklyDigests(env, now)).catch(err => { failures.push(err) })
  }
  if (shouldRunActivationEmails) {
    await nexusTrace(env, 'activation-email', () => runActivationEmails(env, now)).catch(err => { failures.push(err) })
  }
  if (failures.length > 0) throw failures[0]
}
