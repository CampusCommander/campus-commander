# OU-scoped access timing: the S1 section 5 record

## Result

All 51 gated operations pass the owner gate of 1,000 ms. The slowest p95 is 128.1 ms at access-roles for the access routes as administrator.
The scoped stream times one batch of 100 IDs at two session counts. The p95 is 7.43 ms at 20 sessions and 31.83 ms at 100 sessions.

The three writes of section 5 stay outside the gate. Their p95 values are 1182.61 ms at recompute-root, 1825.99 ms at publish-rename, 386.22 ms at role-save.
The three read checks of the build keep their p95 under 1,000 ms.

## Method

The read tool is `api-e2e/entity-kit-timing.mjs`. It runs behind the `CC_ENTITY_KIT_TIMING=1` hook on the `api-e2e:client-review-mock` target.
The target uses tier medium and admin-sdk-mock 0.6.0, with 7,000 devices and 6,703 users.
The scoped identity holds one Building Technician assignment on the subtree One to One. Its page holds 921 devices and 0 users.

Each read operation takes 10 warm-up rounds and 200 timed samples. The p95 is sample 190 of the sorted 200 samples.
The write tool is `deployment/postgres/access-timing.integration.mjs`. It runs on the `deployment:postgres-integration` target with `CC_ACCESS_TIMING=1`.
Each write takes 10 warm-ups and 200 samples. A run without the variable takes 1 warm-up and 3 samples.

The write fixture publishes a tree of 10,000 units, with 51 persons and 6 held actions on the root role.
The access reads run at the E4 maxima of 200 roles, 500 collections, and 50 assignments.

## Records

| Record                                | Commit     | Date       | Mock                         | Entities                   | Node     | CPU                                   |
| ------------------------------------- | ---------- | ---------- | ---------------------------- | -------------------------- | -------- | ------------------------------------- |
| entity-kit-timing.json                | `5bb93cf2` | 2026-12-10 | admin-sdk-mock 0.6.0, medium | 7,000 devices, 6,703 users | v24.19.0 | AMD Ryzen 9 9950X3D 16-Core Processor |
| grid-page-timing-administrator.json   | `5bb93cf2` | 2026-12-10 | admin-sdk-mock 0.6.0, medium | 7,000 devices, 6,703 users | v24.19.0 | AMD Ryzen 9 9950X3D 16-Core Processor |
| grid-page-timing-tech-lee.json        | `5bb93cf2` | 2026-12-10 | admin-sdk-mock 0.6.0, medium | 7,000 devices, 6,703 users | v24.19.0 | AMD Ryzen 9 9950X3D 16-Core Processor |
| export-timing-administrator.json      | `5bb93cf2` | 2026-12-10 | admin-sdk-mock 0.6.0, medium | 7,000 devices, 6,703 users | v24.19.0 | AMD Ryzen 9 9950X3D 16-Core Processor |
| export-timing-tech-lee.json           | `5bb93cf2` | 2026-12-10 | admin-sdk-mock 0.6.0, medium | 7,000 devices, 6,703 users | v24.19.0 | AMD Ryzen 9 9950X3D 16-Core Processor |
| feed-timing-administrator.json        | `5bb93cf2` | 2026-12-10 | admin-sdk-mock 0.6.0, medium | 7,000 devices, 6,703 users | v24.19.0 | AMD Ryzen 9 9950X3D 16-Core Processor |
| feed-timing-tech-lee.json             | `5bb93cf2` | 2026-12-10 | admin-sdk-mock 0.6.0, medium | 7,000 devices, 6,703 users | v24.19.0 | AMD Ryzen 9 9950X3D 16-Core Processor |
| scoped-read-timing-administrator.json | `5bb93cf2` | 2026-12-10 | admin-sdk-mock 0.6.0, medium | 7,000 devices, 6,703 users | v24.19.0 | AMD Ryzen 9 9950X3D 16-Core Processor |
| scoped-read-timing-tech-lee.json      | `5bb93cf2` | 2026-12-10 | admin-sdk-mock 0.6.0, medium | 7,000 devices, 6,703 users | v24.19.0 | AMD Ryzen 9 9950X3D 16-Core Processor |
| scoped-stream-timing-tech-lee.json    | `5bb93cf2` | 2026-12-10 | admin-sdk-mock 0.6.0, medium | 7,000 devices, 6,703 users | v24.19.0 | AMD Ryzen 9 9950X3D 16-Core Processor |
| access-read-timing.json               | `5bb93cf2` | 2026-12-10 | admin-sdk-mock 0.6.0, medium | 7,000 devices, 6,703 users | v24.19.0 | AMD Ryzen 9 9950X3D 16-Core Processor |
| access-write-timing.json              | `5bb93cf2` | 2026-12-10 | Postgres 18.6                | 10000 units, 51 persons    | v24.19.0 | AMD Ryzen 9 9950X3D 16-Core Processor |

