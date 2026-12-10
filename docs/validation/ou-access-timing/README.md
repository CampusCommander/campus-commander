# OU-scoped access timing: the S1 section 5 record

## Result

All 51 gated operations pass the owner gate of 1,000 ms. The slowest p95 is 123.02 ms at access-roles as administrator.
The scoped stream times one batch of 100 IDs at two session counts. The p95 is 6.77 ms at 20 sessions and 27.08 ms at 100 sessions.

The three writes of section 5 stay outside the gate. Their p95 values are 1241.42 ms at recompute-root, 2024.69 ms at publish-rename, and 345.49 ms at role-save.
The three read checks of the build keep their p95 under 1,000 ms.

## Method

The read tool is `api-e2e/entity-kit-timing.mjs`. It runs behind the `CC_ENTITY_KIT_TIMING=1` hook on the `api-e2e:client-review-mock` target.
The target uses tier medium and admin-sdk-mock 0.6.0, with 7,000 devices and 6,703 users.
The scoped identity holds one Building Technician assignment on the subtree One to One. Its page holds 921 devices and 0 users.

Each scoped read operation takes 10 warm-up rounds and 200 timed samples. The p95 is sample 190 of the sorted 200 samples.
The export receipt takes 3 warm-up rounds and 40 samples. Its p95 is sample 38 of the sorted 40 samples.

The write tool is `deployment/postgres/access-timing.integration.mjs`. It runs on the `deployment:postgres-integration` target with `CC_ACCESS_TIMING=1`.
Each write takes 10 warm-ups and 200 samples. A run without the variable takes 1 warm-up and 3 samples.
The write fixture publishes a tree of 10,000 units, with 51 persons and 6 held actions on the root role.
The access reads run at the E4 maxima of 200 roles, 500 collections, and 50 assignments.

## Records

| Record                                | Commit     | Date       | Mock                         | Entities                   | Node     | CPU                                   |
| ------------------------------------- | ---------- | ---------- | ---------------------------- | -------------------------- | -------- | ------------------------------------- |
| entity-kit-timing.json                | `d6069f55` | 2026-12-10 | admin-sdk-mock 0.6.0, medium | 7,000 devices, 6,703 users | v24.19.0 | AMD Ryzen 9 9950X3D 16-Core Processor |
| grid-page-timing-administrator.json   | `d6069f55` | 2026-12-10 | admin-sdk-mock 0.6.0, medium | 7,000 devices, 6,703 users | v24.19.0 | AMD Ryzen 9 9950X3D 16-Core Processor |
| grid-page-timing-tech-lee.json        | `d6069f55` | 2026-12-10 | admin-sdk-mock 0.6.0, medium | 7,000 devices, 6,703 users | v24.19.0 | AMD Ryzen 9 9950X3D 16-Core Processor |
| export-timing-administrator.json      | `d6069f55` | 2026-12-10 | admin-sdk-mock 0.6.0, medium | 7,000 devices, 6,703 users | v24.19.0 | AMD Ryzen 9 9950X3D 16-Core Processor |
| export-timing-tech-lee.json           | `d6069f55` | 2026-12-10 | admin-sdk-mock 0.6.0, medium | 7,000 devices, 6,703 users | v24.19.0 | AMD Ryzen 9 9950X3D 16-Core Processor |
| feed-timing-administrator.json        | `d6069f55` | 2026-12-10 | admin-sdk-mock 0.6.0, medium | 7,000 devices, 6,703 users | v24.19.0 | AMD Ryzen 9 9950X3D 16-Core Processor |
| feed-timing-tech-lee.json             | `d6069f55` | 2026-12-10 | admin-sdk-mock 0.6.0, medium | 7,000 devices, 6,703 users | v24.19.0 | AMD Ryzen 9 9950X3D 16-Core Processor |
| scoped-read-timing-administrator.json | `d6069f55` | 2026-12-10 | admin-sdk-mock 0.6.0, medium | 7,000 devices, 6,703 users | v24.19.0 | AMD Ryzen 9 9950X3D 16-Core Processor |
| scoped-read-timing-tech-lee.json      | `d6069f55` | 2026-12-10 | admin-sdk-mock 0.6.0, medium | 7,000 devices, 6,703 users | v24.19.0 | AMD Ryzen 9 9950X3D 16-Core Processor |
| scoped-stream-timing-tech-lee.json    | `d6069f55` | 2026-12-10 | admin-sdk-mock 0.6.0, medium | 7,000 devices, 6,703 users | v24.19.0 | AMD Ryzen 9 9950X3D 16-Core Processor |
| access-read-timing.json               | `d6069f55` | 2026-12-10 | admin-sdk-mock 0.6.0, medium | 7,000 devices, 6,703 users | v24.19.0 | AMD Ryzen 9 9950X3D 16-Core Processor |
| access-write-timing.json              | `d6069f55` | 2026-12-10 | Postgres 18.6                | 10000 units, 51 persons    | v24.19.0 | AMD Ryzen 9 9950X3D 16-Core Processor |

