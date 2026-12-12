# Kestra job execution spike

Throwaway spike. Not production code. Not in CI.

The spike answers the four questions of the job execution specification on the
pinned Kestra image: fan-out and fan-in (`s1`), the install-wide pool and queue
order (`s2`), long executions across a restart (`s3`), and the `Schedule` trigger
(`s4`). It runs the mock only. It makes no Google call.

The results are recorded in
[`docs/validation/kestra-job-execution-spike.md`](../../../../docs/validation/kestra-job-execution-spike.md).

## Prerequisites

- Docker with the pinned `kestra` and `postgres` images, and the Node image from
  `deployment/images/api.Dockerfile`.
- `npm ci` at the repository root.
- A built deployment project, because the runner imports the image references
  from `deployment/profiles/all-docker/render.mjs`:
  `npm exec -- nx run deployment:build`

## Commands

Run each command from the repository root:

```sh
export PATH="$HOME/.nvm/versions/node/v24.19.0/bin:$PATH"
export TMPDIR=/tmp
node deployment/kestra/spikes/job-execution/run-spike.mjs s1
node deployment/kestra/spikes/job-execution/run-spike.mjs s2
node deployment/kestra/spikes/job-execution/run-spike.mjs s3
node deployment/kestra/spikes/job-execution/run-spike.mjs s4
```

| Command | Subject                                                                                          | Typical run time |
| ------- | ------------------------------------------------------------------------------------------------ | ---------------- |
| `s1`    | fan-out, fan-in, failure branch, `finally`, `allowFailure`                                       | 20 seconds       |
| `s2`    | pool of 3, per-job limit of 2, queue order                                                       | 4 minutes        |
| `s3`    | `Pause` and `LoopUntil` across `docker stop` and `docker kill`, plus sizing and the 30-day check | 13 minutes       |
| `s4`    | `Schedule` trigger, API add and remove, missed runs, rule kinds                                  | 12 minutes       |

The run time includes Kestra startup. The `s3` and `s4` times depend on real
minute boundaries and on the two-minute pause.

Each command writes `<question>.json` under `dist/kestra-job-execution-spike/`.
Set `CC_SPIKE_OUTPUT_DIR` to another folded path. The runner writes no other
path in the repository.

The runner starts PostgreSQL, the pinned Kestra image, and `mock-steps.mjs` on a
throwaway network. Every container, network, and volume carries the run ID
`ccspike-<hex>`. The `finally` path removes only those names, also on failure.
Credentials are generated at run time and are never printed.
The runner redacts generated values from every diagnostic sink, including the
outer failure handler and the stored result.

## Flows

All flows use namespace `campus.spike` and hold orchestration only.

| File               | Purpose                                                                                                                          |
| ------------------ | -------------------------------------------------------------------------------------------------------------------------------- |
| `s1-job.yaml`      | `begin`, `split`, `ForEach` of three calls, `finalize`, `errors`, `finally`; the runner makes the `allowFailure` variant from it |
| `s2-batch.yaml`    | batch `Subflow` with `concurrency: limit: 3, behavior: QUEUE`                                                                    |
| `s2-job.yaml`      | job flow whose `ForEach` starts one batch `Subflow` per batch                                                                    |
| `s3-pause.yaml`    | `Pause` with `pauseDuration: PT2M`, then one call                                                                                |
| `s3-loop.yaml`     | `LoopUntil` with a 20-second interval and a flag condition                                                                       |
| `s3-inflight.yaml` | one slow call held by the mock for 20 seconds                                                                                    |
| `s4-schedule.yaml` | `Schedule` trigger plus one `Subflow` task                                                                                       |
| `s4-missed.yaml`   | template for the four `recoverMissedSchedules` cases                                                                             |
| `s4-rule.yaml`     | template for the schedule-rule cases and their controls                                                                          |

`mock-steps.mjs` records each call with its path, body, start, and end. Its
control endpoints set the batch count, the forced 500 batch, the hold time, and
the poll flag. It holds no Campus Commander logic and no data transformation.

Do not name a spike file with `.test.mjs` or `.integration.mjs`. The
`deployment:kestra-test` glob reads only `deployment/kestra/*.test.mjs`.
