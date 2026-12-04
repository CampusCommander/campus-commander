# Job fan-out and fan-in

Status: owner direction, 2026-11-29. This record holds the direction, the owner's decisions, and a gap analysis.
The owner answered decisions O1 to O5 and the seven addendum questions the same day. He then authorized the build (section "Build authorization"). On 2026-12-04 he signed off the first slice (section "First slice sign-off").

Source: the owner, main chat, 2026-11-29. The [owner direction](#owner-direction--2026-11-29) section quotes him.
Original source: the [2026-07-22 architecture](../archive/architecture/2026-07-22-campus-commander-architecture.md#3-jobs-pipeline-architecture-file-driven-pattern), sections 2 to 4.
Repository: `origin/main` at `a3038d3`. The gap table and its line citations describe that commit, before cards B1 to B10. Card B10f later split `017-jobs.sql` into `017-jobs.sql`, `017-device-write-jobs.sql`, and `017-device-file-jobs.sql`.

Replaces, for separate jobs:

- Implementation default 10 of the [annotated location record](../workflows/update-device-annotated-location.md#implementation-defaults--2026-10-16), "One active write job at a time".
- Default 3 of the [device commands record](../workflows/device-commands.md), "the customer's single write slot".
- Eng-lead ruling 10 in `docs/superpowers/specs/2026-10-16-device-write-jobs-design.md:1304` and the flow rule at `:921-925`.
- The entity rule at `docs/portfolio/03-architecture.md:256`, for operations of different jobs.

## Owner direction — 2026-11-29

<!-- prettier-ignore -->
> So I really do want Campus Commander to have the same fan out fan in. That was in the original design. NO job should be blocking. All jobs can run side by side.
>
> The GOAL really is: 10k update requests from the app. Batch into 20 batches of 500 (500 is figurative, different entities will have different batch sizes). The 20 batches are parallelized.
> Now depending on the server envionment capacity you may only run x number of batches in parallel. So first iteration is batches 1-10, when those are done you do 11-20.
>
> Then in each batch you use the google batch endpoint. So Batch 1 has 500 changes. You make a google batch request of the items for that entity type (devices, users, groups, may have different number of max items per google batch). This runs in a GoogleBatchRequest service that handles iteration, accumulation, backoff and retry, and returning the collection of successes and failures.
> At no point is data passed via callback or http traffic. All data is passed in files until it is ready to be added to the EntityCache System.

The same day the owner answered five follow-up questions. Each question listed the recommended option first.

| No. | Question                                                               | Answer                                                                                     | Result  |
| --- | ---------------------------------------------------------------------- | ------------------------------------------------------------------------------------------ | ------- |
| 1   | Two jobs that run at the same time target the same item. What happens? | B: both jobs run, and the last write that reaches Google wins. The recommendation was A.   | Rule J2 |
| 2   | How is the number of parallel batches set?                             | A: the installer sets it from CPU and memory, and an admin changes it in settings.         | Rule J4 |
| 3   | How do parallel batches share Google quota?                            | B: each GoogleBatchRequest backs off on its own, with no shared budget. Quoted below.      | Rule J6 |
| 4   | What does "all data passes in files" cover?                            | A: item payloads and per-item results use files. Status, progress, and audit use Postgres. | Rule J7 |
| 5   | What comes next?                                                       | A: this direction and a gap analysis as a docs PR, with no code changes.                   | This PR |

Answer 3, verbatim:

<!-- prettier-ignore -->
> 3)B. Google's apis report when the request needs  to use handle a quota overage. We dont try to be smart with quota. Google Tells us retry we rety,  GoogleBatchRequest keeps retrying when it is getting valid quota backoff responses. some jobs may take a while. That is why we use async jobs so the user doesnt have the expectation of immediate resonses.

Answers 1, 2, 4, and 5, verbatim:

<!-- prettier-ignore -->
> 1)B
> 2)A
> 4)A
> 5)A

## Owner decisions O1 to O5 — 2026-11-29

The owner answered the open decisions of the first version of this record. His full answer, verbatim:

<!-- prettier-ignore -->
> 1) A
> 2) A
> 3) A
> 4) B but we will expand the 25.  We will have a max wait time + jitter so we can track it possible by a max time vs max tries. We can say a batch that is still stalled will stop after X minutes (15 maybe?) and when that passes we record the successess and failures. We add the items unprocessed for quota as failures with a error like "unable to update, try again later" kind of error.
> 5) So the job status and jobs high level results (like start, finished, hasError, x succeeded, x failed -- just as example ) gets recorded to postgress. If a user clicks to view the details we pull the data from the file. We do NOT store per item changes in postgress.