The commit column names the timing head. Later commits touch only this folder and `docs/document-index.csv`.

## Gated reads

| Operation                | Entity  | Identity      | Record                                | p50 ms | p95 ms | Result |
| ------------------------ | ------- | ------------- | ------------------------------------- | -----: | -----: | ------ |
| grid-page-miss           | devices | administrator | entity-kit-timing.json                |  22.54 |  26.87 | Pass   |
| grid-page-miss           | users   | administrator | entity-kit-timing.json                |  21.87 |  26.88 | Pass   |
| grid-page-hit            | devices | administrator | entity-kit-timing.json                |   8.31 |   9.63 | Pass   |
| grid-page-hit            | users   | administrator | entity-kit-timing.json                |   8.71 |  10.57 | Pass   |
| row-reads                | devices | administrator | entity-kit-timing.json                |  15.05 |  17.31 | Pass   |
| row-reads                | users   | administrator | entity-kit-timing.json                |  17.69 |  20.51 | Pass   |
| selection-change         | devices | administrator | entity-kit-timing.json                |   5.84 |   7.11 | Pass   |
| selection-change         | users   | administrator | entity-kit-timing.json                |   5.55 |   6.77 | Pass   |
| selection-resolve        | devices | administrator | entity-kit-timing.json                |   4.26 |    5.2 | Pass   |
| selection-resolve        | users   | administrator | entity-kit-timing.json                |    4.2 |   5.11 | Pass   |
| stream-1                 | devices | administrator | entity-kit-timing.json                |    0.9 |   1.08 | Pass   |
| stream-1                 | users   | administrator | entity-kit-timing.json                |   0.87 |   1.08 | Pass   |
| stream-20                | devices | administrator | entity-kit-timing.json                |   2.13 |   3.26 | Pass   |
| stream-20                | users   | administrator | entity-kit-timing.json                |   2.15 |   3.11 | Pass   |
| grid-page-miss           | devices | administrator | grid-page-timing-administrator.json   |  20.63 |  24.38 | Pass   |
| grid-page-miss           | users   | administrator | grid-page-timing-administrator.json   |  20.32 |  23.52 | Pass   |
| grid-page-hit            | devices | administrator | grid-page-timing-administrator.json   |      8 |  10.16 | Pass   |
| grid-page-hit            | users   | administrator | grid-page-timing-administrator.json   |   8.38 |  10.29 | Pass   |
| grid-page-miss           | devices | tech-lee      | grid-page-timing-tech-lee.json        |   10.2 |  12.43 | Pass   |
| grid-page-miss           | users   | tech-lee      | grid-page-timing-tech-lee.json        |   5.69 |   7.26 | Pass   |
| grid-page-hit            | devices | tech-lee      | grid-page-timing-tech-lee.json        |   7.52 |   9.23 | Pass   |
| grid-page-hit            | users   | tech-lee      | grid-page-timing-tech-lee.json        |   5.49 |   6.71 | Pass   |
| export-receipt           | devices | administrator | export-timing-administrator.json      |   82.4 |  97.52 | Pass   |
| export-receipt           | devices | tech-lee      | export-timing-tech-lee.json           |  37.52 |   58.9 | Pass   |
| feed-open                | devices | administrator | feed-timing-administrator.json        |   7.98 |   9.66 | Pass   |
| feed-event               | devices | administrator | feed-timing-administrator.json        |   0.88 |   1.03 | Pass   |
| feed-open                | devices | tech-lee      | feed-timing-tech-lee.json             |   8.03 |   9.76 | Pass   |
| feed-event               | devices | tech-lee      | feed-timing-tech-lee.json             |   1.47 |    1.8 | Pass   |
| scoped-row-reads         | devices | administrator | scoped-read-timing-administrator.json |  15.71 |  18.32 | Pass   |
| scoped-row-reads         | users   | administrator | scoped-read-timing-administrator.json |  17.87 |  20.37 | Pass   |
| scoped-org-units         | devices | administrator | scoped-read-timing-administrator.json |   6.09 |   7.35 | Pass   |
| scoped-org-units         | users   | administrator | scoped-read-timing-administrator.json |   5.74 |   6.96 | Pass   |
| scoped-fleet-status      | devices | administrator | scoped-read-timing-administrator.json |   11.2 |  12.89 | Pass   |
| scoped-fleet-status      | users   | administrator | scoped-read-timing-administrator.json |   7.13 |   8.47 | Pass   |
| scoped-selection-change  | devices | administrator | scoped-read-timing-administrator.json |   5.65 |   6.98 | Pass   |
| scoped-selection-change  | users   | administrator | scoped-read-timing-administrator.json |   5.47 |   6.69 | Pass   |
| scoped-selection-resolve | devices | administrator | scoped-read-timing-administrator.json |   4.06 |   4.74 | Pass   |
| scoped-selection-resolve | users   | administrator | scoped-read-timing-administrator.json |   4.03 |   4.72 | Pass   |
| scoped-row-reads         | devices | tech-lee      | scoped-read-timing-tech-lee.json      |  11.83 |  14.21 | Pass   |
| scoped-org-units         | devices | tech-lee      | scoped-read-timing-tech-lee.json      |   4.03 |    4.7 | Pass   |
| scoped-fleet-status      | devices | tech-lee      | scoped-read-timing-tech-lee.json      |   5.57 |    7.3 | Pass   |
| scoped-selection-change  | devices | tech-lee      | scoped-read-timing-tech-lee.json      |   4.61 |   6.05 | Pass   |
| scoped-selection-resolve | devices | tech-lee      | scoped-read-timing-tech-lee.json      |   4.54 |   5.58 | Pass   |
| scoped-stream-20         | devices | tech-lee      | scoped-stream-timing-tech-lee.json    |   5.79 |   6.77 | Pass   |
| scoped-stream-100        | devices | tech-lee      | scoped-stream-timing-tech-lee.json    |  23.86 |  27.08 | Pass   |
| access-roles             | -       | administrator | access-read-timing.json               | 109.44 | 123.02 | Pass   |
| access-collections       | -       | administrator | access-read-timing.json               |  15.54 |  18.38 | Pass   |
| access-assignments       | -       | administrator | access-read-timing.json               |   3.14 |   3.86 | Pass   |
| access-org-units         | -       | administrator | access-read-timing.json               |   4.75 |   6.07 | Pass   |
| access-me                | -       | administrator | access-read-timing.json               |   2.86 |    3.3 | Pass   |
| access-me                | -       | tech-lee      | access-read-timing.json               |   3.38 |   3.73 | Pass   |

