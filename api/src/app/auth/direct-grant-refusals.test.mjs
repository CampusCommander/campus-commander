import 'reflect-metadata';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire, registerHooks } from 'node:module';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { ASSET_ACTIONS } from '@campus/application-contracts';
import esbuild from 'esbuild';

/**
 * S1 design 3.7: the route answers of the direct asset grant refusals (S1 design 3.7).
 *
 * Node's type stripping does not transform the Nest constructor properties of the API sources.
 * Compile the `api/src` TypeScript for this test only, as the route tests do, so the real
 * services answer these rejections.
 */
registerHooks({
  load(url, context, nextLoad) {
    if (url.endsWith('.ts') && url.includes('/api/src/')) {
      const file = fileURLToPath(url);
      const { code } = esbuild.transformSync(readFileSync(file, 'utf8'), {
        loader: 'ts',
        format: 'esm',
        target: 'node22',
        tsconfigRaw: {
          compilerOptions: {
            experimentalDecorators: true,
            useDefineForClassFields: false,
          },
        },
        sourcefile: file,
      });
      return { format: 'module', shortCircuit: true, source: code };
    }
    return nextLoad(url, context);
  },
});

const { PlatformAccessService } = await import('./platform-access.service.ts');
const { InvitationService } = await import('./invitation.service.ts');
const { PlatformAccessController } = await import(
  './platform-access.controller.ts'
);
const { ApplicationExceptionFilter } = await import('../security.ts');
const { AuthGuard } = await import('./auth.guard.ts');
const { AuthService } = await import('./auth.service.ts');
const { Test } = createRequire(import.meta.url)('@nestjs/testing');
Reflect.defineMetadata(
  'design:paramtypes',
  [PlatformAccessService, AuthService],
  PlatformAccessController,
);

/**
 * A database double raises the SQLSTATE that the production function raises. The service
 * translates it, and the test asserts the answer rather than the double.
 */
const principalId = '11111111-1111-4111-8111-111111111111';
const targetId = '22222222-2222-4222-8222-222222222222';
const session = {
  identity: { id: principalId, permissionVersion: 3 },
  csrfToken: 'a'.repeat(64),
};
const change = {
  expectedVersion: 1,
  enabled: true,
  grants: [{ action: 'devices:read', scope: { kind: 'platform' } }],
};
const rejection = (code, detail) => {
  const error = new Error(`synthetic ${code}`);
  error.code = code;
  error.detail = detail;
  return error;
};
const accessService = (error) =>
  new PlatformAccessService(
    { deployment: { phase: 3 } },
    {
      connection: {
        query: async () => {
          throw error;
        },
      },
    },
  );
const invitationService = (error) =>
  new InvitationService(
    { deployment: { phase: 3 } },
    {
      connection: {
        query: async () => {
          throw error;
        },
      },
    },
    { reserve: async () => true },
  );
const statusOf = (error) =>
  typeof error?.getStatus === 'function' ? error.getStatus() : undefined;

test('the review and the save answer 400 asset-grant-refused for SQLSTATE 22023 with that detail', async () => {
  const service = accessService(rejection('22023', 'asset-grant-refused'));
  for (const call of [
    () => service.review(session, targetId, change),
    () =>
      service.change(
        session,
        targetId,
        change,
        3,
        [],
        [],
        '33333333-3333-4333-8333-333333333333',
      ),
  ]) {
    await assert.rejects(call, (error) => {
      assert.equal(statusOf(error), 400);
      assert.deepEqual(error.getResponse(), { reason: 'asset-grant-refused' });
      return true;
    });
  }
});

test('a 22023 error with another detail throws as at the base', async () => {
  const service = accessService(rejection('22023', 'collection-required'));
  await assert.rejects(
    service.review(session, targetId, change),
    (error) => error.code === '22023' && statusOf(error) === undefined,
  );
});

test('the 42501 and P0001 answers stay', async () => {
  const forbidden = accessService(rejection('42501', 'delegation'));
  await assert.rejects(forbidden.review(session, targetId, change), (error) => {
    assert.equal(statusOf(error), 403);
    assert.deepEqual(error.getResponse(), { reason: 'delegation' });
    return true;
  });
  const conflict = accessService(rejection('P0001', 'conflict'));
  await assert.rejects(conflict.review(session, targetId, change), (error) => {
    assert.equal(statusOf(error), 409);
    assert.deepEqual(error.getResponse(), { reason: 'conflict' });
    return true;
  });
});

test('POST /api/platform-users/:id/review answers 400 for a district asset grant, calls no review function, and passes a district connection:read grant', async () => {
  const reviewCalls = [];
  const moduleRef = await Test.createTestingModule({
    controllers: [PlatformAccessController],
    providers: [
      {
        provide: PlatformAccessService,
        useValue: {
          review: async (...args) => {
            reviewCalls.push(args);
            return { reviewed: true };
          },
        },
      },
      { provide: AuthService, useValue: { authorize: async () => undefined } },
    ],
  })
    .overrideGuard(AuthGuard)
    .useValue({ canActivate: () => true })
    .compile();
  const app = moduleRef.createNestApplication({ logger: false });
  app.use((request, _response, next) => {
    request.correlationId = '33333333-3333-4333-8333-333333333333';
    request.session = session;
    next();
  });
  app.useGlobalFilters(
    new ApplicationExceptionFilter({
      error: () => undefined,
      warn: () => undefined,
    }),
  );
  await app.listen(0, '127.0.0.1');
  try {
    const address = app.getHttpServer().address();
    const origin = `http://127.0.0.1:${address.port}`;
    const post = (grants) =>
      fetch(`${origin}/api/platform-users/${targetId}/review`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ expectedVersion: 1, enabled: true, grants }),
      });
    for (const action of ASSET_ACTIONS) {
      const refused = await post([
        { action, scope: { kind: 'district', customerId: 'C0123456' } },
      ]);
      assert.equal(
        refused.status,
        400,
        `${action}: ${JSON.stringify(await refused.clone().json())}`,
      );
      assert.equal((await refused.json()).code, 'invalid-request');
    }
    assert.equal(reviewCalls.length, 0);

    const passed = await post([
      {
        action: 'connection:read',
        scope: { kind: 'district', customerId: 'C0123456' },
      },
    ]);
    assert.equal(passed.status, 201);
    assert.deepEqual(await passed.json(), { reviewed: true });
    assert.equal(reviewCalls.length, 1);
    assert.deepEqual(reviewCalls[0][2], {
      expectedVersion: 1,
      enabled: true,
      grants: [
        {
          action: 'connection:read',
          scope: { kind: 'district', customerId: 'C0123456' },
        },
      ],
    });
  } finally {
    await app.close();
  }
});

test('the invitation create and confirm answer 403 for SQLSTATE 42501', async () => {
  const service = invitationService(rejection('42501', undefined));
  await assert.rejects(
    service.create(
      session,
      {
        label: 'Invitation',
        expiresInHours: 24,
        grants: [{ action: 'devices:read', scope: { kind: 'platform' } }],
      },
      '33333333-3333-4333-8333-333333333333',
    ),
    (error) => statusOf(error) === 403,
  );
  await assert.rejects(
    service.confirm(
      session,
      targetId,
      1,
      'subject',
      '33333333-3333-4333-8333-333333333333',
    ),
    (error) => statusOf(error) === 403,
  );
});
