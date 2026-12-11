# Kestra job execution spike

Checked 2026-12-11 on Kestra Open Source 1.3.37.
Image: `docker.io/kestra/kestra@sha256:c9e6551c671d8e13274b85f3ccafb945065b8e35e33cf2ea3eeff817d52e7114`.
Host: Linux x64, Docker 29.8.0, Node v24.19.0.
The spike ran on one Docker host with a throwaway PostgreSQL, Kestra, and mock network.
No Google call and no production flow ran.

The runner starts each fixture itself. The command is the whole reproduction step.
Each command writes its output under the ignored `dist/kestra-job-execution-spike/` folder.
The files are `s1.json`, `s2.json`, `s3.json`, `s3sizing.json`, `s4.json`, and
`s4schedule.json`.
The runner prints the result path when it finishes.
The runner and the flow list are in
[the spike README](../../deployment/kestra/spikes/job-execution/README.md).

| Question | Command | Observed run time |
| --- | --- | --- |
| S1 | `node deployment/kestra/spikes/job-execution/run-spike.mjs s1` | 1 minute 50 seconds |
| S2 | `node deployment/kestra/spikes/job-execution/run-spike.mjs s2` | 2 minutes 40 seconds |
| S3 | `node deployment/kestra/spikes/job-execution/run-spike.mjs s3` | 12 minutes 58 seconds |
| S3 sizing | `node deployment/kestra/spikes/job-execution/run-spike.mjs s3sizing` | 2 minutes 46 seconds |
| S4 | `node deployment/kestra/spikes/job-execution/run-spike.mjs s4` | 10 minutes 25 seconds |
| S4 schedule | `node deployment/kestra/spikes/job-execution/run-spike.mjs s4schedule` | 2 minutes 16 seconds |

## Answers

### S1

The `ForEach` expression is `values: '{{ outputs.split.body }}'`.
The mock `split` answers a bare JSON array.
Kestra renders the body string and parses it as a list.
The `ForEach` `concurrencyLimit: 2` held.
At most 2 batches ran at once.
`finalize` started 117 milliseconds after the last batch call ended.
On a batch failure, the `errors` branch ran `finalize` with `failed: true` before
the in-flight batch 1 update ended.
The main `finalize` did not run and the execution ended `FAILED`.
With `allowFailure: true` on the `ForEach`, the execution ended `WARNING`.
The main `finalize` ran, and it ran before the in-flight batch ended.
A flow-level `finally` is accepted.
It runs after the main `finalize` or the `errors` `finalize`.

### S2

The flow-level `concurrency: {limit: 3, behavior: QUEUE}` held.
At most 3 batch Subflow executions ran at once.
The per-job `ForEach.concurrencyLimit: 2` held.
At most 2 batch Subflow executions ran per job.
The queue order did not follow execution creation order.
Two pairs of executions created within 1 millisecond started in reverse order.
Q6 holds.
No fallback applies.

### S3

`Pause` with `pauseDuration` survives `docker stop` and `docker kill`.
The duration counts from the pause start.
An expired pause resumes at startup.
`LoopUntil` survives a restart and resumes at the next interval without
repeating a round.
An HTTP call in flight at the stop is submitted again after the restart.
A 60-round loop made 60 calls and kept 121 loop history entries.
Its execution detail is 16,087 bytes and its row is 4,341 bytes.
A 30-day hourly loop with `maxIterations: 720` is 720 calls and 721 task runs.
The flow states the bound.
Q10 holds.
The flow sets `failOnMaxReached: true` or checks the flag after the loop, because
the default is `false`.

### S4

A per-job `Schedule` trigger starts the job flow through `Subflow`.
The child was created 84 milliseconds after the parent.
The trigger variables carry the scheduled date.
The `scheduleDate` field is null.
The API adds a flow in 18 milliseconds, updates it in 20 milliseconds, and
removes it in 14 milliseconds.
The API-deployed flow's first execution started 59.7 seconds after the add.
A removed flow ran no execution in 75 seconds.
A disabled flow ran no execution in 75 seconds.
`recoverMissedSchedules` results: `ALL` = 3 missed, `LAST` = 1 missed,
`NONE` = 0 missed, default = 3 missed.
The default is `ALL`.
Q1 holds.

## Effects on the specification

