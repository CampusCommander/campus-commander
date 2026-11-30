# Technical design addendum: job fan-out and fan-in

Status: proposed, 2026-11-29. The owner answered the seven questions of section 14 the same day.
The addendum authorizes no implementation before his approval.
Direction: [job fan-out and fan-in](../../research/job-fan-out-fan-in-direction.md), rules J1 to J18.
Repository base: `origin/main` at `a3038d3`.

This addendum replaces these parts of earlier designs:

| Earlier design                                                                                         | Replaced parts                                                                      |
| ------------------------------------------------------------------------------------------------------ | ----------------------------------------------------------------------------------- |
| [Device-write jobs](2026-10-16-device-write-jobs-design.md)                                            | Sections 1.4 (batches and operations), 5.1 to 5.5, 5.9, 5.10, and 6.                |
| [Universal job cancel](2026-10-26-job-cancel-design.md)                                                | Sections 3 and 4, for the batch level. The cancel rules and the contracts stay.     |
| [Google batch service](2026-10-07-google-batch-service-decisions.md)                                   | The quota retry count of B5. The batch size cap of 250 and the in-flight rule stay. |
| `deployment/kestra/device-update.yaml`, `entity-sync.yaml`, `device-export.yaml`, `device-import.yaml` | The per-job flows, the `concurrencyLimit: 1`, and the flow-level queues.            |

## Conventions

- `wj §N` names a section of the device-write jobs design. `cancel §N` names a section of the job cancel design.
- `017`, `024`, `027`, and `029` name files in `deployment/postgres/migrations/`.
- `batch:N` cites `libs/google-connection/src/lib/batch.ts`. `devices:N` cites `libs/google-connection/src/lib/devices.ts`.
- J1 to J16 name the rules of the direction record.
- Each choice names its source: a rule, an earlier owner-approved record, or "engineering choice".
- Section 13 lists every engineering choice. Section 14 records the owner decisions on the addendum.

## Decision summary

1. Every job kind uses one pipeline: plan, batch input files, dispatcher, batch runner, result files, and fan-in.
2. PostgreSQL holds the job header, the job summary, and one row per job batch. It holds no per-item record. The job detail table of section 10 is a read cache (J16, J17).
3. The job service dispatcher owns one pool of x batch slots for the install. Free slots rotate across jobs (J10, J11).
4. One Kestra execution runs one job batch. The generic flow `job_batch` passes only identities and file references (J8).
5. The batch runner publishes a new result file version before each Google round and at the end of the batch.
6. Each version publish applies its new outcomes to the EntityCache in the same transaction.
7. A quota time limit replaces the quota retry count of GoogleBatchRequest (J13, J14).
8. The last batch settlement derives the job status in its transaction. No Kestra finish task exists.
9. The job detail view loads the batch files into a temporary PostgreSQL table, and reads that table (J16, J17).
10. The admission order, the admission hold, and the single write slot leave the code (J1, J12).
11. The installer sets the batch concurrency. A settings page needs a design before an admin changes it (J4).
12. The first slice moves the three device write kinds: update, command, and status change.

## 1. The pipeline

```mermaid
sequenceDiagram
  participant P as Person
  participant A as API
  participant S as Artifact store
  participant D as Dispatcher (job service)
  participant K as Kestra job_batch
  participant W as Batch runner (worker)
  participant G as Google
  participant DB as PostgreSQL
  P->>A: Confirm
  A->>S: Stage the job manifest and the batch input files
  A->>DB: Job header, job batches, publish the files, delete the preview targets
  A->>D: Job changed
  D->>DB: Reserve free slots, rotate across jobs
  D->>K: Start one execution per reserved batch
  K->>W: POST /dispatch/job-batch with references
  W->>DB: Claim the batch
  W->>S: Read the input file and the current result version
  loop Each Google round
    W->>S: Stage the next result version
    W->>DB: Publish the version, apply outcomes to the EntityCache
    W->>G: One Google batch request
  end
  W->>S: Stage the final result version
  W->>DB: Publish, settle the batch, fan-in
  D->>DB: The freed slot starts the next batch
```

## 2. Data model

### 2.1 Removed objects

