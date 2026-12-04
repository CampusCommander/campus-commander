# Technical design addendum: one job for each import execution (IMP-2)

Status: approved, 2026-12-03, and signed off on 2026-12-04 with the first fan-out slice. The owner chose option A of IMP-2 and answered "all A" to the screen questions G1 to G17.
Section "Owner direction" quotes his words. Section 15 holds the approved screen text.
Repository base: `origin/main` at `7ec4a5d`. Every `path:line` citation holds at that commit.

This addendum extends the [job fan-out and fan-in design](2026-11-29-job-fan-out-fan-in-design.md) and the [device export and import design](2026-10-28-device-export-import-design.md).
It replaces the job count of import design section 7, steps 8 to 11.
It also replaces the `planJobs` list of import design section 8.

## Owner direction

On 2026-12-03 the main chat asked the owner the questions F1-1 to F1-4 of fan-out card F1. His answers, verbatim:

<!-- prettier-ignore -->
> 1) A
>
> 2) B "Queued — Will start automatically as soon as resources free up."
>
> 3) -- Explain this more to me -- import should create one job to validate the import. The change log is presented to the user. The user then approves or cancels. If they approve One additional job is created to update the records. Please explain how there are more that 2 jobs when an import happens.
>
> 4) A

| Question | Option that he chose                                                                                                                                                        |
| -------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| F1-1     | A: a job item that passes the quota wait limit shows `The update for <serial> passed the quota wait limit. Try again later.` A status or command row names its own subject. |
| F1-2     | B: his own wording for a job that has not started.                                                                                                                          |
| F1-3     | His statement on the import. IMP-2 replaced the question.                                                                                                                   |
| F1-4     | A: three texts that describe waits that no longer happen leave, with nothing in their place. One of them is `Starts after <display ID> ends` in the import results.         |

The main chat then explained that Execute creates one job for each kind of change. Its question IMP-2 asked how many jobs Execute creates. Option A was one job named "Import changes".
The owner question of 2026-12-03 that came before his IMP-2 answer, verbatim:

<!-- prettier-ignore -->
> Can those 4 jobs types not run in a single job? Are they different endpoints for the API?

The main chat answered that the four job types use two Google endpoints, `chromeosdevices.patch` and `batchChangeStatus`.
One Google batch request carries both.
The owner ruling of 2026-12-03 on IMP-2, verbatim:

<!-- prettier-ignore -->
> Lets make it a single job so its less confusing for the end user. Then inside the job we have some branching logic so we run parallel steps in the job for different API call types. So ONE job we handle the complexity.

The main chat then asked the screen questions G1 to G17 of section 15. His reply of 2026-12-03, verbatim: "all A".

The rulings that stay in force, verbatim:

| Ruling                    | Owner words                                                                                                | Source                                              |
| ------------------------- | ---------------------------------------------------------------------------------------------------------- | --------------------------------------------------- |
| No old and new job paths  | "there are no OLD job and new job."                                                                        | `docs/research/job-fan-out-fan-in-direction.md:257` |
| No per-row rows in tables | "I just dont want per row job details in postgress that will blow up fast."                                | `docs/research/job-fan-out-fan-in-direction.md:96`  |
| Quota                     | "We dont try to be smart with quota. Google Tells us retry we rety"                                        | `docs/research/job-fan-out-fan-in-direction.md:41`  |
| Screens                   | "I do not like the instructions added above the grids on the device and users pages. That is unnessicary." | `docs/research/fleet-status-technical-design.md:47` |

Rule J1 of the direction record stays: no job waits for another job (`docs/research/job-fan-out-fan-in-direction.md:152`).
Rule J17 stays: the job detail table is a read cache (`docs/research/job-fan-out-fan-in-direction.md:168`).
The IMP-1 A rejection of PR #320 stays: a row that deprovisions a device cannot change a field (`docs/research/job-fan-out-fan-in-direction.md:262`).
A screen element that no stored mockup draws needs an approved mockup before its build.

## Conventions

- `fo §N` names a section of the fan-out design. `imp §N` names a section of the import design.
- Each `path:line` citation gives the full path from the repository root. One citation names a file of the admin-sdk-mock repository and its commit.
- Each choice names its source: an owner quote, a requirement, a cited code constraint, or "engineering choice". Section 14 lists every engineering choice as a gap with its default.

## Names

| Name                  | Meaning                                                                                                       |
| --------------------- | ------------------------------------------------------------------------------------------------------------- |
| Import job            | The one job that Execute creates. It holds every change that Execute runs.                                    |
| Validation job        | The `IMP` job that reads the file and holds the plan (imp §1). It stays as built.                             |
| Field item            | One item of the import job that sends one PATCH with the field changes of one device.                         |
| Status item           | One item of the import job that sends one status change of one device, with its action and its reason.        |
| Call type             | `patch` for a field item, `status` for a status item.                                                         |
| Step                  | The parts of one round that share a call type, and for status parts one action and one reason.                |
| Round                 | One Google batch HTTP request of a batch attempt (fo §6.3).                                                   |
| `apply-device-import` | The job action of the import job in the contracts. Its approved label is `Import changes` (G1 of section 15). |
| `device-import-apply` | The `cc.jobs.kind` of the import job.                                                                         |
| `import-changes`      | The action of the import job in `cc.device_update_jobs` and in its job manifest.                              |

## Decision summary

