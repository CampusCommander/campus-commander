#!/usr/bin/env node
// Controlled Docker CLI boundary stub for .forgejo/workflows/ci/selftest.mjs.
// It records every invocation and keeps fake volumes, containers, and networks
// in a JSON state file so cleanup assertions run against exact captured IDs.
import {
  appendFileSync,
  existsSync,
  readFileSync,
  writeFileSync,
} from 'node:fs';

const args = process.argv.slice(2);
const statePath = process.env.STUB_STATE;
const logPath = process.env.STUB_LOG;

const readState = () =>
  existsSync(statePath)
    ? JSON.parse(readFileSync(statePath, 'utf8'))
    : { volumes: {}, containers: {}, networks: {}, images: [] };
const writeState = (state) => writeFileSync(statePath, JSON.stringify(state));
const log = (extra = {}) =>
  appendFileSync(logPath, `${JSON.stringify({ args, ...extra })}\n`);

const parseLabel = (value, labels) => {
  const index = value.indexOf('=');
  if (index > 0) labels[value.slice(0, index)] = value.slice(index + 1);
};

const filtersFrom = (argv) => {
  const filters = [];
  for (let index = 0; index < argv.length; index += 1) {
    let raw;
    if (argv[index] === '--filter' || argv[index] === '-f')
      raw = argv[index + 1];
    else if (argv[index].startsWith('--filter='))
      raw = argv[index].slice('--filter='.length);
    if (raw?.startsWith('label=')) {
      const spec = raw.slice('label='.length);
      const eq = spec.indexOf('=');
      if (eq >= 0) filters.push([spec.slice(0, eq), spec.slice(eq + 1)]);
      else filters.push([spec, null]);
    }
  }
  return filters;
};

const matchesFilters = (labels, filters) =>
  filters.every(([key, value]) =>
    value === null
      ? Object.prototype.hasOwnProperty.call(labels ?? {}, key)
      : labels?.[key] === value,
  );

const parseRunLike = (argv) => {
  const labels = {};
  const mounts = [];
  let name;
  for (let index = 0; index < argv.length; index += 1) {
    const token = argv[index];
    if (token === '--name') {
      name = argv[index + 1];
      index += 1;
    } else if (token.startsWith('--name=')) name = token.slice(7);
    else if (token === '--label') {
      parseLabel(argv[index + 1] ?? '', labels);
      index += 1;
    } else if (token.startsWith('--label=')) parseLabel(token.slice(8), labels);
    else if (token === '-l') {
      parseLabel(argv[index + 1] ?? '', labels);
      index += 1;
    } else if (token === '-v' || token === '--volume') {
      const spec = argv[index + 1] ?? '';
      index += 1;
      const parts = spec.split(':');
      if (parts.length >= 2 && !parts[0].startsWith('/'))
        mounts.push({ Type: 'volume', Name: parts[0], Destination: parts[1] });
    } else if (token.startsWith('--volume=')) {
      const spec = token.slice(9);
      const parts = spec.split(':');
      if (parts.length >= 2 && !parts[0].startsWith('/'))
        mounts.push({ Type: 'volume', Name: parts[0], Destination: parts[1] });
    }
  }
  return { name, labels, mounts };
};

const parseVolumeCreate = (argv) => {
  const labels = {};
  let name;
  for (let index = 0; index < argv.length; index += 1) {
    const token = argv[index];
    if (token === '--label') {
      parseLabel(argv[index + 1] ?? '', labels);
      index += 1;
    } else if (token.startsWith('--label=')) parseLabel(token.slice(8), labels);
    else if (
      token === '-d' ||
      token === '--driver' ||
      token === '-o' ||
      token === '--opt'
    )
      index += 1;
    else if (token.startsWith('--driver=') || token.startsWith('--opt=')) {
      /* value is inline */
    } else if (!token.startsWith('-')) name = token;
  }
  return { labels, name };
};

const finish = (code = 0, output = '') => {
  if (output) process.stdout.write(output);
  process.exit(code);
};

const [command, subcommand] = args;