| ID  | Question                                                                   | Decision                                                                                 | Rule     |
| --- | -------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------- | -------- |
| O1  | Does batch concurrency apply to each job, or to all running jobs together? | A: one pool for the install. Free slots rotate across running jobs.                      | J10      |
| O2  | Does the next job batch start when the wave ends, or when any slot frees?  | A: when any slot frees.                                                                  | J11      |
| O3  | Does the 2026-09-04 admission hold stay?                                   | A: retire it.                                                                            | J12      |
| O4  | Does GoogleBatchRequest keep a ceiling on quota retries?                   | B, changed: a time limit replaces the retry count. Each wait has a maximum and a jitter. | J13, J14 |
| O5  | Where do the per-item results of the job detail page live?                 | Files. PostgreSQL holds the job status and the job summary only.                         | J15, J16 |

Owner direction on the job detail view, 2026-11-29, verbatim:

<!-- prettier-ignore -->
> #2 When job  details are loaded we can put them in a temporary postgress table.

The design addendum section 10 applies it as rule J17.

## Owner decisions on the addendum — 2026-11-29

The main chat asked seven questions about the first draft of the addendum. Each listed the recommendation as A.

| No. | Question, condensed from the chat                                                                                                | A (recommended)                                                                                     | B                                                                                        |
| --- | -------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------- |
| 1   | Since no job waits for admission any more, what does the Jobs activity panel's Waiting section show?                             | A job shows there until any of its batches starts.                                                  | Remove the section.                                                                      |
| 2   | The preview screen pages its target list from Postgres before you confirm.                                                       | Keep them in Postgres until confirm, then delete them.                                              | Move preview targets to files as well.                                                   |
| 3   | The device rows and write overlays that the grid reads, and the live-update notices that carry device IDs, all live in Postgres. | These stay in Postgres. They are device data, not job records.                                      | The rule covers them too.                                                                |
| 4   | The quota clock.                                                                                                                 | The 15 minutes count from when the batch stops making progress. Any finished item resets the clock. | The 15 minutes count from when the batch attempt starts.                                 |
| 5   | The settings page.                                                                                                               | A "Job settings" page in the settings area, mocked up before it is built.                           | Use only the installer's value for now.                                                  |
| 6   | Device updates, commands, and status changes share one runner and one set of tables.                                             | Move all three together.                                                                            | Move updates first, and leave commands and status changes on the old path for one slice. |
| 7   | Default sizes for device writes.                                                                                                 | 500 items per job batch and 250 per Google batch request.                                           | Other numbers.                                                                           |

His answer, verbatim:

<!-- prettier-ignore -->
> 1) A
> 2) A
> 3) A. I just dont want per row job details in postgress that will blow up fast. We just have an index in the audit table to the file location. All entity records live in postgress. Its just audit details that stay if files.
> 4) A
> 5) A
> 6) A
> 7) A
>
> My last message stands on how to deal with job/audit details, but I was looking at the wrong spot hence the bad numbers. I answered the last 7 questions.

| No. | Decision                                                                                                           | Rule or addendum section |
| --- | ------------------------------------------------------------------------------------------------------------------ | ------------------------ |
| 1   | A job shows in Waiting while no batch of it has started.                                                           | Addendum 10.3            |
| 2   | Preview targets stay in PostgreSQL until confirmation, then the confirm transaction deletes them.                  | Addendum 3               |
| 3   | Entity records live in PostgreSQL. Job and audit details live in files. An audit table indexes the file locations. | J18, addendum 2.6 and 9  |
| 4   | The quota stall clock. Any resolved request stops it.                                                              | J13, addendum 7          |
| 5   | A "Job settings" page in the settings area, with a mockup before the build.                                        | Addendum 12.2            |
| 6   | Update, command, and status jobs move together in the first slice.                                                 | Addendum 16              |
| 7   | Job batch size 500 and Google batch limit 250 for device writes.                                                   | Addendum 2.4             |

## Build authorization — 2026-11-29

After these answers, the main chat told the owner that it read his next message as approval of the addendum. His message, verbatim:

<!-- prettier-ignore -->
> Allright lets turn this entire session into a batch of work -  From the initial assessment to the updates to the job service.

