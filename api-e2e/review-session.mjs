// Interactive review keeps the product session lengths, which the deployment
// schema applies to an omitted key. Automated runs keep short sessions, so
// their expiry checks finish quickly.
export function reviewSessionKeys({ clientReview, mockIntegration }) {
  return clientReview && !mockIntegration
    ? {}
    : { sessionLifetimeSeconds: 300, sessionIdleSeconds: 60 };
}