The commit column names the timing head. Later commits touch only this folder and `docs/document-index.csv`.

## Gated reads

| Operation                | Entity  | Identity      | Record                                | p50 ms | p95 ms | Result |
| ------------------------ | ------- | ------------- | ------------------------------------- | ------ | ------ | ------ |
| grid-page-miss           | devices | administrator | entity-kit-timing.json                | 21.55  | 26.58  | Pass   |
| grid-page-miss           | users   | administrator | entity-kit-timing.json                | 20.77  | 25.77  | Pass   |
| grid-page-miss           | devices | administrator | grid-page-timing-administrator.json   | 21.62  | 24.02  | Pass   |
| grid-page-miss           | users   | administrator | grid-page-timing-administrator.json   | 21.05  | 25.08  | Pass   |
| grid-page-miss           | devices | tech-lee      | grid-page-timing-tech-lee.json        | 11.42  | 13.61  | Pass   |
| grid-page-miss           | users   | tech-lee      | grid-page-timing-tech-lee.json        | 6.47   | 7.67   | Pass   |
| grid-page-hit            | devices | administrator | entity-kit-timing.json                | 8.54   | 10.29  | Pass   |
| grid-page-hit            | users   | administrator | entity-kit-timing.json                | 9.01   | 10.68  | Pass   |
| grid-page-hit            | devices | administrator | grid-page-timing-administrator.json   | 8.36   | 11.19  | Pass   |
| grid-page-hit            | users   | administrator | grid-page-timing-administrator.json   | 8.79   | 10.96  | Pass   |
| grid-page-hit            | devices | tech-lee      | grid-page-timing-tech-lee.json        | 8.06   | 9.45   | Pass   |
| grid-page-hit            | users   | tech-lee      | grid-page-timing-tech-lee.json        | 5.97   | 7.03   | Pass   |
| scoped-row-reads         | devices | administrator | scoped-read-timing-administrator.json | 15.24  | 17.42  | Pass   |
| scoped-row-reads         | users   | administrator | scoped-read-timing-administrator.json | 17.58  | 21.27  | Pass   |
| scoped-row-reads         | devices | tech-lee      | scoped-read-timing-tech-lee.json      | 12.79  | 15.68  | Pass   |
| row-reads                | devices | administrator | entity-kit-timing.json                | 16.04  | 19.18  | Pass   |
| row-reads                | users   | administrator | entity-kit-timing.json                | 18.2   | 20.49  | Pass   |
| scoped-org-units         | devices | administrator | scoped-read-timing-administrator.json | 6.88   | 8      | Pass   |
| scoped-org-units         | users   | administrator | scoped-read-timing-administrator.json | 6.57   | 7.73   | Pass   |
| scoped-org-units         | devices | tech-lee      | scoped-read-timing-tech-lee.json      | 4.07   | 4.54   | Pass   |
| scoped-fleet-status      | devices | administrator | scoped-read-timing-administrator.json | 11.46  | 12.79  | Pass   |
| scoped-fleet-status      | users   | administrator | scoped-read-timing-administrator.json | 7.39   | 8.32   | Pass   |
| scoped-fleet-status      | devices | tech-lee      | scoped-read-timing-tech-lee.json      | 6.35   | 7.83   | Pass   |
| scoped-selection-change  | devices | administrator | scoped-read-timing-administrator.json | 6.62   | 8.91   | Pass   |
| scoped-selection-change  | users   | administrator | scoped-read-timing-administrator.json | 6.31   | 8.47   | Pass   |
| scoped-selection-change  | devices | tech-lee      | scoped-read-timing-tech-lee.json      | 4.86   | 5.65   | Pass   |
| scoped-selection-resolve | devices | administrator | scoped-read-timing-administrator.json | 5.18   | 6.05   | Pass   |
| scoped-selection-resolve | users   | administrator | scoped-read-timing-administrator.json | 5.01   | 5.88   | Pass   |
| scoped-selection-resolve | devices | tech-lee      | scoped-read-timing-tech-lee.json      | 4.93   | 5.59   | Pass   |
| selection-change         | devices | administrator | entity-kit-timing.json                | 6.13   | 6.87   | Pass   |
| selection-change         | users   | administrator | entity-kit-timing.json                | 5.83   | 6.53   | Pass   |
| selection-resolve        | devices | administrator | entity-kit-timing.json                | 4.57   | 5.21   | Pass   |
| selection-resolve        | users   | administrator | entity-kit-timing.json                | 4.51   | 5.04   | Pass   |
| stream-1                 | devices | administrator | entity-kit-timing.json                | 0.88   | 1.05   | Pass   |
| stream-1                 | users   | administrator | entity-kit-timing.json                | 0.84   | 1      | Pass   |
| stream-20                | devices | administrator | entity-kit-timing.json                | 2.23   | 3.03   | Pass   |
| stream-20                | users   | administrator | entity-kit-timing.json                | 2.21   | 3.29   | Pass   |
| scoped-stream-20         | devices | tech-lee      | scoped-stream-timing-tech-lee.json    | 5.81   | 7.43   | Pass   |
| scoped-stream-100        | devices | tech-lee      | scoped-stream-timing-tech-lee.json    | 24.38  | 31.83  | Pass   |
| feed-open                | devices | administrator | feed-timing-administrator.json        | 9.18   | 10.36  | Pass   |
| feed-open                | devices | tech-lee      | feed-timing-tech-lee.json             | 9.88   | 10.99  | Pass   |
| feed-event               | devices | administrator | feed-timing-administrator.json        | 0.96   | 1.1    | Pass   |
| feed-event               | devices | tech-lee      | feed-timing-tech-lee.json             | 1.57   | 2.68   | Pass   |
| export-receipt           | devices | administrator | export-timing-administrator.json      | 86.24  | 102.95 | Pass   |
| export-receipt           | devices | tech-lee      | export-timing-tech-lee.json           | 38.03  | 49.92  | Pass   |
| access-roles             | -       | administrator | access-read-timing.json               | 111.48 | 128.1  | Pass   |
| access-collections       | -       | administrator | access-read-timing.json               | 15.5   | 18.42  | Pass   |
| access-assignments       | -       | administrator | access-read-timing.json               | 3.25   | 3.87   | Pass   |
| access-org-units         | -       | administrator | access-read-timing.json               | 5.33   | 6.19   | Pass   |
| access-me                | -       | administrator | access-read-timing.json               | 2.88   | 3.14   | Pass   |
| access-me                | -       | tech-lee      | access-read-timing.json               | 3.35   | 3.75   | Pass   |

