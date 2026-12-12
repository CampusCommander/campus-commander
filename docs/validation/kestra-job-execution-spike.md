# Kestra job execution spike

Checked 2026-12-11 America/New_York (2026-12-12 UTC) on Kestra Open Source 1.3.37.
Image: `docker.io/kestra/kestra@sha256:c9e6551c671d8e13274b85f3ccafb945065b8e35e33cf2ea3eeff817d52e7114`.
Host: Linux x64, Docker 29.8.0, Node v24.19.0.
The spike ran on one Docker host with a throwaway PostgreSQL, Kestra, and mock network.
No Google call and no production flow ran.

The runner starts each fixture itself. The command is the whole reproduction step.
Each command writes its output under the ignored `dist/kestra-job-execution-spike/` folder.
The files are `s1.json`, `s2.json`, `s3.json`, and `s4.json`.
The runner prints the result path when it finishes.
The runner and the flow list are in
[the spike README](../../deployment/kestra/spikes/job-execution/README.md).

| Question | Command                                                        | Observed run time |
| -------- | -------------------------------------------------------------- | ----------------- |
| S1       | `node deployment/kestra/spikes/job-execution/run-spike.mjs s1` | 20 seconds        |
| S2       | `node deployment/kestra/spikes/job-execution/run-spike.mjs s2` | 4 minutes         |
| S3       | `node deployment/kestra/spikes/job-execution/run-spike.mjs s3` | 13 minutes        |
| S4       | `node deployment/kestra/spikes/job-execution/run-spike.mjs s4` | 40 minutes        |

## Answers

### S1. Fan-out and fan-in

The `ForEach` expression is `values: '{{ outputs.split.body }}'`.
The mock `split` answers a bare JSON array.
Kestra renders the body string and parses it as a list.
The property names are `ForEach.values`, `ForEach.concurrencyLimit`, and a flow-level `errors` branch.

The success run started batches 0 and 1 at `00:00:10.251Z` and `00:00:10.252Z`.
It started batches 2 and 3 at `00:00:11.449Z`, after both first batches ended.
It started batch 4 at `00:00:12.625Z`.
Each batch ran `updateApiData`, then `verifyApiData`, then `updateEntityCache`, in that order.
At most 2 batches ran at once.
`finalize` started at `00:00:13.815Z`, 113 milliseconds after the last batch call ended at `00:00:13.702Z`.
The execution ended `SUCCESS`.

Failure run: the mock answered 500 to `updateApiData` of batch 2.
Batches 0, 1, and 2 started.
Batches 3 and 4 never started.
Batch 1 held its first call from `00:00:16.114Z` to `00:00:26.115Z`.
Batch 2 failed twice, at `00:00:17.274Z` and `00:00:19.447Z`.
The `errors` branch ran `finalize` with `failed: true` at `00:00:19.834Z`, before the in-flight batch 1 call ended.
The main `finalize` did not run.
The flow-level `finally` ran at `00:00:20.231Z`.
The execution ended `FAILED`.
After the flow ended, Kestra reissued the in-flight batch 1 call from `00:00:20.441Z` to `00:00:30.443Z`.
The HTTP request therefore runs at least once.

`allowFailure: true` on the `ForEach` gave a different path.
The execution ended `WARNING`.
The main `finalize` ran at `00:00:37.848Z`, before the in-flight batch 1 call ended at `00:00:39.207Z`.
The `finally` block ran at `00:00:38.233Z`.
The main `finalize` therefore does not wait for every batch.

`finally` is accepted by 1.3.37.
The runner uploaded one flow with a top-level `finally` block and ran it on the success and failure paths.
The mock recorded `/finallyProbe` calls on both paths.

**Capability gap.** This workflow does not establish that `verifyApiData` covers an aborted batch or a batch in flight at the failure.
The `errors` branch finalizes before those batches end.
Batch 1 received neither `verifyApiData` nor `updateEntityCache` after the failure.
Batch 2 received neither step after its retries.
The fallback is unresolved.
The eng-lead must pick the mechanism.
This spike does not implement a replacement.

### S2. Install-wide pool and queue order

The runner started three job executions 1 second apart, each with 4 batches.
The mock held each batch call for about 10 seconds.
The batch `Subflow` held `concurrency: limit: 3, behavior: QUEUE`.
The job `ForEach` held `concurrencyLimit: 2` and started the batch `Subflow` with `wait: true` and `transmitFailed: true`.

