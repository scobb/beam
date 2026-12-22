export interface Env {
  DB: D1Database
  KV: KVNamespace
  BEAM_JWT_SECRET?: string
  STRIPE_SECRET_KEY?: string
  STRIPE_WEBHOOK_SECRET?: string
  STRIPE_LAUNCH_PROMOTION_CODE_ID?: string
  // Test-mode price ids for staging/local; production uses the ones in lib/pricing.ts
  STRIPE_PRO_MONTHLY_PRICE_ID?: string
  STRIPE_PRO_ANNUAL_PRICE_ID?: string
  RESEND_API_KEY?: string
  ENVIRONMENT?: string
  GOOGLE_SITE_VERIFICATION?: string
  BEAM_SELF_SITE_ID?: string
  PUBLIC_BASE_URL?: string
  INDEXNOW_KEY?: string
  SENTRY_DSN?: string
  /** Commit SHA, set by deploy via --var; @sentry/cloudflare reads it as the release. */
  SENTRY_RELEASE?: string
  NEXUS_API_KEY?: string
  /** 'live' sends weekly digests to their owners. Anything else is preview mode (see deliverDigest). */
  DIGEST_MODE?: string
  /** Preview mode: every digest goes here instead, unsubscribe link removed. Unset: digests are not sent. */
  DIGEST_PREVIEW_TO?: string
  /** 'live' sends setup reminders to new signups. Anything else previews them to DIGEST_PREVIEW_TO. Separate from DIGEST_MODE so each can go live alone. */
  ACTIVATION_EMAIL_MODE?: string
  /** Comma-separated login emails that can see Beam's own funnel pages (see lib/owner.ts). Unset: nobody can. */
  OWNER_EMAILS?: string
  /** Signups allowed per IP per hour. Set on staging so the smoke tests can run; unset: 10. */
  SIGNUP_LIMIT_PER_HOUR?: string
  /** 'enforce' drops hits from self-declared bots. Anything else only counts them (see lib/collectBotFilter.ts). */
  COLLECT_BOT_FILTER?: string
  /** Analytics Engine dataset counting flagged hits. Unset: nothing is counted. */
  COLLECT_BOTS?: AnalyticsEngineDataset
}

export type AuthUser = {
  sub: string
  email: string
  /** Current plan, read from D1 by authMiddleware on every request. */
  plan: string
  /** users.session_version at login; missing from tokens issued before it existed. */
  sv?: number
  exp: number
}
