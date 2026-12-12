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
| S4       | `node deployment/kestra/spikes/job-execution/run-spike.mjs s4` | 12 minutes        |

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
| `3nrG50ay1wlqahW07PCB8q` | `02:56:01.628Z` | `2026-12-11T21:56:00-05:00`             | `21:57:00-05:00` | `21:55:00-05:00` |
| `78d9lFLisQgtdEvBiSfWXz` | `02:57:01.611Z` | `2026-12-11T21:57:00-05:00`             | `21:58:00-05:00` | `21:56:00-05:00` |

The first parent ended `SUCCESS`.
The second parent was `RUNNING` when the runner read it.
`scheduleDate` was null on both rows.
The date travels in `trigger.variables.date`.
The first execution created its `Subflow` child at `02:56:01.778Z`, 150 milliseconds after the parent row.
The second execution created its child at `02:57:01.765Z`, 154 milliseconds after the second parent row.
The first child ended `SUCCESS`.
The second child was `RUNNING` at capture.
The zone is the configured `America/New_York`, not UTC.

The API added a flow with a UUID ID in 14 milliseconds at revision 1.
It updated the same flow in 18 milliseconds at revision 2.
It removed the flow with a DELETE in 9 milliseconds, with status 204.
No execution started in the observation window after the remove.
`POST /api/v1/main/flows/campus.spike/<id>/disable` answered 405.
A PUT of the whole flow with `disabled: true` answered 200, and no execution started after it.
An ID of `-bad` answered 422 with the rule `^[a-zA-Z0-9][a-zA-Z0-9._-]*$`.
A UUID job ID is a valid flow ID.

The per-type case held one `Schedule` trigger in one flow.
The API added it in 10 milliseconds at revision 1, with trigger IDs `[first]`.
A PUT of the whole flow added a second trigger in 13 milliseconds at revision 2.
The returned trigger IDs were `[first, second]`.
The flow kept the sibling `first`, and the new `second` trigger ran at `22:00:00-05:00`.
A second PUT removed the `second` trigger in 13 milliseconds at revision 3.
The returned trigger IDs were `[first]`, so the sibling survived the removal.
No `second` execution started after the removal.
Two `first` executions started after the removal, at `22:01:00-05:00` and `22:02:00-05:00`.
The trigger search returned the surviving trigger.

Missed runs: the runner stopped Kestra for 197.141 seconds across three cron times.
It stopped Kestra at `03:02:17.019Z` and started the container at `03:05:30.274Z`.
The API answered ready at `03:05:34.160Z`.
It counted the executions whose trigger date is one of the missed minutes.

| `recoverMissedSchedules` | Executions created after Docker start | Executions created after API readiness | Recovered trigger dates | Missed trigger dates      |
| ------------------------ | ------------------------------------- | -------------------------------------- | ----------------------- | ------------------------- |
| `ALL`                    | 4                                     | 3                                      | 3 of 3                  | none                      |
| `LAST`                   | 2                                     | 1                                      | 1 of 3                  | `22:03`, `22:04`          |
| `NONE`                   | 1                                     | 1                                      | 0 of 3                  | `22:03`, `22:04`, `22:05` |
| default (unset)          | 4                                     | 3                                      | 3 of 3                  | none                      |

The two counters use different cutoffs.
The after-start column counts every execution that Kestra created at or after `03:05:30.274Z`.
The after-readiness column counts every execution that Kestra created at or after `03:05:34.160Z`.
Kestra recovered three executions in the startup gap, before the API answered ready:
the `ALL` `22:03` row at `03:05:33.972228Z`,
the `LAST` `22:05` row at `03:05:33.998847Z`, and
the default `22:03` row at `03:05:33.990785Z`.
The after-readiness counter excludes those three rows, so it reads `3/1/1/3`.
The after-start counter includes them, so it reads `4/2/1/4`.
The recovered and missed counts use the scheduled trigger dates, not either counter.
Both counters include the next ordinary minute at `22:06`.

| Mechanism                                | Add schedule | Update schedule              | Remove schedule                 | Revision       |
| ---------------------------------------- | ------------ | ---------------------------- | ------------------------------- | -------------- |
| One flow per scheduled job               | 14 ms        | 18 ms                        | 9 ms (DELETE)                   | 1 to 2         |
| One flow per job type with many triggers | 10 ms        | 13 ms (PUT adds one trigger) | 13 ms (PUT removes one trigger) | 1 to 2 to 3    |
| API timer that starts executions         | not run      | not run                      | not run                         | not applicable |

