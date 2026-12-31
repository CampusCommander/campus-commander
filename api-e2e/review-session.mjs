// Interactive review keeps the product session lengths, which the deployment
// schema applies to an omitted key. Automated runs keep short sessions, so
// their expiry checks finish quickly.
export function reviewSessionKeys({ clientReview, mockIntegration }) {
  return clientReview && !mockIntegration
    ? {}
    : { sessionLifetimeSeconds: 300, sessionIdleSeconds: 60 };
}

/**
 * Whether a session that ends at `expiresAt` needs a fresh sign-in before the
 * next helper call. A session with less than 30 seconds left renews, so the
 * call never races the absolute lifetime. An ended or unreadable expiry renews.
 */
export function sessionNeedsRenewal(expiresAt, now = Date.now()) {
  const end = Date.parse(expiresAt);
  if (!Number.isFinite(end)) return true;
  return end - now < 30 * 1000;
}
