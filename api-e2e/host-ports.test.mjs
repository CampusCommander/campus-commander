import assert from 'node:assert/strict';
import { createServer } from 'node:net';
import { once } from 'node:events';
import test from 'node:test';
import {
  dockerDynamicPortStart,
  freePort,
  hostPortRange,
  isBindConflict,
  portIsFree,
  startWithPortRecovery,
} from './host-ports.mjs';

test('a chosen host port sits below the range that Docker allocates automatically', async () => {
  const ports = await Promise.all([freePort(), freePort(), freePort()]);
  for (const port of ports) {
    assert.ok(
      port >= hostPortRange.first && port < dockerDynamicPortStart,
      `the chosen port ${port} must sit in ${hostPortRange.first}-${dockerDynamicPortStart - 1}`,
    );
    assert.equal(await portIsFree(port), true);
  }
});

test('a host port that another listener holds is not chosen', async () => {
  // Hold one candidate, then ask for a port from a range that holds only it.
  const held = createServer();
  held.listen(0, '127.0.0.1');
  await once(held, 'listening');
  const heldPort = held.address().port;
  try {
    assert.equal(await portIsFree(heldPort), false);
    await assert.rejects(
      () => freePort({ first: heldPort, last: heldPort + 1, attempts: 2 }),
      /No free host port/,
    );
  } finally {
    await new Promise((resolve) => held.close(resolve));
  }
});

test('the API starts on a new port when another listener takes the chosen one', async () => {
  // The first start answers the daemon's bind conflict, as the daemon did in
  // the runs of 2026-10-28 and 2026-10-29.
  const started = [];
  const result = await startWithPortRecovery({
    port: 21001,
    choosePort: async () => 21002,
    start: async (port) => {
      started.push(port);
      if (port === 21001) return { bindConflict: true };
      return { child: { pid: 4242 } };
    },
  });
  assert.deepEqual(started, [21001, 21002]);
  assert.equal(result.port, 21002);
  assert.equal(result.attempts, 2);
  assert.deepEqual(result.conflicts, [{ port: 21001, attempt: 1 }]);
  assert.deepEqual(result.child, { pid: 4242 });
});

test('a taken port that stays taken fails with the ports that the daemon refused', async () => {
  const started = [];
  await assert.rejects(
    () =>
      startWithPortRecovery({
        port: 21003,
        choosePort: async () => 21004,
        attempts: 2,
        start: async (port) => {
          started.push(port);
          return { bindConflict: true };
        },
      }),
    /The API port stayed taken after 2 attempts: 21003, 21004\./,
  );
  assert.deepEqual(started, [21003, 21004]);
});

test('the daemon bind messages of both observed runs count as a port conflict', () => {
  assert.equal(
    isBindConflict(
      'docker: Error response from daemon: failed to bind host port 127.0.0.1:43475/tcp: address already in use.',
    ),
    true,
  );
  assert.equal(
    isBindConflict(
      'docker: Error response from daemon: Bind for 127.0.0.1:32773 failed: port is already allocated.',
    ),
    true,
  );
  assert.equal(
    isBindConflict('docker: Error response from daemon: no such image'),
    false,
  );
  assert.equal(isBindConflict(''), false);
});