The main chat then asked nine batch questions. Two of them concern this record. Question 7, condensed: SQL cleanup in the switch card: while B9 edits the migrations anyway, merge the four copies of the job-cancel function and split the 4,800-line jobs migration by job family?
Question 9, condensed: you approve the "Job settings" mockup when it is ready, and the settings route and page cards wait on that approval. His answers, verbatim:

<!-- prettier-ignore -->
> 7) yes
> 9) Ill preapprove you initial plan and we can update later.

- Revision 2 of the addendum moves the migration edits to card B10. The answer to question 7 applies to the card that edits the migrations.
- The first M1 mockup needs no approval round before B8 and F2. The owner reviews it later.

## Names

| Name               | Meaning                                                                                                                   |
| ------------------ | ------------------------------------------------------------------------------------------------------------------------- |
| Job                | One confirmed request, for example 10,000 device updates.                                                                 |
| Job batch          | One slice of a job's items. The owner example uses 500 items. `docs/portfolio/03-architecture.md` calls it an assignment. |
| Job batch size     | The item count of one job batch. A setting for each entity type and job kind.                                             |
| Batch concurrency  | The number of job batches that run at the same time (the owner's "x").                                                    |
| GoogleBatchRequest | The service that sends a job batch's items to Google. Today: `libs/google-connection/src/lib/batch.ts`.                   |
| Google batch limit | The item count of one Google batch HTTP request. A setting for each entity type.                                          |
| Batch input file   | The immutable file that holds the items of one job batch.                                                                 |
| Batch result file  | The immutable file that holds the successes and failures of one job batch attempt.                                        |
| Consolidation      | The step that reads every batch result file and applies the results to the EntityCache.                                   |
| EntityCache        | The PostgreSQL entity rows and the Redis cache that the grids read.                                                       |
| Job summary        | The job-level results in PostgreSQL: start, finish, has-error, success count, and failure count.                          |
| Quota time limit   | The time after which a job batch stops its quota retries. A setting. The owner proposed 15 minutes.                       |

## Rules

| ID  | Rule                                                                                                                                                                                                    | Source              |
| --- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------- |
| J1  | No job blocks another job. A job starts when the person confirms it. Jobs of every kind run side by side.                                                                                               | Direction           |
| J2  | Two jobs with the same item both run. The last write that reaches Google wins.                                                                                                                          | Answer 1            |
| J3  | A planner splits each job into job batches. Each entity type and job kind sets its own job batch size.                                                                                                  | Direction           |
| J4  | Batch concurrency limits the running job batches. The installer sets it from CPU and memory. An admin changes it in settings.                                                                           | Answer 2            |
| J5  | Each job batch sends its items through GoogleBatchRequest. Each entity type sets its own Google batch limit.                                                                                            | Direction           |
| J6  | GoogleBatchRequest iterates, accumulates, backs off, and retries. It retries while Google answers with a quota backoff. It returns the successes and failures. No component estimates or budgets quota. | Answer 3            |
| J7  | Item payloads and per-item results pass in files. Job status, progress counters, and the job audit record stay in PostgreSQL.                                                                           | Answer 4            |
| J8  | Kestra passes only job identity and file references to the worker. No callback and no HTTP body carries item data.                                                                                      | Direction, answer 4 |
| J9  | Jobs run asynchronously. A job can take a long time. The person follows its progress and keeps the universal cancel.                                                                                    | Answer 3            |
| J10 | One batch concurrency pool serves the whole install. Free slots rotate across running jobs, so a small job starts at the next free slot.                                                                | O1                  |
| J11 | The next job batch starts when any running job batch ends. No wave waits for its slowest batch.                                                                                                         | O2                  |
| J12 | No admission hold. A Google backoff answer slows only the GoogleBatchRequest that received it.                                                                                                          | O3                  |
| J13 | Each quota wait follows Google's answer, with a maximum wait and a jitter. A job batch stops its quota retries after the quota time limit. The owner proposed 15 minutes.                               | O4                  |
| J14 | At the quota time limit, the job batch records its successes and failures. Each item that quota left unprocessed becomes a failure with a try-again-later error.                                        | O4                  |
| J15 | PostgreSQL holds the job status and the job summary: start, finish, has-error, success count, and failure count. These fields are the owner's example.                                                  | O5                  |
| J16 | The job detail view reads per-item results from the batch result files. PostgreSQL stores no per-item changes.                                                                                          | O5                  |
| J17 | When a person opens job details, the API loads the batch files into a temporary PostgreSQL table. The files stay the record.                                                                            | Owner, 2026-11-29   |
| J18 | Entity records live in PostgreSQL. Job and audit details live in files. An audit table indexes the file locations.                                                                                      | Owner, 2026-11-29   |

J6 matches `docs/portfolio/03-architecture.md:297`: "Do not introduce estimated Google quota balances, fixed budget shares, or a separate quota-management service."
J7 and J8 match the original design at `docs/archive/architecture/2026-07-22-campus-commander-architecture.md:34` and `:102`.
The original design also started each worker task with a file path (`:62-75`).

## Flow

```mermaid
flowchart LR
  A[Person confirms a job] --> B[API writes the job header in PostgreSQL]
  B --> C[Planner writes batch input files]
  C --> D[Install-wide pool of x batch slots]
  D --> E[Worker reads one batch input file]
  E --> F[GoogleBatchRequest: Google batch requests, backoff, retry]
  F --> G[Worker writes one batch result file]
  G --> H[Worker updates progress counters in PostgreSQL]
  D --> I[Consolidation reads every batch result file]
  I --> J[EntityCache: PostgreSQL rows and Redis]
  I --> K[Job status and job summary in PostgreSQL]
  G --> L[Job detail view reads batch result files]
```

## Current behavior and the gap

| No. | Area               | Current behavior                                                                                                                                                                                                                                                                | Change for the direction                                                                                   |
| --- | ------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------- |
| 1   | Write slot         | A unique index allows one running write job per customer: `017-jobs.sql:78-80`, recreated at `024-user-attribute-categories.sql:22-24` and `027-user-attribute-values.sql:25-28`.                                                                                               | Remove the index (J1).                                                                                     |
| 2   | Admission          | `cc.admit_device_update_job` queues write jobs smallest first and admits one: `029-user-attribute-jobs.sql:1420-1490`.                                                                                                                                                          | Start each job on confirm (J1).                                                                            |
| 3   | Admission hold     | A backoff report writes a 300-second Redis hold that blocks new Update Device jobs: `api/src/app/jobs/job-service.ts:11-23`.                                                                                                                                                    | Remove the hold and its Redis key (J12).                                                                   |
| 4   | Write fan-out      | `deployment/kestra/device-update.yaml:23` sets `concurrencyLimit: 1`.                                                                                                                                                                                                           | Use batch concurrency (J4).                                                                                |
| 5   | Refresh fan-out    | `deployment/kestra/entity-sync.yaml:4-6` queues all but 2 executions. Line 20 runs 4 batches at once.                                                                                                                                                                           | Remove the flow queue. Use batch concurrency (J1, J4).                                                     |
| 6   | Export and import  | `device-export.yaml:4-6` and `device-import.yaml:4-6` queue all but 2 executions. Each flow is one task.                                                                                                                                                                        | Remove the queues. Split large work into job batches (J1, J3).                                             |
| 7   | User value jobs    | One Kestra task sends every envelope in sequence: `deployment/kestra/user-attribute-update.yaml:17-20`.                                                                                                                                                                         | Plan job batches and fan them out (J3, J4).                                                                |
| 8   | Batch sizes        | Writes use 250, fixed in SQL: `017-jobs.sql:4575-4576`. Refresh uses 100: `libs/application-contracts/src/lib/entity-cache.ts:29`. User reads use 100: `libs/google-connection/src/lib/users.ts:40`.                                                                            | Make job batch size a setting per entity type and job kind (J3).                                           |
| 9   | Google batch limit | GoogleBatchRequest caps a request at 250 items: `batch.ts:87`. The device reader allows 1,000: `libs/google-connection/src/lib/devices.ts:97`.                                                                                                                                  | Make the Google batch limit a setting per entity type (J5).                                                |
| 10  | Item data          | Operation rows in PostgreSQL hold item payloads and results: `017-jobs.sql:259`. User values sit in `027-user-attribute-values.sql:92-104`, and user outcomes in `029-user-attribute-jobs.sql:29-57`. The worker settles each round in SQL: `worker/src/device-update.ts:1275`. | Move item payloads and per-item results to batch files. Keep the job summary in PostgreSQL (J7, J15, J16). |
| 11  | Kestra inputs      | The API passes the batch index list: `api/src/app/orchestration/orchestration.service.ts:151-152`, `:181-182`. No item data passes.                                                                                                                                             | Keep. Add file references (J8).                                                                            |
| 12  | Quota retries      | GoogleBatchRequest stops after 25 quota retries: `batch.ts:93`. Commands use 0: `devices.ts:891`.                                                                                                                                                                               | Replace the retry count with the quota time limit, the maximum wait, and the jitter (J13, J14).            |
| 13  | File storage       | `cc.artifacts` exists: `001-foundation.sql:1`. The storage adapter exists: `deployment/storage/index.mjs`, `api/src/app/storage/storage.service.ts`. Exports write artifacts: `worker/src/device-export-store.ts`.                                                              | Reuse it for batch files. The interface is at `docs/portfolio/03-architecture.md:301-339`.                 |
| 14  | Worker capacity    | The all-Docker default is 0.5 CPU and 512 MB: `deployment/profiles/all-docker/render.mjs:50-58`.                                                                                                                                                                                | The installer derives batch concurrency from the resources (J4).                                           |
| 15  | Entity ordering    | `docs/portfolio/03-architecture.md:256` serializes conflicting operations on an entity.                                                                                                                                                                                         | For different jobs, J2 replaces it.                                                                        |
| 16  | Job detail         | `GET :displayId/operations` pages per-item rows from PostgreSQL: `api/src/app/jobs/jobs.controller.ts:168`.                                                                                                                                                                     | Load the batch result files into the job detail table (J16, J17).                                          |
| 17  | Audit scope        | `docs/portfolio/03-architecture.md:456-460` records targets and changed fields. It treats transport files as temporary.                                                                                                                                                         | The batch result files carry the per-item record (J16).                                                    |

## Consequences of the answers

- J2: two jobs that change one field of one device can both report success. The device keeps the value that Google applied last.
- J2: a read-back compares a device with its own job's requested value. A later job's write produces a mismatch. The design addendum defines that outcome.
- J13: a job batch under sustained quota backoff runs up to the quota time limit. The universal cancel stops it sooner.
- J14: the exact error text needs owner wording approval. The owner example is "unable to update, try again later".
- J6: a quota answer means that Google did not accept the call. A command therefore retries on quota answers like every other call.
- J6: a transient answer to a command POST still leaves the outcome unknown. `docs/portfolio/03-architecture.md:254` keeps that operation for reconciliation or review.
- J10: the rotation across jobs needs a dispatcher or a Kestra feature. The addendum confirms the Kestra queue order and defines the rotation.
- J16: the job detail view sorts, filters, and pages from files. The file format must support that without a full read for each page.
- J16: the batch result files become the only per-item record. They must stay as long as the job detail view shows the job.
- J16: the retention period of the batch result files is data-safety work. AGENTS.md defers it until a usable product exists.
- J16: the reconciliation of unknown command outcomes reads and updates per-item state. Today it uses PostgreSQL rows. The addendum moves it to files.

## Next steps

1. The [design addendum](../superpowers/specs/2026-11-29-job-fan-out-fan-in-design.md) defines the planner, the files, the dispatcher, the batch runner, and the fan-in. It also defines the Kestra flow and the settings. Its card plan carries the build.
2. The first slice moves device updates, commands, and status changes to the pipeline (addendum decision 6), with the import execution link and report. Refresh, user jobs, export, and import validation follow it.
3. Development databases are disposable. The rebuild needs no migration of existing jobs (AGENTS.md, 2026-09-17).

This version updates these records:

| Record                                            | Change                                                       |
| ------------------------------------------------- | ------------------------------------------------------------ |
| `docs/workflow-gaps.md` row G17                   | The open item names the design addendum.                     |
| `docs/portfolio/03-architecture.md`               | The admission hold section states that J12 retires the hold. |
| `docs/reviews/2026-09-04-job-admission-policy.md` | The status marks the admission hold superseded.              |
| `docs/current-work.md`                            | The entry records the answers.                               |

The design addendum replaces the admission hold section of `docs/portfolio/03-architecture.md` and its audit scope text.

## Owner rulings during the build — 2026-12-02

During card B9 the main chat asked the owner two questions. Each listed the recommendation as A.

| No.  | Question, condensed from the chat                                                                                            | A (recommended)                                                                  |
| ---- | ---------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------- |
| B9-1 | The Waiting list holds jobs of the old write path and pipeline jobs. In which order does it list them?                       | The old jobs first, then the rest by creation time and display ID, capped at 50. |
| B9-2 | The status jobs of an import wait for its update job (import record default 6). Rule J1 says that no job blocks another job. | Keep the wait for the import's own update job.                                   |

His answer, verbatim:

<!-- prettier-ignore -->
> 1) This tool is still in development! No one is using it. there are no OLD job and new job.
>
> 2) This scenario can not happen. It would be flagged on the import step. The import check would not allow this to happen.

