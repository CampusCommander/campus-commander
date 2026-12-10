/**
 * The shared domain refresh (design section 5, the second EK-B3 Refresh row, and section 9.4).
 *
 * The scope is a required argument. A missing scope throws, and a scope that does not cover
 * the whole domain throws the same TypeError that `scopeClause` throws (eng-lead ruling 2).
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import { HttpException } from '@nestjs/common';
import { deviceDescriptor } from '../devices/device-query.ts';
import { userDescriptor } from '../users/user-query.ts';
import { EntityDomainRefresh } from './entity-domain-refresh.ts';
import { FULL_ACCESS } from './entity-scope.ts';
import { testEntity } from './test-entity.mjs';

const session = { identity: { id: 'a', permissionVersion: 1 } };
const correlationId = '22222222-2222-4222-8222-222222222222';
const current = { customerId: 'C0123456', generation: 3, status: 'ready' };
const started = { ...current, status: 'running' };

const health = (failures = [null, null]) => ({
  customerId: current.customerId,
  generation: current.generation,
  observedAt: '2026-10-20T12:00:00.000Z',
  backgroundFailure: null,
  check: null,
  capabilities: [
    {
      capability: 'customer-identity',
      scopeVerified: failures[0] === null,
      failure: failures[0],
      checkedAt: '2026-10-20T12:00:00.000Z',
      lastSucceededAt: null,
      correlationId: null,
    },
    {
      capability: 'domain-observations',
      scopeVerified: failures[1] === null,
      failure: failures[1],
      checkedAt: '2026-10-20T12:00:00.000Z',
      lastSucceededAt: null,
      correlationId: null,
    },
  ],
});

function fakes(descriptor, { checkHealth = async () => health() } = {}) {
  const calls = [];
  const port = {
    async authorize(_session, customer, correlation) {
      calls.push(['authorize', customer, correlation]);
    },
    async requestSync(_session, received, correlation) {
      calls.push(['requestSync', received.customerId, correlation]);
      return started;
    },
    async checkHealth(
      _session,
      customer,
      generation,
      capabilities,
      correlation,
    ) {
      calls.push([
        'checkHealth',
        customer,
        generation,
        capabilities,
        correlation,
      ]);
      return checkHealth();
    },
  };
  return { calls, refresh: new EntityDomainRefresh(descriptor, port) };
}

/** Settle a call into a value or an error so a wrong answer reads as an assertion. */
const settle = (call) =>
  Promise.resolve(typeof call === 'function' ? call() : call).then(
    (value) => ({ value }),
    (error) => ({ error }),
  );

test('every descriptor runs authorize, sync, and check in that order', async () => {
  for (const descriptor of [deviceDescriptor, userDescriptor, testEntity]) {
    const { calls, refresh } = fakes(descriptor);
    const answer = await settle(() =>
      refresh.request(FULL_ACCESS, session, current, correlationId),
    );
    assert.equal(
      answer.error,
      undefined,
      `The request answers: ${answer.error}`,
    );
    assert.deepEqual(answer.value, {
      sync: started,
      domain: { status: 'refreshed', reason: null },
    });
    assert.deepEqual(
      calls.map((call) => call[0]),
      ['authorize', 'requestSync', 'checkHealth'],
    );
    assert.deepEqual(calls[2][3], ['customer-identity', 'domain-observations']);
  }
});

test('a domain refresh refuses a missing, undefined, or null scope', async () => {
  const { calls, refresh } = fakes(deviceDescriptor);
  for (const scope of [undefined, null]) {
    await assert.rejects(
      refresh.request(scope, session, current, correlationId),
      TypeError,
    );
  }
  await assert.rejects(refresh.request(), TypeError);
  assert.deepEqual(calls, [], 'A refused scope starts no read.');
});

test('a scope that does not cover the domain answers 403 before authorize', async () => {
  const { calls, refresh } = fakes(deviceDescriptor);
  await assert.rejects(
    refresh.request({ coverage: 'ou' }, session, current, correlationId),
    (error) => {
      assert.equal(error.getStatus(), 403);
      assert.deepEqual(error.getResponse(), {
        reason: 'domain-scope-required',
      });
      return true;
    },
  );
  assert.deepEqual(calls, [], 'A scoped request starts no read.');
});

test('a 429 answers busy and any other check failure answers unavailable', async () => {
  for (const [failure, reason] of [
    [new HttpException({ reason: 'health-rate-limited' }, 429), 'busy'],
    [new Error('google unreachable'), 'unavailable'],
  ]) {
    const { refresh } = fakes(deviceDescriptor, {
      checkHealth: async () => {
        throw failure;
      },
    });
    const answer = await settle(() =>
      refresh.request(FULL_ACCESS, session, current, correlationId),
    );
    assert.equal(
      answer.error,
      undefined,
      `The request answers: ${answer.error}`,
    );
    assert.deepEqual(answer.value, {
      sync: started,
      domain: { status: 'failed', reason },
    });
  }
});
