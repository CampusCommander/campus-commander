#!/usr/bin/env node
// Rewrite Docker CLI arguments for the Forgejo release gate.
//
// The shim calls this helper for commands that create resources so ownership
// cannot be lost at the CLI boundary:
//
// - Caller-supplied cc.card/cc.ci_run/cc.ci_job labels are removed and the
//   gate's labels are appended last, so the gate ownership always wins.
// - Image-declared volumes (VOLUME instructions) are materialised as named
//   volumes carrying the gate labels and mounted at the declared path. Docker
//   cannot label an anonymous volume after creation. Caller anonymous mounts
//   (`-v /path`, `--mount type=volume,target=/path`) are rewritten the same
//   way, so every volume the job creates has an explicit owner.
// - `rm` mode lists the owned image-declared volumes mounted by the removed
//   containers so the shim can remove those exact volumes after the container.
import { spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { writeFileSync } from 'node:fs';

const [, , mode, outfile, ...argv] = process.argv;
const real = process.env.CC_DOCKER_SHIM_REAL;
const runId = String(process.env.CC_CI_RUN_ID ?? '0');
const job = String(process.env.CC_CI_JOB ?? 'unknown');
const card = String(process.env.CC_CARD ?? 'unknown');
const runTag = process.env.CC_CI_RUN_TAG ?? `cc-6-r${runId}`;

const RUN_VALUE_LONG = new Set(
  `--add-host --annotation --attach --blkio-weight --blkio-weight-device
   --cap-add --cap-drop --cgroup-parent --cgroupns --cidfile --cpu-period
   --cpu-quota --cpu-rt-period --cpu-rt-runtime --cpu-shares --cpus
   --cpuset-cpus --cpuset-mems --detach-keys --device --device-cgroup-rule
   --device-read-bps --device-read-iops --device-write-bps --device-write-iops
   --dns --dns-option --dns-search --domainname --entrypoint --env --env-file
   --expose --gpus --group-add --health-cmd --health-interval --health-retries
   --health-start-interval --health-start-period --health-timeout --hostname
   --ip --ip6 --ipc --isolation --label --label-file --link --link-local-ip
   --log-driver --log-opt --mac-address --memory --memory-reservation
   --memory-swap --memory-swappiness --mount --name --network --network-alias
   --oom-score-adj --pid --pids-limit --platform --publish --pull --restart
   --runtime --security-opt --shm-size --stop-signal --stop-timeout
   --storage-opt --sysctl --tmpfs --ulimit --umask --user --userns --uts
   --volume --volume-driver --volumes-from --workdir`.split(/\s+/),
);
const BUILD_VALUE_LONG = new Set(
  `--add-host --allow --annotation --attest --build-arg --build-context
   --builder --cache-from --cache-to --call --cgroup-parent --file --iidfile
   --label --metadata-file --network --no-cache-filter --output --platform
   --policy --progress --provenance --resource --sbom --secret --shm-size
   --ssh --tag --target --ulimit`.split(/\s+/),
);
const VOLUME_VALUE_LONG = new Set(['--driver', '--label', '--opt']);
const NETWORK_VALUE_LONG = new Set(
  `--aux-address --config-from --driver --gateway --ip-range --ipam-driver
   --ipam-opt --label --opt --scope --subnet`.split(/\s+/),
);
const VALUE_LONG = {
  run: RUN_VALUE_LONG,
  build: BUILD_VALUE_LONG,
  volume: VOLUME_VALUE_LONG,
  network: NETWORK_VALUE_LONG,
};
const VALUE_SHORT = {
  run: new Set(['a', 'c', 'e', 'h', 'l', 'm', 'p', 'u', 'v', 'w']),
  build: new Set(['f', 'o', 't']),
  volume: new Set(['d', 'o']),
  network: new Set(['d', 'o']),
};
const CC6_TAGS = [
  'campus-commander/api:cc-6',
  'campus-commander/frontend:cc-6',
  'campus-commander/worker:cc-6',
];
const VOLUME_MODES =
  /^(?:ro|rw|z|Z|shared|slave|private|rshared|rslave|rprivate|nocopy|consistent|cached|delegated)(?:,(?:ro|rw|z|Z|shared|slave|private|rshared|rslave|rprivate|nocopy|consistent|cached|delegated))*$/;

const createdVolumes = [];

const realSync = (args, options = {}) =>
  spawnSync(real, args, {
    encoding: 'utf8',
    maxBuffer: 8 * 1024 * 1024,
    ...options,
  });

const normPath = (value) => {
  let path = String(value);
  while (path.length > 1 && path.endsWith('/')) path = path.slice(0, -1);
  return path;
};

const isOwnedLabel = (value) => {
  const key = value.includes('=') ? value.slice(0, value.indexOf('=')) : value;
  return key === 'cc.card' || key === 'cc.ci_run' || key === 'cc.ci_job';
};

const rewriteTag = (value) => {
  if (!CC6_TAGS.includes(value)) return value;
  return `${value.replace(/:cc-6$/, '')}:${runTag}`;
};

const createOwnedVolume = () => {
  const name = `cc-r${runId}-iv-${randomBytes(8).toString('hex')}`;
  const result = realSync([
    'volume',
    'create',
    '--label',
    `cc.card=${card}`,
    '--label',
    `cc.ci_run=${runId}`,
    '--label',
    `cc.ci_job=${job}`,
    '--label',
    'cc.ci_anonymous_volume=1',
    name,
  ]);
  if (result.status !== 0) {
    throw new Error(
      `volume create failed: ${(result.stderr || result.stdout || '').trim()}`,
    );
  }
  createdVolumes.push(name);
  return name;
};

const parseVolumeSpec = (value) => {
  const parts = value.split(':');
  if (parts.length === 1) {
    if (parts[0].startsWith('/'))
      return { anonymous: true, target: normPath(parts[0]), mode: '' };
    return { anonymous: false, target: undefined, mode: '' };
  }
  if (
    parts.length === 2 &&
    parts[0].startsWith('/') &&
    VOLUME_MODES.test(parts[1])
  ) {
    return { anonymous: true, target: normPath(parts[0]), mode: parts[1] };
  }
  return { anonymous: false, target: normPath(parts[1]), mode: '' };
};

const rewriteVolumeValue = (value, covered) => {
  const parsed = parseVolumeSpec(value);
  if (parsed.target) covered.add(parsed.target);
  if (!parsed.anonymous) return value;
  const name = createOwnedVolume();
  return `${name}:${parsed.target}${parsed.mode ? `:${parsed.mode}` : ''}`;
};

const parseMountFields = (value) => {
  const fields = new Map();
  for (const part of value.split(',')) {
    const index = part.indexOf('=');
    if (index >= 0) fields.set(part.slice(0, index), part.slice(index + 1));
  }
  return fields;
};

const rewriteMountValue = (value, covered) => {
  const fields = parseMountFields(value);
  const target =
    fields.get('target') ?? fields.get('destination') ?? fields.get('dst');
  if (target) covered.add(normPath(target));
  const type = fields.get('type') ?? 'volume';
  if (type === 'volume' && !fields.has('source') && !fields.has('src')) {
    if (!target) return value;
    const name = createOwnedVolume();
    const kept = [...fields.entries()].filter(
      ([key]) => key !== 'source' && key !== 'src',
    );
    kept.push(['source', name]);
    return kept.map(([key, entry]) => `${key}=${entry}`).join(',');
  }
  return value;
};

const classify = (args) => {
  const [first, second] = args;
  if (first === 'run' || first === 'create')
    return { kind: 'run', prefix: [first], rest: args.slice(1) };
  if (first === 'container' && (second === 'run' || second === 'create'))
    return { kind: 'run', prefix: ['container', second], rest: args.slice(2) };
  if (first === 'build')
    return { kind: 'build', prefix: ['build'], rest: args.slice(1) };
  if (first === 'volume' && second === 'create')
    return {
      kind: 'volume',
      prefix: ['volume', 'create'],
      rest: args.slice(2),
    };
  if (first === 'network' && second === 'create')
    return {
      kind: 'network',
      prefix: ['network', 'create'],
      rest: args.slice(2),
    };
  throw new Error(`unsupported rewrite command: ${args.slice(0, 2).join(' ')}`);
};

const rewriteOptions = (kind, rest) => {
  const longValue = VALUE_LONG[kind];
  const shortValue = VALUE_SHORT[kind];
  const options = [];
  const covered = new Set();
  let pullNever = false;
  let positionalIndex = -1;
  let index = 0;

  while (index < rest.length) {
    const token = rest[index];
    if (token === '--') {
      options.push(token);
      index += 1;
      positionalIndex = index;
      break;
    }
    if (token.startsWith('--')) {
      const eq = token.indexOf('=');
      const name = eq >= 0 ? token.slice(0, eq) : token;
      const inline = eq >= 0 ? token.slice(eq + 1) : undefined;
      const hasNext = inline === undefined && index + 1 < rest.length;
      const value = inline !== undefined ? inline : rest[index + 1];

      if (name === '--label') {
        if (value !== undefined && isOwnedLabel(value)) {
          index += hasNext ? 2 : 1;
          continue;
        }
        options.push(token);
        if (hasNext) options.push(rest[index + 1]);
        index += hasNext ? 2 : 1;
        continue;
      }
      if (kind === 'run' && name === '--volume') {
        if (value !== undefined) {
          const rewritten = rewriteVolumeValue(value, covered);
          if (rewritten === value) {
            options.push(token);
            if (hasNext) options.push(rest[index + 1]);
          } else {
            options.push('--volume', rewritten);
          }
          index += hasNext ? 2 : 1;
          continue;
        }
        options.push(token);
        index += 1;
        continue;
      }
      if (kind === 'run' && name === '--mount') {
        if (value !== undefined) {
          options.push('--mount', rewriteMountValue(value, covered));
          index += hasNext ? 2 : 1;
          continue;
        }
        options.push(token);
        index += 1;
        continue;
      }
      if (kind === 'run' && name === '--tmpfs') {
        if (value !== undefined) covered.add(normPath(value.split(':')[0]));
        options.push(token);
        if (hasNext) options.push(rest[index + 1]);
        index += hasNext ? 2 : 1;
        continue;
      }
      if (kind === 'run' && name === '--pull') {
        if (value === 'never') pullNever = true;
        options.push(token);
        if (hasNext) options.push(rest[index + 1]);
        index += hasNext ? 2 : 1;
        continue;
      }
      if (kind === 'build' && name === '--tag') {
        if (value !== undefined) {
          const rewritten = rewriteTag(value);
          if (inline !== undefined) options.push(`--tag=${rewritten}`);
          else options.push('--tag', rewritten);
          index += hasNext ? 2 : 1;
          continue;
        }
        options.push(token);
        index += 1;
        continue;
      }
      if (longValue.has(name)) {
        options.push(token);
        if (hasNext) options.push(rest[index + 1]);
        index += hasNext ? 2 : 1;
        continue;
      }
      options.push(token);
      index += 1;
      continue;
    }
    if (token.startsWith('-') && token !== '-') {
      let cursor = 1;
      let consumedNext = false;
      let valueChar = '';
      let value;
      let attached = false;
      while (cursor < token.length) {
        const ch = token[cursor];
        if (shortValue.has(ch)) {
          valueChar = ch;
          const restOfToken = token.slice(cursor + 1);
          if (restOfToken.startsWith('=')) {
            value = restOfToken.slice(1);
            attached = true;
          } else if (restOfToken.length > 0) {
            value = restOfToken;
            attached = true;
          } else if (index + 1 < rest.length) {
            value = rest[index + 1];
            consumedNext = true;
          }
          break;
        }
        cursor += 1;
      }
      if (!valueChar) {
        options.push(token);
        index += 1;
        continue;
      }
      const booleanPrefix = cursor > 1 ? `-${token.slice(1, cursor)}` : '';
      if (valueChar === 'l' && value !== undefined && isOwnedLabel(value)) {
        index += consumedNext ? 2 : 1;
        continue;
      }
      if (kind === 'run' && valueChar === 'v' && value !== undefined) {
        const rewritten = rewriteVolumeValue(value, covered);
        if (rewritten !== value) {
          if (booleanPrefix) options.push(booleanPrefix);
          options.push('-v', rewritten);
        } else {
          options.push(token);
          if (consumedNext) options.push(rest[index + 1]);
        }
        index += consumedNext ? 2 : 1;
        continue;
      }
      if (kind === 'build' && valueChar === 't' && value !== undefined) {
        const rewritten = rewriteTag(value);
        if (rewritten !== value) {
          if (booleanPrefix) options.push(booleanPrefix);
          options.push('-t', rewritten);
        } else {
          options.push(token);
          if (consumedNext) options.push(rest[index + 1]);
        }
        index += consumedNext ? 2 : 1;
        continue;
      }
      options.push(token);
      if (consumedNext) options.push(rest[index + 1]);
      else if (!attached && value !== undefined) options.push(value);
      index += consumedNext ? 2 : 1;
      continue;
    }
    positionalIndex = index;
    break;
  }
  return {
    options,
    tail: positionalIndex >= 0 ? rest.slice(positionalIndex) : [],
    covered,
    pullNever,
  };
};

const declaredVolumes = (image, pullNever) => {
  const inspect = () =>
    realSync([
      'image',
      'inspect',
      '--format',
      '{{json .Config.Volumes}}',
      image,
    ]);
  let result = inspect();
  if (result.status !== 0) {
    if (!pullNever) {
      realSync(['pull', image], { stdio: ['ignore', 'ignore', 'ignore'] });
      result = inspect();
    }
    if (result.status !== 0) {
      throw new Error(
        `cannot inspect image ${image}: ${(result.stderr || '').trim()}`,
      );
    }
  }
  const text = String(result.stdout ?? '').trim();
  if (!text || text === 'null') return [];
  const parsed = JSON.parse(text);
  if (!parsed || typeof parsed !== 'object') return [];
  return Object.keys(parsed);
};

const rmVolumeNames = (args) => {
  const containers = [];
  let afterTerminator = false;
  for (const token of args) {
    if (afterTerminator) {
      containers.push(token);
      continue;
    }
    if (token === '--') {
      afterTerminator = true;
      continue;
    }
    if (token.startsWith('-')) continue;
    containers.push(token);
  }
  const names = new Set();
  for (const container of containers) {
    const inspect = realSync([
      'inspect',
      '--format',
      '{{json .Mounts}}',
      container,
    ]);
    if (inspect.status !== 0) continue;
    let mounts;
    try {
      mounts = JSON.parse(String(inspect.stdout ?? '').trim());
    } catch {
      continue;
    }
    if (!Array.isArray(mounts)) continue;
    for (const mount of mounts) {
      if (mount?.Type !== 'volume' || !mount.Name) continue;
      const volume = realSync([
        'volume',
        'inspect',
        '--format',
        '{{json .Labels}}',
        mount.Name,
      ]);
      if (volume.status !== 0) continue;
      let labels;
      try {
        labels = JSON.parse(String(volume.stdout ?? '').trim() || 'null');
      } catch {
        continue;
      }
      if (
        labels?.['cc.ci_anonymous_volume'] === '1' &&
        String(labels?.['cc.ci_run']) === runId &&
        String(labels?.['cc.ci_job']) === job
      )
        names.add(mount.Name);
    }
  }
  return [...names];
};

try {
  if (!real || !mode || !outfile)
    throw new Error('shim real docker path is required');
  if (mode === 'rewrite') {
    const { kind, prefix, rest } = classify(argv);
    const { options, tail, covered, pullNever } = rewriteOptions(kind, rest);
    const finalOptions = [...options];
    if (kind === 'run') {
      if (tail.length === 0) throw new Error('missing container image');
      const image = tail[0];
      if (
        image === 'registry' ||
        image.startsWith('registry:') ||
        image.startsWith('registry@sha256:')
      )
        finalOptions.push('-e', 'REGISTRY_HTTP_DEBUG_ADDR=');
      for (const target of declaredVolumes(image, pullNever)) {
        const normalized = normPath(target);
        if (covered.has(normalized)) continue;
        const name = createOwnedVolume();
        covered.add(normalized);
        finalOptions.push('-v', `${name}:${target}`);
      }
    }
    finalOptions.push(
      '--label',
      `cc.card=${card}`,
      '--label',
      `cc.ci_run=${runId}`,
      '--label',
      `cc.ci_job=${job}`,
    );
    const finalArgs = [...prefix, ...finalOptions, ...tail];
    writeFileSync(outfile, finalArgs.map((arg) => `${arg}\0`).join(''));
  } else if (mode === 'rm-volumes') {
    const names = rmVolumeNames(argv);
    writeFileSync(outfile, names.length ? `${names.join('\n')}\n` : '');
  } else {
    throw new Error(`unknown mode: ${mode}`);
  }
} catch (error) {
  for (const name of createdVolumes)
    realSync(['volume', 'rm', '-f', name], {
      stdio: ['ignore', 'ignore', 'ignore'],
    });
  process.stderr.write(`cc docker args: ${error.message}\n`);
  process.exit(1);
}