The built import check accepted a row that deprovisions a device and changes its other fields.
The main chat then asked him to approve a rejection with a drafted text. He answered "IMP-1) A". Option A is the rejection with this text:

`A row that deprovisions a device cannot change its other fields. Remove the field changes or the Deprovision code.`

| No.   | Decision                                                                                                                   | Built by                           |
| ----- | -------------------------------------------------------------------------------------------------------------------------- | ---------------------------------- |
| 1     | The Waiting list is one list of every waiting job, by creation time, then display ID, capped at 50.                        | Card B9b, PR #322                  |
| 2     | No job waits for another job. The status jobs of an import start beside its update job. IMP-2 later put both into one job. | Cards B9a to B9c, PRs #321 to #323 |
| IMP-1 | Validation rejects a row that deprovisions a device and changes its other fields.                                          | PR #320                            |

- No device write job reaches `queued` or `held`. The user kinds keep their queue until their slice (addendum section 15).
- A cancel of an import's update job ends only that job, because no status job waits.
- Since card B10a (PR #324), `waitsForDisplayId` and `waitingDisplayIds` answer `null` for every job. Card F1 removes them from the contract and the client.
- Card F1 also changes the client text that names a wait. The owner approves its drafted strings at sign-off.
- This version updates import record defaults 6 and 8, import design decision 7, and the import technical design.

## Owner ruling on the import execution — 2026-12-03

Before card F1 started, the main chat asked the owner how many jobs Execute creates (question IMP-2). Option A was one job named "Import changes".
His ruling, verbatim:

<!-- prettier-ignore -->
> Lets make it a single job so its less confusing for the end user. Then inside the job we have some branching logic so we run parallel steps in the job for different API call types. So ONE job we handle the complexity.

He then answered "all A" to the screen questions G1 to G17 of the [single import job design](../superpowers/specs/2026-12-03-import-single-job-design.md).

| Card  | Built                                                                                                                        | PR   |
| ----- | ---------------------------------------------------------------------------------------------------------------------------- | ---- |
| IMP2a | The batch runner runs a mixed import job. One Google batch request carries the PATCH parts and the status parts of a round.  | #337 |
| IMP2b | Execute creates one import job with the prefix `CHG` and the action `apply-device-import`. Each status row names its action. | #338 |
| IMP2c | The job reads: `planJobs` holds one job, `scope.deviceCount` counts devices, and a failed sample names its status action.    | #339 |

- Rule J1 stays: no job waits for another job. The field items and the status items of one import job run side by side.
- The grid's bulk actions keep their one-action jobs.
- Card F1 changes the client text of the import dialog and the job page. Card Q1 rehearses one import job on admin-sdk-mock.

## First slice sign-off — 2026-12-04

On 2026-12-04 the owner signed off the first slice of this direction, with the single import job of IMP-2. His reply, verbatim:

<!-- prettier-ignore -->
> SO-1 A, SO-2 A, SO-3 A

| No.  | Question                                                                                              | Answer                                                                                                 |
| ---- | ----------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------ |
| SO-1 | "Do you sign off on the job fan-out and single import job screens shown above?"                       | A: yes. The screens stay as built.                                                                     |
| SO-2 | The status of a device job before its first batch starts. The current work entry quotes the question. | A: the Jobs page and the job page show `Queued` until the first batch starts. A change card builds it. |
| SO-3 | The counter line of an import job, `<time> · <n> changes confirmed.` (drafted string 11 of card F1)   | A: approve it.                                                                                         |

- Card Q1 (`t_d586cb7e`) ran the mock stack at `c623636`. The [current work entry](../current-work.md#job-fan-out-and-the-single-import-job-first-slice-signed-off-2026-12-04) lists its results and the points that it did not verify.
- Rule J1 holds for the device write jobs: no job waits for another job. The user kinds keep their queue until their slice (addendum section 15).
- Card `t_ee0faef5` fixes the export dialog progress that card Q1 found.
