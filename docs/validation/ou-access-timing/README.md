# OU-scoped access timing: the S1 section 5 record

## Result

All 51 gated operations pass the owner gate of 1,000 ms. The slowest p95 is 135.76 ms at access-roles for the access routes as administrator.
The scoped stream times one batch of 100 IDs at two session counts. The p95 is 7.43 ms at 20 sessions and 31.19 ms at 100 sessions.

The three writes of section 5 stay outside the gate. Their p95 values are 1250.96 ms at recompute-root, 1951.27 ms at publish-rename, 245.56 ms at role-save.
The three read checks of the build keep their p95 under 1,000 ms.

## Method

The read tool is `api-e2e/entity-kit-timing.mjs`. It runs behind the `CC_ENTITY_KIT_TIMING=1` hook on the `api-e2e:client-review-mock` target.
The target uses tier medium and admin-sdk-mock 0.6.0, with 7,000 devices and 6,703 users.
The scoped identity holds one Building Technician assignment on the subtree /Chrome Devices/Hughes Academy/One to One. Its page holds 921 devices and 0 users.

Each read operation takes 10 warm-up rounds and 200 timed samples. The p95 is sample 190 of the sorted 200 samples.
The write tool is `deployment/postgres/access-timing.integration.mjs`. It runs on the `deployment:postgres-integration` target with `CC_ACCESS_TIMING=1`.
Each write takes 10 warm-ups and 200 samples. A run without the variable takes 1 warm-up and 3 samples.

The write fixture publishes a tree of 10,000 units, with 51 persons and 6 held actions on the root role.
The access reads run at the E4 maxima of 200 roles, 500 collections, and 50 assignments.

## Records

| Record | Commit | Date | Mock | Entities | Node | CPU |
| ---------------------------------- | ---------- | ---------- | ------------ | ---------------------- | --------- | ---------------------------- |
| entity-kit-timing.json | `16a7381e` | 2026-12-10 | admin-sdk-mock 0.6.0, medium | 7,000 devices, 6,703 users | v24.19.0 | AMD Ryzen 9 9950X3D 16-Core Processor |
| grid-page-timing-administrator.json | `16a7381e` | 2026-12-10 | admin-sdk-mock 0.6.0, medium | 7,000 devices, 6,703 users | v24.19.0 | AMD Ryzen 9 9950X3D 16-Core Processor |
| grid-page-timing-tech-lee.json | `16a7381e` | 2026-12-10 | admin-sdk-mock 0.6.0, medium | 7,000 devices, 6,703 users | v24.19.0 | AMD Ryzen 9 9950X3D 16-Core Processor |
| export-timing-administrator.json | `16a7381e` | 2026-12-10 | admin-sdk-mock 0.6.0, medium | 7,000 devices, 6,703 users | v24.19.0 | AMD Ryzen 9 9950X3D 16-Core Processor |
| export-timing-tech-lee.json | `16a7381e` | 2026-12-10 | admin-sdk-mock 0.6.0, medium | 7,000 devices, 6,703 users | v24.19.0 | AMD Ryzen 9 9950X3D 16-Core Processor |
| feed-timing-administrator.json | `16a7381e` | 2026-12-10 | admin-sdk-mock 0.6.0, medium | 7,000 devices, 6,703 users | v24.19.0 | AMD Ryzen 9 9950X3D 16-Core Processor |
| feed-timing-tech-lee.json | `16a7381e` | 2026-12-10 | admin-sdk-mock 0.6.0, medium | 7,000 devices, 6,703 users | v24.19.0 | AMD Ryzen 9 9950X3D 16-Core Processor |
| scoped-read-timing-administrator.json | `16a7381e` | 2026-12-10 | admin-sdk-mock 0.6.0, medium | 7,000 devices, 6,703 users | v24.19.0 | AMD Ryzen 9 9950X3D 16-Core Processor |
| scoped-read-timing-tech-lee.json | `16a7381e` | 2026-12-10 | admin-sdk-mock 0.6.0, medium | 7,000 devices, 6,703 users | v24.19.0 | AMD Ryzen 9 9950X3D 16-Core Processor |
| scoped-stream-timing-tech-lee.json | `16a7381e` | 2026-12-10 | admin-sdk-mock 0.6.0, medium | 7,000 devices, 6,703 users | v24.19.0 | AMD Ryzen 9 9950X3D 16-Core Processor |
| access-read-timing.json | `16a7381e` | 2026-12-10 | admin-sdk-mock 0.6.0, medium | 7,000 devices, 6,703 users | v24.19.0 | AMD Ryzen 9 9950X3D 16-Core Processor |
| access-write-timing.json | `16a7381e` | 2026-12-10 | Postgres 18.6 | 10000 units, 51 persons | v24.19.0 | AMD Ryzen 9 9950X3D 16-Core Processor |