- The `errors` branch runs `finalize` before in-flight batch requests end.
  The worker must record a batch result for a request that Kestra abandons.
  `finalize` must handle a batch with an unknown outcome.
  The step 2a `verifyApiData` covers that outcome.
- `allowFailure: true` does not give the step 3 behavior.
  The main `finalize` runs while a batch is still in flight.
  Use the `errors` branch for a failed batch.
- The `QUEUE` pool does not keep creation order.
  A job whose batches must run in order cannot rely on the pool queue.
- A step endpoint sees at-least-once delivery across a Kestra stop.
  Each step endpoint must be idempotent for a repeated request.
- A `LoopUntil` that hits `maxIterations` ends `SUCCESS` by default.
  The command poll flow sets `failOnMaxReached: true` or checks the flag after
  the loop.
- The Schedule detail field `scheduleDate` is null.
  Read the trigger variable `date` for the scheduled date.
- The per-flow `POST /disable` route did not answer 200 or 204.
  Use a PUT with `disabled: true`.
- `Pause.delay` is deprecated.
  Use `pauseDuration`.

## S1. Fan-out and fan-in

The mock `split` endpoint answers a bare JSON array of five batch numbers.
The flow uses `values: '{{ outputs.split.body }}'`.
The HTTP Request output `body` is a string on 1.3.37.
`ForEach` renders a string `values` and parses it as a JSON list.
A JSON object answer would need `fromJson(outputs.split.body).batches`.
The record body below uses the bare array.

Properties: `ForEach.values`, `ForEach.concurrencyLimit: 2`, `ForEach.tasks`,
`Request.retry` (`constant`, `PT1S`, `maxAttempts: 2`), flow `errors`, flow
`finally`, and task `allowFailure`.

### Success run

Execution `6HO2b7SkncR92wKAa7Xh8U` ended `SUCCESS`.
The five batches ran in the order `0, 1, 2, 3, 4`.
Each batch ran `updateApiData`, then `verifyApiData`, then `updateEntityCache`.

| Batch | First call | Last call end |
| --- | --- | --- |
| 0 | 20:54:24.013Z | 20:54:25.093Z |
| 1 | 20:54:24.014Z | 20:54:25.092Z |
| 2 | 20:54:25.183Z | 20:54:26.264Z |
| 3 | 20:54:25.183Z | 20:54:26.263Z |
| 4 | 20:54:26.361Z | 20:54:27.436Z |

The highest number of concurrent batches was 2.
`finalize` started at 20:54:27.553Z, after the last batch call ended at
20:54:27.436Z.
The `finalize` body carried `jobId`, `executionId`, `step: finalize`, and
`failed: false`.

### Failure run

The mock answered `500` to both `updateApiData` attempts of batch 2.
Execution `VxIV4kbnDjcyefCH7uqb2` ended `FAILED`.

| Observation | Result |
| --- | --- |
| Batches with an `updateApiData` call | 0, 1, 2 |
| Batches with a completed (200) update | 0, 1 |
| Batches never started | 3, 4 |
| Retry attempts for batch 2 | 2, both 500 |
| Main `finalize` | did not run |
| `errors` branch `finalize` | ran at 20:54:30.294Z with `failed: true` |
| Batch 1 update in flight at that time | started 20:54:28.278Z, ended 20:54:38.283Z |

Kestra started batches 0, 1, and 2.
Batches 3 and 4 did not start.
The `errors` branch does not wait for a batch still in flight.
It ran 8 seconds before the held batch 1 call ended.
The final execution state was `FAILED`.

### Failure run with `allowFailure: true`

The `allowFailure: true` property sat on the `ForEach`.
Execution `5OTNu6omslMHVjGSZg5y55` ended `WARNING`.
The main `finalize` ran, and the final state was `WARNING`.
The `ForEach` ended `WARNING` at 20:54:45.270Z while the batch 1 update was still
in flight from 20:54:43.356Z to 20:54:48.358Z.
The main `finalize` therefore ran before that call ended.
Only batch 0 reached `updateEntityCache`.
Batch 1 did not run `verifyApiData` or `updateEntityCache` after its in-flight
update.
The failed batch 2 did not run `verifyApiData` or `updateEntityCache` either.

`allowFailure` keeps the execution alive and lets the main `finalize` run.
It does not wait for the other batches, and it does not complete a batch that is
in flight when another batch fails.

### `finally`

