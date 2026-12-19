/**
 * A local RESP2 server for WorkerRedis tests. It speaks enough of the protocol for node-redis,
 * and lets a test inject a command-level error, delay one transaction, or drop a connection.
 */
import net from 'node:net';

function parseCommands(buffer) {
  const commands = [];
  let offset = 0;
  while (offset < buffer.length) {
    if (buffer[offset] !== 0x2a) break;
    const headerEnd = buffer.indexOf('\r\n', offset);
    if (headerEnd < 0) break;
    const count = Number(
      buffer.subarray(offset + 1, headerEnd).toString('ascii'),
    );
    if (!Number.isInteger(count) || count < 0) break;
    let cursor = headerEnd + 2;
    const args = [];
    let complete = true;
    for (let index = 0; index < count; index += 1) {
      if (cursor >= buffer.length || buffer[cursor] !== 0x24) {
        complete = false;
        break;
      }
      const lengthEnd = buffer.indexOf('\r\n', cursor);
      if (lengthEnd < 0) {
        complete = false;
        break;
      }
      const length = Number(
        buffer.subarray(cursor + 1, lengthEnd).toString('ascii'),
      );
      const start = lengthEnd + 2;
      const end = start + length;
      if (
        !Number.isInteger(length) ||
        length < 0 ||
        end + 2 > buffer.length ||
        buffer[end] !== 0x0d ||
        buffer[end + 1] !== 0x0a
      ) {
        complete = false;
        break;
      }
      args.push(buffer.subarray(start, end).toString('utf8'));
      cursor = end + 2;
    }
    if (!complete) break;
    commands.push(args);
    offset = cursor;
  }
  return { commands, rest: buffer.subarray(offset) };
}

function normalReply(command, args) {
  switch (command) {
    case 'PING':
      return '+PONG\r\n';
    case 'DEL':
      return `:${args.length - 1}\r\n`;
    case 'ZADD':
    case 'ZREM':
      return ':0\r\n';
    case 'INCR':
      return ':1\r\n';
    case 'PUBLISH':
      return ':0\r\n';
    default:
      return '+OK\r\n';
  }
}

export async function startRedisStub(options = {}) {
  const stats = { connections: 0, commands: 0, setCount: 0, transactions: 0 };
  const sockets = new Set();
  const send = (socket, raw, delay = 0) => {
    if (socket.heldReplies) {
      socket.heldReplies.push(raw);
      return;
    }
    if (delay <= 0) {
      if (!socket.destroyed) socket.write(raw);
      return;
    }
    const timer = setTimeout(() => {
      if (!socket.destroyed) socket.write(raw);
    }, delay);
    timer.unref();
    socket.once('close', () => clearTimeout(timer));
  };
  const server = net.createServer((socket) => {
    stats.connections += 1;
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
    socket.on('error', () => undefined);
    let buffer = Buffer.alloc(0);
    let transaction = null;
    const handle = (args) => {
      stats.commands += 1;
      const command = (args[0] ?? '').toUpperCase();
      if (options.dropFor?.(args) === true) {
        socket.destroy();
        return false;
      }
      if (command === 'MULTI') {
        transaction = { argsList: [], replies: [], aborted: false };
        send(socket, '+OK\r\n');
        return true;
      }
      if (command === 'EXEC') {
        if (!transaction) {
          send(socket, '-ERR EXEC without MULTI\r\n');
          return true;
        }
        const completed = transaction;
        transaction = null;
        stats.transactions += 1;
        if (completed.aborted) {
          send(
            socket,
            '-EXECABORT Transaction discarded because of previous errors.\r\n',
          );
          return true;
        }
        const delay = Math.max(
          0,
          ...completed.argsList.map(
            (queued) => options.delayFor?.(queued) ?? 0,
          ),
        );
        send(
          socket,
          `*${completed.replies.length}\r\n${completed.replies.join('')}`,
          delay,
        );
        return true;
      }
      if (transaction) {
        const queueError = options.queueErrorFor?.(args);
        if (queueError !== undefined) {
          transaction.aborted = true;
          send(socket, `-${queueError}\r\n`);
          const holdMs = options.holdRepliesAfterQueueErrorMs ?? 0;
          if (holdMs > 0 && !socket.heldReplies) {
            const held = [];
            socket.heldReplies = held;
            const timer = setTimeout(() => {
              if (socket.heldReplies !== held) return;
              socket.heldReplies = null;
              if (!socket.destroyed && held.length) socket.write(held.join(''));
            }, holdMs);
            timer.unref();
            socket.once('close', () => clearTimeout(timer));
          }
          return true;
        }
        const error = options.errorFor?.(args);
        if (command === 'SET' && error === undefined && !transaction.aborted)
          stats.setCount += 1;
        transaction.argsList.push(args);
        transaction.replies.push(
          error === undefined ? normalReply(command, args) : `-${error}\r\n`,
        );
        send(socket, '+QUEUED\r\n');
        return true;
      }
      const error = options.errorFor?.(args);
      const delay = options.delayFor?.(args) ?? 0;
      if (error !== undefined) {
        send(socket, `-${error}\r\n`, delay);
        return true;
      }
      if (command === 'SET') stats.setCount += 1;
      send(socket, normalReply(command, args), delay);
      return true;
    };
    socket.on('data', (chunk) => {
      buffer = Buffer.concat([buffer, chunk]);
      const parsed = parseCommands(buffer);
      buffer = parsed.rest;
      for (const args of parsed.commands) if (!handle(args)) return;
    });
  });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const address = server.address();
  if (address === null || typeof address === 'string')
    throw new Error('The Redis stub bound no TCP port.');
  return {
    port: address.port,
    stats,
    async close() {
      for (const socket of sockets) socket.destroy();
      await new Promise((resolve) => server.close(resolve));
    },
  };
}
