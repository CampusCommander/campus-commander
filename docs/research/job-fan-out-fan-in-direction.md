# Job fan-out and fan-in

Status: owner direction, 2026-11-29. This record holds the direction and a gap analysis.
It authorizes no implementation. Open decisions O1 to O5 come before the design addendum.

Source: the owner, main chat, 2026-11-29. The [owner direction](#owner-direction--2026-11-29) section quotes him.
Original source: the [2026-07-22 architecture](../archive/architecture/2026-07-22-campus-commander-architecture.md#3-jobs-pipeline-architecture-file-driven-pattern), sections 2 to 4.
Repository: `origin/main` at `a3038d3`.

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

Answers 1, 2, 4, and 5, verbatim: "1)B", "2)A", "4)A", "5)A".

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

## Rules

| ID  | Rule                                                                                                                                                                                                    | Source              |
| --- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------- |
| J1  | No job blocks another job. A job starts when the person confirms it. Jobs of every kind run side by side.                                                                                               | Direction           |
| J2  | Two jobs with the same item both run. The last write that reaches Google wins.                                                                                                                          | Answer 1            |
| J3  | A planner splits each job into job batches. Each entity type and job kind sets its own job batch size.                                                                                                  | Direction           |
| J4  | Batch concurrency limits the running job batches. The installer sets it from CPU and memory. An admin changes it in settings.                                                                           | Answer 2            |
| J5  | Each job batch sends its items through GoogleBatchRequest. Each entity type sets its own Google batch limit.                                                                                            | Direction           |
| J6  | GoogleBatchRequest iterates, accumulates, backs off, and retries. It retries while Google answers with a quota backoff. It returns the successes and failures. No component estimates or budgets quota. | Answer 3            |
| J7  | Item payloads and per-item results pass in files. Job status, progress counters, and the audit record stay in PostgreSQL.                                                                               | Answer 4            |
| J8  | Kestra passes only job identity and file references to the worker. No callback and no HTTP body carries item data.                                                                                      | Direction, answer 4 |
| J9  | Jobs run asynchronously. A job can take a long time. The person follows its progress and keeps the universal cancel.                                                                                    | Answer 3            |

J6 matches `docs/portfolio/03-architecture.md:297`: "Do not introduce estimated Google quota balances, fixed budget shares, or a separate quota-management service."
J7 and J8 match the original design at `docs/archive/architecture/2026-07-22-campus-commander-architecture.md:34` and `:102`.
The original design also started each worker task with a file path (`:62-75`).

## Flow

```mermaid
flowchart LR
  A[Person confirms a job] --> B[API writes the job header in PostgreSQL]
  B --> C[Planner writes batch input files]
  C --> D[Kestra ForEach, limit = batch concurrency]
  D --> E[Worker reads one batch input file]
  E --> F[GoogleBatchRequest: Google batch requests, backoff, retry]
  F --> G[Worker writes one batch result file]
  G --> H[Worker updates progress counters in PostgreSQL]
  D --> I[Consolidation reads every batch result file]
  I --> J[EntityCache: PostgreSQL rows and Redis]
  I --> K[Job status and audit record in PostgreSQL]
```

## Current behavior and the gap

| No. | Area               | Current behavior                                                                                                                                                                                                   | Change for the direction                                                                   |
| --- | ------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------ |
| 1   | Write slot         | A unique index allows one running write job per customer: `017-jobs.sql:78-80`, recreated at `024-user-attribute-categories.sql:22-24` and `027-user-attribute-values.sql:25-28`.                                  | Remove the index (J1).                                                                     |
| 2   | Admission          | `cc.admit_device_update_job` queues write jobs smallest first and admits one: `029-user-attribute-jobs.sql:1420-1490`.                                                                                             | Start each job on confirm (J1).                                                            |
| 3   | Admission hold     | A backoff report writes a 300-second Redis hold that blocks new Update Device jobs: `api/src/app/jobs/job-service.ts:11-23`.                                                                                       | Open decision O3.                                                                          |
| 4   | Write fan-out      | `deployment/kestra/device-update.yaml:23` sets `concurrencyLimit: 1`.                                                                                                                                              | Use batch concurrency (J4).                                                                |
| 5   | Refresh fan-out    | `deployment/kestra/entity-sync.yaml:4-6` queues all but 2 executions. Line 20 runs 4 batches at once.                                                                                                              | Remove the flow queue. Use batch concurrency (J1, J4).                                     |
| 6   | Export and import  | `device-export.yaml:4-6` and `device-import.yaml:4-6` queue all but 2 executions. Each flow is one task.                                                                                                           | Remove the queues. Split large work into job batches (J1, J3).                             |
| 7   | User value jobs    | One Kestra task sends every envelope in sequence: `deployment/kestra/user-attribute-update.yaml:1-12`.                                                                                                             | Plan job batches and fan them out (J3, J4).                                                |
| 8   | Batch sizes        | Writes use 250, fixed in SQL: `017-jobs.sql:4575-4576`. Refresh uses 100: `libs/application-contracts/src/lib/entity-cache.ts:29`. User reads use 100: `libs/google-connection/src/lib/users.ts:40`.               | Make job batch size a setting per entity type and job kind (J3).                           |
| 9   | Google batch limit | GoogleBatchRequest caps a request at 250 items: `batch.ts:87`. The device reader allows 1,000: `libs/google-connection/src/lib/devices.ts:97`.                                                                     | Make the Google batch limit a setting per entity type (J5).                                |
| 10  | Item data          | Operation rows in PostgreSQL hold item payloads and results: `017-jobs.sql:259`, `027-user-attribute-values.sql:112`. The worker settles each round in SQL: `worker/src/device-update.ts:1275`.                    | Move item payloads and per-item results to batch files. Keep counters in PostgreSQL (J7).  |
| 11  | Kestra inputs      | The API passes the batch index list: `api/src/app/orchestration/orchestration.service.ts:151-152`, `:181-182`. No item data passes.                                                                                | Keep. Add file references (J8).                                                            |
| 12  | Quota retries      | GoogleBatchRequest stops after 25 quota retries: `batch.ts:93`. Commands use 0: `devices.ts:891`.                                                                                                                  | Retry while Google answers with a quota backoff (J6). Open decision O4.                    |
| 13  | File storage       | `cc.artifacts` exists: `001-foundation.sql:1`. The storage adapter exists: `deployment/storage/index.mjs`, `api/src/app/storage/storage.service.ts`. Exports write artifacts: `worker/src/device-export-store.ts`. | Reuse it for batch files. The interface is at `docs/portfolio/03-architecture.md:301-339`. |
| 14  | Worker capacity    | The all-Docker default is 0.5 CPU and 512 MB: `deployment/profiles/all-docker/render.mjs:50-58`.                                                                                                                   | The installer derives batch concurrency from the resources (J4).                           |
| 15  | Entity ordering    | `docs/portfolio/03-architecture.md:256` serializes conflicting operations on an entity.                                                                                                                            | For different jobs, J2 replaces it.                                                        |

## Consequences of the answers

- J2: two jobs that change one field of one device can both report success. The device keeps the value that Google applied last.
- J2: a read-back compares a device with its own job's requested value. A later job's write produces a mismatch. The design addendum defines that outcome.
- J6: a job under sustained quota backoff runs for a long time. The universal cancel stays its stop control.
- J6: a quota answer means that Google did not accept the call. A command therefore retries on quota answers like every other call.
- J6: a transient answer to a command POST still leaves the outcome unknown. `docs/portfolio/03-architecture.md:254` keeps that operation for reconciliation or review.

## Open decisions

| ID  | Question                                                                                                                                                   | Recommendation                                                                                                                                                                         | Alternative and its cost                                                                            |
| --- | ---------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------- |
| O1  | Does batch concurrency apply to each job, or to all running jobs together?                                                                                 | One install-wide pool. Free slots rotate across running jobs, so a small job starts at the next free slot.                                                                             | Per job: each job gets x slots. Ten large jobs then run 10x batches and exceed the server capacity. |
| O2  | Does the next job batch start when the whole wave ends, or when any slot frees?                                                                            | When any slot frees. Batch 11 then starts when the first of batches 1 to 10 ends. The addendum confirms that Kestra `ForEach` with `concurrencyLimit` starts iterations in this order. | Waves: batches 11 to 20 wait for the slowest batch of 1 to 10.                                      |
| O3  | The 2026-09-04 [admission policy](../reviews/2026-09-04-job-admission-policy.md) holds new Update Device jobs after a Google backoff. Does that hold stay? | Retire it. J1 says that no job blocks, and answer 3 leaves backoff to Google's answers.                                                                                                | Keep it: new jobs of the held type still wait up to 300 seconds after each backoff report.          |
| O4  | Does GoogleBatchRequest keep a ceiling on quota retries?                                                                                                   | No retry count. Each wait follows Google's `Retry-After`, or a capped exponential delay. Cancel stops the job.                                                                         | A count, today 25: a long backoff ends the job with failed items.                                   |
| O5  | After consolidation, where do the per-item results of the job detail page live?                                                                            | Consolidation writes each item's outcome to the PostgreSQL audit record. The batch files stay as artifacts.                                                                            | Files only: the job detail page reads result files, and each page view opens files.                 |

## Next steps

1. The owner answers O1 to O5.
2. A design addendum defines the planner, the file layout, the batch runner, consolidation, the Kestra flow template, and the settings.
3. The first slice moves device updates to the pipeline. Commands, status changes, refresh, user jobs, export, and import follow it.
4. Development databases are disposable. The rebuild needs no migration of existing jobs (AGENTS.md, 2026-09-17).

After the answers, update these records:

| Record                                            | Change                                                                       |
| ------------------------------------------------- | ---------------------------------------------------------------------------- |
| `docs/workflow-gaps.md` row G17                   | Replace the open items that O1 to O5 settle.                                 |
| `docs/portfolio/03-architecture.md`               | Replace the admission hold section (O3) and line 256 with the settled rules. |
| `docs/reviews/2026-09-04-job-admission-policy.md` | Mark it superseded if O3 retires the hold.                                   |
| `docs/current-work.md`                            | Record the answers and the authorized first slice.                           |
