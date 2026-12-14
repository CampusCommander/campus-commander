import assert from 'node:assert/strict';
import test from 'node:test';
import { deploymentConfigSchema } from '../dist/deployment/lib/deployment.js';
import { reviewSessionKeys } from './review-session.mjs';

const applicationAuth = deploymentConfigSchema.shape.applicationAuth;
const requiredKeys = {
  issuer: 'https://issuer.example.org',
  clientId: 'example-client-id',
  clientSecretRef: {
    provider: 'file',
    path: '/run/secrets/oidc-client-secret',
  },
  publicOrigin: 'https://console.example.org',
};
const automatedKeys = { sessionLifetimeSeconds: 300, sessionIdleSeconds: 60 };

const combinations = [
  { clientReview: true, mockIntegration: false },
  { clientReview: true, mockIntegration: true },
  { clientReview: false, mockIntegration: true },
  { clientReview: false, mockIntegration: false },
];

for (const { clientReview, mockIntegration } of combinations) {
  const label = `clientReview=${clientReview} mockIntegration=${mockIntegration}`;
  const interactive = clientReview && !mockIntegration;
  test(`${label} resolves the session lengths`, () => {
    const sessionKeys = reviewSessionKeys({ clientReview, mockIntegration });
    const input = { ...requiredKeys, ...sessionKeys };
    if (interactive) {
      assert.equal(Object.hasOwn(input, 'sessionLifetimeSeconds'), false);
      assert.equal(Object.hasOwn(input, 'sessionIdleSeconds'), false);
    } else {
      assert.deepEqual(sessionKeys, automatedKeys);
    }
    const config = applicationAuth.parse(input);
    assert.equal(config.sessionLifetimeSeconds, interactive ? 28800 : 300);
    assert.equal(config.sessionIdleSeconds, interactive ? 1800 : 60);
  });
}
