import http from 'node:http';
import { appendFileSync } from 'node:fs';

/**
 * Records every dispatch request that Kestra sends. The harness reads the log
 * after each execution. The script runs inside its own container on the
 * harness network, so the Kestra HTTP task can reach it by service name.
 *
 * Every dispatch answers 200 on its first attempt. Each flow test compares the
 * retry rule of its flow, and no scenario of this harness fails a request.
 */
const logPath = process.env.STUB_LOG;

const record = (entry) => {
  appendFileSync(logPath, `${JSON.stringify(entry)}\n`);
};

const server = http.createServer((request, response) => {
  const chunks = [];
  request.on('data', (chunk) => chunks.push(chunk));
  request.on('end', () => {
    const startedAt = Date.now();
    const raw = Buffer.concat(chunks).toString('utf8');
    let body = null;
    try {
      body = JSON.parse(raw);
    } catch {
      body = null;
    }
    record({
      path: request.url,
      method: request.method,
      body,
      attempt: 1,
      startedAt,
      endedAt: Date.now(),
      status: 200,
    });
    response.writeHead(200);
    response.end('{}');
  });
});

server.listen(9000, '0.0.0.0', () => {
  process.stdout.write('stub-ready\n');
});