1. Execute creates one import job for every change that it runs. The four per-kind Execute jobs leave.
2. Execute keeps one preview for each action and reason. The previews keep their seal, digest, phrase, and permission checks.
3. One planner call reads the eligible targets of every preview of the plan and writes one job.
4. Each device change becomes one item: a field item or a status item. A device can hold one item of each type.
5. The planner numbers the items in device order, field item before status item. Each batch then holds both call types in proportion.
6. In each round, the runner groups the pending items by call type, and the status items by action and reason.
7. The steps of one round share one Google batch HTTP request. No step waits for another step.
8. Each item type keeps its own classification, read-back, entity value, and reconcile.
9. The `sending` list of a result version holds operation numbers for every job kind.
10. Counters, fan-in, cancel, and the job detail table keep the pipeline rules of fo §4 to §11.
11. The import link maps each change row to the one job and its operation number.
12. The grid's bulk actions keep their one-action jobs.

## 1. Today's behavior

| Part                    | Today                                                                                                                                     | Citation                                                                                                                      |
| ----------------------- | ----------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------- |
| Status order            | The status actions of a plan run in a fixed order: Disable, Re-enable, Deprovision.                                                       | `api/src/app/devices/device-import-execute.ts:58-63`                                                                          |
| Job action per preview  | Each preview action maps to one job action: `update-device-annotations`, `disable-devices`, `reenable-devices`, or `deprovision-devices`. | `api/src/app/devices/device-import-execute.ts:72-80`                                                                          |
| Previews                | Execute opens one preview for the field changes and one preview for each status action and reason.                                        | `api/src/app/devices/device-import-execute.ts:735-783`, grouping at `api/src/app/devices/device-import-execute.ts:745-751`    |
| Jobs                    | Execute confirms each preview on its own. Each confirmation runs the planner and writes one job.                                          | `api/src/app/devices/device-import-execute.ts:544-551`, `api/src/app/devices/device-import-execute.ts:854-895`                |
| Planner                 | One planner call reads one preview and writes one job through `cc.create_job_plan`.                                                       | `api/src/app/jobs/job-planner.ts:229-381`, `deployment/postgres/migrations/032-job-planner.sql:11-148`                        |
| Kind and prefix         | `cc.create_job_plan` maps the preview action to `device-update` and `UPD`, `device-command` and `CMD`, or `device-status` and `STS`.      | `deployment/postgres/migrations/032-job-planner.sql:104-112`                                                                  |
| Preview link            | A preview holds at most one job, and a job detail row holds exactly one preview.                                                          | `deployment/postgres/migrations/017-device-write-jobs.sql:46`, `deployment/postgres/migrations/017-device-write-jobs.sql:113` |
| One device per preview  | A preview holds each device once.                                                                                                         | `deployment/postgres/migrations/017-device-write-jobs.sql:82`                                                                 |
| Import link             | The link ranks the eligible targets of each preview on its own, and links each change to the job of its preview.                          | `deployment/postgres/migrations/038-device-write-switch.sql:98-136`                                                           |
| Receipts                | Execute answers one receipt per job, at most seven, in run order.                                                                         | `api/src/app/devices/device-import-execute.ts:616-647`, `libs/application-contracts/src/lib/device-import.ts:440-460`         |
| Plan jobs               | The validation job detail lists the jobs of its plan, at most seven.                                                                      | `libs/application-contracts/src/lib/jobs.ts:584`                                                                              |
| Fields with a status    | Validation rejects a row that deprovisions a device and changes a field. A row with a Disable or a Re-enable keeps its field changes.     | `worker/src/device-import.ts:2109-2121`                                                                                       |
| Runner branch           | The runner picks the Google call by job kind: PATCH, command, or status.                                                                  | `worker/src/job-batch-runner.ts:953-1032`                                                                                     |
| Status rounds           | The runner cuts status items into rounds of `googleBatchLimit` items, because one status part carries up to 50 devices.                   | `worker/src/job-batch-runner.ts:995-1002`, `libs/google-connection/src/lib/devices.ts:183-184`                                |
| Status parts            | `statusParts` groups consecutive changes of one action and one reason into parts of up to 50 devices.                                     | `libs/google-connection/src/lib/devices.ts:394-433`                                                                           |
| Runner `sending`        | The runner writes the entity IDs of a round into `sending`, and reads them back by entity ID.                                             | `worker/src/job-batch-runner.ts:1067-1072`, `worker/src/job-batch-runner.ts:916`                                              |
| Closing write `sending` | The closing write of the job service reads `sending` as operation numbers in decimal form.                                                | `api/src/app/jobs/job-batch-dispatcher.ts:283-313`                                                                            |

The last two rows disagree on main. A runner loss followed by a closing write gives an in-flight item the close outcome, not `unknown` with `interrupted`. Section 4.4 settles both on operation numbers.

The IMP-1 premise needs one correction. IMP-1 A rejects only a Deprovision with field changes (`worker/src/device-import.ts:2109-2121`).
A row can still hold field changes with a Disable or a Re-enable. Such a row gives one device two changes of different call types.

## 2. The import job

### 2.1 Header and detail row

- `cc.jobs.kind` is `device-import-apply`. The display ID takes the prefix `CHG` of G2 (section 15) and the new sequence `cc.job_number_chg` (engineering choice E1).
- `target_count` is the item count. The fan-in derives pending from it (fo §8).
- `cc.device_update_jobs` holds one detail row with action `import-changes` and a null `preview_id`.
  The row keeps the confirmer, its permission version, the delegated subject, and the manifest.