The highest number of batch `Subflow` executions at once was **3**.
It ran at `00:07:01.405Z`, `00:07:01.409Z`, and `00:07:02.177Z`.
Each job reached a maximum of **2** concurrent batch executions.
The three per-job maxima were 2, 2, and 2.
The pool limit and the per-job limit both held.

The queue is **not FIFO**.
The comparison uses the Kestra execution `RUNNING` time, not the first mock call.

| Batch execution | Created            | `RUNNING`          | Started after creation |
| --------------- | ------------------ | ------------------ | ---------------------- |
| job 2 / batch 1 | `00:07:02.162622Z` | `00:07:31.880893Z` | 29.718 s               |
| job 3 / batch 1 | `00:07:03.148786Z` | `00:07:31.885796Z` | 28.737 s               |
| job 3 / batch 0 | `00:07:03.147675Z` | `00:07:32.448809Z` | 29.301 s               |

Job 3 / batch 1 started 563.013 milliseconds before job 3 / batch 0.
Job 3 / batch 0 was created 1.111 milliseconds earlier.
The creation order and the start order disagree.
No S2 limit failed.
Q6 holds.
The queue order is not a contract, so a caller must not depend on it.

### S3. Long executions across a restart

The runner used `docker stop --time 5` and `docker kill` on its own Kestra container.
The restart grace period was `CC_KESTRA_TERMINATION_GRACE_PERIOD: 3s`.
The `Pause` flows used `pauseDuration: PT2M`.
The loop flows used `LoopUntil` with `interval: PT20S`, `maxDuration: PT10M`, and `maxIterations: 30`.
The loop condition read only the `done` flag from the mock.

| Case                                 | Restart                       | Final state | Result                                                                                |
| ------------------------------------ | ----------------------------- | ----------- | ------------------------------------------------------------------------------------- |
| `Pause`, stop at `00:10:53.426Z`     | `stop`, ready `00:11:04.173Z` | `SUCCESS`   | resumed at `00:12:53.342Z`, 2 minutes after the pause started                         |
| `Pause`, stop at `00:12:56.730Z`     | `stop`, ready `00:15:15.613Z` | `SUCCESS`   | pause ended during downtime, resumed at `00:15:15.241Z` and called at `00:15:15.651Z` |
| `Pause`, kill at `00:15:17.320Z`     | `kill`, ready `00:15:24.054Z` | `SUCCESS`   | resumed at `00:17:17.630Z`, 2 minutes after the pause started                         |
| `LoopUntil`, stop at `00:17:39.917Z` | `stop`, ready `00:17:49.999Z` | `SUCCESS`   | 10 polls, rounds 0 to 9, no duplicate round                                           |
| `LoopUntil`, kill at `00:20:49.662Z` | `kill`, ready `00:20:56.420Z` | `SUCCESS`   | 10 polls, rounds 0 to 9, no duplicate round                                           |

The `Pause` duration counts from the pause start.
It survives `stop` and `kill`.
A pause that ended during downtime resumes at once after the start.

The in-flight case held one `slow` call from `00:23:38.644Z` to `00:23:58.647Z`.
The runner stopped Kestra at `00:23:41.096Z` and started it at `00:23:57.260Z`.
Kestra ran the same call again from `00:24:06.892Z` to `00:24:26.892Z`.
The execution ended `SUCCESS`.
An in-flight HTTP call therefore runs at least once.

The 60-round sizing run used `LoopUntil` with `interval: PT1S` and `maxIterations: 60`.
The mock never answered `done: true`.
The flow ended `SUCCESS` with `failOnMaxReached` at its default `false`.
It made 60 poll calls.
The loop task run held 121 history entries.
The execution API detail was 16,115 bytes.
The stored execution row was 4,402 bytes.

| Measure                   | 60 rounds    | 720 rounds (linear) |
| ------------------------- | ------------ | ------------------- |
| Poll calls                | 60           | 720                 |
| Loop task history entries | 121          | 1,452               |
| Execution API detail      | 16,115 bytes | 193,380 bytes       |
| Stored execution row      | 4,402 bytes  | 52,824 bytes        |

The 720-round values are an extrapolation from the 60-round measurement.
No 30-day run was made.

