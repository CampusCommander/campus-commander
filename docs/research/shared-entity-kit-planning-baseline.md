# Shared entity kit: planning baseline

Planning baseline · Campus Commander · 2026-12-06

Status: the owner answered Q1 to Q5 on 2026-12-06 (section 8). The [technical design](shared-entity-kit-technical-design.md) applies the answers and holds the card plan.
Batch row: K1, "AR-6, CQ-2 entity kit", in the batch plan of the evaluation fan-out. That plan stays outside the repository.
Repository base: `origin/main` at `2bfb961` (PR #362). Every `path:line` citation names that commit.

Reading guide:

- [Owner direction](#1-owner-direction) and [vocabulary](#2-vocabulary)
- [Duplication inventory](#3-duplication-inventory)
- [What OU-scoped access needs](#4-what-ou-scoped-access-s1-needs-from-the-kit) and [what a third entity needs](#5-what-a-third-entity-needs)
- [Interfaces with planned work](#6-interfaces-with-planned-work) and [proposed defaults](#7-proposed-defaults)
- [Owner questions](#8-owner-questions) and the [card plan](#9-card-plan)

## 1. Owner direction

| Date       | Direction                                                                                                     | Source                                               |
| ---------- | ------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------- |
| 2026-10-05 | The owner warned against designing "curtains for a dog house."                                                | `docs/current-work.md:763`                           |
| 2026-11-29 | Batch question 2, the entity kit. Answer, verbatim: "2) After". The kit starts after the first fan-out slice. | `docs/current-work.md:744`                           |
| 2026-11-30 | OU6: "Start S1 after the shared entity kit K1, so the scope test is written once in the shared kit."          | `docs/workflows/ou-scoped-access.md:39`              |
| 2026-11-30 | Scheduled sync SS5: the scheduled sync is the refresh slice of the fan-out pipeline, after card B9.           | `docs/research/fleet-status-technical-design.md:138` |
| 2026-12-04 | The owner signed off the first fan-out slice (SO-1).                                                          | `docs/current-work.md:103`                           |
| 2026-12-06 | Owner: "A". Option A: after the Fleet Status sign-off, build the shared entity kit, then OU-scoped access.    | Main chat                                            |

Reading: the owner placed the kit in the plan twice. This baseline fixes its scope and its order, and it asks only the expensive questions.

Evaluation sources: AR-6, AR-14, and CQ-2 of the 2026-11-29 evaluation, and item 2 of its report.
The evaluation stays outside the repository.
AR-6 recommends a typed kit keyed by an entity descriptor. AR-14 recommends the scope predicate inside that kit.

Entity cache decision D14 (`docs/superpowers/specs/2026-10-06-entity-cache-decisions.md:125-130`) scoped the first build to device-only code.
It forbids abstract base classes, a generic repository, and a plugin registry. The kit amends D14 for the second and later entities.

## 2. Vocabulary

| Term              | Meaning                                                                                                   |
| ----------------- | --------------------------------------------------------------------------------------------------------- |
| Entity kit        | The shared modules that serve every browsable Google entity. This document uses no other name for it.     |
| Entity descriptor | One typed object per entity: table, ID column, column map, predicates, sort, scope column, and options.   |
| Entity slice      | The code of one entity, for example `api/src/app/users/`.                                                 |
| Twin              | Two files or SQL functions, one per entity, that do the same job.                                         |
| Read path         | Grid page, count, ID list, row reads by ID, detail, OU list, selection, refresh dispatch, and the stream. |
| Scope slot        | A kit parameter that carries the scope of the caller. Today it holds full access and changes nothing.     |
| Scope revision    | The per-person counter of the OU design. Each recompute of the scope paths increments it.                 |
| Coverage          | The OU design answer for one person and one action: `all`, `scoped`, or none.                             |
| Similarity        | The share of lines that match after a name swap. Section 3.1 states the method.                           |

## 3. Duplication inventory

### 3.1 Method

A script swapped `device` and `user` (all cases and plurals) for one neutral word and dropped blank lines.
Python `difflib` then matched the lines of each twin pair. Similarity is 2 × matching lines ÷ (lines A + lines B).
The evaluation used a different tool. Its numbers differ by 1 to 2 points (refresh 98%, pager 96%, domain refresh 88%).

The script read a `git archive` of `origin/main`. It changed no repository file.

### 3.2 Summary by layer

| Layer                         | Twin pairs | Device lines | User lines | Matching lines | Range of similarity | Kit candidate  |
| ----------------------------- | ---------- | ------------ | ---------- | -------------- | ------------------- | -------------- |
| API read path                 | 9          | 2,574        | 2,889      | 1,662          | 50% to 98%          | Yes            |
| Frontend browse code          | 22         | 6,631        | 7,869      | 3,062          | 19% to 100%         | Data layer     |
| Contracts                     | 1          | 682          | 1,240      | 171            | 19%                 | Small part     |
| Worker full sync              | 1          | 500          | 218        | 190            | 56%                 | No (section 6) |
| SQL twin functions            | 16         | 613          | 436        | 321            | 17% to 100%         | Read gate      |
| Google readers                | 1          | 1,465        | 1,146      | 300            | 24%                 | No             |
| Tests (API, frontend, worker) | 23         | 11,850       | 10,449     | 2,065          | 4% to 76%           | Section 3.10   |

About 5,400 lines of user code repeat a device line after the name swap. Tests add about 2,000 more.
The user slices added 47,373 lines in 117 files under `api/src/app/users` and `frontend/src/app/users` since `7e7e81e`.

### 3.3 API read path

| Twin pair (`api/src/app/`)                                               | Lines     | Similarity | What differs                                                                                                                               |
| ------------------------------------------------------------------------ | --------- | ---------- | ------------------------------------------------------------------------------------------------------------------------------------------ |
| `devices/device-refresh.ts`, `users/user-refresh.ts`                     | 122, 122  | 98%        | One comment. Same claim, dispatch, and 120-second in-flight rule.                                                                          |
| `devices/device-pager.ts`, `users/user-pager.ts`                         | 289, 275  | 94%        | Device key adds `group` (`:56`). Device rows add the support date (`:155-163`). User rows add `recordVersion` (`users/user-pager.ts:156`). |
| `devices/device-domain-refresh.ts`, `users/user-domain-refresh.ts`       | 103, 103  | 87%        | Type names and comments only.                                                                                                              |
| `devices/device-selection-refresh.ts`, `users/user-selection-refresh.ts` | 136, 135  | 81%        | Type names only. Same 100,000 cap (`devices/device-selection-refresh.ts:20`).                                                              |
| `devices/device-stream.ts`, `users/user-stream.ts`                       | 136, 167  | 71%        | Users add `schema-change` and an entity filter. Event names differ (section 3.4).                                                          |
| `devices/device-selection.ts`, `users/user-selection.ts`                 | 244, 190  | 63%        | Devices add group terms and `selectGroup` operations (`api/src/app/devices/device-selection.ts:148-168`).                                  |
| `devices/devices.controller.ts`, `users/users.controller.ts`             | 290, 388  | 61%        | Same 13 browse routes. Devices add `POST groups` (`:139`). Users add 9 attribute routes (`:238-378`).                                      |
| `devices/devices.service.ts`, `users/users.service.ts`                   | 654, 1011 | 53%        | Same browse methods (`page`, `rowsById`, `freshness`, `selection`, `orgUnits`). Users add attribute previews and plans.                    |
| `devices/device-query.ts`, `users/user-query.ts`                         | 600, 498  | 50%        | Same SQL builder shape. Column maps differ. Devices add grouping and battery order. Users add custom attribute predicates.                 |

The shared SQL hooks sit at the same place in each query builder:

- `deviceWhere` at `api/src/app/devices/device-query.ts:175-189`, `userWhere` at `api/src/app/users/user-query.ts:164-177`.
- Page and count: `device-query.ts:199-216`, `user-query.ts:185-202`. Stale IDs: `:219-232` and `:205-218`, each with `LIMIT 100000`.
- ID list for the query cache: `device-query.ts:235-247`, `user-query.ts:221-232`. Rows by ID: `:263` and `:245`. Detail: `:323` and `:310`.
- OU list: `device-query.ts:381`, `user-query.ts:363`. Fleet Status counts: `device-query.ts:393` and `user-query.ts:378`. Selection SQL: `device-query.ts:447-600` and `user-query.ts:395-498`.
- Query cache key: `queryHash` at `api/src/app/devices/device-pager.ts:43-60`, `userQueryHash` at `api/src/app/users/user-pager.ts:43-59`.
- The key holds the principal ID and the permission version from `actor()` (`api/src/app/devices/devices.service.ts:121-123`).

### 3.4 SSE stream feeds

One endpoint, `GET /api/events` (`api/src/app/events/events.controller.ts:53`), carries the job feed, the device feed, and the users feed.
All entity events share one Redis channel per customer (`libs/application-contracts/src/lib/entity-cache.ts:60`).

| Item             | Devices                                                         | Users                                                                                                                                                                               |
| ---------------- | --------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Forward function | `deviceForward`, `api/src/app/devices/device-stream.ts:29-79`   | `userForward`, `api/src/app/users/user-stream.ts`                                                                                                                                   |
| Entity filter    | In the controller only (`events.controller.ts:109-118`)         | In the controller (`:126-133`) and again in the feed (`user-stream.ts:34-47`)                                                                                                       |
| Batch event      | `entity-batch` with `deviceIds`                                 | The channel field `deviceIds` holds user IDs (`libs/application-contracts/src/lib/entity-cache.ts:115-119`). The feed renames it `userIds` (`api/src/app/users/user-stream.ts:41`). |
| Full sync event  | `full-sync`                                                     | `user-full-sync` (`libs/application-contracts/src/lib/entity-cache.ts:123-126`)                                                                                                     |
| Extra event      | none                                                            | `schema-change`                                                                                                                                                                     |
| Open rule        | `deviceReadable`, `api/src/app/events/events-stream.ts:118-130` | `userReadable`, `:133-145`. Same rule with `users:read`.                                                                                                                            |

The open rules test `kind: 'district'`. The feeds forward every ID of a batch to every reader.

### 3.5 Read-triggered refresh and sync

- Each grid page read dispatches every stale ID of the result, up to 100,000. Devices: `api/src/app/devices/devices.service.ts:280-285`. Users: `api/src/app/users/users.service.ts:629-634`.
- The ID-list refresh runner is already shared: `worker/src/entity-sync.ts`. It branches per type: `deviceBatch` at `:193-283`, `userBatch` at `:284-344`.
- The full sync loops are twins at 56%: `worker/src/device-sync.ts:347-500` and `worker/src/user-sync.ts:87-218`.
- The user full sync imports its cancel, lease, and quota helpers from the device file (`worker/src/user-sync.ts:21-29`, defined at `device-sync.ts:58-311`).
- Kestra runs one shared refresh flow (`deployment/kestra/entity-sync.yaml`) and one full sync flow per entity.

### 3.6 Frontend

Users import nothing from `frontend/src/app/devices/` except one string: `DRILL_THROUGH_INVALID_TEXT` (`frontend/src/app/users/users.ts:35`).
Shared today: `auth.store`, `jobs/live-feeds`, `grid-column-menu`, `count-label`, and `expiry-clock`.

| Twin pair (`frontend/src/app/devices/`, `users/`)        | Lines      | Similarity | Note                                                                                                                                      |
| -------------------------------------------------------- | ---------- | ---------- | ----------------------------------------------------------------------------------------------------------------------------------------- |
| `device-refresh-messages.ts`, `user-refresh-messages.ts` | 63, 63     | 100%       | Identical after the name swap.                                                                                                            |
| `device-filter.css`, `user-filter.css`                   | 87, 100    | 93%        | Filter editor style.                                                                                                                      |
| `device-freshness.ts`, `user-freshness.ts`               | 52, 52     | 88%        | Stale banner rule.                                                                                                                        |
| `device-status-panel.ts`, `user-status-panel.ts`         | 78, 75     | 80%        | Grid status line.                                                                                                                         |
| `device-grid-options.ts`, `user-grid-options.ts`         | 170, 177   | 78%        | `HostedStatusPanel` at `:23` in both files.                                                                                               |
| `device-details-cell.ts`, `user-details-cell.ts`         | 69, 83     | 73%        | Drill to detail.                                                                                                                          |
| `device-filter.html`, `.ts`, and their user twins        | 519, 639   | 68%        | Filter editor. Users add attribute operators.                                                                                             |
| `device-selection.ts`, `user-selection.ts`               | 244, 354   | 56%        | Server-side selection providers at `frontend/src/app/devices/device-selection.ts:120` and `frontend/src/app/users/user-selection.ts:155`. |
| `device-row-refresh.ts`, `user-row-refresh.ts`           | 65, 69     | 52%        | Row reload after `entity-batch`.                                                                                                          |
| `device-filter-model.ts`, `user-filter-model.ts`         | 171, 346   | 43%        | `orgUnitTreePath` is the same function (`:169` and `:344`).                                                                               |
| `device-datasource.ts`, `user-datasource.ts`             | 288, 249   | 40%        | Server-side datasources at `:96` and `:196`. Devices add group loads.                                                                     |
| `device-grid.ts`, `user-grid.ts`                         | 923, 1171  | 40%        | Devices add row grouping (`:799-835`) and in-grid editing. Users add attribute cells.                                                     |
| `devices.store.ts`, `users.store.ts`                     | 1116, 1118 | 35%        | Feed handling at `devices.store.ts:459`, `:1000` and `users.store.ts:435-437`, `:853`.                                                    |
| `devices.ts`, `users.ts`                                 | 899, 895   | 29%        | Drill-through landing: `frontend/src/app/devices/devices.ts:568-665`, `frontend/src/app/users/users.ts:351-427`.                          |
| `device-columns.ts`, `user-columns.ts`                   | 449, 493   | 29%        | Column catalogs. Entity specific.                                                                                                         |
| `device-detail.ts`, `user-detail.ts`                     | 195, 463   | 19%        | Detail pages. Entity specific.                                                                                                            |

The small files match closely. The large files diverge, because each grid carries features that the other entity does not have.

### 3.7 Contracts

- `libs/application-contracts/src/lib/entity-cache.ts` (153 lines) is already shared: thresholds, Redis keys, the event union, and the batch request.
- Its name `entityEntrySchema` holds device records only (`libs/application-contracts/src/lib/entity-cache.ts:71-75`). Users have `userEntrySchema` (`:78-82`).
- The browse contracts are twins: `libs/application-contracts/src/lib/devices.ts:1-465` and `libs/application-contracts/src/lib/users.ts:1-436`. Query, page, by-IDs, freshness, selection, sync state, domain refresh, and OU list.
- Drill-through schemas are twins in `libs/application-contracts/src/lib/fleet-status.ts`: device at `libs/application-contracts/src/lib/fleet-status.ts:97-118` and `:335`, user at `:403-422` and `:519`.

### 3.8 SQL

| Twin functions                                                               | Similarity | Note                                                    |
| ---------------------------------------------------------------------------- | ---------- | ------------------------------------------------------- |
| `cc.device_reader` (`016:135-149`), `cc.user_reader` (`021:7-21`)            | 100%       | The read gates. The OU design changes both to coverage. |
| `cc.read_device_sync`, `cc.read_user_sync`, and the record version triggers  | 100%       | Identical.                                              |
| Sync projection, lease, claim, request, abandon, stage, finish, soft delete  | 70% to 94% | The full sync lifecycle. Device adds telemetry.         |
| `cc.upsert_devices`, `cc.upsert_users`, `cc.device_record`, `cc.user_record` | 17% to 18% | Entity specific.                                        |

`NNN` names a file in `deployment/postgres/migrations/`.
`cc.create_entity_sync_job` exists in four full copies: `016:803`, `019:128`, `020:417`, and `022:6`. Each later copy replaces the earlier one.

### 3.9 Divergence on purpose

| Entity  | Feature                                                         | Evidence                                                                            |
| ------- | --------------------------------------------------------------- | ----------------------------------------------------------------------------------- |
| Devices | Server-side row grouping and group selection                    | `POST /api/devices/groups` (`devices.controller.ts:139`), `device-query.ts:547-600` |
| Devices | Telemetry and battery data in the entry version                 | `device-query.ts:250`, `cc.upsert_device_batteries` (`016:555`)                     |
| Devices | Support date on cached rows (FS2)                               | `device-pager.ts:155-163`                                                           |
| Devices | In-grid editing, conflicts, the OU picker, and every write path | `frontend/src/app/devices/device-grid.ts`, `api/src/app/devices/device-updates.ts`  |
| Users   | Custom attribute predicates on JSONB                            | `user-query.ts:68-95`, index `019:65`                                               |
| Users   | Record version on each row for value-edit conflicts             | `user-pager.ts:156`                                                                 |
| Users   | Schema change event and attribute previews                      | `user-stream.ts:96-105`, `user-query.ts:443`                                        |

### 3.10 Divergence by accident

| Item                                                                      | Evidence                                                                          |
| ------------------------------------------------------------------------- | --------------------------------------------------------------------------------- |
| On the shared channel, a user batch event names its user IDs `deviceIds`. | `libs/application-contracts/src/lib/entity-cache.ts:115-119`, `user-stream.ts:41` |
| The full sync events are `full-sync` and `user-full-sync`.                | `libs/application-contracts/src/lib/entity-cache.ts:121-126`                      |
| The users feed filters entity type twice. The device feed filters once.   | `events.controller.ts:109-133`, `user-stream.ts:34-47`                            |
| The generic name `entityEntrySchema` holds device records.                | `libs/application-contracts/src/lib/entity-cache.ts:71-75`                        |
| Shared sync helpers live in the device file.                              | `worker/src/user-sync.ts:21-29`                                                   |
| The users page imports its invalid link text from the devices page.       | `frontend/src/app/users/users.ts:35`                                              |

Tests diverge more than code. The API test twins match 13% to 26%, and the frontend spec twins match 4% to 35%.
Each entity suite tests the same behavior in its own words. Both suites are the regression net of a refactor.

## 4. What OU-scoped access S1 needs from the kit

Source: the OU technical design, sections 5, 7.3, 8.1, and 10.2 (`docs/research/ou-scoped-access-technical-design.md:143`, `:331-334`).
Slice S1 writes the scope test. The kit gives it one place to write it.

| No. | S1 need                                                                                                                                        | Kit part and today's twin lines                                                              |
| --- | ---------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------- |
| N1  | One `scopeClause` on `org_unit_path` for coverage `scoped`. It applies to page, count, stale IDs, ID list, selection, groups, and stale count. | The one where builder. Today `deviceWhere` and `userWhere` (section 3.3).                    |
| N2  | The same clause on the OU list and the Fleet Status counts.                                                                                    | `device-query.ts:381`, `:393`, `user-query.ts:363`, `:378`.                                  |
| N3  | Detail outside scope answers HTTP 404 (default 7).                                                                                             | The detail builder, `device-query.ts:323`, `user-query.ts:310`.                              |
| N4  | Row reads by ID return in-scope rows only. Redis serves hits before SQL, so the SQL clause alone is not enough.                                | `hydrate` at `device-pager.ts:100-108`. The kit needs a record test as well as a SQL clause. |
| N5  | The query cache key adds the scope revision beside the permission version (baseline default 5).                                                | `queryHash` and `userQueryHash`, and `actor()`.                                              |
| N6  | Refresh sends in-scope IDs only. Refresh Domain needs coverage `all` or a root collection (rule 5, default 16).                                | Refresh dispatch, selection refresh, and domain refresh twins.                               |
| N7  | The stream forwards in-scope IDs only, and the in-scope count for coverage `scoped` (E13).                                                     | One feed function for both entities. Today `deviceForward` and `userForward`.                |
| N8  | The feed open rule and the session use coverage, not `kind: 'district'`.                                                                       | `deviceReadable` and `userReadable` (`events-stream.ts:118-145`).                            |
| N9  | One read gate that answers coverage.                                                                                                           | `cc.device_reader` and `cc.user_reader`, identical today.                                    |
| N10 | The `access-changed` event at the next ping, then a reload of the open rows (E7).                                                              | The browser store feed handling of both entities.                                            |
| N11 | A 409 `access-reloaded` answer repeats the request once (E5).                                                                                  | The browser data layer.                                                                      |

The scope slot therefore needs two forms: a SQL clause on a path column, and a test of one record.
Both forms read one set of scope paths per request, keyed by the person and the scope revision.

### 4.1 Gaps for the S1 addendum

- Fleet Status counts and their drill-through links shipped after the OU design. Section 10.2 of that design does not list them. Default 7 covers counts, so S1 must scope them.
- The OU design cites lines that later merges moved. `device-query.ts:146-161` now holds `groupClauses` and `selectedClause`. `deviceWhere` sits at `:175-189`.
- `device-pager.ts:41-58` moved to `:43-60`, and `user-query.ts:166` sits inside `userWhere` at `:164-177`. After the kit merges, S1 cites kit symbols instead.
- N7 costs one record read for each batch and each scoped session. S1 measures it with many open scoped sessions.

## 5. What a third entity needs

The development order after users is OUs, then groups (`docs/portfolio/02-domain-model.md:65`).

| Need             | OUs (G20)                                                                                             | Groups (G21)                                                                               |
| ---------------- | ----------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------ |
| Shape            | A tree of up to 10,000 units (`libs/google-connection/src/lib/devices.ts:108`), not a flat bulk list. | A flat list. The pager, the selection, and the grid fit.                                   |
| Store            | `cc.org_units` from OU slice S1. The kit reuses it.                                                   | A new table and a membership table (many to many).                                         |
| Scope            | An OU is in scope when its path is a scope path.                                                      | Groups have no OU path. Group access is outside the OU workflow (B6). Coverage `all` only. |
| Second read      | none                                                                                                  | Group Settings, as telemetry is for devices.                                               |
| Kit parts used   | Read gate, sync state, stream feed, scope slot. No pager and no grid.                                 | Every server part, the browser data layer, and later a shared grid.                        |
| Open product gap | The complete visual flow is missing.                                                                  | Partial specification.                                                                     |

Consequences for the descriptor:

1. The scope column is optional. An entity without it serves coverage `all` only.
2. Grouping, a second read, and a record version are options, not defaults.
3. Every event names its entity type, and no event field names one entity.

## 6. Interfaces with planned work

- Scheduled sync (SS1 to SS7, all option 1) builds the refresh slice of the fan-out pipeline. It replaces the full sync lifecycle and the ID-list refresh (`docs/superpowers/specs/2026-11-29-job-fan-out-fan-in-design.md:586-587`).
- SS2 also changes refresh-on-read: above 1,000 stale IDs, a read starts one full sync. The refresh slice then edits one kit module instead of two twins.
- The kit therefore leaves the worker sync code and the SQL sync lifecycle as built. Extraction there is work that the refresh slice deletes.
- Fleet Status work changed the query and pager twins in eight commits from 2026-11-30 to 2026-12-05. The last one merged in PR #359.
- The kit starts after the Fleet Status sign-off, so it extracts code that no open slice changes.

## 7. Proposed defaults

The architect applies these defaults unless the owner objects.

| No. | Default                                                                                                                                               | Reason                                                        |
| --- | ----------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------- |
| D1  | The kit is an entity descriptor plus plain functions and small classes with type parameters. No abstract base class and no registry.                  | It keeps the intent of D14 and adds one place per behavior.   |
| D2  | Routes stay per entity (`/api/devices/...`, `/api/users/...`) with their own permission names. The controllers become thin.                           | The edge allowlist and the permission catalog stay unchanged. |
| D3  | Entity-specific code stays in the slice: Google readers, upserts, column maps, predicates, grouping, telemetry, attributes, writes, Fleet Status SQL. | The similarity of these parts is 17% to 50%.                  |
| D4  | Worker sync code and the SQL sync lifecycle stay as built (section 6).                                                                                | The fan-out refresh slice replaces them.                      |
| D5  | One read gate SQL function keyed by entity type replaces `cc.device_reader` and `cc.user_reader`.                                                     | They are identical, and S1 rewrites the gate.                 |
| D6  | Refresh-on-read stays as built. The scheduled sync slice applies SS2 later.                                                                           | The owner placed that change in the refresh slice.            |
| D7  | Test method: both entity suites stay unchanged through every build card. A SQL text snapshot proves that each builder emits the same SQL and values.  | The unchanged suites prove the refactor kept behavior.        |
| D8  | Kit unit tests use a small test entity with no grouping and no scope column. That entity is the template for OUs and groups.                          | It tests the options that neither real entity covers.         |
| D9  | A duplicate entity test leaves only in the last build card of its layer, with a list of the kit test that covers each removed case.                   | No case leaves before its replacement passes.                 |
| D10 | The kit changes no screen. QA reports to the eng-lead, and the owner receives a summary without a walkthrough.                                        | Under Q3 option 1 nothing visible changes.                    |

## 8. Owner questions

Answered on 2026-12-06 in the main chat. The main chat asked them as EK1 to EK5 with letters A to C. Letter A was option 1 of each question.
Owner: "A to all". The owner chose option 1 of Q1 to Q5.

Reply shape: "Q1 1, Q2 1, ..." or "all recommended". Option 1 is the recommendation in each question.

Q1. What does the kit cover?

1. The server read path, the shared contracts, and the browser data layer. Grids, filter editors, and pages stay per entity until groups arrive. (Recommended)
2. The server read path and the contracts only. The browser code stays copied.
3. Everything: also the grids, the filter editors, the pages, the worker sync, and the sync SQL.

Cost: option 1 is three build cards, plus design, QA, and records. OUs use a tree, so a shared grid pays off only at groups.
Option 2 saves one card. The first OU access slice then adds its reload rule to two browser stores. Groups copy about 3,000 browser lines again.

Option 3 rebuilds two signed-off pages, so you review both screens again. It also rewrites sync code that the scheduled sync slice replaces.

Q2. In what order do devices and users move to the kit?

1. Layer by layer. Each build step moves devices and users together and deletes both copies of that layer. (Recommended)
2. Devices first through every layer, then users.
3. Every layer and both entities in one change.

Cost: option 1 gives three or four reviewable changes, and no layer has a kit copy beside an old copy.
Option 2 shapes the kit on one entity. Users then force changes to it, and a fix lands twice until users move.
Option 3 is one change of several thousand lines. One regression blocks all of it, and review is slow.

Q3. Can the kit change behavior?

1. Nothing that a person sees. A short named list of internal fixes is allowed. (Recommended)
   - One batch event shape and one full sync event shape for both entities.
   - One place for the entity filter on the stream.
2. Strict refactor. Every request and every event stays the same byte for byte. The kit carries each difference as an option.
3. Option 1, plus the refresh load and the in-flight claim fixes from the evaluation.

Cost: option 1 changes the server and the browser in one change for the event shapes. Each listed fix has its own test.
Option 2 keeps the quirks of section 3.10 for good. The first OU access slice then adds its stream filter to two event shapes.
Option 3 takes in the scheduled sync change that you placed in the refresh slice. It changes grid behavior, so you review the screens again.

Q4. What speed rule must the kit meet?

1. No slower than today. QA times the grid page, the row reads, the selection, and the stream. The mock holds 7,000 devices and 6,703 users. Each 95th percentile stays within 10% of the time before the kit. (Recommended)
2. Fixed targets at district scale, for example a grid page under 1 second at 100,000 devices. The scale harness at 100,000 devices and users comes first.
3. No timing. The tests decide.

Cost: option 1 adds two QA runs, before and after. The scale question stays with the scale harness and with the first OU access slice.
Option 2 puts the scale harness before the kit and delays OU-scoped access by that work. You also set the targets.
Option 3 costs nothing now. A slower query cache or stream reaches the first OU access slice unnoticed.

Q5. Does the kit carry the OU scope test from the first day?

1. The kit carries an empty scope slot in each query, the query cache key, the row reads, and the stream. Today it changes nothing. The first OU access slice fills it once. (Recommended)
2. The kit builds the full scope test now, together with the OU tables that it needs.
3. No slot. The first OU access slice adds the scope parameter to every kit function.

Cost: option 1 adds a parameter that tests must show changes nothing. The design proves now that the slot fits the cached row path.
Option 2 moves the OU data model into the kit. The kit then waits for the OU schema, and the slice order of OU6 changes.
Option 3 makes the kit smaller. That slice then reopens every kit function and its tests, and the cached row path stays unproven until that slice.

## 9. Card plan

Each card starts from `origin/main`. The owner answers Q1 to Q5 before the first card starts.
The plan assumes option 1 of each question. Another answer changes rows EK-B1 to EK-F1.

| Order | Card  | Profile     | Content                                                                                                                                                                                                                        | After                                 | Gate                                                                                                                                                                          |
| ----- | ----- | ----------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 1     | EK-A1 | architect   | Design addendum: the descriptor, the module map per layer, the scope slot contract (N1 to N11), the Q3 fix list, the timing method, the test method, the D14 amendment, and the S1 gaps of section 4.1.                        | Fleet Status sign-off and the answers | Eng-lead review. STE lint clean. Docs PR merged. Every citation checked against the base commit.                                                                              |
| 2     | EK-Q0 | qa          | Timing before the kit on the mock stack, medium tier: grid page, row reads, selection resolve, and stream fan-out for devices and users. Store the commit, the tier, and the numbers.                                          | EK-A1                                 | Report stored. It finishes before EK-B1 merges.                                                                                                                               |
| 3     | EK-B1 | backend     | Contracts and the query kit: descriptor types, the where builder with the scope slot, the SQL builders, the pager, the query cache key, and the hydrate with the record test. Both entities switch, and both old copies leave. | EK-A1                                 | SQL text snapshot equal. Both entity suites unchanged and green. `api:test`, `application-contracts:test`, the device, user, and Fleet Status Postgres suites, `api-e2e:e2e`. |
| 4     | EK-B2 | backend     | Refresh dispatch, selection, selection refresh, domain refresh, the stream feed with the scope slot, the one read gate, and the Q3 event fixes. Both entities switch.                                                          | EK-B1                                 | Gates of EK-B1, plus `worker:test` and the live stream browser specs.                                                                                                         |
| 5     | EK-F1 | frontend    | Browser data layer: datasource, selection provider, row refresh, freshness, refresh messages, status panel, store feed handling with a reload hook, and the drill-through landing.                                             | EK-B2                                 | `frontend:test`. The device, user, and Fleet Status browser specs unchanged and green. Screenshot comparison of both grids shows no change.                                   |
| 6     | EK-Q1 | qa          | Timing after the kit, compared with EK-Q0. Walk the device and user browse completion steps and the Fleet Status drill-through. Check live row updates during a refresh.                                                       | EK-F1                                 | The Q4 rule holds. Every step passes. Summary for the owner.                                                                                                                  |
| 7     | EK-T1 | tech-writer | Records: the `docs/current-work.md` entry, the D14 amendment, the "add an entity" checklist, and the OU design citations re-pointed to kit symbols.                                                                            | EK-Q1                                 | STE lint clean. Citation check of each moved line. Prettier clean.                                                                                                            |

After EK-T1, the OU slice S1 design addendum and its card plan start (`docs/workflows/ou-scoped-access.md:72`).
