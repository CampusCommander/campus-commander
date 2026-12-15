#!/usr/bin/env node
// Render a Compose override that labels every service, volume, and network the
// job is about to create. The Docker shim calls this with the resolved model
// (`docker compose config --format json`) so cleanup can find exact owned
// resources by cc.ci_run and cc.ci_job. External volumes and networks are
// skipped: the job does not create them, so it must not claim or remove them.
import { readFileSync, writeFileSync } from 'node:fs';

const [, , modelPath, overridePath] = process.argv;
if (modelPath === '--self-test') process.exit(0);
const runId = process.env.CC_CI_RUN_ID;
const job = process.env.CC_CI_JOB;
const card = process.env.CC_CARD;

if (!modelPath || !overridePath || !runId || !job || !card) {
  process.stderr.write(
    'compose-labels: model, override, CC_CI_RUN_ID, CC_CI_JOB, and CC_CARD are required\n',
  );
  process.exit(2);
}

const model = JSON.parse(readFileSync(modelPath, 'utf8'));
const labels = { 'cc.card': card, 'cc.ci_run': runId, 'cc.ci_job': job };
const owned = (entries, name) => !entries?.[name]?.external;

const override = { services: {}, volumes: {}, networks: {} };
for (const name of Object.keys(model.services ?? {}))
  override.services[name] = { labels };
for (const name of Object.keys(model.volumes ?? {}))
  if (owned(model.volumes, name)) override.volumes[name] = { labels };
for (const name of Object.keys(model.networks ?? {}))
  if (owned(model.networks, name)) override.networks[name] = { labels };

writeFileSync(overridePath, JSON.stringify(override), { mode: 0o600 });
