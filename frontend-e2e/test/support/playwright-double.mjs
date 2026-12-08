/**
 * A unit double of the Playwright page surface that the invitation walk uses.
 *
 * The walk unit tests run without a stack and without a browser. This module models the
 * locator calls of `people.ts` over an in-memory document: dynamic re-resolution, strict mode,
 * and the four assertions that the walk makes. It is test support, not product code.
 */

const DEFAULT_TIMEOUT_MS = 5_000;
const POLL_INTERVAL_MS = 5;

/** Create one node of the document model. */
export function element(fields = {}) {
  return {
    role: 'generic',
    name: '',
    label: '',
    text: '',
    value: '',
    visible: true,
    disabled: false,
    checked: false,
    children: [],
    onClick: null,
    onCheck: null,
    onFill: null,
    ...fields,
  };
}

/** Every node below the given nodes, in document order. */
function descendants(nodes) {
  const answer = [];
  const visit = (node) => {
    for (const child of node.children) {
      answer.push(child);
      visit(child);
    }
  };
  for (const node of nodes) visit(node);
  return answer;
}

/** Collapse whitespace, as the accessible-name matching of Playwright does. */
function normalize(text) {
  return String(text ?? '')
    .replace(/\s+/g, ' ')
    .trim();
}

/** Match one accessible name. The default is a case-insensitive substring. */
function matchesName(actual, expected, exact = false) {
  if (expected === undefined) return true;
  if (expected instanceof RegExp) return expected.test(actual ?? '');
  const value = normalize(actual);
  const target = normalize(expected);
  return exact
    ? value === target
    : value.toLowerCase().includes(target.toLowerCase());
}

/** Match one visible text. The default is a case-sensitive substring. */
function matchesText(actual, expected, exact = false) {
  if (expected instanceof RegExp) return expected.test(actual ?? '');
  const value = normalize(actual);
  const target = normalize(expected);
  return exact ? value === target : value.includes(target);
}

function strictError(description, count) {
  const error = new Error(
    `strict mode violation: ${description} resolved to ${count} elements`,
  );
  error.strict = true;
  return error;
}

function valueMatches(node, expected) {
  const value = node.value ?? '';
  return typeof expected === 'string'
    ? value === expected
    : expected.test(value);
}

async function poll(check, options, message) {
  const requested = Number(options?.timeout ?? DEFAULT_TIMEOUT_MS);
  const timeout = Math.min(requested, DEFAULT_TIMEOUT_MS);
  const deadline = Date.now() + timeout;
  for (;;) {
    try {
      if (await check()) return;
    } catch (error) {
      if (error.strict) throw error;
    }
    if (Date.now() >= deadline)
      throw new Error(`${message} (timeout ${timeout} ms)`);
    await new Promise((resolve) => setTimeout(resolve, POLL_INTERVAL_MS));
  }
}

/** One locator over the document model. It re-resolves on every call, as Playwright does. */
class Locator {
  constructor(resolve, description) {
    this.resolve = resolve;
    this.description = description;
  }

  nodes() {
    return this.resolve();
  }

  getByRole(role, options = {}) {
    return new Locator(
      () =>
        descendants(this.nodes()).filter(
          (node) =>
            node.role === role &&
            matchesName(node.name, options.name, options.exact),
        ),
      `${this.description} >> getByRole(${role}, ${String(options.name)})`,
    );
  }

  getByText(value, options = {}) {
    return new Locator(
      () =>
        descendants(this.nodes()).filter((node) =>
          matchesText(node.text, value, options.exact),
        ),
      `${this.description} >> getByText(${String(value)})`,
    );
  }

  getByLabel(label) {
    return new Locator(
      () =>
        descendants(this.nodes()).filter((node) =>
          matchesName(node.label, label, true),
        ),
      `${this.description} >> getByLabel(${label})`,
    );
  }

  one() {
    const nodes = this.nodes();
    if (nodes.length !== 1) throw strictError(this.description, nodes.length);
    return nodes[0];
  }

  async count() {
    return this.nodes().length;
  }

  async isVisible() {
    const nodes = this.nodes();
    return nodes.length > 0 && nodes[0].visible;
  }

  async inputValue() {
    return this.one().value ?? '';
  }

  async fill(value) {
    const node = this.one();
    if (node.onFill) node.onFill(value);
    else node.value = value;
  }

  async check() {
    const node = this.one();
    if (node.disabled) throw new Error(`${this.description} is disabled`);
    if (node.checked) return;
    node.checked = true;
    node.onCheck?.(node);
  }

  async click() {
    const node = this.one();
    if (node.disabled) throw new Error(`${this.description} is disabled`);
    await node.onClick?.(node);
  }
}

/** Build the page of one document model. */
export function createPage(root) {
  return new Locator(() => [root], 'page');
}

/** The assertion double: visible, value, negated value, and poll. */
export function expect(actual) {
  if (!(actual instanceof Locator))
    throw new Error(
      'The Playwright double supports expect on its locators only.',
    );
  return {
    toBeVisible: (options) =>
      poll(
        () => {
          const nodes = actual.nodes();
          if (nodes.length > 1)
            throw strictError(actual.description, nodes.length);
          return nodes.length === 1 && nodes[0].visible;
        },
        options,
        `expected ${actual.description} to be visible`,
      ),
    toHaveValue: (expected, options) =>
      poll(
        () => valueMatches(actual.one(), expected),
        options,
        `expected ${actual.description} to have value ${String(expected)}`,
      ),
    not: {
      toHaveValue: (expected, options) =>
        poll(
          () => !valueMatches(actual.one(), expected),
          options,
          `expected ${actual.description} not to have value ${String(expected)}`,
        ),
    },
  };
}

expect.poll = (produce, options = {}) => ({
  toBeGreaterThan: (expected) =>
    poll(
      async () => (await produce()) > expected,
      options,
      `expected the polled value to be greater than ${expected}`,
    ),
});