The API timer is not implemented.
It moves scheduling into a business service and leaves Kestra orchestration only.
The per-job mechanism keeps every other job's trigger untouched.
A per-type PUT rewrites the whole flow, so one schedule change writes every trigger of that type.
Q1 holds.
The per-job flow with one `Schedule` and one `Subflow` works.

#### Schedule rules

The operator asked which rule kinds a `Schedule` trigger can express.
Each kind had one test flow.
The test flows use only a trigger, a cron, and trigger conditions.
The runner measured each rule with a trigger backfill on the pinned image.
A backfill window holds past dates, because Kestra pauses a backfill at the trigger's next future date.

| Rule                                   | Mechanism                                                                                                   | Result                     |
| -------------------------------------- | ----------------------------------------------------------------------------------------------------------- | -------------------------- |
| Every other Friday from an anchor date | `cron: '0 0 * * 5'` plus `Expression` `{{ (trigger.date.toLocalDate().toEpochDay() - 20763) % 14 == 0 }}`   | **works with a condition** |
| First day of the month                 | `cron: '0 0 1 * *'`                                                                                         | **works**                  |
| Last day of the month                  | daily cron plus `Expression` `{{ (trigger.date \| dateAdd(1, 'DAYS', 'dd', 'America/New_York')) == '01' }}` | **works with a condition** |
| Second Wednesday of the month          | daily cron plus `DayWeekInMonth` with `dayOfWeek: WEDNESDAY` and `dayInMonth: SECOND`                       | **works with a condition** |
| Fifth Sunday of the month              | `cron: '0 0 29-31 * *'` plus `DayWeek` with `dayOfWeek: SUNDAY`                                             | **works with a condition** |

The evidence:

- Every other Friday: anchor `2026-11-06` (epoch day 20763).
  The window `2026-11-05` to `2026-11-21` produced exactly `2026-11-06` and `2026-11-20`.
  The window `2026-11-12` to `2026-11-14` produced none.
- First day: the window `2026-11-30` to `2026-12-02` produced exactly `2026-12-01`.
- Last day: the window `2026-11-28` to `2026-12-01` produced exactly `2026-11-30`.
- Second Wednesday: the window `2026-11-08` to `2026-11-14` produced exactly `2026-11-11`.
- Fifth Sunday: the window `2026-05-28` to `2026-06-01` produced exactly `2026-05-31`.
  The window `2026-10-28` to `2026-11-01` produced none.
- `Expression` controls: `{{ true }}` fired on all four cron dates in the window `2026-12-01` to `2026-12-04`.
  `{{ false }}` fired on none.
  `Expression` therefore works as a `ScheduleCondition`.
- Zone: a trigger at `20:09 America/New_York` on Friday `2026-11-13` matched `DayWeekInMonth(SATURDAY, SECOND)`.
  The condition read the UTC date `2026-11-14`, which is the second Saturday.
  The execution trigger date is `2026-11-13T20:09:00-05:00`.

The zone case shows the difference.
The condition uses the UTC date while `trigger.date` renders in the trigger zone.
A rule at a local time far from midnight can therefore select the wrong local day.
A midnight local trigger has the same UTC date and local date, so the tested rules are safe at midnight.
A rule at another local time needs a condition that compares against the trigger zone.

### Q1, Q6, and Q10

| Question              | Ruling                                                        | Observed                                                                                                                      |
| --------------------- | ------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------- |
| Q1 schedule mechanism | one `Schedule` trigger and one `Subflow` per scheduled job    | holds for a plain cron and for every tested rule kind with trigger conditions; conditions use the UTC date away from midnight |
| Q6 concurrency        | one install-wide pool of 3, a per-job limit of 2, and `QUEUE` | holds; the queue is not FIFO                                                                                                  |
| Q10 command polls     | `LoopUntil` with a wait inside the execution, up to 30 days   | holds; `P30D` is accepted and 720 rounds need about 193 KB of execution detail                                                |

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
- The rule-kind table uses trigger backfills over past windows. It does not run a rule through a live future boundary.
- `GET /api/v1/main/config` answers 404. The server durations come from the image's `application.yml` and the repository config.
- Spike tooling is 1,494 lines, within the accepted 1,500-line cap.
- The S4 command takes about 12 minutes because it waits on minute boundaries and a 197-second restart.
- The S4 schedule capture reads the second parent and its child while they are `RUNNING`. The first parent and child are `SUCCESS`.
