import assert from 'node:assert/strict';
import test from 'node:test';
import { deploymentConfigSchema } from '../dist/deployment/lib/deployment.js';
import { reviewSessionKeys, sessionNeedsRenewal } from './review-session.mjs';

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
  {
    clientReview: true,
    mockIntegration: false,
    sessionKeys: {},
    lifetime: 28800,
    idle: 1800,
  },
  {
    clientReview: true,
    mockIntegration: true,
    sessionKeys: automatedKeys,
    lifetime: 300,
    idle: 60,
  },
  {
    clientReview: false,
    mockIntegration: true,
    sessionKeys: automatedKeys,
    lifetime: 300,
    idle: 60,
  },
  {
    clientReview: false,
    mockIntegration: false,
    sessionKeys: automatedKeys,
    lifetime: 300,
    idle: 60,
  },
];

for (const {
  clientReview,
  mockIntegration,
  sessionKeys: expectedKeys,
  lifetime,
  idle,
} of combinations) {
  const label = `clientReview=${clientReview} mockIntegration=${mockIntegration}`;
  test(`${label} resolves the session lengths`, () => {
    const sessionKeys = reviewSessionKeys({ clientReview, mockIntegration });
    assert.deepEqual(sessionKeys, expectedKeys);
    const input = { ...requiredKeys, ...sessionKeys };
    if (Object.keys(expectedKeys).length === 0) {
      assert.equal(Object.hasOwn(input, 'sessionLifetimeSeconds'), false);
      assert.equal(Object.hasOwn(input, 'sessionIdleSeconds'), false);
    }
    const config = applicationAuth.parse(input);
    assert.equal(config.sessionLifetimeSeconds, lifetime);
    assert.equal(config.sessionIdleSeconds, idle);
  });
}

const now = Date.now();
const at = (seconds) => new Date(now + seconds * 1000).toISOString();

test('a session with more than 30 seconds left does not renew', () => {
  assert.equal(sessionNeedsRenewal(at(31), now), false);
});

test('a session with less than 30 seconds left renews', () => {
  assert.equal(sessionNeedsRenewal(at(29), now), true);
});

test('a session with exactly 30 seconds left does not renew', () => {
  assert.equal(sessionNeedsRenewal(at(30), now), false);
});

test('an ended session renews', () => {
  assert.equal(sessionNeedsRenewal(at(-1), now), true);
});

test('a session without a readable expiry renews', () => {
  assert.equal(sessionNeedsRenewal(undefined, now), true);
});