Kestra 1.3.37 accepts a flow-level `finally` block.
The upload answered `200` and the tasks ran.

On success, execution `72s21NMyEvmEinrVbgXmkU` ran the main `finalize` at
20:55:07.726Z, then the `finally` task at 20:55:07.806Z.
On failure, execution `2dq0GLVQ0zktamLmSvCTHN` ran the `errors` `finalize` at
20:55:10.289Z, then the `finally` task at 20:55:10.368Z.
The final state stayed `FAILED`.

## S2. Install-wide pool and queue order

The batch flow `s2_batch` sets `concurrency: {limit: 3, behavior: QUEUE}`.
The job flow `s2_job` sets `ForEach.concurrencyLimit: 2`.
Each `ForEach` body starts `s2_batch` with `Subflow`, `wait: true`, and
`transmitFailed: true`.
The mock held each call for 10 seconds.
Three job executions started one second apart, each with four batches.

Execution IDs: `1SlfP9gDMxc5x0tmNXS8H5`, `3x2RgYV83hoQ4ZyPVSNffB`, and
`3pFBB3lEkI7nNkcYVZbre8`.
All three ended `SUCCESS`.
Twelve batch Subflow executions ran.

| Measurement | Expected | Observed |
| --- | --- | --- |
| Highest concurrent batch Subflow executions | 3 | 3 |
| Highest batch Subflow executions per job | 2 | 2, 2, 2 |
| Queue order against creation order | FIFO | not FIFO |

The pool limit of 3 held across the three job executions.
The per-job limit of 2 held in every job execution.
No limit of Q6 failed.

The queue order did not follow execution creation order.
Two pairs show the difference.

| Job | Batch | Created | Started |
| --- | --- | --- | --- |
| 2 | 0 | 20:55:51.318385Z | 20:56:20.945295Z |
| 2 | 1 | 20:55:51.318899Z | 20:55:51.333865Z |
| 3 | 0 | 20:55:52.307360Z | 20:56:21.594752Z |
| 3 | 1 | 20:55:52.308248Z | 20:56:21.014854Z |

In job 2, batch 0 was created 0.5 ms before batch 1.
Batch 1 started at once in the third pool slot.
Batch 0 waited 29.6 seconds.
In job 3, batch 1 was created 0.9 ms after batch 0 and started 0.58 seconds
before it.
The `QUEUE` behavior therefore does not preserve execution creation order on
1.3.37.
The Q6 ruling does not require FIFO, so no Q6 fallback applies.
The queue order stays a recorded property for the eng-lead.

## S3. Long executions across a restart

Flows: `s3_pause` (a `Pause` with `pauseDuration: PT2M`, then one call),
`s3_loop` (`LoopUntil` at a 20-second interval), `s3_inflight` (one call held
20 seconds by the mock), and `s3_sizing` (60 rounds at a one-second interval).

`Pause.delay` is deprecated on 1.3.37.
The flow uses `pauseDuration`.
The `Pause` task reached `PAUSED`.
The flow state also showed `PAUSED` and `RESTARTED`.

### Pause across a short stop

Execution `3gh2VHzXbWqXhsnI5f0rwg` paused at 21:04:11.326Z.
The container stopped at 21:04:11.779Z and became ready at 21:04:26.332Z.
The flow entered `RESTARTED` at 21:06:11.921Z, then ran the call at
21:06:12.761Z and ended `SUCCESS`.
The call ran 2 minutes 1 second after the pause began and 1 minute 46 seconds
after readiness.
Kestra counts `pauseDuration` from the pause start.
The stop and restart did not extend the pause.

### Pause that expires during the downtime

Execution `5LbRWsLuLsC9DfUaxKgW53` paused at 21:06:13.382Z.
The container stopped at 21:06:13.851Z and became ready at 21:08:32.315Z.
The flow entered `RESTARTED` at 21:08:32.083Z and ran the call at
21:08:32.429Z.
The execution ended `SUCCESS` at 21:08:32.514Z, 199 milliseconds after
readiness.
The pause had expired during the downtime.
Kestra resumed it at once after startup and did not add a second 2 minutes.

### Pause across `docker kill`