| Object                                                                                                                                        | Reason                               |
| --------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------ |
| The unique running index: `017:78-80`, `024:22-24`, `027:25-28`                                                                               | J1                                   |
| `cc.admit_device_update_job` and the admission order index: `029:1420-1490`                                                                   | J1                                   |
| The `queued` and `held` job statuses                                                                                                          | J1, J12                              |
| The hold key, `JOB_HOLD_SECONDS`, and the hold registry: `api/src/app/jobs/job-service.ts:11-23`                                              | J12                                  |
| The `backoff_*` and `hold_*` columns of `cc.device_update_jobs`                                                                               | J12                                  |
| `dispatch_token`, `dispatch_count`, `start_deadline_at`, `kestra_execution_id`, `first_claimed_at`, `heartbeat_at` of `cc.device_update_jobs` | Section 2.2 moves them to the batch. |
| `result_artifact_id` of `cc.device_update_jobs`                                                                                               | Section 10 reads the batch files.    |
| `cc.device_update_batches`, `cc.device_update_operations`, `cc.device_update_operation_fields`                                                | J7, J16                              |
| `cc.job_targets` rows of write jobs                                                                                                           | J16                                  |

AGENTS.md defers data migration. Card B9 removes these objects by editing the migrations in place, and development databases rebuild.
Cards B1 to B8 add the new objects beside them, so `main` keeps working until the switch (section 16).

### 2.2 `cc.job_batches`

One row per job batch. Primary key `(job_id, batch)`. `job_id` references `cc.jobs(job_id) ON DELETE CASCADE`.

| Column                                                                | Rule                                                                                       |
| --------------------------------------------------------------------- | ------------------------------------------------------------------------------------------ |
| `batch`                                                               | `integer`, from 0. Item `n` of the job belongs to batch `(n - 1) / batch_size`.            |
| `first_item`, `item_count`                                            | The operation number of the first item, and the item count.                                |
| `input_artifact_id`                                                   | The batch input file. Not null. It never changes.                                          |
| `status`                                                              | `pending`, `starting`, `running`, `settled`, `cancelled`, or `skipped`. Section 4.3.       |
| `attempt_id`, `attempt_count`, `execution_id`                         | The current attempt, the number of attempts started, and its Kestra execution.             |
| `start_deadline_at`, `lease_expires_at`, `claimed_at`, `heartbeat_at` | The start deadline and the lease of section 6.2.                                           |
| `result_artifact_id`, `result_version`                                | The current result version. Null and 0 before the first publish.                           |
| `succeeded`, `failed`, `unknown`, `skipped`, `cancelled`              | `integer` counts from the current result version. Pending is `item_count` minus their sum. |
| `stop_reason`                                                         | Null, or the job failure that stopped the batch.                                           |
| `verify_attempt`, `verify_lease_expires_at`                           | The read-back lease of a reconcile (section 10.4).                                         |
| `settled_at`, `changed_at`                                            | The settlement time and the time of the last publish.                                      |

A partial index on `(status) WHERE status IN ('pending','starting','running')` serves the dispatcher.

### 2.3 `cc.jobs` changes

- The counters `succeeded`, `failed`, `unknown`, `skipped`, and `cancelled` stay. They are the job summary of J15.
  Each publish sets them to the sums of the batch counters, in the same transaction.
- The owner example names "hasError". The API derives it as `failed + unknown > 0`. No column holds it.
- New columns: `batch_size`, `batch_count`, and `last_dispatched_at`. Section 4.2 reads the last one.
- `started_at` is the first batch claim. `finished_at` is the fan-in of section 8.
- `target_org_unit_paths` stays. Confirmation sets it, and the job visibility predicate reads it (wj §1.2).

### 2.4 Settings

`cc.job_settings_revisions` follows the pattern of `cc.customer_settings_revisions` (`009-customer-settings.sql:12-22`).
Each save adds one revision with the actor and the time. The newest revision is the effective value.

| Setting                 | Default                    | Bounds      | Source                                             |
| ----------------------- | -------------------------- | ----------- | -------------------------------------------------- |
| `batchConcurrency`      | The installer value (12.1) | 1 to 64     | J4                                                 |
| `jobBatchSize`          | `device-write`: 500        | 1 to 1,000  | J3. The owner example uses 500.                    |
| `googleBatchLimit`      | `device`: 250              | 1 to 250    | J5. B5 caps the batch service at 250 (`batch:87`). |
| `quotaTimeLimitSeconds` | 900                        | 60 to 3,600 | J13. The owner proposed 15 minutes.                |
| `quotaMaxWaitSeconds`   | 60                         | 1 to 300    | J13. The current maximum delay (`batch:92`).       |