- The detail row adds `device_count`: the count of distinct devices. A field item and a status item of one device count once.
- Every preview of the plan holds the job in `cc.device_update_previews.job_id`. That column loses its `UNIQUE` rule (`deployment/postgres/migrations/017-device-write-jobs.sql:46`) and keeps an index.
- `cc.device_update_jobs.preview_id` becomes nullable, with the rule that it is null exactly for action `import-changes` (`deployment/postgres/migrations/017-device-write-jobs.sql:113`).

AGENTS.md defers migration work (`AGENTS.md:28-29`). The migrations change in place, and no new migration file is added.

### 2.2 Item format

The batch input file keeps its envelope (fo §2.5, `libs/application-contracts/src/lib/job-batch-files.ts:119-160`). Its items take two shapes.

| Item        | Keys                                                                                                                                                                                                                                                                                                        |
| ----------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Field item  | `operationNumber`, `entityId`, `serialNumber`, `orgUnitPath`, and `fields`: one entry per eligible field row in contract order, with `field`, `baselineValue`, and `requestedValue`. No item-level value.                                                                                                   |
| Status item | The same identity keys, an empty `fields` list, `baselineValue` (the observed status), `requestedValue` (`DISABLED`, `ACTIVE`, or `DEPROVISIONED`), `statusAction` (`disable`, `reenable`, or `deprovision`), and `deprovisionReason` (one of the four Google reasons for `deprovision`, absent otherwise). |

- The field item keeps the update item shape of today, so the loader and the read-back read it unchanged (`api/src/app/jobs/job-detail-loader.ts:376-401`).
- The status item keeps the status item shape of today and adds two keys. The request values follow `api/src/app/jobs/job-planner.ts:185-189`.
- The input schema accepts `statusAction` and `deprovisionReason` only on an item with an empty `fields` list. It refuses `deprovisionReason` without `deprovision`.
- The result file keeps one result item per operation (fo §2.5). A field item has one PATCH outcome, and a status item has one status outcome.

The job manifest keeps its keys (`libs/application-contracts/src/lib/job-batch-files.ts:167-188`). For `import-changes` it holds an empty `changes` list and a `previews` list.
Each `previews` entry holds the preview ID, the action, the reason, and the sealed digest.
Its `digest` is the SHA-256 of the preview digests in the order of the `previews` list (engineering choice E3).

### 2.3 Item order and batches

The planner numbers the items by device ID in `COLLATE "C"` order.
The field item of a device comes before its status item.

- Execute already reads the plan in that device order (`api/src/app/devices/device-import-execute.ts:101-112`), so each preview holds its targets in that order.
- The order puts each call type into each batch in proportion to the plan. Every batch then runs its steps side by side.
- Without the interleave, the field items fill the first batches.
  The dispatcher reserves the lowest pending batch of a job first (fo §4.2 step 3).
  The status batches then start last.
- The planner and the link read the order from one SQL ordering (section 10). They number each item the same way.
- The batch size stays `jobBatchSize` (fo §2.4). The planner cuts the numbered items into batches as today (`api/src/app/jobs/job-planner.ts:311-327`).

## 3. Execute and the planner

Execute keeps steps 1 to 10 of imp §7 (`api/src/app/devices/device-import-execute.ts:470-546`).
These steps are the phrase, the plan lock, the pages, the split, the marks, the previews, and the seals.
Step 11 changes. One confirmation covers every preview of the plan:

1. `cc.begin_device_write_confirm` runs for each preview in preview key order (`deployment/postgres/migrations/038-device-write-switch.sql:184-268`). Each answer must be `ready`.
2. The planner method `planImport` reads the eligible targets of every preview in the order of section 2.3. It stages one input file per batch and the manifest.
3. The new function `cc.create_import_job_plan` writes the header, the detail row, and the batch rows.
   It also writes the audit index rows, the preview links, and the artifact references.
   It runs the checks of `cc.create_job_plan` (`deployment/postgres/migrations/032-job-planner.sql:11-148`) over the preview list.
4. `cc.finish_device_write_confirm` runs for each preview with the one job (`deployment/postgres/migrations/038-device-write-switch.sql:275-320`). Each answer must be `created`.
5. The link of section 10 runs. Then `cc.drop_confirmed_preview_targets` runs once for every preview (`api/src/app/devices/device-import-execute.ts:566-568`).

- Each preview keeps its own permission check, because `cc.write_capable` takes one action (`deployment/postgres/migrations/017-device-write-jobs.sql:154-167`).
- The phrase check stays on the Deprovision previews (`deployment/postgres/migrations/038-device-write-switch.sql:243-249`).
- A refusal in any step rolls back every row and every staged file, as today (`api/src/app/devices/device-import-execute.ts:433-452`).
- Execute answers one receipt in its `receipts` list. Its action is `apply-device-import`, and its `deviceCount` is `device_count`.

The previews stay per action and reason for two code reasons.
A preview holds each device once (`deployment/postgres/migrations/017-device-write-jobs.sql:82`), and one device can hold a field change and a Disable (section 1).
The per-action preview also keeps the sealed digest and the phrase rule of each action.
The grid's preview functions then need no change.

## 4. The batch runner

### 4.1 The branch

The runner request accepts the kind `device-import-apply` (`worker/src/job-batch-runner.ts:66`). The other kinds keep their branches (`worker/src/job-batch-runner.ts:953-1032`).

For an import batch, each attempt runs these steps:

1. The runner cuts the pending items into rounds of at most `googleBatchLimit` items, in operation order.
   The status branch cuts its rounds the same way today (`worker/src/job-batch-runner.ts:995-1002`).