The API accepted a flow with `maxDuration: P30D`, `interval: PT1H`, and `maxIterations: 720`.
The schema returned `checkFrequency.interval` default `PT1M`.
The other defaults are:
`checkFrequency.maxDuration` unset, `checkFrequency.maxIterations` unset, and `failOnMaxReached: false`.
`Pause.pauseDuration` has no default and `Pause.behavior` defaults to `RESUME`.
`Request.timeout` has no default.
The server defaults from the pinned image's `application.yml` are:
`kestra.server.terminationGracePeriod: 5m`,
`kestra.server.workerTaskRestartStrategy: AFTER_TERMINATION_GRACE_PERIOD`,
`kestra.server.liveness.interval: 10s`,
`kestra.server.liveness.timeout: 1m`, and
`kestra.server.service.purge.retention: 30d`.
The repository config sets `termination-grace-period` to `${CC_KESTRA_TERMINATION_GRACE_PERIOD:5m}`
(`deployment/kestra/application.yaml:13`).
`GET /api/v1/main/config` answers 404 on this image, so the server values come from
the image's bundled `application.yml` and the repository config.

Q10 holds.
`LoopUntil` exists in 1.3.37.
A 30-day `maxDuration` is accepted.
The stored detail for 720 rounds is about 193 KB, and the stored row is about 53 KB.

### S4. Schedule trigger

The per-job flow uses one `Schedule` trigger with `cron: '*/1 * * * *'`, `timezone: America/New_York`, and one `Subflow` task.
It started two consecutive minutes:

| Execution                | Created         | Trigger date (`trigger.variables.date`) | Next             | Previous         |
| ------------------------ | --------------- | --------------------------------------- | ---------------- | ---------------- |
| `2hz6k8i211wftfjpPWztqa` | `00:29:01.870Z` | `2026-12-11T19:29:00-05:00`             | `19:30:00-05:00` | `19:28:00-05:00` |
| `1GTqhj5GNHaQLXk26LFMrC` | `00:30:01.846Z` | `2026-12-11T19:30:00-05:00`             | `19:31:00-05:00` | `19:29:00-05:00` |

`scheduleDate` was null on the execution row.
The date travels in `trigger.variables.date`.
The first execution created its `Subflow` child 137 milliseconds later, at `00:30:01.983Z`.
The zone is the configured `America/New_York`, not UTC.

The API added a flow with a UUID ID in 18 milliseconds at revision 1.
It updated the same flow in 26 milliseconds at revision 2.
It removed the flow with a DELETE in 17 milliseconds, with status 204.
No execution started in the observation window after the remove.
`POST /api/v1/main/flows/campus.spike/<id>/disable` answered 405.
A PUT of the whole flow with `disabled: true` answered 200, and no execution started after it.
An ID of `-bad` answered 422 with the rule `^[a-zA-Z0-9][a-zA-Z0-9._-]*$`.
A UUID job ID is a valid flow ID.

The per-type case held two `Schedule` triggers in one flow.
The API added it in 23 milliseconds at revision 1.
A PUT of the whole flow changed one cron in 15 milliseconds at revision 2.
The flow still held 2 triggers.
The DELETE answered 204 in 14 milliseconds, and no execution started after it.

Missed runs: the runner stopped Kestra for 201.685 seconds across three cron times.
It started Kestra and counted the executions whose trigger date is one of the missed minutes.

| `recoverMissedSchedules` | Executions created after restart | Recovered trigger dates | Missed trigger dates      |
| ------------------------ | -------------------------------- | ----------------------- | ------------------------- |
| `ALL`                    | 4                                | 3 of 3                  | none                      |
| `LAST`                   | 2                                | 1 of 3                  | `19:34`, `19:35`          |
| `NONE`                   | 1                                | 0 of 3                  | `19:34`, `19:35`, `19:36` |
| default (unset)          | 4                                | 3 of 3                  | none                      |

The "executions created after restart" counter includes the next ordinary minute.
The recovered and missed counts use the scheduled trigger dates, not that counter.

| Mechanism                                | Add     | Update  | Remove  | Revision       |
| ---------------------------------------- | ------- | ------- | ------- | -------------- |
| One flow per scheduled job               | 18 ms   | 26 ms   | 17 ms   | 1 to 2         |
| One flow per job type with many triggers | 23 ms   | 15 ms   | 14 ms   | 1 to 2         |
| API timer that starts executions         | not run | not run | not run | not applicable |