- Without a saved revision, the job service reads the installer value from its environment.
- A changed `batchConcurrency` applies at the next dispatcher pass. Running batches continue.
- A changed `jobBatchSize` applies to jobs confirmed after the change. Each job stores its `batch_size`.
- The other settings apply to batch attempts claimed after the change. The claim returns them.

### 2.5 Files

All files use `cc.artifacts` (`001-foundation.sql:1-17`) and the storage service (`api/src/app/storage/storage.service.ts`).
The common interface has no append and no rename (`docs/portfolio/03-architecture.md:331`). Every version is a new artifact.

| File                 | Content                                                                                                                                                                                | Writer          |
| -------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------- |
| Job manifest         | The action, the field, the mode, the value, the requester, the confirmer, the digest, the batch size, and the input artifact IDs in batch order.                                       | API, at confirm |
| Batch input file     | `schemaVersion`, `jobId`, `batch`, and `items`. Each item holds the operation number, the entity ID, the serial number, the OrgUnit path, the baseline value, and the requested value. | API, at confirm |
| Batch result version | `schemaVersion`, `jobId`, `batch`, `attemptId`, `version`, `sending`, and `items`. Section 6.3.                                                                                        | Batch runner    |

- Each file is one JSON document. A batch of 1,000 items stays below about 1 MB.
- The job manifest keeps the evidence role of wj §5.9.
- A round version is transport. It gets `retention_until` 24 hours after its replacement, and the purge removes it.
- A final version and a reconcile version are audit details (J18). They keep a null `retention_until`.
- The job manifest and the input files also keep a null `retention_until`. The data-safety work defines retention later.

### 2.6 The audit index

J18: entity records live in PostgreSQL. Job and audit details live in files. An audit table indexes the file locations.
No audit table exists today. `cc.security_events` (`002-application-auth.sql:15`) covers authentication only.

`cc.job_audit_files` is append-only. One row per audit file. Primary key `(job_id, artifact_id)`.

| Column                    | Rule                                                                   |
| ------------------------- | ---------------------------------------------------------------------- |
| `job_id`                  | References `cc.jobs(job_id)`.                                          |
| `role`                    | `manifest`, `batch-input`, `batch-result`, or `reconcile-result`.      |
| `batch`, `result_version` | The batch and the version. Null for the manifest.                      |
| `artifact_id`             | References `cc.artifacts(id)`. The artifact row resolves the location. |
| `recorded_at`             | `clock_timestamp()` of the transaction that published the file.        |

- The confirm transaction adds the manifest and input rows. The final publish adds the `batch-result` row.
- A reconcile publish adds a `reconcile-result` row. The earlier row stays.
- Round versions get no row. A row never holds item data. A job of 200 batches therefore adds about 400 rows.
- The application role inserts rows and never updates or deletes them (`docs/portfolio/03-architecture.md:471`).

## 3. The planner

The confirm route of wj §2.4 keeps its checks. Then it plans the job.

1. It reads the eligible preview targets in ordinal order and splits them into batches of `jobBatchSize`.
2. It stages one input file per batch, then the job manifest. A storage failure fails the confirmation (`docs/portfolio/03-architecture.md:259`).
3. One transaction inserts the job header with status `running` and one `pending` row per batch.
   It publishes every staged file and deletes the preview target rows. The preview header keeps its counts.
4. After the commit, the API sends `job-changed` to the job service. The dispatcher runs at once (section 4).

- A rolled-back transaction leaves staged files. `discardStaged` removes them, as the import path does.
- The preview target rows exist only before confirmation (owner decision 2, section 14).
- Card B3 measures the planning time for 100,000 targets, the cap of wj §1.2. The budget is 5 seconds at p95.

## 4. The dispatcher

### 4.1 Where it runs

The job service runs the dispatcher. It already runs a five-second tick (`api/src/app/jobs/job-service.ts:13`).
The dispatcher runs on each tick, on each `job-changed` event, and after each settings save.

### 4.2 One pass

`cc.reserve_job_batches(p_customer)` runs in one transaction under a transaction advisory lock:

1. It computes `free` as `batchConcurrency` minus the batches in `starting` or `running`.
2. It repeats `free` times. Each step picks the next job from the running jobs with a `pending` batch and no cancel request.
   The order is: fewest active batches, then oldest `last_dispatched_at` (null first), then `created_at`, then `display_id`.
3. It reserves the lowest `pending` batch of that job. The batch becomes `starting` with a new `attempt_id`.
   `attempt_count` increases by 1, and `start_deadline_at` is 120 seconds ahead. The job gets `last_dispatched_at`.
