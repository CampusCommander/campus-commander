import 'reflect-metadata';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire, registerHooks } from 'node:module';
import { fileURLToPath } from 'node:url';
import { after, before, test } from 'node:test';
import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Module,
  NotFoundException,
  ServiceUnavailableException,
} from '@nestjs/common';
import esbuild from 'esbuild';

/**
 * The replay filter of OU slice S1 (S1 design 3.9, EC19).
 *
 * A refusing request that holds a session, no commit mark, and a registered version reader
 * answers 409 `access-reloaded` after one read. Every other refusal keeps its base answer and
 * sends no read.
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

const require = createRequire(import.meta.url);
const { Test } = require('@nestjs/testing');

const { ApplicationExceptionFilter, securityHeaders } = await import(
  './security.ts'
);
const { AccessChangedException } = await import(
  './auth/access-changed.errors.ts'
);
const { DatabaseService } = await import('./database/database.service.ts');

const ACTOR = '44444444-4444-4444-8444-444444444444';
const CORRELATION = 'correlation-1';

/** The session that the guard sets on the request of the next call. */
const held = { session: null };
/** The version reader calls of the last request. */
const reads = [];
/** The statements of the fake pool. */
const statements = [];

const session = (permissionVersion = 5) => ({
  identity: {
    id: ACTOR,
    displayName: 'Grace Hopper',
    permissions: ['identity:read'],
    permissionVersion,
    grants: [],
    assetCoverage: [],
    scopeRevision: 1,
    preferences: { theme: 'system', navigationCollapsed: false },
  },
  expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
  csrfToken: 'a'.repeat(64),
});

/** The real DatabaseService over a fake pool, so a completed statement marks its request. */
function databaseService() {
  const client = {
    query: async (text) => {
      statements.push(text);
      return { rows: [], rowCount: 1 };
    },
    release: () => undefined,
  };
  const service = new DatabaseService({ deployment: undefined });
  service.pool = {
    query: async (text) => {
      statements.push(text);
      return { rows: [], rowCount: 1 };
    },
    connect: async () => client,
  };
  return service;
}

/** The version reader of the filter. Each test names its answer. */
const versions = {
  answer: null,
  async current(principalId) {
    reads.push(principalId);
    if (versions.answer === 'reject') throw new Error('store-unavailable');
    return versions.answer;
  },
};

/**
 * One route that refuses the way its case names. esbuild is not in the loader chain here, so the
 * harness writes the route metadata that `@Controller` and `@Get` write: a GET of `devices/:case`
 * whose handler receives the request as its first argument.
 */
class ReplayController {
  async refuse(request) {
    const name = request.path.split('/').pop();
    if (name === 'no-session') throw new ForbiddenException('denied');
    request.session = held.session ?? session();
    if (name === 'forbidden') throw new ForbiddenException('denied');
    if (name === 'access-changed') throw new AccessChangedException();
    if (name === 'bad-request') throw new BadRequestException('bad');
    if (name === 'not-found') throw new NotFoundException('gone');
    if (name === 'conflict') throw new ConflictException('changed');
    if (name === 'unavailable') throw new ServiceUnavailableException('down');
    if (name === 'marked' || name === 'marked-changed') {
      // One completed statement of a replayable transaction marks the request.
      await databaseService().transaction(
        async (client) => {
          await client.query(
            'UPDATE cc.application_principals SET preferences=$1 WHERE id=$2',
            [{}, ACTOR],
          );
        },
        { replayable: true },
      );
      if (name === 'marked-changed') throw new AccessChangedException();
      throw new ForbiddenException('denied');
    }
    throw new Error(`unknown case ${name}`);
  }
}
Reflect.defineMetadata('path', 'devices', ReplayController);
Reflect.defineMetadata('path', ':case', ReplayController.prototype.refuse);
// `RequestMethod.GET` is 0.
Reflect.defineMetadata('method', 0, ReplayController.prototype.refuse);
// The `@Req()` parameter of the handler. Nest reads `__routeArguments__` from the class and the
// method name, with key `<paramtype>:<index>`; `RouteParamtypes.REQUEST` is 0.
Reflect.defineMetadata(
  '__routeArguments__',
  { '0:0': { index: 0, data: undefined, pipes: [] } },
  ReplayController,
  'refuse',
);

let app;
let origin;

before(async () => {
  class ReplayModule {}
  Module({ controllers: [ReplayController] })(ReplayModule);
  const moduleRef = await Test.createTestingModule({
    imports: [ReplayModule],
  }).compile();
  app = moduleRef.createNestApplication({ logger: false });
  app.setGlobalPrefix('api');
  app.use(securityHeaders);
  app.useGlobalFilters(new ApplicationExceptionFilter(undefined, versions));
  await app.listen(0, '127.0.0.1');
  origin = `http://127.0.0.1:${app.getHttpServer().address().port}`;
});

after(async () => {
  app?.getHttpServer().closeAllConnections?.();
  await app?.close();
});

/** One request, with fresh records. */
async function send(name) {
  reads.length = 0;
  statements.length = 0;
  held.session = session();
  const response = await fetch(`${origin}/api/devices/${name}`, {
    headers: { 'x-correlation-id': CORRELATION },
  });
  const body = await response.json().catch(() => null);
  return { status: response.status, body };
}

test('F1: another version answers 409 access-reloaded after one read', async () => {
  versions.answer = 6;
  const answer = await send('forbidden');
  assert.equal(answer.status, 409);
  assert.deepEqual(answer.body, { reason: 'access-reloaded' });
  assert.deepEqual(reads, [ACTOR]);
});

test('F2: one completed statement keeps the base 403 and sends no read', async () => {
  versions.answer = 6;
  const answer = await send('marked');
  assert.equal(answer.status, 403);
  assert.equal(answer.body.message, 'denied');
  // BEGIN, the one UPDATE, and COMMIT reach the fake pool.
  assert.deepEqual(statements.filter((text) => /^UPDATE/.test(text)).length, 1);
  assert.deepEqual(reads, []);
});

test('F3: an equal version, a null answer, and a failed read keep the base 403', async () => {
  for (const value of [5, null, 'reject']) {
    versions.answer = value;
    const answer = await send('forbidden');
    assert.equal(answer.status, 403, `reader answer ${value}`);
    assert.equal(answer.body.message, 'denied');
    assert.deepEqual(reads, [ACTOR]);
  }
});

test('F4: no session keeps the base 403 and sends no read', async () => {
  versions.answer = 6;
  const answer = await send('no-session');
  assert.equal(answer.status, 403);
  assert.equal(answer.body.message, 'denied');
  assert.deepEqual(reads, []);
});

test('F4: statuses 400, 404, 409, and 503 keep their answer and send no read', async () => {
  versions.answer = 6;
  const cases = [
    ['bad-request', 400],
    ['not-found', 404],
    ['conflict', 409],
    ['unavailable', 503],
  ];
  for (const [name, status] of cases) {
    const answer = await send(name);
    assert.equal(answer.status, status, name);
    assert.notEqual(answer.body.reason, 'access-reloaded', name);
    assert.deepEqual(reads, [], name);
  }
});

test('F5: AccessChangedException answers 409 without a mark and 401 with one', async () => {
  versions.answer = 6;
  const reloaded = await send('access-changed');
  assert.equal(reloaded.status, 409);
  assert.deepEqual(reloaded.body, { reason: 'access-reloaded' });
  assert.deepEqual(reads, [ACTOR]);
  const changed = await send('marked-changed');
  assert.equal(changed.status, 401);
  assert.equal(changed.body.code, 'access-changed');
  assert.deepEqual(reads, []);
});