2. In each round it groups the items by call type. It groups the status items by action and reason.
3. It sends one call of the new reader method `applyDeviceChanges`. The call carries one PATCH part per field item and the status parts of `statusParts` (`libs/google-connection/src/lib/devices.ts:394-433`).
4. The batch service sends the parts of each round in one multipart request. A retried part joins a later round of the same call (`libs/google-connection/src/lib/batch.ts:5-6`).
5. The `onSend` hook publishes the version that names the operation numbers of the round, as today (`worker/src/job-batch-runner.ts:1050-1101`).

`applyDeviceChanges` builds every part for one call of `batch.execute`.
Its request IDs carry the call type, so a device ID never collides with a status part ID. `statusParts` names its parts `status-<n>` today (`libs/google-connection/src/lib/devices.ts:425-430`).
The PATCH parts keep the body, the query, and the parse of `patchDevices` (`libs/google-connection/src/lib/devices.ts:867-878`). The status parts keep the body and the parse of `changeDeviceStatus` (`libs/google-connection/src/lib/devices.ts:1057-1070`).

### 4.2 One request for the steps of a round

Decision: the steps of one round share one Google batch HTTP request. The runner sends no concurrent requests for one batch.

| Source                                                                                                                                                                                                                                                                                                       | Effect on the choice                                                                                                                                                                                                                          |
| ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| fo §6.3, `docs/superpowers/specs/2026-11-29-job-fan-out-fan-in-design.md:329`: "The call keeps one request in flight (B5)." `BATCH_DEFAULTS.maxInFlight` is 1 (`libs/google-connection/src/lib/batch.ts:107`).                                                                                               | One batch attempt keeps one request in flight. Concurrent requests break this rule.                                                                                                                                                           |
| fo §6.3, `docs/superpowers/specs/2026-11-29-job-fan-out-fan-in-design.md:330-336`: one version publish before each request, with the IDs of that request in `sending`. fo §6.3, `docs/superpowers/specs/2026-11-29-job-fan-out-fan-in-design.md:348`: a worker loss leaves at most one round in doubt.       | Two concurrent requests each publish a version. The later version lists only its own IDs, so a lost worker resends the earlier round without a read-back (fo §6.3, `docs/superpowers/specs/2026-11-29-job-fan-out-fan-in-design.md:324-325`). |
| fo §7, `docs/superpowers/specs/2026-11-29-job-fan-out-fan-in-design.md:406`: "The clock covers the whole call, so one batch attempt has one clock."                                                                                                                                                          | One call per round keeps one quota stall clock for every step of the round.                                                                                                                                                                   |
| Owner: "We dont try to be smart with quota. Google Tells us retry we rety"                                                                                                                                                                                                                                   | One request gets one Google answer for every step. The retry rule of the batch service applies to each part. No per-step quota logic follows.                                                                                                 |
| Both call types use one batch endpoint and one scope (`libs/google-connection/src/lib/devices.ts:95`, `libs/google-connection/src/lib/devices.ts:876`, `libs/google-connection/src/lib/devices.ts:883`, `libs/google-connection/src/lib/devices.ts:1056`, `libs/google-connection/src/lib/devices.ts:1075`). | One multipart request carries both part types.                                                                                                                                                                                                |
| A batch request carries its own method and path (`libs/google-connection/src/lib/batch.ts:13-24`). `parse` receives the request (`libs/google-connection/src/lib/batch.ts:143`). The unsafe POST rule reads each request (`libs/google-connection/src/lib/batch.ts:952-955`).                                | Each part keeps its own parse and its own retry rule. A status part, a POST, still never repeats after a transient answer.                                                                                                                    |
| The mock dispatches each part of a batch request by its own method and path (the admin-sdk-mock repository, `src/batch/batch.ts:42-59` at `af69402`).                                                                                                                                                        | The mock stack runs a mixed request without a mock change.                                                                                                                                                                                    |

The owner asked for parallel steps. In this design the steps of a round leave in one request.
No step waits for another step to end.
The batches of one job also run in parallel slots (fo §4.2, J10, J11). Gap E2 records the alternative of concurrent requests.

### 4.3 Answers per item type

| Part             | Field item                                                                               | Status item                                                                                                                   |
| ---------------- | ---------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------- |
| Answer mapping   | The part ID names the device (`worker/src/job-batch-runner.ts:1134-1157`).               | The part maps to its device IDs, and each device element carries its own answer (`worker/src/job-batch-runner.ts:1108-1133`). |
| Classification   | `classifyWrite` for a write (`worker/src/job-batch-runner.ts:1222`).                     | `classifyStatus` (`worker/src/job-batch-runner.ts:1221`).                                                                     |
| Quota time limit | `failed` with `quota-time-limit` (`worker/src/job-batch-runner.ts:1225-1233`).           | The same rule.                                                                                                                |
| Entity value     | The observed fields of the PATCH answer (`worker/src/job-batch-runner.ts:1305-1312`).    | The status of its own `statusAction`, after a success only (`worker/src/job-batch-runner.ts:1290-1303`).                      |
| Transient answer | The batch service retries the PATCH (`libs/google-connection/src/lib/batch.ts:952-955`). | The POST never repeats. The item settles `unknown` and reads back (section 5).                                                |

The runner keys each item by its operation number. One device can hold two items, so a map by entity ID (`worker/src/job-batch-runner.ts:660`) no longer names one item.

### 4.4 The `sending` list

For every job kind, the `sending` list of a result version holds the operation numbers of the round.
Each number is in decimal form.

