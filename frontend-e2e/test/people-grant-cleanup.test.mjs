/**
 * Focused regressions of the FS-09 read grant setup and restore.
 *
 * The tests import the production `grantRead`, `revokeRead`, and `revokeReads` entrypoints and
 * run them over a controlled request double. No stack and no browser binary is needed.
 * `@playwright/test` is redirected to a status assertion for this process only.
 */
import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import test from 'node:test';

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === '@playwright/test') {
      return {
        url: new URL('./support/grant-request-expect.mjs', import.meta.url)
          .href,
        shortCircuit: true,
      };
    }
    try {
      return nextResolve(specifier, context);
    } catch (error) {
      if (
        error.code === 'ERR_MODULE_NOT_FOUND' &&
        specifier.startsWith('.') &&
        context.parentURL?.includes('/frontend-e2e/walks/')
      ) {
        return nextResolve(`${specifier}.ts`, context);
      }
      throw error;
    }
  },
});

const { grantRead, revokeRead, revokeReads } = await import(
  '../walks/lib/people.ts'
);

const PERSON = { name: 'Devices Reader', signInId: 'review-observer' };

const reply = (status, body) => ({
  status,
  json: async () => body,
  text: async () => (body === undefined ? '' : JSON.stringify(body)),
});

/** One controlled application over an in-memory access list. */
function createStack(options = {}) {
  const state = {
    principals:
      options.principals === undefined
        ? [{ id: 'principal-1', subject: PERSON.signInId }]
        : options.principals,
    principalsStatus: options.principalsStatus ?? 200,
    roles: options.roles ?? [],
    rolesStatus: options.rolesStatus ?? 200,
    collections: options.collections ?? [],
    collectionsStatus: options.collectionsStatus ?? 200,
    assignments: options.assignments ?? [],
    roleCreateStatus: options.roleCreateStatus ?? 201,
    nextCollection: 1,
    nextRole: 1,
    nextAssignment: 1,
  };
  const requests = [];
  const handle = async (method, path, body) => {
    if (method === 'GET' && path === '/api/auth/session')
      return reply(200, { csrfToken: 'token' });
    if (method === 'GET' && path.startsWith('/api/platform-users')) {
      if (state.principalsStatus !== 200)
        return reply(state.principalsStatus, { message: 'failed' });
      return reply(200, { items: state.principals });
    }
    if (method === 'GET' && path === '/api/access/org-units')
      return reply(200, {
        units: [{ orgUnitId: 'root-1', parentOrgUnitId: null }],
      });
    if (method === 'GET' && path === '/api/access/collections') {
      if (state.collectionsStatus !== 200)
        return reply(state.collectionsStatus, { message: 'failed' });
      return reply(200, { items: state.collections });
    }
    if (method === 'POST' && path === '/api/access/collections') {
      const collection = {
        collectionId: `collection-${state.nextCollection++}`,
        name: body.name,
        revision: 1,
      };
      state.collections.push(collection);
      return reply(201, { collection });
    }
    if (
      method === 'POST' &&
      /^\/api\/access\/collections\/[^/]+\/delete$/.test(path)
    ) {
      const id = decodeURIComponent(path.split('/')[4]);
      state.collections = state.collections.filter(
        (collection) => collection.collectionId !== id,
      );
      return reply(200, {});
    }
    if (method === 'GET' && path === '/api/access/roles') {
      if (state.rolesStatus !== 200)
        return reply(state.rolesStatus, { message: 'failed' });
      return reply(200, { items: state.roles });
    }
    if (method === 'POST' && path === '/api/access/roles') {
      if (state.roleCreateStatus !== 201)
        return reply(state.roleCreateStatus, { message: 'refused' });
      const role = {
        roleId: `role-${state.nextRole++}`,
        name: body.name,
        revision: 1,
      };
      state.roles.push(role);
      return reply(201, { role });
    }
    if (
      method === 'POST' &&
      /^\/api\/access\/roles\/[^/]+\/delete$/.test(path)
    ) {
      const id = decodeURIComponent(path.split('/')[4]);
      state.roles = state.roles.filter((role) => role.roleId !== id);
      return reply(200, {});
    }
    if (method === 'GET' && path.startsWith('/api/access/assignments'))
      return reply(200, { items: state.assignments });
    if (method === 'POST' && path === '/api/access/assignments') {
      state.assignments.push({
        assignmentId: `assignment-${state.nextAssignment++}`,
        principal: { id: body.principalId },
        role: { roleId: body.roleId },
        collection: { collectionId: body.collectionId },
      });
      return reply(201, {});
    }
    if (
      method === 'POST' &&
      /^\/api\/access\/assignments\/[^/]+\/delete$/.test(path)
    ) {
      const id = decodeURIComponent(path.split('/')[4]);
      state.assignments = state.assignments.filter(
        (assignment) => assignment.assignmentId !== id,
      );
      return reply(200, {});
    }
    throw new Error(`Unexpected request ${method} ${path}`);
  };
  const fetch = async (path, init = {}) => {
    const method = init.method ?? 'GET';
    const body = init.body ? JSON.parse(init.body) : undefined;
    requests.push({ method, path, body });
    return handle(method, path, body);
  };
  return { state, requests, fetch };
}