4. It returns the reserved batches.

After the commit, the job service starts one Kestra execution per reserved batch and records `execution_id`.

- J10: a new job has no active batch and a null `last_dispatched_at`. It therefore takes the next free slot.
- J11: each settlement sends `job-changed`. The freed slot starts the next batch at once, and the tick covers a lost event.
- J1: no rule compares two jobs by kind, size, or target. Two jobs with the same item both run (J2).

### 4.3 Batch states

| From       | To          | Trigger                                                                                 | Source        |
| ---------- | ----------- | --------------------------------------------------------------------------------------- | ------------- |
| `pending`  | `starting`  | Dispatcher reservation                                                                  | J10, J11      |
| `starting` | `running`   | Worker claim (section 6.1)                                                              | wj §5.3       |
| `starting` | `pending`   | Start deadline passed, fewer than 3 attempts                                            | wj §5.3       |
| `starting` | `skipped`   | Start deadline passed at 3 attempts. Failure `orchestration-unavailable`.               | wj §5.3       |
| `running`  | `settled`   | Final publish (section 6.3)                                                             | Direction     |
| `running`  | `pending`   | Lease plus 30 seconds of grace passed, fewer than 3 attempts. Or a graceful stop (6.4). | wj §5.3, §5.4 |
| `running`  | `settled`   | Lease plus grace passed at 3 attempts. The job service writes the final version (6.5).  | wj §5.10      |
| `pending`  | `cancelled` | Cancel request (section 11)                                                             | cancel §2     |
| `pending`  | `skipped`   | The job stopped after a failed revalidation (section 6.1)                               | wj §5.6       |

A `pending` batch that returns from `running` keeps its result version. The next attempt resumes from it.

## 5. The Kestra flow

Card B4 adds the flow file `deployment/kestra/job-batch.yaml`. The flow has one task. It posts to the worker `/dispatch/job-batch`.

| Input             | Meaning                                                          |
| ----------------- | ---------------------------------------------------------------- |
| `customerId`      | The customer.                                                    |
| `jobId`, `kind`   | The job and its kind.                                            |
| `batch`           | The batch number.                                                |
| `attemptId`       | The attempt that the dispatcher reserved.                        |
| `inputArtifactId` | The batch input file. The worker compares it with the batch row. |
| `correlationId`   | The job correlation ID.                                          |

- The request keeps the timeout, the retry, and the dispatch secret of `deployment/kestra/device-update.yaml:25-52`.
- The flow sets no flow-level concurrency and no `ForEach`. The dispatcher counts the slots.
- The flow has no finish task and no `errors` task. A failed execution leaves the batch to the deadline or the lease.
- The reconcile flow `device-update-reconcile.yaml` stays. Section 10.3 changes its inputs.
- Card P1 verifies that the Kestra `Request` task holds a Kestra worker thread while it waits.
  The installer then sets the Kestra worker threads to at least `batchConcurrency` plus 4.

## 6. The batch runner

### 6.1 Claim

`cc.claim_job_batch(p_customer, p_job, p_batch, p_attempt, p_execution)` locks the job row and the batch row.
It answers one result, as wj §5.4 defines for the batch level:

| Result       | Condition                                                 | Worker action             |
| ------------ | --------------------------------------------------------- | ------------------------- |
| `superseded` | The attempt is not current, or the job is terminal.       | Answer 200. Send nothing. |
| `stopped`    | Revalidation failed (wj §5.6) or a cancel request exists. | Answer 200. Send nothing. |
| `busy`       | Another attempt holds a live lease.                       | Poll, as wj §5.4 defines. |
| `claimed`    | The attempt owns the batch.                               | Run the batch.            |
| `done`       | The batch is settled.                                     | Answer 200. Send nothing. |

A `claimed` answer returns the input artifact ID and the current result version.
It also returns the credential envelope and the settings of section 2.4.
A `stopped` answer settles the batch: unsent items become `skipped` or `cancelled`. No file write is needed (section 10.2).
A failed revalidation also sets the job failure. Every `pending` batch of the job becomes `skipped` with that reason.

### 6.2 Lease

The lease rules of wj §5.4 stay at the batch level. The lease lasts 180 seconds, with a renewal every 30 seconds.
The local watchdog stays at 150 seconds.
A renewal also returns the cancel request. A running batch therefore stops within 30 seconds of a cancel (cancel §3).

### 6.3 Result versions

The runner reads the input file and the current result version. Then it builds the item states.