if (command === 'image' && subcommand === 'inspect') {
  const image = args[args.length - 1];
  log();
  finish(
    0,
    JSON.stringify(image.includes('withvolumes') ? { '/data': {} } : null),
  );
} else if (command === 'image' && subcommand === 'prune') {
  log();
  finish(0);
} else if (command === 'images') {
  log();
  finish(0);
} else if (command === 'pull') {
  log();
  finish(0);
} else if (command === 'volume' && subcommand === 'create') {
  const state = readState();
  const { labels, name } = parseVolumeCreate(args.slice(2));
  state.volumes[name] = { Labels: labels };
  writeState(state);
  log({ labels, name });
  finish(0, `${name}\n`);
} else if (command === 'volume' && subcommand === 'inspect') {
  const state = readState();
  const name = args[args.length - 1];
  if (!state.volumes[name]) finish(1);
  log();
  finish(0, JSON.stringify(state.volumes[name].Labels));
} else if (command === 'volume' && subcommand === 'ls') {
  const state = readState();
  const filters = filtersFrom(args);
  log();
  finish(
    0,
    `${Object.entries(state.volumes)
      .filter(([, volume]) => matchesFilters(volume.Labels, filters))
      .map(([name]) => name)
      .join('\n')}${Object.keys(state.volumes).length ? '\n' : ''}`,
  );
} else if (command === 'volume' && subcommand === 'rm') {
  const state = readState();
  const names = args.slice(2).filter((token) => !token.startsWith('-'));
  const removed = [];
  const failOnce = process.env.STUB_VOLUME_RM_FAIL_ONCE ?? '';
  const flag = `${statePath}.volrmfail`;
  for (const name of names) {
    if (failOnce && name.includes(failOnce) && !existsSync(flag)) {
      writeFileSync(flag, '1');
      log({ failedOnce: name });
      finish(1);
    }
    if (state.volumes[name]) {
      delete state.volumes[name];
      removed.push(name);
    }
  }
  writeState(state);
  log({ removed });
  finish(0, `${removed.join('\n')}${removed.length ? '\n' : ''}`);
} else if (command === 'network' && subcommand === 'create') {
  const state = readState();
  const labels = {};
  for (let index = 2; index < args.length; index += 1) {
    if (args[index] === '--label') {
      parseLabel(args[index + 1] ?? '', labels);
      index += 1;
    } else if (args[index].startsWith('--label='))
      parseLabel(args[index].slice(8), labels);
  }
  const name = args[args.length - 1];
  state.networks[name] = { Labels: labels };
  writeState(state);
  log({ labels, name });
  finish(0, `net-${name}\n`);
} else if (command === 'network' && subcommand === 'ls') {
  const state = readState();
  const filters = filtersFrom(args);
  log();
  finish(
    0,
    `${Object.entries(state.networks)
      .filter(([, network]) => matchesFilters(network.Labels, filters))
      .map(([name]) => name)
      .join('\n')}${Object.keys(state.networks).length ? '\n' : ''}`,
  );
} else if (command === 'network' && subcommand === 'rm') {
  const state = readState();
  for (const name of args.slice(2).filter((token) => !token.startsWith('-')))
    delete state.networks[name];
  writeState(state);
  log();
  finish(0);
} else if (command === 'ps') {
  const state = readState();
  const filters = filtersFrom(args);
  log();
  finish(
    0,
    `${Object.entries(state.containers)
      .filter(([, container]) => matchesFilters(container.Labels, filters))
      .map(([id]) => id)
      .join('\n')}${Object.keys(state.containers).length ? '\n' : ''}`,
  );
} else if (
  command === 'run' ||
  command === 'create' ||
  (command === 'container' && (subcommand === 'run' || subcommand === 'create'))
) {
  const start = command === 'container' ? 2 : 1;
  const state = readState();
  const parsed = parseRunLike(args.slice(start));
  const id = parsed.name ?? `ctr-${Object.keys(state.containers).length + 1}`;
  state.containers[id] = {
    Labels: parsed.labels,
    Mounts: parsed.mounts,
  };
  writeState(state);
  log({ parsed, id });
  finish(0, `${id}\n`);
} else if (
  command === 'rm' ||
  (command === 'container' && subcommand === 'rm')
) {
  const start = command === 'container' ? 2 : 1;
  const state = readState();
  const ids = args.slice(start).filter((token) => !token.startsWith('-'));
  for (const id of ids) delete state.containers[id];
  writeState(state);
  log({ removed: ids });
  finish(0);
} else if (command === 'inspect') {
  const state = readState();
  const id = args[args.length - 1];
  log();
  if (!state.containers[id]) finish(1);
  finish(0, JSON.stringify(state.containers[id].Mounts ?? []));
} else if (command === 'port') {
  log();
  finish(0);
} else if (command === 'compose') {
  const files = {};
  for (let index = 0; index < args.length; index += 1) {
    if ((args[index] === '-f' || args[index] === '--file') && args[index + 1]) {
      const path = args[index + 1];
      if (existsSync(path)) {
        const text = readFileSync(path, 'utf8');
        try {
          files[path] = JSON.parse(text);
        } catch {
          files[path] = text;
        }
      }
    }
  }
  log({ files });
  if (args.includes('config') && args.includes('--format')) {
    const mode = process.env.STUB_COMPOSE_CONFIG ?? 'ok';
    if (mode === 'fail') {
      process.stderr.write('stub compose config failed\n');
      finish(1);
    }
    if (mode === 'badjson') finish(0, 'not json\n');
    finish(
      0,
      `${JSON.stringify({
        name: 'proj',
        services: { web: { image: 'stub/novolumes:1' } },
        volumes: {
          data: { name: 'proj_data' },
          outside: { external: true },
        },
        networks: {
          default: { name: 'proj_default' },
          shared: { external: true },
        },
      })}\n`,
    );
  }
  finish(0);
} else {
  log();
  finish(0);
}