/** One page double whose evaluate runs the production read with the controlled fetch. */
function createPage(stack) {
  return {
    async evaluate(expression, argument) {
      const previous = globalThis.fetch;
      globalThis.fetch = stack.fetch;
      try {
        return await expression(argument);
      } finally {
        globalThis.fetch = previous;
      }
    },
  };
}

const postOf = (stack, path) =>
  stack.requests.find(
    (request) => request.method === 'POST' && request.path === path,
  );

test('a refused role create removes the collection that the grant created', async () => {
  const stack = createStack({ roleCreateStatus: 500 });
  const page = createPage(stack);

  await assert.rejects(
    () => grantRead(page, PERSON, 'users'),
    /\/api\/access\/roles/,
  );

  assert.ok(postOf(stack, '/api/access/collections/collection-1/delete'));
  assert.equal(
    postOf(stack, '/api/access/collections/collection-1/delete').body
      .expectedRevision,
    1,
  );
  assert.equal(postOf(stack, '/api/access/assignments'), undefined);
  assert.deepEqual(stack.state.collections, []);
});

test('a failed principal read rejects and still removes the role and the collection', async () => {
  const stack = createStack({
    principalsStatus: 500,
    roles: [{ roleId: 'role-1', name: 'Walk Users Read', revision: 3 }],
    collections: [
      { collectionId: 'collection-1', name: 'Walk Domain', revision: 4 },
    ],
  });
  const page = createPage(stack);

  await assert.rejects(
    () => revokeRead(page, PERSON, 'users'),
    (error) => {
      assert.ok(error instanceof AggregateError);
      assert.match(error.message, /read grant restore failed/);
      return true;
    },
  );
  assert.ok(postOf(stack, '/api/access/roles/role-1/delete'));
  assert.ok(postOf(stack, '/api/access/collections/collection-1/delete'));
});

test('an absent principal is a clean read and still removes the role and the collection', async () => {
  const stack = createStack({
    principals: [],
    roles: [{ roleId: 'role-1', name: 'Walk Users Read', revision: 3 }],
    collections: [
      { collectionId: 'collection-1', name: 'Walk Domain', revision: 4 },
    ],
  });
  const page = createPage(stack);

  await revokeRead(page, PERSON, 'users');

  assert.ok(postOf(stack, '/api/access/roles/role-1/delete'));
  assert.ok(postOf(stack, '/api/access/collections/collection-1/delete'));
});

test('both reader restorations are attempted when each fails', async () => {
  const stack = createStack({ principalsStatus: 500 });
  const page = createPage(stack);

  let caught = null;
  try {
    await revokeReads(page, [
      { person: PERSON, entity: 'users' },
      {
        person: { name: 'Users Reader', signInId: 'review-recipient' },
        entity: 'devices',
      },
    ]);
  } catch (error) {
    caught = error;
  }

  assert.ok(caught instanceof AggregateError);
  assert.equal(caught.errors.length, 2);
  assert.equal(
    stack.requests.filter((request) =>
      request.path.startsWith('/api/platform-users'),
    ).length,
    2,
  );
  assert.match(caught.message, /read grant restore failed/);
});