The API timer is not implemented.
It moves scheduling into a business service and leaves Kestra orchestration only.
The per-job mechanism keeps every other job's trigger untouched.
A per-type PUT rewrites the whole flow, so one cron change writes every trigger of that type.
Q1 holds.
The per-job flow with one `Schedule` and one `Subflow` works.

#### Schedule rules

The operator asked which rule kinds a `Schedule` trigger can express.
Each kind had one test flow. The test flows use only a trigger, a cron, and trigger conditions.

| Rule                                                  | Mechanism                                                             | Result                     |
| ----------------------------------------------------- | --------------------------------------------------------------------- | -------------------------- |
| Every other Friday, two-week interval from 2026-12-11 | no schedule condition computes a 14-day interval                      | **does not work**          |
| First day of the month                                | `cron: '0 0 1 * *'`                                                   | **works**                  |
| Last day of the month                                 | `cron: '0 0 L * *'` or a condition                                    | **does not work**          |
| Second Wednesday of the month                         | `DayWeekInMonth` with `dayOfWeek: WEDNESDAY` and `dayInMonth: SECOND` | **works with a condition** |
| Fifth Sunday of the month                             | `DayWeekInMonth` has no `FIFTH`                                       | **does not work**          |

The evidence:

- `0 0 1 * *` registered a trigger with next date `2027-01-01T05:00:00Z`, which is 2027-01-01 00:00 America/New_York.
- `0 0 L * *` answered 422, "Invalid chars in expression! Expression: L".
- `DayWeekInMonth(dayOfWeek: SATURDAY, dayInMonth: SECOND)` fired twice, at `2026-12-11T20:09:00-05:00` and `2026-12-11T20:10:00-05:00`.
  This is the positive control for the condition type.
- `DayWeekInMonth(dayOfWeek: WEDNESDAY, dayInMonth: SECOND)` registered and did not fire in the window, because the trigger date was a Saturday.
- The `DayInMonth` enum holds `FIRST`, `SECOND`, `THIRD`, `FOURTH`, and `LAST`.
  It has no `FIFTH`.
  `LAST` selects the last Sunday, which is the fourth Sunday in a four-Sunday month.
- `Expression` is a `VariableCondition`, not a `ScheduleCondition`.
  A `DayWeek: FRIDAY` plus `Expression` flow registered and made 0 executions.
  A flow with only an `Expression` condition made 0 executions.

The positive control exposes a zone difference.
It matched Saturday on a trigger date of `2026-12-11T20:09:00-05:00`, which is a Friday in New York.
The condition uses the UTC date while `trigger.date` renders in the trigger zone.
A monthly rule can therefore select the wrong local day near midnight.
This affects Q1 and every rule kind above.

### Q1, Q6, and Q10

| Question              | Ruling                                                        | Observed                                                                                                                         |
| --------------------- | ------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------- |
| Q1 schedule mechanism | one `Schedule` trigger and one `Subflow` per scheduled job    | holds for a plain cron and for `DayWeekInMonth`; the four rule kinds above fail or need a condition; conditions use the UTC date |
| Q6 concurrency        | one install-wide pool of 3, a per-job limit of 2, and `QUEUE` | holds; the queue is not FIFO                                                                                                     |
| Q10 command polls     | `LoopUntil` with a wait inside the execution, up to 30 days   | holds; `P30D` is accepted and 720 rounds need about 193 KB of execution detail                                                   |

## CI decision

The spike runs locally only.
It is not in CI.
It needs `docker stop` and `docker kill` of its own Kestra container, real minute boundaries, and about an hour of wall time.
It proves a design choice once.
A CI lane would repeat that cost on every run.

## Departures

- No 30-day loop run. The 720-round sizes are linear extrapolations from 60 rounds.
- No condition-plus-restart recovery run per rule kind. The `recoverMissedSchedules` policy is measured on a plain cron.
- S1 and S2 each ran once.
- The rule-kind table records the class inventory and the executed counts. It does not prove the second-Wednesday selection on a Wednesday, because the run window was a Saturday.
- `GET /api/v1/main/config` answers 404. The server durations come from the image's `application.yml` and the repository config.
- The spike exceeds the 1,050-line tooling cap of acceptance 4. The measured count is in the hand-off, and the implementer requested a cap ruling.
- The S4 command takes about 40 minutes because it waits on minute boundaries and a 190-second restart.
- The first S4 schedule run read the parent execution while it was `RUNNING`. The second run read both parent executions after `SUCCESS` and is the evidence above.