## Writes

| Operation      | Samples |  p50 ms |  p95 ms | Counts                           | Result   |
| -------------- | ------: | ------: | ------: | -------------------------------- | -------- |
| recompute-root |     200 |   964.7 | 1241.42 | 10000 units, 6 actions, 1 person | Recorded |
| publish-rename |     200 | 1722.94 | 2024.69 | 10000 units, 1 renamed unit      | Recorded |
| role-save      |     200 |  230.74 |  345.49 | 50 assignees, 3 actions          | Recorded |

## Read checks of the build

The Postgres suite prints a line for each of its three read timing checks. These are its lines:

```
T1 visible p50=0.53ms p95=0.61ms hidden p50=0.54ms p95=0.58ms
T1 the continuation and the version read keep p95 under 1,000 ms: pass (authenticate p50 2.5 ms, p95 2.7 ms; principalVersions p50 0.5 ms, p95 0.5 ms; 40 samples each)
T1 review of the full set: p50 1.9 ms, p95 2.0 ms: pass
```

## Mutations

Each T guard was dropped in a scratch copy at `5bb93cf2`. The timing tool and its test file are unchanged since that head. Each P guard was dropped in a scratch copy at `d6069f55`.
The scratch copies live outside the repository. The worktree files are unchanged by the mutations.