- An item with a terminal outcome in the version stays as it is.
- An item in the `sending` list of the version was in flight when an earlier attempt ended. It is `unknown` with reason `interrupted`.
  The runner reads it back first, with the read-back of wj §5.7.
- Every other item goes to GoogleBatchRequest.

The runner calls GoogleBatchRequest with `batchSize` set to `googleBatchLimit`. The call keeps one request in flight (B5).
The `onSend` hook receives the request IDs before each multipart request (`batch:142`, `batch:681`). In that hook, the runner publishes a version:

1. It stages a version with every item outcome so far and the request IDs of the next round in `sending`.
2. `cc.publish_job_batch_version` checks the attempt, the live lease, and `result_version` plus 1.
   It updates the batch counters and the job counters and applies the new outcomes to the EntityCache (section 9).
   It records the change through `cc.record_job_change` and adds the publication row of wj §3.6.
3. A rejected publish aborts the call through its signal. The round then sends nothing (`docs/portfolio/03-architecture.md:225-226`).
4. A publish that finds a cancel request also aborts the call. The unsent items become `cancelled`.

At the end, the runner reads back the new `unknown` items (wj §5.7).
Then it publishes the final version with an empty `sending` list.
That publish sets the batch to `settled` and runs the fan-in of section 8.

- J7: the files carry every item. PostgreSQL receives only counters and file references.
- A worker loss leaves at most one round in `sending`. The other unresolved items return to the queue of the next attempt.
- One round sends at most 250 items. The write cost is one file and one transaction per round.

### 6.4 Graceful stop

The runner stops a batch at 55 minutes of wall time, below the one-hour request timeout of the flow.
It publishes the version, releases the lease, and sets the batch to `pending`. The stop uses no attempt of the limit of 3.
The next dispatcher pass starts the batch again. The new attempt resumes from that version. This is an engineering choice.

### 6.5 Lost runner at the attempt limit

After 3 attempts, the job service settles the batch. It writes the final version from the current one.
Items in `sending` become `unknown` with reason `interrupted`. The other unresolved items become `skipped` with reason `interrupted`.
The job service then starts the reconcile flow for each batch with `unknown` items, as wj §5.10 does.

### 6.6 Command polls

A command job waits for its devices in the status `awaiting-devices`. The poll flow `device-command-poll.yaml` stays.
Each poll publishes a new result version through `cc.publish_job_batch_version`. The command slice design defines the poll fields.

## 7. GoogleBatchRequest

| Change                                                                                                                   | Source         |
| ------------------------------------------------------------------------------------------------------------------------ | -------------- |
| New option `quotaTimeLimitMs`. It replaces `maxQuotaRetries` (`batch:93`, `batch:894-897`).                              | J13            |
| The quota stall clock starts at a quota answer when no clock runs. A resolved request stops the clock.                   | J13, "stalled" |
| When the next quota retry falls after the clock start plus the limit, every unresolved request of the call fails.        | J14            |
| Such a failure has kind `quota` and reason `quota-time-limit`.                                                           | J14            |
| A hinted wait is `min(Retry-After, quotaMaxWaitSeconds)` plus a jitter from 0 to 10 percent of that wait.                | J13            |
| An unhinted wait keeps the full-jitter backoff with the ceiling `quotaMaxWaitSeconds` (`batch:454-465`).                 | J13            |
| The transient retry count and the unsafe POST rule stay (`batch:898-902`).                                               | B5             |
| The command reader drops `maxQuotaRetries: 0` (`devices:891`). A quota answer means that Google did not accept the call. | J6             |

- A resolved request is a success or a final failure. A quota answer resolves nothing.
- The clock covers the whole call, so one batch attempt has one clock.
- The jitter spreads parallel batches that receive the same `Retry-After`. The 10 percent is an engineering choice.
- The job detail view shows the reason `quota-time-limit` as a failure. The owner example text is "unable to update, try again later".
  The exact text needs owner wording approval.

## 8. Fan-in

The final publish of the last open batch runs the fan-in in its transaction. So do the `skipped` and `cancelled` transitions.
When no batch of the job is `pending`, `starting`, or `running`:

1. The job counters are the sums of the batch counters.
2. The terminal rule of wj §5.10 and cancel §1 derives the status. `cancelled` wins over `needs-review`.
3. `finished_at` is set. `cc.record_job_change` records a status change.

- A read-back settlement on a terminal job derives the status again by the same rule (wj §5.10).
- No Kestra task finishes a job. A failed execution cannot leave the job open, because the batch rules settle every batch.