- The closing write already reads that form (`api/src/app/jobs/job-batch-dispatcher.ts:283-313`). The runner writes entity IDs today (`worker/src/job-batch-runner.ts:1067-1072`).
- The runner reads the list by operation number when it builds the item states (`worker/src/job-batch-runner.ts:916`).
- An item in `sending` becomes `unknown` with `interrupted` only when the version holds it as `pending`. A terminal item stays as it is (fo §6.3, `docs/superpowers/specs/2026-11-29-job-fan-out-fan-in-design.md:323`).

## 5. Read-back and verification

The runner reads back each `unknown` field item and status item of the attempt (fo §6.3, `worker/src/job-batch-runner.ts:1383-1465`).

- One `deviceStates` call reads each device once, also when both items of that device are `unknown` (`worker/src/job-batch-runner.ts:1420-1430`).
- A field item settles by the update rule: each requested field against the observed field (`worker/src/job-batch-readback.ts:53-59`, `worker/src/job-batch-readback.ts:76-93`).
- A status item settles by the status rule: the observed status against its own `requestedValue` (`worker/src/job-batch-readback.ts:60-73`).
- A 404 settles each `unknown` item of that device `failed` with `not-found`, and publishes one removal (`worker/src/job-batch-runner.ts:1451-1460`).
- Any other read failure settles the item `unknown` with `verification-failed` (`worker/src/job-batch-runner.ts:1431-1449`).
- The 30-second wait after the last request stays (`worker/src/job-batch-runner.ts:1396-1412`).

## 6. Unknown results and reconcile

- A closing write gives an in-flight item `unknown` with `interrupted` (fo §6.5). The job service then starts the reconcile flow for that batch (`api/src/app/jobs/job-service.ts:291-311`). Its kind check accepts `device-import-apply`.
- `POST /api/jobs/:displayId/operations/:operationNumber/reconcile` keeps its contract (fo §10.4). `cc.claim_job_batch_verification` accepts the new kind (`deployment/postgres/migrations/037-job-batch-cancel-reconcile.sql:136`).
- The worker reconcile reads the item of the operation number (`worker/src/job-batch-reconcile.ts:272`, `worker/src/job-batch-reconcile.ts:307-308`).
  It settles the item by the rule of its item type.
- An import job has no command item, so every `unknown` item of it can reconcile.

## 7. Counters and fan-in

- The batch counters and the job counters count items, as fo §2.3 counts operations. A field item and a status item of one device count twice.
- The fan-in of fo §8 stays. No import item reaches `issued`, so no import batch enters `awaiting-devices`.
- The job summary `scope.deviceCount` of the import job reads `device_count`. `progress.total` stays the item count.
- The EntityCache application stays (fo §9). The publish accepts a field element and a status element in one version (`deployment/postgres/migrations/034-job-batch-runner.sql:108-150`).

## 8. Revalidation and cancel

The claim revalidates the confirmer before each batch (`deployment/postgres/migrations/031-job-batches.sql:306-313`). For the import job it checks every action of the job's previews.

- `cc.device_update_stop_reason` runs for each distinct preview action of the job (`deployment/postgres/migrations/017-device-write-jobs.sql:172-181`). The first refusal stops the job with its reason.
- A refused action therefore stops every batch of the job, field items included (engineering choice E5).
- The cancel request route of fo §11 stays. `cc.request_job_cancel` refuses the new kind at its first read, as it refuses the device write kinds (`deployment/postgres/migrations/029-user-attribute-jobs.sql:1180`).
- `cc.request_job_batch_cancel` and the batch rules of fo §11 apply unchanged. One cancel ends every step of the job.
- A running batch stops at its next publish or renewal (fo §6.2). Its final version gives each unsent item of both types `cancelled`.

## 9. Job reads

The reads of fo §10 stay. These parts change:

| Read                  | Change                                                                                                                                                                                         | Citation                                                                                                                     |
| --------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------- |
| Job action            | `import-changes` maps to `apply-device-import`, and `apply-device-import` maps to the kind `device-import-apply`.                                                                              | `api/src/app/jobs/jobs.ts:177-228`                                                                                           |
| Operation of a row    | A field row keeps its mode rule. A status row of an import job takes `disable`, `reenable`, or `deprovision` from its requested value, as `api/src/app/jobs/job-planner.ts:185-189` maps them. | `api/src/app/jobs/jobs.ts:670-684`                                                                                           |
| Operation ID          | The ID keeps the forms `<display ID>-<number>` and `<display ID>-<number>-<field>` with the new prefix.                                                                                        | `libs/application-contracts/src/lib/jobs.ts:38-42`                                                                           |
| Detail                | `statusAction`, `deprovisionReason`, `changes`, and `previewDisplayId` read null. `importDisplayId` names the validation job.                                                                  | `libs/application-contracts/src/lib/jobs.ts:520-628`                                                                         |
| Latest activity       | Each failed sample adds an optional `statusAction`: the status action of a status row, or null for a field row.                                                                                | `libs/application-contracts/src/lib/jobs.ts:466-474`, `api/src/app/jobs/job-detail-reads.ts:572-588`                         |
| Validation job detail | `planJobs` holds the summary of the one import job, at most one entry.                                                                                                                         | `libs/application-contracts/src/lib/jobs.ts:584`, `api/src/app/jobs/jobs.ts:1048-1076`, `api/src/app/jobs/jobs.ts:1165-1166` |
| Jobs list filter      | The action filter accepts `apply-device-import`.                                                                                                                                               | `api/src/app/jobs/jobs.ts:898`                                                                                               |

