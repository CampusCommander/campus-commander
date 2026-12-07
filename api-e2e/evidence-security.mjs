import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { basename, extname, join, resolve } from 'node:path';

const digest = (bytes) => createHash('sha256').update(bytes).digest('hex');
const secretFields = new Set([
  'csrfToken',
  'csrf',
  'token',
  'browserToken',
  'private_key',
  'client_secret',
  'access_token',
  'refresh_token',
  'id_token',
]);
const tokenBodyPaths = new Set([
  '/api/auth/session',
  '/pair',
  '/api/auth/invitations',
]);
// A font response's header read can lose its race with the page or context
// that closed. The route below fetches the response and fulfills the page with
// that same response. The fetched response and the delivered response are one
// response: the page never receives a separately continued reply whose headers
// could differ from the captured ones. Every Set-Cookie value of the delivered
// response is recorded, so an overwritten or immediately expired cookie cannot
// hide behind the browser store.
const fontResponsePattern = /\.(?:woff2?|ttf|otf|eot)(?:[?#]|$)/i;
const redirectStatuses = new Set([301, 302, 303, 307, 308]);
const maximumFontRedirects = 10;
// Every protected value registered in this process, in the forms that the
// evidence scan rejects. A failure record redacts free text, which has no
// delimiter or length rule that identifies a credential, so it reads the
// values of every registry instance rather than one instance.
const registeredValues = new Set();

/** The registered protected values that a failure record must redact. */
export const registeredEvidenceValues = () => [...registeredValues];

export function captureEvidenceOutput(command, args) {
  const result = spawnSync(command, args, {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    maxBuffer: 16 * 1024 * 1024,
  });
  if (result.error || result.status !== 0)
    throw new Error('Evidence process did not complete successfully.');
  return `${result.stdout}\n${result.stderr}`;
}

export class EvidenceSecurity {
  #markers = new Map();
  #counts = new Map();
  #screenshots = new Map();
  #pending = new Map();
  #responseFailures = 0;
  #incompleteResponses = 0;
  #failureStages = { headers: 0, body: 0 };
  #failedResponses = [];
  #skippedClosedFonts = 0;
  #contextSequence = 0;
  #pageSequence = 0;
  #pageIds = new WeakMap();
  #closing = new WeakSet();
  #requests = new Map();
  #retiredRequests = new WeakSet();
  #fontResponseCaptures = new WeakMap();

  async newContext(browser, options) {
    const context = await browser.newContext(options);
    // Capture each font response's own Set-Cookie values and deliver that
    // same response to the page. A redirect chain is followed here, one
    // fetched response per hop. route.fetch() would follow a redirect
    // internally and apply that response's cookies without a browser response
    // event, so each hop is fetched with maxRedirects 0. Every hop's
    // Set-Cookie values are registered, and only the final response is
    // fulfilled to the page.
    const fontCaptures = new Map();
    this.#fontResponseCaptures.set(context, fontCaptures);
    if (typeof context.route === 'function') {
      await context.route(fontResponsePattern, async (route) => {
        const request = route.request();
        try {
          let response = await route.fetch({ maxRedirects: 0 });
          let method = request.method();
          let headers = { ...request.headers() };
          // Let the context cookie jar supply each hop's Cookie header.
          delete headers.cookie;
          delete headers.host;
          delete headers['content-length'];
          const setCookie = [];
          let redirects = 0;
          for (;;) {
            const responseHeaders = await response.headersArray();
            const hopCookies = responseHeaders
              .filter(({ name }) => name.toLowerCase() === 'set-cookie')
              .map(({ value }) => value);
            // Register every hop before delivery. A redirect response applies
            // its cookies inside route.fetch, where no browser response event
            // can observe them.
            this.observeResponse({ 'set-cookie': hopCookies }, '');
            setCookie.push(...hopCookies);
            const location = responseHeaders.find(
              ({ name }) => name.toLowerCase() === 'location',
            )?.value;
            if (!redirectStatuses.has(response.status()) || !location) break;
            if (++redirects > maximumFontRedirects)
              throw new Error('The font redirect chain exceeded its bound.');
            const nextUrl = new URL(location, response.url()).toString();
            if (new URL(nextUrl).origin !== new URL(response.url()).origin)
              delete headers.authorization;
            if (
              response.status() === 303 ||
              ((response.status() === 301 || response.status() === 302) &&
                method !== 'GET' &&
                method !== 'HEAD')
            ) {
              method = 'GET';
              headers = { ...headers };
              for (const name of [
                'content-encoding',
                'content-language',
                'content-length',
                'content-location',
                'content-type',
              ])
                delete headers[name];
            }
            response = await route.fetch({
              url: nextUrl,
              method,
              headers,
              maxRedirects: 0,
              ...(method === 'GET' || method === 'HEAD'
                ? { data: Buffer.alloc(0) }
                : {}),
            });
          }
          const capture = { setCookie, delivered: false };
          fontCaptures.set(request, capture);
          // The response event can fire before fulfill resolves. Mark the
          // capture first; a failed fulfill removes it again.
          capture.delivered = true;
          await route.fulfill({ response });
        } catch {
          // Without a delivered response the scan must refuse a closed font
          // header observation instead of trusting a prefetched reply.
          fontCaptures.delete(request);
          try {
            await route.abort?.('failed');
          } catch {
            // The page or context can close before the abort arrives.
          }
        }
      });
    }
    const contextId = ++this.#contextSequence;
    context.on('page', (page) => {
      this.#pageIds.set(page, ++this.#pageSequence);
      page.on('close', () => {
        // Chromium omits completion events for requests that race page closure.
        for (const [request, active] of this.#requests)
          if (active.page === page) this.#retireRequest(request);
      });
    });
    let contextClosed = false;
    context.on('close', () => {
      contextClosed = true;
      // Keep the captures: a response observation can reject after this
      // event, and it still needs the capture of its delivered response.
      // The WeakMap entry ends with the context itself.
      for (const [request, active] of this.#requests)
        if (active.context === context) this.#finishRequest(request);
    });
    context.on('request', (request) => {
      let page;
      try {
        page = request.frame().page();
      } catch {
        // Worker requests belong to the context.
      }
      if (page?.isClosed()) {
        this.#retireRequest(request);
        return;
      }
      const finished = Promise.withResolvers();
      // Playwright sends no completion event for an in-flight font when a context closes.
      let fontRequest = false;
      try {
        fontRequest = request.resourceType?.() === 'font';
      } catch {
        // An untyped request keeps the strict path.
      }
      const active = {
        context,
        page,
        finished,
        fontRequest,
        headersObserved: false,
        describe: () => ({
          ...stateFor(
            { url: () => request.url?.() ?? 'http://fixture.invalid/' },
            'request',
          ),
          ...lifecycle(request),
          headersObserved: active.headersObserved,
        }),
      };
      this.#requests.set(request, active);
    });
    const lifecycle = (request) => {
      let page;
      try {
        page = request?.frame?.().page();
      } catch {
        // Worker requests do not have a page.
      }
      if (page && !this.#pageIds.has(page))
        this.#pageIds.set(page, ++this.#pageSequence);
      const type = request?.resourceType?.();
      return {
        contextId,
        pageId: page ? this.#pageIds.get(page) : null,
        resourceType: [
          'document',
          'stylesheet',
          'image',
          'media',
          'font',
          'script',
          'xhr',
          'fetch',
          'eventsource',
          'websocket',
          'manifest',
        ].includes(type)
          ? type
          : 'other',
        pageClosing: page ? this.#closing.has(page) : false,
        pageClosed: page?.isClosed() ?? null,
        contextClosing: this.#closing.has(context),
        contextClosed,
      };
    };
    const stateFor = (response, stage) => {
      const paths = new Set([
        '/pair',
        '/import',
        '/api/auth/session',
        '/api/auth/preferences',
        '/api/auth/invitations',
        '/api/application',
        '/api/auth/login',
        '/api/auth/callback',
        '/api/auth/enrollment/start',
        '/api/auth/enrollment/status',
      ]);
      const path = new URL(response.url?.() ?? 'http://fixture.invalid/')
        .pathname;
      return {
        stage,
        route: paths.has(path) ? path : 'other',
        status: response.status?.() ?? 0,
      };
    };
    const observe = (state, operation, request) => {
      const observation = operation().catch(async (error) => {
        // A font response's header read can lose its race with the page or
        // context that closed. The route fulfilled that same response to the
        // page and recorded every Set-Cookie value, so the scan skips the
        // header observation only when that delivered capture exists. An
        // open page, a token route, a non-font response, and a font response
        // without a delivered capture keep the failure.
        const details = lifecycle(request);
        const skippable =
          state.stage === 'headers' &&
          !tokenBodyPaths.has(state.route) &&
          details.resourceType === 'font' &&
          /closed/i.test(error?.message ?? '') &&
          (details.pageClosed === true ||
            details.contextClosing ||
            details.contextClosed);
        if (skippable) {
          const capture = this.#fontResponseCaptures.get(context)?.get(request);
          // Only the fulfill path marks a capture as delivered. A fetched
          // response that the page did not receive is not proof about the
          // response the page received.
          if (capture?.delivered === true) {
            for (const cookie of capture.setCookie)
              this.observeResponse({ 'set-cookie': [cookie] }, '');
            this.#skippedClosedFonts++;
            return;
          }
        }
        this.#responseFailures++;
        this.#failureStages[state.stage]++;
        if (this.#failedResponses.length < 32)
          this.#failedResponses.push({
            ...state,
            ...details,
            reason: /closed/i.test(error.message)
              ? 'target-closed'
              : /redirect/i.test(error.message)
                ? 'redirect-body-unavailable'
                : /No resource|No data found/i.test(error.message)
                  ? 'body-unavailable'
                  : /Protocol error/i.test(error.message)
                    ? 'protocol-failure'
                    : 'unclassified',
          });
      });
      this.#pending.set(observation, state);
      void observation.then(() => this.#pending.delete(observation));
    };
    context.on('response', (response) => {
      const request = response.request?.();
      const active = this.#requests.get(request);
      const state = stateFor(response, 'headers');
      observe(
        state,
        async () => {
          const headers = await response.headersArray();
          this.observeResponse(
            {
              'set-cookie': headers
                .filter(({ name }) => name.toLowerCase() === 'set-cookie')
                .map(({ value }) => value),
            },
            '',
          );
          if (active) {
            active.headersObserved = true;
            if (!tokenBodyPaths.has(state.route)) this.#finishRequest(request);
          }
          this.#fontResponseCaptures.get(context)?.delete(request);
        },
        response.request?.(),
      );
    });
    context.on('requestfinished', (request) => {
      this.#finishRequest(request);
      const path = new URL(request.url()).pathname;
      if (!tokenBodyPaths.has(path)) return;
      const state = { stage: 'body', route: 'other', status: 0 };
      observe(
        state,
        async () => {
          const response = await request.response();
          if (response) Object.assign(state, stateFor(response, 'body'));
          const tokenResponse =
            (state.route === '/api/auth/session' && state.status === 200) ||
            (state.route === '/pair' && state.status === 200) ||
            (state.route === '/api/auth/invitations' &&
              state.status === 201 &&
              request.method() === 'POST');
          if (
            tokenResponse &&
            response.headers()['content-type']?.includes('application/json')
          )
            this.observeResponse({}, await response.text());
        },
        request,
      );
    });
    context.on('requestfailed', (request) => {
      this.#finishRequest(request);
      if (!this.#retiredRequests.has(request)) this.#incompleteResponses++;
    });
    return context;
  }

  async close(resource) {
    this.#closing.add(resource);
    try {
      if (typeof resource.contexts === 'function') {
        const results = await Promise.allSettled(
          resource.contexts().map((context) => this.close(context)),
        );
        const failure = results.find(({ status }) => status === 'rejected');
        if (failure) throw failure.reason;
      } else {
        await resource.route?.('**/*', (route) => route.abort());
        await this.#finishResourceRequests(resource);
      }
      await this.observePendingResponses();
    } finally {
      await resource.close();
    }
  }

  #finishRequest(request) {
    const active = this.#requests.get(request);
    this.#requests.delete(request);
    active?.finished.resolve();
  }

  #retireRequest(request) {
    if (!this.#retiredRequests.has(request)) {
      this.#retiredRequests.add(request);
      this.#incompleteResponses++;
    }
    this.#finishRequest(request);
  }

  async #finishResourceRequests(resource) {
    let timer;
    try {
      await Promise.race([
        (async () => {
          for (;;) {
            // A context close skips fonts. A page close waits for every resource type.
            const active = [...this.#requests.values()].filter(
              ({ page, context, fontRequest }) =>
                (page === resource || context === resource) &&
                !(context === resource && fontRequest),
            );
            if (!active.length) return;
            await Promise.all(active.map(({ finished }) => finished.promise));
          }
        })(),
        new Promise((_, reject) => {
          timer = setTimeout(
            () =>
              reject(
                this.#observationError(
                  'Browser requests did not finish before closure.',
                ),
              ),
            5000,
          );
        }),
      ]);
    } finally {
      clearTimeout(timer);
    }
  }

  #observationError(message) {
    const error = new Error(message);
    error.observations = JSON.stringify({
      pending: [...this.#pending.values()].slice(0, 32),
      failures: this.#failedResponses,
      activeRequestCount: this.#requests.size,
      activeRequests: [...this.#requests.values()]
        .slice(0, 32)
        .map(({ describe }) => describe()),
    });
    return error;
  }

  async observePendingResponses() {
    let timer;
    try {
      await Promise.race([
        (async () => {
          while (this.#pending.size) await Promise.all(this.#pending.keys());
        })(),
        new Promise((_, reject) => {
          timer = setTimeout(
            () =>
              reject(
                this.#observationError(
                  'Browser response secret registration exceeded its time limit.',
                ),
              ),
            5000,
          );
        }),
      ]);
    } finally {
      clearTimeout(timer);
    }
    if (this.#responseFailures)
      throw this.#observationError(
        'Browser response secret registration did not complete.',
      );
  }

  register(category, value) {
    if (typeof value !== 'string' && !Buffer.isBuffer(value)) return;
    const bytes = Buffer.from(value);
    if (bytes.length < 8) return;
    const key = digest(bytes);
    if (this.#markers.has(key)) return;
    const variants = [
      bytes,
      Buffer.from(bytes.toString('base64')),
      Buffer.from(bytes.toString('hex')),
    ];
    if (typeof value === 'string') {
      variants.push(
        Buffer.from(JSON.stringify(value).slice(1, -1)),
        Buffer.from(encodeURIComponent(value)),
      );
    }
    this.#markers.set(key, { category, variants });
    // The failure record redacts free text, which has no delimiter or length
    // rule that identifies a credential. The redaction reads every value
    // registered in this process, whichever instance registered it.
    for (const variant of variants)
      registeredValues.add(variant.toString('utf8'));
    this.#counts.set(category, (this.#counts.get(category) ?? 0) + 1);
  }

  observeResponse(headers, text) {
    const cookies = headers['set-cookie'] ?? [];
    for (const cookie of typeof cookies === 'string' ? [cookies] : cookies) {
      const pair = cookie.split(';')[0];
      this.register('browser-cookie', pair.slice(pair.indexOf('=') + 1));
    }
    let body;
    try {
      body = JSON.parse(text);
    } catch {
      return;
    }
    const visit = (value) => {
      if (!value || typeof value !== 'object') return;
      for (const [key, nested] of Object.entries(value)) {
        if (secretFields.has(key)) this.register('response-secret', nested);
        else visit(nested);
      }
    };
    visit(body);
    if (typeof body?.code === 'string' && /^[a-f0-9]{64}$/.test(body.code))
      this.register('pairing-code', body.code);
  }

  assertSafe(value, label) {
    const bytes = Buffer.from(value);
    for (const { category, variants } of this.#markers.values()) {
      if (variants.some((marker) => bytes.includes(marker))) {
        throw new Error(`${label} contains a protected ${category} value.`);
      }
    }
    if (
      /-----BEGIN (?:RSA |EC |ENCRYPTED )?PRIVATE KEY-----/.test(
        bytes.toString('utf8'),
      )
    ) {
      throw new Error(`${label} contains private key material.`);
    }
  }

  async assertPageSafe(page, label) {
    await this.observePendingResponses();
    for (const cookie of await page.context().cookies())
      this.register('browser-cookie', cookie.value);
    const content = await page.evaluate(() =>
      [
        document.documentElement.outerHTML,
        document.body.innerText,
        ...Array.from(
          document.querySelectorAll(
            'input:not([type="password"]):not([type="file"]),textarea',
          ),
          (field) => field.value,
        ),
      ].join('\n'),
    );
    this.assertSafe(content, label);
  }

  async screenshot(page, options) {
    const path = resolve(options.path);
    this.assertSafe(path, 'screenshot path');
    try {
      await this.assertPageSafe(page, basename(path));
      const bytes = await page.screenshot(options);
      await this.assertPageSafe(page, basename(path));
      this.assertSafe(bytes, basename(path));
      this.#screenshots.set(path, digest(bytes));
    } catch (error) {
      await rm(path, { force: true });
      await writeFile(
        `${path}.redaction-failure.json`,
        JSON.stringify(
          {
            status: 'failed',
            pendingResponses: this.#pending.size,
            pendingStages: [...this.#pending.values()].slice(0, 32),
            responseFailures: this.#failureStages,
            failedResponses: this.#failedResponses,
            reason:
              error.message ===
              'Browser response secret registration did not complete.'
                ? 'response-observation-failed'
                : error.message ===
                    'Browser response secret registration exceeded its time limit.'
                  ? 'response-observation-timeout'
                  : 'screenshot-content-check-failed',
          },
          null,
          2,
        ),
      );
      throw error;
    }
  }

  async scan(directory, sources = {}) {
    await this.observePendingResponses();
    const files = [];
    const findings = [];
    for (const [label, value] of Object.entries(sources)) {
      try {
        this.assertSafe(value, label);
      } catch (error) {
        findings.push(error.message);
      }
    }
    const walk = async (path) => {
      for (const entry of await readdir(path, { withFileTypes: true })) {
        const file = join(path, entry.name);
        try {
          this.assertSafe(
            file.slice(resolve(directory).length + 1),
            'artifact path',
          );
        } catch {
          findings.push('An artifact path contains a protected value.');
          await rm(file, { recursive: true, force: true });
          continue;
        }
        if (entry.isDirectory()) {
          await walk(file);
          continue;
        }
        if (!entry.isFile()) {
          findings.push('Evidence must contain regular files only.');
          await rm(file, { force: true });
          continue;
        }
        const bytes = await readFile(file);
        try {
          if (!['.json', '.png'].includes(extname(entry.name)))
            throw new Error(
              `${entry.name} uses an unsupported evidence format.`,
            );
          this.assertSafe(bytes, entry.name);
          if (
            entry.name.endsWith('.png') &&
            this.#screenshots.get(resolve(file)) !== digest(bytes)
          ) {
            throw new Error(
              `${entry.name} lacks a matching screenshot content check.`,
            );
          }
          files.push({
            name: file.slice(resolve(directory).length + 1),
            sha256: digest(bytes),
          });
        } catch (error) {
          findings.push(error.message);
          await rm(file);
        }
      }
    };
    await walk(resolve(directory));
    if (findings.length)
      throw new Error(`Evidence redaction failed: ${findings.join(' ')}`);
    return {
      schemaVersion: 1,
      status: 'passed',
      secretCategories: Object.fromEntries(this.#counts),
      scannedSources: Object.keys(sources),
      files,
      screenshotChecks: this.#screenshots.size,
      incompleteBrowserRequests: this.#incompleteResponses,
      skippedClosedFontResponses: this.#skippedClosedFonts,
      limits: [
        'This report covers registered complete fixture secrets in the listed files and supplied logs. Partial secrets require separate review.',
        'Screenshot checks inspect surrounding document content and bind the result to exact image bytes. They do not perform image recognition.',
        'Browser JSON token observation covers successful session, invitation creation, and setup pairing responses. All browser responses retain cookie observation.',
        'A font response whose page or context closed before its headers could be read through the browser is skipped only after the same response was fetched and fulfilled to the page, with every Set-Cookie value recorded from that delivered response. The page never receives a separately continued reply, so the capture and the delivered headers are the same response. A font response without that complete capture refuses the scan. Every token route and every completed response keeps the check.',
        'Failed runs, release bundles, and live district data require separate review.',
      ],
    };
  }
}

export const evidenceSecurity = new EvidenceSecurity();