| Guard                       | Mutation in the scratch copy                                                       | Check that failed                                                                                                                                                             |
| --------------------------- | ---------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| T1 the scoped row reads     | `verifyRowReads` answers on the status alone and accepts any row set               | T1 the scoped read pass times the five operations of both entities and fails on a leaked row                                                                                  |
| T2 the scoped read sample   | The clock starts above the 401 retry loop, so a repeat falls inside the span       | T2 a scoped read sample covers its request only, with 200 samples for each run entity                                                                                         |
| T3 the stream reader count  | The reader count answers 1 whatever the operation asks                             | T3 the reader count of one stream operation opens exactly that many readers                                                                                                   |
| T4 the reader session       | Every scoped reader shares one session object and one cookie                       | T4 every scoped reader holds its own session, and an outside frame at a reader fails the pass                                                                                 |
| T5 the E4 maximum           | The pass seeds the current role count as its limit instead of the E4 maximum       | T5 a limit answer before the E4 maximum, or a short list after it, fails the access read pass and T5 the access read pass reaches each E4 limit before its first timed sample |
| T6 the record guard         | Both refusals of the record guard return without an error                          | T6 each new record passes the record guard and refuses a customer, a mail address, a URL, and a path                                                                          |
| T7 the branch order         | The access read runs before the scoped stream and the scoped reads                 | T7 the medium branch runs the access read last, after the scoped stream and the scoped reads                                                                                  |
| P1 the recompute            | The sample deletes the path rows of the root principal instead of recomputing them | P1 the recompute of one root collection writes 60,000 rows                                                                                                                    |
| P2 the hierarchy publish    | The sample republishes the tree it published in the fixture                        | P2 the publish of one renamed unit steps the revision by one                                                                                                                  |
| P3 the role save            | The sample steps the role row only and leaves the 50 assignee counters             | P3 the role save reaches all 50 assignees                                                                                                                                     |
| P4 the counts switch        | The counts switch answers 1 warm-up and 4 samples without `CC_ACCESS_TIMING`       | P4 the counts switch decides the samples and the record                                                                                                                       |
| P5 the write clock          | The preparation delay runs inside the timed span                                   | P5 the write clock excludes prepared work                                                                                                                                     |
| P6 the shared-state restore | The cleanup skips the scope and the counters of the earlier holders                | P6 the fixture restores the shared state                                                                                                                                      |
| P6 the sync-state restore   | The cleanup keeps the sync-state rows that the fixture created                     | P6 the fixture restores the shared state                                                                                                                                      |

The T1, T2, and T3 mutations ran in one pass. The T3 mutation also failed T4, which reads the same reader count. The T4 row comes from a pass that dropped the T4 guard alone. A P1, P2, or P3 mutation also fails P4, because the run does not reach its timing row.

## Limits

- The scoped stream skipped the user entity, because the identity page holds no user row of the chosen subtree. Its page holds 500 rows, with 0 inside IDs and 50 outside IDs.
- Both feed passes skipped the user entity. Its page holds 500 rows, with 0 inside IDs and 50 outside IDs.
- The technician scoped reads skipped the user entity. Its page holds 0 rows, so the pass holds 0 inside IDs and 500 outside IDs.
- The administrator scoped row reads hold 0 outside IDs for devices and for users, because its page holds every row. The device page holds 7000 rows and the user page holds 6703.
- The technician device row reads hold 0 outside IDs. Its page holds 921 rows, and the 500 inside IDs fill the batch.
- The access reads run last, because their new assignments change the scope of the scoped identity.
- The three writes are recorded only. The design rule of section 5 keeps them outside the read gate.
- The write fixture sits in the Postgres suite. Its numbers come from one Postgres container, not from the review stack.
- The quiet window held no empty machine. At the start, `docker ps` listed 13 containers: `cc-s1v1-fix-pg`, the seven `cc-phase2-*` containers, two `cc7-*` containers, `cc-export-review-7b9727b3`, `cc-b9-redis-fb647affe6a2`, and `cc-b9dev-f701a7a7`. The load average was 1.02 on 32 cores. At the end, `docker ps` listed 6 containers and the load average was 1.90 on 32 cores.
- The safety guard blocked the removal and the stop of the disposable `cc-s1v1-fix-pg` container. The container remains running.
- `prettier --write` collapsed the `sessions` array of `scoped-stream-timing-tech-lee.json` onto one line. No number changed.
- No live Google call runs in either timing run. Both use the pinned mock stack.
- The slowest write p95 is 2024.69 ms at publish-rename.