- The job detail table needs no new column. A status row already holds its item-level `requested_value` (`deployment/postgres/migrations/036-job-detail.sql:15-40`), and that value names its action.
- The table stays a read cache that the files rebuild (J17). No item data enters another table.
- The kind lists of the job service add the new kind (`api/src/app/jobs/job-service.ts:195`, `api/src/app/jobs/job-service.ts:381`, `api/src/app/jobs/job-service.ts:599`).
  These lists are the customer list, the slot release list, and the publication relay.
- The edge admits the new display ID prefix in `jobDisplayIdPath` (`deployment/bootstrap/application-edge.mjs:103`).

## 10. Import link and report

`cc.link_device_import_jobs` links each change row to the one import job (`deployment/postgres/migrations/038-device-write-switch.sql:12-166`).

- It ranks the eligible targets of every preview in the order of section 2.3. A field change links to the field item of its device and to its field. A status change links to the status item of its device.
- The rank replaces the per-preview rank of `deployment/postgres/migrations/038-device-write-switch.sql:98-136`. Today's loop orders the previews by preview ID (`deployment/postgres/migrations/038-device-write-switch.sql:101`), and that order leaves.
- `execute_receipts` stores the one receipt (`deployment/postgres/migrations/038-device-write-switch.sql:148-153`).
- The import report reads the outcome of each change by job and operation number (fo §10.3). It needs no change for a single job.
- `executionCounts` keeps its terms (imp §8). The validation job detail answers them for the one job.

## 11. What leaves

| Part                                                   | Citation                                                                                                                                                             |
| ------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| The four per-kind jobs of Execute                      | `api/src/app/devices/device-import-execute.ts:544-551`, `api/src/app/devices/device-import-execute.ts:854-895`                                                       |
| `STATUS_ACTIONS` and the run order of the previews     | `api/src/app/devices/device-import-execute.ts:58-63`, `api/src/app/devices/device-import-execute.ts:366-378`                                                         |
| `JOB_ACTION`, `receiptActionSql`, and the receipt list | `api/src/app/devices/device-import-execute.ts:72-80`, `api/src/app/devices/device-import-execute.ts:139-141`, `api/src/app/devices/device-import-execute.ts:616-647` |
| Room for seven receipts: `receipts` holds one          | `libs/application-contracts/src/lib/device-import.ts:440-460`                                                                                                        |
| Room for seven plan jobs: `planJobs` holds one         | `libs/application-contracts/src/lib/jobs.ts:584`                                                                                                                     |
| The per-preview rank of the link                       | `deployment/postgres/migrations/038-device-write-switch.sql:98-136`                                                                                                  |

AGENTS.md excludes legacy compatibility (`AGENTS.md:28`). No reader keeps a path for several Execute jobs.

## 12. What stays

- The grid's bulk actions keep their one-action jobs: Update device fields, Reboot, Wipe user data, Powerwash, Disable, Re-enable, and Deprovision.
  Their confirmations keep `cc.create_job_plan` and their kinds (`deployment/postgres/migrations/032-job-planner.sql:104-112`). Their runner branches stay (`worker/src/job-batch-runner.ts:953-1032`).
- The validation job `IMP`, the plan, the typed phrase, the report, and the rejected rows stay.
- The batch pipeline of fo §1 to §11 stays for every job kind.

## 13. Card plan

| Card  | Profile  | Content                                                                                                                                                                                      | After |
| ----- | -------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----- |
| Store | docs     | Store this design, its index row, and one pointer in each of the fan-out and import designs.                                                                                                 | -     |
| IMP2a | backend  | The worker side: the item keys and the manifest of section 2.2, `applyDeviceChanges`, the runner branch of section 4, `sending` of section 4.4, read-back, and reconcile.                    | Store |
| IMP2b | backend  | The create side: the SQL of sections 2.1 and 8, the planner and the confirmation of section 3, the link of section 10, the kind lists, the operation rule of section 9, and the edge prefix. | IMP2a |
| IMP2c | backend  | The reads: `planJobs` of at most one job, `scope.deviceCount` from `device_count`, and the sample key of section 9.                                                                          | IMP2b |
| F1    | frontend | The revised F1 card: the quota text, the Queued text, the removed texts, and the import job texts of section 15.                                                                             | IMP2c |
| Q1    | qa       | The mock stack run, with one import job that holds field items and Disable, Re-enable, and Deprovision items.                                                                                | F1    |
| Docs  | docs     | The IMP-2 updates of the import record and designs, the fan-out design and direction record, `docs/current-work.md`, `docs/workflow-gaps.md`, and `docs/ui/patterns.md`.                     | IMP2c |

IMP2a goes first, so no job of the new kind exists before a runner accepts it.
IMP2b starts on the approved IMP2a head when the IMP2a ship waits. IMP2c edits files of IMP2b and follows it.

## 14. Engineering choices

Each row is a gap with a default. No owner screen shows these choices, and the answer "all A" covers only section 15.
The owner can change any default before its card starts.