The commit column names the timing head. Later commits touch only this folder and `docs/document-index.csv`.

## Gated reads

| Operation | Entity | Identity | Record | p50 ms | p95 ms | Result |
| ---------------------- | -------- | -------------- | ---------------------------------- | ------- | ------- | ------ |
| grid-page-miss | devices | administrator | entity-kit-timing.json | 22.43 | 26.26 | Pass |
| grid-page-miss | users | administrator | entity-kit-timing.json | 21.77 | 28.14 | Pass |
| grid-page-miss | devices | administrator | grid-page-timing-administrator.json | 21.51 | 25.77 | Pass |
| grid-page-miss | users | administrator | grid-page-timing-administrator.json | 21.23 | 24.51 | Pass |
| grid-page-miss | devices | tech-lee | grid-page-timing-tech-lee.json | 10.65 | 12.83 | Pass |
| grid-page-miss | users | tech-lee | grid-page-timing-tech-lee.json | 6.09 | 7.11 | Pass |
| grid-page-hit | devices | administrator | entity-kit-timing.json | 9.01 | 11.15 | Pass |
| grid-page-hit | users | administrator | entity-kit-timing.json | 9.6 | 11.28 | Pass |
| grid-page-hit | devices | administrator | grid-page-timing-administrator.json | 8.27 | 9.9 | Pass |
| grid-page-hit | users | administrator | grid-page-timing-administrator.json | 8.76 | 10.41 | Pass |
| grid-page-hit | devices | tech-lee | grid-page-timing-tech-lee.json | 8.03 | 9.58 | Pass |
| grid-page-hit | users | tech-lee | grid-page-timing-tech-lee.json | 5.86 | 7.19 | Pass |
| scoped-row-reads | devices | administrator | scoped-read-timing-administrator.json | 15.05 | 17.22 | Pass |
| scoped-row-reads | users | administrator | scoped-read-timing-administrator.json | 17.44 | 20.06 | Pass |
| scoped-row-reads | devices | tech-lee | scoped-read-timing-tech-lee.json | 11.99 | 13.77 | Pass |
| row-reads | devices | administrator | entity-kit-timing.json | 15.39 | 18.06 | Pass |
| row-reads | users | administrator | entity-kit-timing.json | 17.94 | 20.73 | Pass |
| scoped-org-units | devices | administrator | scoped-read-timing-administrator.json | 6.38 | 7.22 | Pass |
| scoped-org-units | users | administrator | scoped-read-timing-administrator.json | 6 | 6.76 | Pass |
| scoped-org-units | devices | tech-lee | scoped-read-timing-tech-lee.json | 4.01 | 4.57 | Pass |
| scoped-fleet-status | devices | administrator | scoped-read-timing-administrator.json | 11.32 | 12.68 | Pass |
| scoped-fleet-status | users | administrator | scoped-read-timing-administrator.json | 7.34 | 8.3 | Pass |
| scoped-fleet-status | devices | tech-lee | scoped-read-timing-tech-lee.json | 5.81 | 6.58 | Pass |
| scoped-selection-change | devices | administrator | scoped-read-timing-administrator.json | 5.78 | 6.52 | Pass |
| scoped-selection-change | users | administrator | scoped-read-timing-administrator.json | 5.5 | 6.3 | Pass |
| scoped-selection-change | devices | tech-lee | scoped-read-timing-tech-lee.json | 4.8 | 5.67 | Pass |
| scoped-selection-resolve | devices | administrator | scoped-read-timing-administrator.json | 4.6 | 6.03 | Pass |
| scoped-selection-resolve | users | administrator | scoped-read-timing-administrator.json | 4.55 | 5.8 | Pass |
| scoped-selection-resolve | devices | tech-lee | scoped-read-timing-tech-lee.json | 4.8 | 5.75 | Pass |
| selection-change | devices | administrator | entity-kit-timing.json | 6.21 | 7.81 | Pass |
| selection-change | users | administrator | entity-kit-timing.json | 5.87 | 7.61 | Pass |
| selection-resolve | devices | administrator | entity-kit-timing.json | 4.6 | 5.36 | Pass |
| selection-resolve | users | administrator | entity-kit-timing.json | 4.52 | 5.21 | Pass |
| stream-1 | devices | administrator | entity-kit-timing.json | 0.89 | 0.98 | Pass |
| stream-1 | users | administrator | entity-kit-timing.json | 0.86 | 1 | Pass |
| stream-20 | devices | administrator | entity-kit-timing.json | 2.36 | 3.36 | Pass |
| stream-20 | users | administrator | entity-kit-timing.json | 2.37 | 3.13 | Pass |
| scoped-stream-20 | devices | tech-lee | scoped-stream-timing-tech-lee.json | 5.76 | 7.43 | Pass |
| scoped-stream-100 | devices | tech-lee | scoped-stream-timing-tech-lee.json | 24.38 | 31.19 | Pass |
| feed-open | devices | administrator | feed-timing-administrator.json | 8.1 | 9.6 | Pass |
| feed-open | devices | tech-lee | feed-timing-tech-lee.json | 9.58 | 11.43 | Pass |
| feed-event | devices | administrator | feed-timing-administrator.json | 0.83 | 1.01 | Pass |
| feed-event | devices | tech-lee | feed-timing-tech-lee.json | 1.69 | 2.79 | Pass |
| export-receipt | devices | administrator | export-timing-administrator.json | 84.14 | 100.79 | Pass |
| export-receipt | devices | tech-lee | export-timing-tech-lee.json | 36.94 | 54.99 | Pass |
| access-roles | - | administrator | access-read-timing.json | 114.33 | 135.76 | Pass |
| access-collections | - | administrator | access-read-timing.json | 16.15 | 18.52 | Pass |
| access-assignments | - | administrator | access-read-timing.json | 3.46 | 4.28 | Pass |
| access-org-units | - | administrator | access-read-timing.json | 5.61 | 6.42 | Pass |
| access-me | - | administrator | access-read-timing.json | 3.04 | 4.17 | Pass |
| access-me | - | tech-lee | access-read-timing.json | 3.57 | 4 | Pass |