## Writes

| Operation      | Samples | p50 ms | p95 ms  | Counts                           | Result   |
| -------------- | ------- | ------ | ------- | -------------------------------- | -------- |
| recompute-root | 200     | 939.37 | 1182.61 | 10000 units, 6 actions, 1 person | Recorded |
| publish-rename | 200     | 1717.4 | 1825.99 | 10000 units, 1 renamed unit      | Recorded |
| role-save      | 200     | 229.12 | 386.22  | 50 assignees, 3 actions          | Recorded |

## Read checks of the build

The Postgres suite prints a line for each of its three read timing checks. These are its lines:

```
T1 visible p50=0.49ms p95=0.62ms hidden p50=0.47ms p95=0.55ms
T1 the continuation and the version read keep p95 under 1,000 ms: pass (authenticate p50 2.6 ms, p95 2.8 ms; principalVersions p50 0.5 ms, p95 0.6 ms; 40 samples each)
T1 review of the full set: p50 1.8 ms, p95 1.9 ms: pass
```

## Mutations

Each guard was dropped in a scratch copy at `5bb93cf2`, and the guard's test then failed.
The scratch copies live outside the repository. The timing tool and its test file are unchanged
in the worktree.

| Guard                      | Mutation in the scratch copy                                                       | Check that failed                                                                                                                                                             |
| -------------------------- | ---------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| T1 the scoped row reads    | `verifyRowReads` answers on the status alone and accepts any row set               | T1 the scoped read pass times the five operations of both entities and fails on a leaked row                                                                                  |
| T2 the scoped read sample  | The clock starts above the 401 retry loop, so a repeat falls inside the span       | T2 a scoped read sample covers its request only, with 200 samples for each run entity                                                                                         |
| T3 the stream reader count | The reader count answers 1 whatever the operation asks                             | T3 the reader count of one stream operation opens exactly that many readers                                                                                                   |
| T4 the reader session      | Every scoped reader shares one session object and one cookie                       | T4 every scoped reader holds its own session, and an outside frame at a reader fails the pass                                                                                 |
| T5 the E4 maximum          | The pass seeds the current role count as its limit instead of the E4 maximum       | T5 a limit answer before the E4 maximum, or a short list after it, fails the access read pass and T5 the access read pass reaches each E4 limit before its first timed sample |
| T6 the record guard        | Both refusals of the record guard return without an error                          | T6 each new record passes the record guard and refuses a customer, a mail address, a URL, and a path                                                                          |
| T7 the branch order        | The access read runs before the scoped stream and the scoped reads                 | T7 the medium branch runs the access read last, after the scoped stream and the scoped reads                                                                                  |
| P1 the recompute           | The sample deletes the path rows of the root principal instead of recomputing them | P1 the recompute of one root collection writes 60,000 rows                                                                                                                    |
| P2 the hierarchy publish   | The sample republishes the tree it published in the fixture                        | P2 the publish of one renamed unit steps the revision by one                                                                                                                  |
| P3 the role save           | The sample writes the role row only and leaves the 50 assignee counters            | P3 the role save reaches all 50 assignees                                                                                                                                     |
| P4 the counts switch       | The counts switch answers the CI pair under `CC_ACCESS_TIMING=1`                   | P4 the counts switch decides the samples and the record                                                                                                                       |

The T1, T2, and T3 mutations ran in one pass, and the T3 mutation also failed T4, which reads the
same reader count. The T4 row above comes from a pass that dropped the T4 guard alone.

## Limits

- The scoped stream skipped the user entity, because the identity page holds no user row of the chosen subtree.
- The scoped row reads of the administrator hold no outside ID, because its page holds every row. The outside half is empty for that identity.
- The access reads run last, because their new assignments change the scope of the scoped identity.
- The three writes are recorded only. The design rule of section 5 keeps them outside the read gate.
- The write fixture sits in the Postgres suite. Its numbers come from one Postgres container, not from the review stack.
- The plan asks for `docker ps` and the load average at the start and the end of each timing run. This run recorded neither at its start. At its end, `docker ps` listed 5 containers and the load average was 3.93 on 32 cores.
- No live Google call runs in either timing run. Both use the pinned mock stack.
- The slowest write p95 is 1825.99 ms at publish-rename.