| No. | Choice                                                                                                       | Default and reason                                                                                                                                                                                                                                              |
| --- | ------------------------------------------------------------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| E1  | The kind `device-import-apply`, the detail action `import-changes`, and the sequence `cc.job_number_chg`.    | Each new job vocabulary today gets its own kind and sequence (`deployment/postgres/migrations/017-device-write-jobs.sql:4-8`, `deployment/postgres/migrations/027-user-attribute-values.sql:16-22`). The names follow the approved job name of G1 (section 15). |
| E2  | One request per round for every step, or concurrent requests per step.                                       | One request. Section 4.2 gives the code reasons. Concurrent requests need a second `sending` rule and a second stall clock.                                                                                                                                     |
| E3  | The manifest `previews` list and its combined digest.                                                        | The manifest keeps the evidence role of each sealed preview (fo §2.5). No owner rule names the form.                                                                                                                                                            |
| E4  | Item order by device, field item first.                                                                      | Section 2.3: the owner asked for parallel steps, and the dispatcher starts the lowest batch first.                                                                                                                                                              |
| E5  | A refused action stops the whole job.                                                                        | A claim revalidates the job, not an item (fo §6.1). A partial stop needs a per-item rule that no record defines.                                                                                                                                                |
| E6  | `sending` holds operation numbers for every kind.                                                            | The closing write already reads that form. One device can hold two items, so an entity ID names no item.                                                                                                                                                        |
| E7  | Keep one preview per action and reason inside Execute.                                                       | Section 3: one preview holds each device once, and the grid's preview functions stay unchanged.                                                                                                                                                                 |
| E8  | `device_count` on the detail row.                                                                            | The heading counts devices today (`api/src/app/jobs/jobs.ts:518`). The item count no longer equals the device count.                                                                                                                                            |
| E9  | Keep the lists `receipts` and `planJobs`, with at most one entry, or rename them to `receipt` and `planJob`. | Keep the lists. The client and its browser fixtures read lists (`frontend/src/app/devices/device-export-import.store.ts:261`, `frontend/src/app/devices/device-export-import.store.ts:2580`). A rename moves a client change into a backend card.               |

## 15. Approved screen text

The main chat asked the owner the questions G1 to G17 below. Each question had a drafted string, and option A was the recommendation.
On 2026-12-03 he answered "all A" (section "Owner direction"). Option A of each question is the decision.
The column "Options not chosen" keeps each other option for the record. No card builds an option that the answer did not choose.

- Each decision changes text inside an element that a stored mockup draws, or the number of rows in a list.
- No decision adds a control, a panel, a column, a page, or instruction text. No decision needs a mockup card.
- The engineering choices E1 to E9 of section 14 have no owner screen. The answer does not cover them.

### 15.1 The stored mockups

| Screen                     | Stored mockup under `docs/ui/designs/`                                                                                                                                                                                                               |
| -------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Execute confirmation       | `2026-10-28-device-export-import-16-execute-confirm.png`, `docs/ui/designs/2026-10-28-device-export-import-notes.md:405`                                                                                                                             |
| Execution results          | `2026-10-28-device-export-import-17-executed.png`, `-17b-execution-finished.png`, `-dark-17b-execution-finished.png`, `docs/ui/designs/2026-10-28-device-export-import-notes.md:179`, `docs/ui/designs/2026-10-28-device-export-import-notes.md:542` |
| Import help pane           | `2026-10-28-device-export-import-11-import-help.png` (the pane), `docs/ui/designs/2026-10-28-device-export-import-notes.md:382` (the Execute topic), `docs/ui/designs/2026-10-28-device-export-import-notes.md:1086-1087`                            |
| Import job cancel question | `2026-10-28-device-export-import-25-update-cancel-confirm.png`, `docs/ui/designs/2026-10-28-device-export-import-notes.md:415`, `docs/ui/designs/2026-10-28-device-export-import-notes.md:1170`                                                      |
| Jobs grid                  | `2026-10-28-device-export-import-26-jobs-grid.png`, `2026-10-26-job-cancel-07-jobs-grid-cancelled.png`                                                                                                                                               |
| Job page                   | `2026-10-21-update-device-fields-09-job-detail.png`, `2026-10-23-wipe-powerwash-deprovision-10-deprovision-job.png`, `2026-10-26-job-cancel-02-cancel-confirm-running.png`                                                                           |
| Activity panel             | `2026-10-16-jobs-activity-area.html` and its PNG                                                                                                                                                                                                     |

`docs/ui/designs/2026-10-28-device-export-import-notes.md` holds the notes of the CSV slice mockup.

### 15.2 The decisions