Execution `65y8gQNofElnPJfdUQ7Jej` paused at 21:08:33.544Z.
The container was killed at 21:08:34.012Z and became ready at 21:08:44.366Z.
The flow entered `RESTARTED` at 21:10:34.017Z and ended `SUCCESS`.
The pause ended 2 minutes 0.47 seconds after the pause began, with 1 minute
49.65 seconds of that time after readiness.
A SIGKILL did not lose the pause and did not reset its clock.
Kestra stores the pause deadline in PostgreSQL.

### `LoopUntil` across a restart

Execution `1T9LYqX5l6K2s6shWEfmpW` ended `SUCCESS`.
The mock saw 10 poll calls with rounds 0 through 9.
The container stopped at 21:10:56.555Z and became ready at 21:11:09.877Z.
Eight calls ran after readiness.
No round number repeated.
The loop task run ended with `iteration: 9` and 21 state entries.
The loop made 10 child task runs, one per poll, and one loop task run.
The loop resumed at the next 20-second interval.
The stop did not repeat a completed round.

### In-flight call across a restart

Execution `5irnNv2dgIHJsOu9oe0rRG` ended `SUCCESS`.
The mock received two `/slow` calls for it.

| Call | Start | End |
| --- | --- | --- |
| 1 | 21:13:44.303Z | 21:14:04.309Z |
| 2 | 21:14:08.641Z | 21:14:28.648Z |

The container stopped at 21:13:46.747Z, 2.4 seconds into call 1.
The task run history shows `SUBMITTED` at 21:13:44.275Z, `RESUBMITTED` at
21:14:08.409Z, `RUNNING` at 21:14:08.496Z, and `SUCCESS` at 21:14:28.676Z.
The stop discarded the client of call 1.
Kestra submitted the request again after the restart.
The endpoint therefore sees at-least-once delivery across a Kestra stop.
Each step endpoint must be idempotent for a repeated request, or the step must
carry a request key.

### Sizing

The `s3_sizing` flow runs `LoopUntil` with `maxIterations: 60` and
`interval: PT1S`.
The mock never answers `done`.

The 60-round run made 60 calls with rounds 0 through 59 and ended `SUCCESS`.
The execution was `2ewYTiM8VSabhlr7r4sE07`.
The loop task run ended with `iteration: 59` and 121 state entries.
The execution detail is 16,087 bytes.
The `executions` row is 4,341 bytes.
The detail keeps only the latest child task run.
The mock log proves the 60 calls.
A 720-round loop therefore means 720 child task runs and one loop task run, or
721 task runs.
Its loop history grows to about 1,441 entries.
A linear scale of the 60-round detail gives about 190 KB.
The flow states the bound at 720 calls and 30 days.
The one-execution approach is bounded.
The cost is the loop history and the 721 task runs.

The flow `s3_30_day` was accepted with `maxDuration: P30D` and
`checkFrequency.interval: PT1H`.
Kestra's default for `checkFrequency.maxDuration` is unset.
Kestra's default for `checkFrequency.maxIterations` is unset.
Kestra's default for `failOnMaxReached` is `false`.
A loop that reaches `maxIterations` therefore ends `SUCCESS` unless the flow sets
`failOnMaxReached: true` or checks the result after the loop.
A 30-day poll loop must state its bound.
With `maxIterations: 720`, the bound is 720 poll calls and one child task run per
call.
The execution record grows with every round.
The measured record size and the per-round growth are above.

## S4. Schedule trigger

### Schedule execution and `Subflow`

The flow `s4_schedule` holds one trigger named `everyMinute` of type
`io.kestra.plugin.core.trigger.Schedule`.
The trigger uses `cron: '*/1 * * * *'` and `timezone: America/New_York`.
The flow has one task named `startJob` of type `io.kestra.plugin.core.flow.Subflow`.
The task starts `campus.spike.s1_job` with `wait: false`.

Execution `6U00IDBAHRieX0fsFU174I` was created at 21:46:01.912Z and entered
`RUNNING` at 21:46:01.966Z.
The trigger recorded `date: 2026-12-11T16:46:00-05:00`,
`next: 2026-12-11T16:47:00-05:00`, and
`previous: 2026-12-11T16:45:00-05:00`.
The execution inputs were `{jobId: s4-scheduled-job}`.
The trigger fired on the 16:46 New York minute.
The execution detail field `scheduleDate` was null.
The trigger variables field `date` held the scheduled date.