## 9. The EntityCache

- Each version publish applies its new outcomes to the EntityCache in the same transaction.
  The device row, the overlay, and the soft delete keep the rules of wj §5.8 and §5.11.
- The live grid path stays: the publication row, the Redis relay, and the server-sent events (wj §3).
  That path carries entity IDs, not job item data.
- The EntityCache holds entity state in PostgreSQL. The job and audit details live in the files (owner decision 3, J18).
- J2: a read-back compares the device with the requested value of its own job. A later job's value gives `failed` with `value-differs` (wj §5.7).

## 10. Job reads

### 10.1 The job detail table

Owner direction, 2026-11-29, verbatim: "When job details are loaded we can put them in a temporary postgress table."
The direction record names it J17. The batch files stay the record. The table is a read cache that the files rebuild.

`cc.job_detail_items` is an `UNLOGGED` table. Primary key `(job_id, operation_number)`.

| Column                                                | Source                                                   |
| ----------------------------------------------------- | -------------------------------------------------------- |
| `job_id`, `operation_number`, `batch`                 | The batch input file.                                    |
| `entity_id`, `serial_number`, `org_unit_path`         | The batch input file.                                    |
| `baseline_value`, `requested_value`                   | The batch input file.                                    |
| `outcome`, `reason`, `google_status`, `google_reason` | The current result version, or the batch status (below). |
| `observed_value`, `observed_at`, `updated_at`         | The current result version.                              |

- An index on `(job_id, outcome, updated_at DESC, operation_number)` serves the attention filter and the samples.
- `cc.job_detail_loads(job_id, batch)` holds the loaded `result_version` and batch `status`, and `loaded_at`.
- `cc.job_detail_reads(job_id)` holds `last_read_at`.
- A PostgreSQL `TEMPORARY` table lives in one session. The API pool gives each request any session, so a session table fails.
  An `UNLOGGED` table is shared, skips the write-ahead log, and empties after a crash. A crash therefore costs one reload.

### 10.2 Load and refresh

Every job detail read runs the loader first: the detail, the operations page, and the latest activity.

1. The loader takes a transaction advisory lock for the job. Two readers of one job therefore load it once.
2. It compares `result_version` and `status` of each `cc.job_batches` row with `cc.job_detail_loads`.
3. For each changed batch, it reads the current result version, or the input file without a version.
   It deletes the rows of that batch and inserts the new rows. It updates the load row.
4. It sets `last_read_at` and commits.

- An item without an outcome reads `pending`. A `cancelled` or `skipped` batch gives its items that outcome.
- A running job reloads only the batches that published since the last read.
- A reconcile publishes a new version. The next read reloads that batch.
- The job service tick deletes the rows of each job with a `last_read_at` older than 30 minutes.
- Only the loader writes this table. No outcome enters PostgreSQL in another way (O5).

### 10.3 Job reads from the table

- `GET /api/jobs/:displayId` reads the header and the batch counters. Pending is `target_count` minus the counted outcomes.
- `GET /api/jobs/:displayId/operations` keeps its query, its page limit of 1,000, and its cursor (wj §2.5, `api/src/app/jobs/jobs.ts:591`).
  It pages the table in operation-number order. `attention=true` selects `failed` and `unknown`.
- The latest activity samples of wj §2.5 come from the table with the same order and limits.
- The `waiting` section of the activity read (wj §2.5) lists running jobs with a null `started_at` (owner decision 1).
  `started_at` is the first batch claim (section 2.3). The order is `created_at`, then `display_id`.
- Card B6 measures the first load of a 100,000-item job. The budget is 3 seconds at p95.

### 10.4 Reconcile

- `POST /api/jobs/:displayId/operations/:operationNumber/reconcile` keeps its contract (wj §2.6).
- The API finds the batch from the operation number. The batch must be `settled`, and the item must be `unknown` in its version.
- `cc.claim_job_batch_verification` takes the batch read-back lease for 120 seconds. One reconcile runs per batch at a time.
- The reconcile flow gets `jobId`, `batch`, `operationNumber`, and `verifyAttempt`. The worker reads the device with GET.
- The worker publishes a new version with the settled item. Section 8 derives the status again.

## 11. Cancel

The cancel request columns of `cc.jobs` and the route of cancel §2 stay.

