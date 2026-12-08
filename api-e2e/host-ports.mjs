import { once } from 'node:events';
import { createServer } from 'node:net';

// Docker publishes an automatic host port from this value upward when a
// container asks for a port that the host does not name. The value follows the
// Linux ephemeral range, which most hosts set to 32768-60999. The auth run
// named one automatic port before it published the API port, and the daemon
// refused the API port that an automatic allocation had just taken.
export const dockerDynamicPortStart = 32768;
export const hostPortRange = { first: 20000, last: dockerDynamicPortStart - 1 };
// The daemon answers a taken host port with one of these texts.
export const bindConflictPattern =
  /address already in use|port is already allocated/i;
// The run starts the API three times at most on a taken port before it fails.
export const portStartAttempts = 3;

/** Decide whether a daemon error reports a host port that another process
 * holds. */
export const isBindConflict = (text) =>
  bindConflictPattern.test(String(text ?? ''));

/** Decide whether the host can bind the port now. */
export async function portIsFree(port) {
  const server = createServer();
  try {
    server.listen(port, '127.0.0.1');
    await once(server, 'listening');
    return true;
  } catch {
    return false;
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
}

/**
 * Choose a host port for a published container port. The port sits below the
 * range that Docker allocates automatically, so an automatic allocation of
 * another container cannot take it after this call returns. Each candidate is
 * checked on the host before the caller uses it.
 */
export async function freePort({ first, last, attempts = 40 } = hostPortRange) {
  for (let attempt = 0; attempt < attempts; attempt++) {
    const port = first + Math.floor(Math.random() * (last - first));
    if (await portIsFree(port)) return port;
  }
  throw new Error(
    `No free host port in ${first}-${last} after ${attempts} attempts.`,
  );
}

/**
 * Start the API on a host port and recover a port that another process takes
 * between the choice and the publish.
 *
 * `start(port)` starts one API process and answers `{ bindConflict: true }`
 * when the daemon refused the port, or the started resource on success.
 * `choosePort` answers the next candidate. A conflicting start is reported
 * and the run continues on a new port, so a port that a concurrent allocation
 * takes does not fail the run. The answer names the first port that the daemon
 * accepted and every conflict that preceded it.
 */
export async function startWithPortRecovery({
  port,
  choosePort = () => freePort(),
  attempts = portStartAttempts,
  start,
}) {
  let current = port;
  const conflicts = [];
  for (let attempt = 1; attempt <= attempts; attempt++) {
    const result = await start(current);
    if (!result?.bindConflict)
      return { ...result, port: current, attempts: attempt, conflicts };
    conflicts.push({ port: current, attempt });
    if (attempt === attempts) break;
    current = await choosePort(conflicts);
  }
  throw new Error(
    `The API port stayed taken after ${attempts} attempts: ${conflicts
      .map(({ port: taken }) => taken)
      .join(', ')}.`,
  );
}
