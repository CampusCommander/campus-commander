# Shared entity kit timing: before and after

## Result

All 14 timed operations pass the owner gate of 1,000 ms. The slowest p95 is 25.91 ms at grid page miss for devices.
The browse walk finds no kit regression. Fifteen steps pass, and C12 matches every fixed count and sum. C14 and C15 fail the same in-sync request check before and after the kit.

## Method

The tool is `api-e2e/entity-kit-timing.mjs`. It runs behind the `CC_ENTITY_KIT_TIMING=1` hook on the `api-e2e:client-review-mock` target.
The target uses tier `medium` and admin-sdk-mock 0.6.0, with 7,000 devices and 6,703 users.

Each operation takes 10 warm-up rounds and 200 timed samples. The p95 is sample 190 of the sorted 200 samples.
The design rule was each p95 at most 1.10 times its before value, per [design section 8](../../research/shared-entity-kit-technical-design.md). The owner gate of 2026-12-07 is 1,000 ms for each p95.

## Records

| Record | Commit     | Date       | Mock  | Entities                   | Node     | CPU                 |
| ------ | ---------- | ---------- | ----- | -------------------------- | -------- | ------------------- |
| Before | `833127f0` | 2026-12-06 | 0.6.0 | 7,000 devices, 6,703 users | v24.19.0 | AMD Ryzen 9 9950X3D |
| After  | `7728d09b` | 2026-12-07 | 0.6.0 | 7,000 devices, 6,703 users | v24.19.0 | AMD Ryzen 9 9950X3D |

The after record is run 1. The repeat pair is the second run of each commit.

## Comparison

| Operation         | Entity  | Before p95 (ms) | After p95 (ms) | Ratio | Result |
| ----------------- | ------- | --------------- | -------------- | ----- | ------ |
| grid-page-miss    | devices | 24.29           | 25.91          | 1.07  | Pass   |
| grid-page-miss    | users   | 22.93           | 25.54          | 1.11  | Pass   |
| grid-page-hit     | devices | 9.44            | 9.69           | 1.03  | Pass   |
| grid-page-hit     | users   | 9.10            | 9.92           | 1.09  | Pass   |
| row-reads         | devices | 16.79           | 16.29          | 0.97  | Pass   |
| row-reads         | users   | 18.12           | 19.29          | 1.06  | Pass   |
| selection-change  | devices | 7.11            | 6.96           | 0.98  | Pass   |
| selection-change  | users   | 6.24            | 6.63           | 1.06  | Pass   |
| selection-resolve | devices | 4.49            | 5.72           | 1.27  | Pass   |
| selection-resolve | users   | 4.41            | 5.37           | 1.22  | Pass   |
| stream-1          | devices | 1.17            | 1.24           | 1.06  | Pass   |
| stream-1          | users   | 1.14            | 1.10           | 0.96  | Pass   |
| stream-20         | devices | 2.98            | 3.09           | 1.04  | Pass   |
| stream-20         | users   | 2.93            | 3.31           | 1.13  | Pass   |

## Repeat pair

| Operation         | Entity  | Before 2 p95 (ms) | After 2 p95 (ms) | Ratio |
| ----------------- | ------- | ----------------- | ---------------- | ----- |
| grid-page-miss    | users   | 25.99             | 23.50            | 0.90  |
| selection-resolve | devices | 4.82              | 4.93             | 1.02  |
| selection-resolve | users   | 4.78              | 4.79             | 1.00  |
| stream-20         | users   | 2.81              | 3.02             | 1.07  |

These four rows exceed the 1.10 ratio in run 1. Each stays within it in the repeat pair.

## Browse walk

Device items are the completion items of `docs/workflows/device-browsing.md`. User items are the completion items of `docs/workflows/user-management.md`. Fleet items are the completion items of `docs/workflows/fleet-status.md`.

| Step | Action                                                    | Workflow item             | Result                                                                   |
| ---- | --------------------------------------------------------- | ------------------------- | ------------------------------------------------------------------------ |
| C1   | Sign in, connect Google, open both grids.                 | Device 1, 5. User 1       | Pass                                                                     |
| C2   | Refresh Devices and Refresh Users.                        | Device 1. User 1          | Pass                                                                     |
| C3   | Show and hide columns. Filter from a header.              | Device 1, 6               | Pass                                                                     |
| C4   | Filter each field type and clear filters.                 | Device 2                  | Pass                                                                     |
| C5   | Open details, Next device, return.                        | Device 3                  | Pass                                                                     |
| C6   | Show each battery class and a no-report device.           | Device 4                  | Pass                                                                     |
| C7   | Show loading, no matches, offline, and stale.             | Device 5                  | Pass                                                                     |
| C8   | Select All, change filters, Show All Selected.            | Device 7                  | Pass                                                                     |
| C9   | Move to a later page, open, and return.                   | Device 8                  | Pass                                                                     |
| C10  | Group by three fields, select, Next device.               | Device 9                  | Pass                                                                     |
| C11  | Browse users, attribute filter, select, refresh, details. | User 1                    | Pass                                                                     |
| C12  | Fleet Status overview counts.                             | Fleet 1, 2, 3             | Pass for fixed counts and sums. Three Battery values are date-dependent. |
| C13  | Fleet Status drill-through links.                         | Fleet 1, 2, 3, 4          | Pass                                                                     |
| C14  | Device row update during a refresh.                       | Device 1, removal rule    | Fail before and after the kit. The row read lands after the sync.        |
| C15  | User row update and Fleet Status drop.                    | User 1, Fleet 3           | Fail before and after the kit. The row read lands after the sync.        |
| C16  | Direct loads of four pages.                               | Device 1, User 1, Fleet 1 | Pass                                                                     |
| C17  | Clear faults and stop the stack.                          | Cleanup                   | Pass                                                                     |

C12: W3.2 expects Battery Normal 2,181, Replace soon 1,311, and Replace now 2,785. The walk observes 2,172, 1,317, and 2,788 on both commits. The walkthrough introduction states that the Battery classes count from today. It directs the reader to check the sums and equal counts, not the exact band values. All fixed counts and all sums equal their W3.2 values.

C14 and C15: the page sends no `by-ids` or `query` request inside the recorded sync interval. After the kit, the only row read is a device query 186.25 ms after sync end. The user query follows 228.78 ms after sync end. The before commit shows 194.68 ms and 204.53 ms.

The row removal, restoration, count changes, marker, and navigation count pass on both commits. The full sync publishes its completion event at the end of the run. The grid reloads rows after the sync ends. This is a finding before the kit, not a kit regression.

## Limits

- The timing covers no district scale and no browser timing. Design section 8 excludes both.
- No step is NOT VERIFIED.
- Live Google writes: not verified. The walk used the mock stack.
- The offline state of C7 used CDP network emulation. The context offline flag did not raise the banner.
- C15 removed the W12 admin, not the first unfiltered row. Only an admin removal drops every W12 count.
- C14 and C15 fail the in-sync request check before and after the kit. The row update arrives after the sync ends.
- C12 has three date-dependent Battery values. They equal the before-commit values and differ from the W3.2 snapshot by 9, 6, and 3 devices.