- The cancel transaction sets every `pending` batch of the job to `cancelled` and its `cancelled` count to `item_count`.
- The dispatcher reserves no batch of a job with a cancel request.
- A `starting` batch claims `stopped`. Its items become `cancelled`.
- A `running` batch reads the request at each publish and each renewal (section 6.2). Its unsent items become `cancelled`.
- A job that sent nothing ends at once, because every batch ends without a claim (cancel §2).

## 12. Installer and settings page

### 12.1 The installer value

The installer computes `batchConcurrency` from the worker resources (`deployment/profiles/all-docker/render.mjs:50-58`):

`max(2, min(floor((memoryLimitMiB - 256) / 32), floor(cpuLimitMillis * 8 / 1000), 32))`

- The all-Docker default is 500 millicores and 512 MiB. The formula gives 4.
  The ID-list refresh runs 4 batches at once today (`deployment/kestra/entity-sync.yaml:20`).
- Card P1 measures the memory and the CPU of one batch runner. The card corrects the formula from that measurement.
- The installer writes the value to the job service environment. It also sets the Kestra worker threads (section 5).

### 12.2 The settings page

J4 requires that an admin changes the value in settings.
The design map lists no job settings frame (`docs/portfolio/prototype-map.md:29-30`).
UI-11 places platform settings in the settings area, with one page for each concern (`docs/ui/rules.md:154-166`).

Owner decision 5: a "Job settings" page in the settings area. A mockup comes before the build (AGENTS.md).
Card M1 designs the page with the settings of section 2.4. Until the page exists, the installer value applies.

## 13. Engineering choices

| Choice                                                                | Reason                                                                |
| --------------------------------------------------------------------- | --------------------------------------------------------------------- |
| The job service runs the dispatcher.                                  | It owns the tick, the Kestra starts, and the recovery today.          |
| One Kestra execution per job batch.                                   | One per-job flow cannot share a pool across jobs (J10).               |
| A result version before each Google round.                            | A worker loss then leaves at most one round in doubt.                 |
| The 120-second start deadline, the 3 attempts, and the lease timings. | wj §5.3 and §5.4 set them. This addendum keeps them.                  |
| The 55-minute graceful stop.                                          | The flow request timeout is one hour.                                 |
| The 10 percent jitter on hinted waits.                                | Parallel batches with one `Retry-After` resume at different times.    |
| The `jobBatchSize` bound of 1,000.                                    | One page of the job detail is 1,000 items. One file stays below 1 MB. |
| An `UNLOGGED` table for J17.                                          | A session table fails with a connection pool (section 10.1).          |
| The 30-minute expiry of the detail table.                             | It bounds the table to the jobs that people read.                     |
| The 3-second budget for a first load of 100,000 items.                | The job detail stays interactive.                                     |
| The installer formula.                                                | It reproduces today's refresh concurrency. Card P1 measures it.       |
| The 5-second confirm budget for 100,000 targets.                      | The confirm request stays interactive.                                |

## 14. Owner decisions on the addendum

The owner answered on 2026-11-29. He chose the recommendation for each question: "1) A 2) A 3) A" through "7) A".
His answer to question 3 adds rule J18, verbatim:

<!-- prettier-ignore -->
> 3) A. I just dont want per row job details in postgress that will blow up fast. We just have an index in the audit table to the file location. All entity records live in postgress. Its just audit details that stay if files.

His earlier message on the job detail table stands (J17, section 10.1).

| No. | Question                   | Decision                                                                                             | Where  |
| --- | -------------------------- | ---------------------------------------------------------------------------------------------------- | ------ |
| 1   | The Waiting section        | A job shows in Waiting while no batch of it has started.                                             | 10.3   |
| 2   | The preview targets        | They stay in PostgreSQL until confirmation. The confirm transaction deletes them.                    | 3      |
| 3   | The EntityCache boundary   | Entity records live in PostgreSQL. Job and audit details live in files. An audit table indexes them. | 2.6, 9 |
| 4   | The quota time limit clock | The clock measures a stall. Any resolved request stops it.                                           | 7      |
| 5   | The settings page          | A "Job settings" page in the settings area, with a mockup before the build.                          | 12.2   |
| 6   | The first slice            | Update, command, and status jobs move together.                                                      | 16     |
| 7   | The defaults               | Job batch size 500 and Google batch limit 250 for device writes.                                     | 2.4    |

## 15. Later slices