## Writes

| Operation | Samples | p50 ms | p95 ms | Counts | Result |
| ---------------- | -------- | ------- | ------- | ---------------------------------------- | -------- |
| recompute-root | 200 | 996.24 | 1250.96 | 10000 units, 6 actions, 1 person | Recorded |
| publish-rename | 200 | 1731.1 | 1951.27 | 10000 units, 1 renamed unit | Recorded |
| role-save | 200 | 210.81 | 245.56 | 50 assignees, 3 actions | Recorded |

## Read checks of the build

```
check T1 the visible job read keeps its p95 under a second for a visible and a hidden job: pass
check T1 the continuation and the version read keep p95 under 1,000 ms: pass (authenticate p50 2.6 ms, p95 3.2 ms; principalVersions p50 0.5 ms, p95 0.6 ms; 40 samples each)
check T1 the review of the full set keeps p95 under 1,000 ms: pass
```

## Limits

- The scoped stream skipped the user entity, because the identity page holds no user row of the chosen subtree.
- The scoped row reads of the administrator hold no outside ID, because its page holds every row. The outside half is empty for that identity.
- The access reads run last, because their new assignments change the scope of the scoped identity.
- The three writes are recorded only. The design rule of section 5 keeps them outside the read gate.
- The write fixture sits in the Postgres suite. Its numbers come from one Postgres container, not from the review stack.
- The quiet window was not met. `docker ps` listed twelve containers of other review stacks, and the load average was 1.78 on 32 cores. The run went ahead, as the plan allows.
- No live Google call runs in either timing run. Both use the pinned mock stack.
- The slowest write p95 is 1951.27 ms at publish-rename.