The `startJob` task started child execution `5WoJVKve4q9PTjSDRhx0Zf`.
The child was created at 21:46:01.996Z, 84 milliseconds after the parent, and
entered `RUNNING` at 21:46:02.019Z.
The child inputs were `{jobId: s4-scheduled-job}`.
The child runs the `s1_job` flow.

The full `s4` run also produced schedule execution `5L1Tk384G5CxTKI4E5PLQL` at
21:34:01.189Z with the same trigger and the same inputs.

### API deployment

The runner deployed a flow with a UUID ID through `POST /api/v1/main/flows`
with a `yaml` body.
The update used `PUT /api/v1/main/flows/campus.spike/<id>` with a `yaml` body.
The remove used `DELETE /api/v1/main/flows/campus.spike/<id>`.
The flow ID rule is `^[a-zA-Z0-9][a-zA-Z0-9._-]*$` with length 1 to 100.
A UUID is valid.

| Action | Result | Time |
| --- | --- | --- |
| Add | 200, revision 1 | 18 ms |
| First schedule execution | `2aF01Up6qzmUyNFV9wLpqt`, created 21:35:01.174Z | 59.7 s after the add |
| Update | 200, revision 2 | 20 ms |
| Remove | 204 | 14 ms |
| Executions 75 seconds after remove | 0 | |
| Disable | the per-flow POST route did not answer 200 or 204; PUT with `disabled: true` succeeded | |
| Executions 75 seconds after disable | 0 | |

The API path adds, updates, and removes one scheduled flow per job.
The per-flow `POST /disable` route did not answer 200 or 204 on 1.3.37.
A PUT of the flow source with `disabled: true` stops the trigger.

### Missed runs

The container stopped at 21:37:36.374Z and became ready at 21:40:53.596Z.
The stop to start interval was 193.3 seconds.
Kestra became ready 4 seconds after the start.
The stop covered the 16:38, 16:39, and 16:40 New York schedule dates.
The 16:41 run fired normally after readiness.

| Case | Executions | Schedule dates | Recovered missed |
| --- | --- | --- | --- |
| `ALL` | 4 | 16:38, 16:39, 16:40, 16:41 | 3 |
| `LAST` | 2 | 16:40, 16:41 | 1 |
| `NONE` | 1 | 16:41 | 0 |
| default | 4 | 16:38, 16:39, 16:40, 16:41 | 3 |

`ALL` created the three missed runs at 21:40:53.266Z, 21:40:54.243Z, and
21:40:55.239Z.
`LAST` created only the 16:40 run, at 21:40:53.297Z.
`NONE` created no missed run.
The default created the same dates as `ALL`, at 21:40:53.284Z, 21:40:54.249Z,
21:40:55.242Z, and 21:41:01.241Z.
The default value is `ALL`.
Every recovered run ended `SUCCESS`.
The `scheduleDate` field was null on every detail.
The trigger variables `date` gave the scheduled date.

### Deployment mechanism

| Mechanism | Add | Update | Remove |
| --- | --- | --- | --- |
| One flow per job (UUID API flow) | 18 ms | 20 ms | 14 ms |
| One flow per type, two triggers | 103 ms | 20 ms | not measured |

The per-type flow kept both triggers after the update and reached revision 2.
One flow holds every scheduled job of a type.
A change to one job rewrites that flow for every job of the type.
A per-type flow works, but it couples unrelated jobs.

### Answer

The Q1 ruling holds.
A Kestra `Schedule` trigger starts the job flow through `Subflow`.
The API adds, updates, and removes one small flow per scheduled job.
The API timer alternative was not run, because it moves scheduling into a
business service.

## Departures

- The spike runs locally only. It is not in CI.
- The 30-day flow was uploaded, not run for 30 days.
  The 60-round run measures the cost, and the flow states the 720-round bound.
- The API timer mechanism was not run.
  It moves scheduling into a business service.
- The `s4` run read the schedule parent in `CREATED` before the child appeared.
  The `s4schedule` command reran the case and waited for the child.
- The mock `split` answers a bare array.
  A production `split` endpoint that answers an object needs
  `fromJson(outputs.split.body).batches`.
- The spike has no unit tests.
  It is a one-time measurement, not production code.

## CI decision

The spike runs locally only.
It needs container restarts and real minutes.
It proves a design choice once.
A CI lane would pay that run time on every push and would not protect a
production behavior.