| Kind                    | Today                                                                                          | In the pipeline                                                                         |
| ----------------------- | ---------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------- |
| ID-list refresh (`REF`) | `entity-sync.yaml` queues executions and runs 4 batches. `cc.job_targets` holds the targets.   | Input files of IDs. The result applies the refresh store (`worker/src/entity-sync.ts`). |
| Full sync (`REF`)       | `device-sync.yaml`, `user-sync.yaml`. One list stream.                                         | One batch per job. It takes one slot. No flow queue.                                    |
| Export (`EXP`)          | `device-export.yaml` queues executions. `cc.device_export_targets` holds the targets.          | One batch. The targets move to the input file.                                          |
| Import (`IMP`)          | `device-import.yaml` queues executions. Change, rejection, and warning rows sit in PostgreSQL. | Validation writes files. Execution runs device write batches.                           |
| User value jobs         | One task sends every envelope in sequence (`user-attribute-update.yaml`).                      | Input files of envelopes and user batches.                                              |
| User schema change      | One call.                                                                                      | One batch.                                                                              |

Each later slice adds its own design section before its build.

## 16. Card plan

Cards B1 to B8 add the pipeline beside the current write path. The current path keeps running and its tests stay green.
Card B9 switches the confirm routes to the planner and removes the old objects of section 2.1. This follows the add and switch rule for a shared mechanism that `main` still uses.

| Card | Profile  | Content                                                                                                                                                      | After           |
| ---- | -------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------ | --------------- |
| P1   | platform | Kestra checks: one execution per batch, the worker thread use of `Request`, and 200 executions for one job. The batch runner measurement of 12.1.            | Docs merge      |
| B1   | backend  | Schema of sections 2.2 to 2.6, added beside the old objects. `cc.reserve_job_batches`, `cc.claim_job_batch`, `cc.publish_job_batch_version`, and the fan-in. | Docs merge      |
| B2   | backend  | GoogleBatchRequest: section 7, with fake-clock tests of the stall clock and the jitter.                                                                      | Docs merge      |
| B3   | backend  | Planner and files: sections 2.5 and 3, as a service that tests call. The confirm routes keep the old path. The planning time of section 3.                   | B1              |
| B4   | backend  | Dispatcher in the job service, the `job_batch` flow, and the recovery of section 4.3. It reserves only jobs that the planner created.                        | B3              |
| B5   | backend  | Batch runner for the update, command, and status kinds: section 6. The publish cost per round on the mock stack.                                             | B2, B4          |
| B6   | backend  | The job detail table, the loader, the job reads, and reconcile: section 10. Cancel: section 11. The first-load time of section 10.3.                         | B5              |
| B7   | platform | Installer value and Kestra threads: section 12.1.                                                                                                            | P1, B4          |
| M1   | mockup   | Mockup of the "Job settings" page in the settings area (UI-11). The owner approves it before a build card.                                                   | Docs merge      |
| B8   | backend  | The settings read and save routes of section 2.4, with their edge patterns. The field list follows the approved mockup.                                      | M1 approval, B1 |
| B9   | backend  | The switch: the confirm routes call the planner. Removal of the section 2.1 objects, the `device-update.yaml` flow, and their tests.                         | B6, B7          |
| F1   | frontend | Client: the `quota-time-limit` reason, the Waiting rule, and the removed `queued` and `held` statuses.                                                       | B9              |
| F2   | frontend | The Job settings page from the approved mockup.                                                                                                              | M1 approval, B8 |
| Q1   | qa       | Mock stack run: two overlapping 10,000-item jobs, x = 4, a cancel during the run, a worker kill, and a refused Kestra start.                                 | F1              |

## 17. Risks

| Risk                                                                                         | Control                                                            |
| -------------------------------------------------------------------------------------------- | ------------------------------------------------------------------ |
| Kestra worker threads below `batchConcurrency` queue batches inside Kestra.                  | P1 verifies the thread use. The installer sets the thread count.   |
| A job of 100,000 items starts 200 Kestra executions.                                         | P1 measures 200 executions on the mock stack.                      |
| The batch files become the only per-item record.                                             | Retention stays null until the data-safety work (record, J16).     |
| Parallel batches raise quota answers.                                                        | Google decides (J6). The stall clock bounds each batch (J13, J14). |
| A later job overwrites an earlier job's value, and the earlier read-back fails.              | J2 accepts it. The reason `value-differs` names it (section 9).    |
| Several large jobs open at once fill the detail table. A 100,000-item job takes about 30 MB. | The 30-minute expiry. One load per job.                            |
| One dispatcher transaction serializes all reservations.                                      | A pass reserves at most 64 batches. It runs in milliseconds.       |