| #   | Question                                     | Decision: option A                                                                                                                                                                                                                                                                | Reason for option A                                                                                                                                                                                             | Options not chosen                                                                                                                                             |
| --- | -------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| G1  | The job name                                 | `Import changes`                                                                                                                                                                                                                                                                  | Option A of IMP-2, which the owner chose, named the job "Import changes". The name fills the existing name slot.                                                                                                | B, `Apply import`: not chosen.                                                                                                                                 |
| G2  | The display ID prefix                        | `CHG`, for example `CHG-001`                                                                                                                                                                                                                                                      | `UPD` stays the name of the Update device fields job.                                                                                                                                                           | B, `IMX`: not chosen.                                                                                                                                          |
| G3  | Execute confirmation line, state 16          | Field and status changes: `Execute creates one job. It runs the field changes and the status changes side by side.` Field changes only: `Execute creates one job. It runs the field changes.` Status changes only: `Execute creates one job. It runs the status changes.`         | These replace the five strings of `executeJobsLine` (`frontend/src/app/devices/device-import-messages.ts:702-721`). The line stays in its slot.                                                                 | None.                                                                                                                                                          |
| G4  | The job list of state 16                     | One numbered step `1` holds the one job. Its lines stay: `Update device annotations` with the field change count, `Disable devices`, `Re-enable devices`, and one Deprovision line per reason, each with its device count. The list label reads `Job that Execute creates`.       | Today step 1 holds the update job and step 2 the status jobs (`frontend/src/app/devices/device-export-import-dialog.html:804-840`). The step count drops from two to one.                                       | B, a new layout of the lines, which needs a mockup: not chosen.                                                                                                |
| G5  | Import help pane, Execute                    | `Execute creates one job for the valid rows. It runs the field changes and the status changes side by side.`                                                                                                                                                                      | It replaces the second string of `REVIEW_HELP_EXECUTE` (`frontend/src/app/devices/device-import-messages.ts:1037`). The help pane sits behind the help button.                                                  | None.                                                                                                                                                          |
| G6  | Execution results, states 17 and 17b         | The job band lists the one import job: its display ID link, `Import changes`, its status chip, and its built progress line. The `Starts after <display ID> ends` note leaves (F1-4 A).                                                                                            | The band renders each job of the plan (`frontend/src/app/devices/device-import-results.ts:171`). One job gives one row, where today up to four show.                                                            | B, another band layout, which needs a mockup: not chosen.                                                                                                      |
| G7  | The job page of an import job                | Heading `CHG-001 · 12 devices` counts distinct devices. The identity line reads `Import IMP-004`. The Operation column shows the field label for a field row (`Notes`) and the action for a status row (`Disable`, `Re-enable`, `Deprovision`). No Deprovision reason line shows. | The Operation cell already names a field or an action per row (`frontend/src/app/jobs/job-detail-fields.ts:204-220`).                                                                                           | B, the reason in each Deprovision row, for example `Deprovision · Retiring from fleet`: not chosen. C, a separate Type column: not chosen. Both need a mockup. |
| G8  | The counts of an import job                  | The counts card and the progress line count changes: a device with field changes and a Disable counts two. The heading counts that device once.                                                                                                                                   | The built update job counts one operation per device (`docs/ui/designs/2026-10-28-device-export-import-notes.md:583`). An import device can hold two operations.                                                | None.                                                                                                                                                          |
| G9  | Latest activity line                         | A field row: `Google rejected the update for <serial> (<reason>).` A status row: `Google rejected the status change for <serial> (<reason>).` The other sentences of `failureSentence` take the same subject per row.                                                             | Today the job action picks one subject for every sample (`frontend/src/app/jobs/job-detail-fields.ts:1038-1043`). Each sample of an import job carries its own subject.                                         | None.                                                                                                                                                          |
| G10 | The quota sentence on an import job          | A field row: `The update for <serial> passed the quota wait limit. Try again later.` A status row: `The status change for <serial> passed the quota wait limit. Try again later.`                                                                                                 | The F1-1 A wording, with the subject of each row.                                                                                                                                                               | None.                                                                                                                                                          |
| G11 | The failed row text on the job page          | A field row shows the update sentence of G9. A status row shows the Google reason, as a status job row does today.                                                                                                                                                                | Today the job action decides the row kind (`frontend/src/app/jobs/job-detail-fields.ts:782-794`).                                                                                                               | None.                                                                                                                                                          |
| G12 | The cancel question of an import job         | Running: `<pending> of <total> operations are pending. Those that have not reached Google end Cancelled and never run.` and `Requests already sent to Google finish and keep their results. The <n> confirmed changes stay. Nothing rolls back.`                                  | Only the noun `changes` (`change` for one) is new. Today the noun is `updates` or `status changes` (`frontend/src/app/jobs/job-detail-fields.ts:490-504`). The sentence on waiting status jobs leaves (F1-4 A). | None.                                                                                                                                                          |
| G13 | The Jobs grid action filter                  | The action list adds `Import changes` after `Validate device import`.                                                                                                                                                                                                             | The filter lists each job action (`frontend/src/app/jobs/job-fields.ts:77-92`). The new value joins the existing list.                                                                                          | None.                                                                                                                                                          |
| G14 | The Execute receipt                          | Execute answers one receipt. The dialog shows it as the one job row of G6. No receipt panel shows.                                                                                                                                                                                | The import flow ends in its dialog, as the approved mockup draws it (`docs/ui/designs/2026-10-28-device-export-import-notes.md:377-380`).                                                                       | None.                                                                                                                                                          |
| G15 | The Waiting row of the activity panel        | `Queued — Will start automatically as soon as resources free up.` for an import job before its first batch claim.                                                                                                                                                                 | The owner wording of F1-2 B, the same as every pipeline job.                                                                                                                                                    | None.                                                                                                                                                          |
| G16 | A revoked grant during an import job         | The whole job stops with `permission-changed`, field changes included, when the confirmer loses one action that the job holds.                                                                                                                                                    | The claim revalidates the job (section 8, E5).                                                                                                                                                                  | B, stop only the items of that action, which needs a per-item rule: not chosen.                                                                                |
| G17 | One device with a field change and a Disable | Both changes run in the same job and often in the same request, in no fixed order. Each change shows its own outcome in the results.                                                                                                                                              | Today the update job and the status job of one import already run side by side (decision 2 of 2026-12-02, `docs/research/job-fan-out-fan-in-direction.md:269`).                                                 | B, reject such a row at validation, as IMP-1 does for Deprovision: not chosen.                                                                                 |

## 16. Risks

| Risk                                                                               | Control                                                                                                                                                                                    |
| ---------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| A PATCH and a status change of one device leave in one request, in no fixed order. | Today's update and status jobs of one import already run side by side (decision 2 of 2026-12-02, `docs/research/job-fan-out-fan-in-direction.md:269`). Each item reads back its own value. |
| A revoked Deprovision grant stops the field items too.                             | Gap E5. The job page shows the stop reason, as for every write job.                                                                                                                        |
| The `sending` change touches the update, command, and status runners.              | IMP2a keeps their tests, with the list values changed to operation numbers, and adds a closing write test.                                                                                 |
| A real Google answer to a mixed batch request is not yet observed.                 | The mock check of Q1 runs it. The first live write check on the owner's domain covers the real path.                                                                                       |
