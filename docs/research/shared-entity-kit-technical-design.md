# Shared entity kit: technical design

Technical design · Campus Commander · 2026-12-06

Status: design addendum for the owner's answers of 2026-12-06. The build cards start after the Fleet Status sign-off gate G-FS (section 13). The build merged on 2026-12-06 in PRs #367 to #374, and [EK-Q1](../validation/entity-kit-timing/README.md) timed it. On 2026-12-19 the owner signed off the kit as built with the job execution redesign.

Planning baseline: [shared-entity-kit-planning-baseline.md](shared-entity-kit-planning-baseline.md). This document cites it as "baseline section N".
Repository base: `origin/main` at `2bfb9615e81bf785b8d441402dabe6d481d698d8` (PR #362). Every `path:line` citation names that commit.

Reading guide:

- [Approval rulings](#1-approval-rulings), [conventions](#2-conventions-and-sources), and [scope](#3-scope-q1)
- [Entity descriptor](#4-entity-descriptor-d1), [module map](#5-module-map-per-layer-d1-to-d3), and [scope slot contract](#6-scope-slot-contract-q5-n1-to-n11)
- [Q3 fix list](#7-q3-fix-list), [timing method](#8-timing-method-q4), and [test method](#9-test-method-d7-to-d9)
- [D14 amendment](#10-d14-amendment), [S1 gaps](#11-gaps-for-the-s1-addendum), [choices and risks](#12-engineering-choices-owner-questions-risks-and-follow-ups), the [card plan](#13-card-plan), and the [add an entity checklist](#14-add-an-entity)

## 1. Approval rulings

The owner answered batch question 2, the entity kit, on 2026-11-29 (`docs/current-work.md:745`):

<!-- prettier-ignore -->
> 2) After

The kit starts after the first fan-out slice.
The owner signed off that slice on 2026-12-04. Owner, in the main chat: "SO-1 A, SO-2 A, SO-3 A" (`docs/current-work.md:104-107`).

On 2026-12-06 the main chat asked what comes after the Fleet Status sign-off. Option A read: the shared entity kit, then OU-scoped access. Owner, in the main chat:

<!-- prettier-ignore -->
> A

On 2026-12-06 the main chat asked baseline questions Q1 to Q5. Owner, in the main chat:

<!-- prettier-ignore -->
> A to all

The answer chose option 1 of each baseline question (baseline section 8):

| Question | Option 1                                                                                                                                                                               | Result     |
| -------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------- |
| Q1       | The kit covers the server read path, the shared contracts, and the browser data layer. Grids, filter editors, and pages stay per entity until groups arrive.                           | Section 3  |
| Q2       | Layer by layer. Each build card moves devices and users together and deletes both old copies of its layer.                                                                             | Section 13 |
| Q3       | No change that a person sees. The allowed internal fixes are one batch event shape and one full sync event shape for both entities, and one place for the entity filter on the stream. | Section 7  |
| Q4       | No slower than today. QA times the grid page, the row reads, the selection, and the stream on the mock stack. Each 95th percentile stays within 10% of the time before the kit.        | Section 8  |
| Q5       | An empty scope slot in each query, the query cache key, the row reads, and the stream. Today the slot changes nothing. OU slice S1 fills it.                                           | Section 6  |

Amended after the build: on 2026-12-07 the owner set an absolute timing goal. Owner, in the main chat:

<!-- prettier-ignore -->
> Shit dont be so pedantic about response speed.  This is a utility, not a interactive game. Make sure we are tailoring out response goals appropriatly. If we are millisecond responses that makes me happy.

Each timed operation keeps a p95 under 1,000 ms. The Q4 row records the relative numbers only.

Baseline defaults D1 to D10 apply as written (baseline section 7). This design adds no owner question (section 12).

## 2. Conventions and sources

- `NNN` names a file in `deployment/postgres/migrations/`, for example `016` for `016-device-inventory.sql`.
- "The OU design" is `docs/research/ou-scoped-access-technical-design.md`. N1 to N11 are the S1 needs of baseline section 4.
- E5, E7, and E13 are defaults of the OU design (`docs/research/ou-scoped-access-technical-design.md:560`, `:562`, `:568`).
- D14 is the entity cache decision at `docs/superpowers/specs/2026-10-06-entity-cache-decisions.md:125-130`.
- "The 2026-11-29 evaluation" is the engineering evaluation of that date. Its findings AR-6, AR-14, and CQ-2 propose the kit. It stays outside the repository.
- `api/src/app/entity-kit/` and `frontend/src/app/entity-kit/` are new folders. Every file in them is new.

The baseline vocabulary applies (baseline section 2). This design adds these terms:

| Term           | Meaning                                                                                                         |
| -------------- | --------------------------------------------------------------------------------------------------------------- |
| Gated read     | One transaction that calls the read gate first and then runs the reads of one request.                          |
| Full access    | The only scope slot value today: `FULL_ACCESS`, coverage `all`.                                                 |
| Entity suite   | A test file that stays byte-unchanged through the build cards, apart from three named exceptions (section 9.2). |
| Twin unit test | A unit test of a twin module that a build card deletes.                                                         |
| Test entity    | A test-only descriptor without grouping and without a scope column (D8). It has no table, route, or page.       |
| G-FS           | The gate of the Fleet Status sign-off. No build card starts before it (section 13).                             |

## 3. Scope (Q1)

| Part                | In the kit                                                                                                                                                                    | Stays per entity                                                                                                                              |
| ------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------- |
| Server read path    | The where builder and the statement builders. The pager, the cache key, the gated read, and browse methods. Refresh dispatch, selection, domain refresh, and the stream feed. | Routes, permission names, and thin controllers (D2). Column maps, predicates, sort, grouping keys, row mappers, Fleet Status statements (D3). |
| Shared contracts    | The entity events of `libs/application-contracts/src/lib/entity-cache.ts:108-153` and the users stream events of `libs/application-contracts/src/lib/users.ts:386-408`.       | Request and response schemas of each route. Their field names differ, and Q3 keeps them (`deviceIds`, `userIds`).                             |
| Read gate           | One SQL gate keyed by entity type (D5).                                                                                                                                       | The other SQL functions of each entity.                                                                                                       |
| Browser data layer  | Store feed handling, browse requests, row refresh, freshness banner rule, refresh messages, datasource, selection provider.                                                   | Grids, filter editors, pages, detail pages, status panels, and the drill-through landing (Q1).                                                |
| Worker and sync SQL | Nothing. The event producers of section 7 change in place.                                                                                                                    | Google readers, upserts, telemetry, attributes, and writes (D3). Worker sync code and the SQL sync lifecycle (D4).                            |

Refresh-on-read keeps its built behavior inside the kit (D6).

Departure from baseline section 9: the status panel and the drill-through landing stay per entity.
The status panel is a grid component, and the landing is page code (`frontend/src/app/devices/devices.ts:568-665`, `frontend/src/app/users/users.ts:351-427`).
Q1 keeps grids and pages per entity. The kit takes only the shared invalid link text (`frontend/src/app/devices/devices.ts:82`).
That move removes the import of `frontend/src/app/users/users.ts:35`.

## 4. Entity descriptor (D1)

The descriptor is one plain typed object per entity and tier. Every kit function takes it as its first argument.
The kit holds no abstract base class, no generic repository, and no registry (D1, D14).
A twin difference that changes behavior becomes a descriptor field, with the current value of each entity.
A kit module never imports from an entity slice. An entity slice imports the kit.

The server descriptor type sits in `api/src/app/entity-kit/entity-descriptor.ts`. Each card adds the fields of its layer.
Each slice query file keeps its entity parts and exports the descriptor: `api/src/app/devices/device-query.ts` and `api/src/app/users/user-query.ts`.

| Field              | Devices                                                                                                          | Users                                                                                                                        | Card  |
| ------------------ | ---------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------- | ----- |
| `type`             | `device`                                                                                                         | `user`                                                                                                                       | EK-B1 |
| `from`, `idColumn` | `api/src/app/devices/device-query.ts:45-46`, `d.device_id`                                                       | `api/src/app/users/user-query.ts:40-41`, `u.user_id`                                                                         | EK-B1 |
| `selectColumns`    | `api/src/app/devices/device-query.ts:53`                                                                         | `api/src/app/users/user-query.ts:43`                                                                                         | EK-B1 |
| `predicateClauses` | `api/src/app/devices/device-query.ts:74-142`                                                                     | `api/src/app/users/user-query.ts:95-146`                                                                                     | EK-B1 |
| `orderBy`          | `api/src/app/devices/device-query.ts:193-197`                                                                    | `api/src/app/users/user-query.ts:180-183`                                                                                    | EK-B1 |
| `grouping`         | Keys, order, and clauses: `api/src/app/devices/device-query.ts:33-44`, `:145-151`                                | `null`                                                                                                                       | EK-B1 |
| `scopeColumn`      | `d.org_unit_path`                                                                                                | `u.org_unit_path`                                                                                                            | EK-B1 |
| `rowsById`         | Columns and entry version: `api/src/app/devices/device-query.ts:250`, `:263-297`                                 | Columns and record version: `api/src/app/users/user-query.ts:245-284`                                                        | EK-B1 |
| `row`, `detail`    | `api/src/app/devices/device-query.ts:336-379`                                                                    | `api/src/app/users/user-query.ts:323-361`                                                                                    | EK-B1 |
| `refreshingFilter` | None. It counts a running user refresh too (`api/src/app/devices/device-query.ts:316-321`).                      | `entity_type='user'` (`api/src/app/users/user-query.ts:303-308`)                                                             | EK-B1 |
| `gateSql`          | `api/src/app/devices/devices.service.ts:216`                                                                     | `api/src/app/users/users.service.ts:565`                                                                                     | EK-B1 |
| `inventory`        | `device_count` (`api/src/app/devices/devices.service.ts:231-245`)                                                | `user_count` (`api/src/app/users/users.service.ts:580-594`)                                                                  | EK-B2 |
| `entry`            | Entry schema and the support date overlay (`api/src/app/devices/device-pager.ts:155-163`)                        | Entry schema and the record version overlay (`api/src/app/users/user-pager.ts:156`)                                          | EK-B2 |
| `cacheKeyParts`    | Predicates, sort, and group (`api/src/app/devices/device-pager.ts:43-60`)                                        | Predicates and sort (`api/src/app/users/user-pager.ts:43-59`)                                                                | EK-B2 |
| `notFound`         | `device-not-found` (`api/src/app/devices/devices.service.ts:436`)                                                | `user-not-found` (`api/src/app/users/users.service.ts:721`)                                                                  | EK-B2 |
| `storeUnavailable` | `device-store-unavailable` (`api/src/app/devices/device-refresh.ts:57`)                                          | `user-store-unavailable` (`api/src/app/users/user-refresh.ts:57`)                                                            | EK-B3 |
| `selection`        | Group terms, key `cc:device-selection` (`api/src/app/devices/device-selection.ts:50-56`)                         | No group terms, key `cc:user-selection` (`api/src/app/users/user-selection.ts:42-48`)                                        | EK-B3 |
| `readAction`       | `devices:read`                                                                                                   | `users:read`                                                                                                                 | EK-B4 |
| `stream`           | Event schema. `job-finished` without `entityType` (`libs/application-contracts/src/lib/entity-cache.ts:147-150`) | Event schema. `job-finished` with `entityType`, plus `schema-change` (`libs/application-contracts/src/lib/users.ts:393-407`) | EK-B4 |

The `gateSql` field keeps each gate statement as it reads today until EK-B4 replaces both with the one gate.

Amended after the build: the server descriptor also holds `customerColumn`, `selectionSelect`, `detailColumns`, and `countAlias` (EK-B1). It adds `freshness` and `recordIdField` (EK-B2), `refreshLog` and `selection` rules `prefix`, `predicate`, `group`, and `removedColumn` (EK-B3), and `stream.hiddenFailures` (EK-B4).
`gateSql` stays, and each value calls `cc.entity_job_reader` with its type (`api/src/app/entity-kit/entity-descriptor.ts:105-182` at `dea8995`).

The browser descriptor type sits in `frontend/src/app/entity-kit/entity-descriptor.ts` (EK-F1).
It holds the type, the route prefix, the row ID field, and the by-IDs body field and limit.
It also holds the stream event schema, the banner title, and the message nouns.
Its options are those of section 5: the row version fence (users), the row patch (devices), and grouping (devices).

Amended after the build: the browser descriptor also holds `rowsSchema`, `events`, and `refreshButton` (EK-F1) (`frontend/src/app/entity-kit/entity-descriptor.ts:46-82`). EK-F2 added the datasource rules `sort`, `filter`, and `grouping`, and the selection rules (`frontend/src/app/entity-kit/entity-descriptor.ts:231-303`).
`selection.fence` is `true` for users and `false` for devices (`frontend/src/app/users/user-descriptor.ts:172`, `frontend/src/app/devices/device-descriptor.ts:198`), at `dea8995`.

The test entity (D8) sits in `api/src/app/entity-kit/test-entity.mjs` and `frontend/src/app/entity-kit/testing/test-entity.ts`.
Its type is `item`, its SQL source text is `cc.test_items i`, and its ID column is `i.item_id`.
It has two text columns and one text predicate. It has no grouping, no scope column, no overlay, and no extra stream event.
Kit tests use it for the options that neither real entity covers. No code outside the tests imports it.

## 5. Module map per layer (D1 to D3)

Each row names a new kit module and the twin code that it replaces. The replacing card deletes both old copies.

| Layer and card | Kit module                                                                                    | Replaces in devices                                                                                                                      | Replaces in users                                                                                   |
| -------------- | --------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------- |
| Query, EK-B1   | `api/src/app/entity-kit/entity-sql.ts`: where builder and every statement builder             | `api/src/app/devices/device-query.ts:55-71`, `:154-190`, `:199-331`, `:381-386`, `:447-600`                                              | `api/src/app/users/user-query.ts:45-61`, `:149-177`, `:185-318`, `:363-368`, `:395-436`, `:473-498` |
| Query, EK-B1   | `api/src/app/entity-kit/entity-scope.ts`: the scope slot and its readers                      | New                                                                                                                                      | New                                                                                                 |
| Query, EK-B1   | `api/src/app/entity-kit/entity-read.ts`: the gated read                                       | `api/src/app/devices/devices.service.ts:202-228`                                                                                         | `api/src/app/users/users.service.ts:551-577`                                                        |
| Pager, EK-B2   | `api/src/app/entity-kit/entity-pager.ts`: pager, query cache key, hydrate                     | `api/src/app/devices/device-pager.ts`, the whole file                                                                                    | `api/src/app/users/user-pager.ts`, the whole file                                                   |
| Pager, EK-B2   | `api/src/app/entity-kit/entity-browse.ts`: page, rows by ID, freshness, detail, OU list       | `api/src/app/devices/devices.service.ts:230-292`, `:324-339`, `:421-480`                                                                 | `api/src/app/users/users.service.ts:579-641`, `:643-658`, `:711-760`                                |
| Refresh, EK-B3 | `api/src/app/entity-kit/entity-refresh.ts`                                                    | `api/src/app/devices/device-refresh.ts`                                                                                                  | `api/src/app/users/user-refresh.ts`                                                                 |
| Refresh, EK-B3 | `api/src/app/entity-kit/entity-domain-refresh.ts`                                             | `api/src/app/devices/device-domain-refresh.ts`                                                                                           | `api/src/app/users/user-domain-refresh.ts`                                                          |
| Refresh, EK-B3 | `api/src/app/entity-kit/entity-selection.ts`, and the selection methods of `entity-browse.ts` | `api/src/app/devices/device-selection.ts`, `api/src/app/devices/devices.service.ts:482-625`                                              | `api/src/app/users/user-selection.ts`, `api/src/app/users/users.service.ts:762-869`                 |
| Refresh, EK-B3 | `api/src/app/entity-kit/entity-selection-refresh.ts`                                          | `api/src/app/devices/device-selection-refresh.ts`                                                                                        | `api/src/app/users/user-selection-refresh.ts`                                                       |
| Stream, EK-B4  | `api/src/app/entity-kit/entity-stream.ts`: feed, listener, and open rule                      | `api/src/app/devices/device-stream.ts`, `api/src/app/devices/devices.controller.ts:42-52`, `api/src/app/events/events-stream.ts:118-130` | `api/src/app/users/user-stream.ts`, `api/src/app/events/events-stream.ts:133-145`                   |
| Gate, EK-B4    | `cc.entity_job_reader`, moved from `019:103-124` into `016`                                   | `cc.device_reader` at `016:135-149`                                                                                                      | `cc.user_reader` at `021:7-21`                                                                      |
| Browser, EK-F1 | `frontend/src/app/entity-kit/entity-feed.ts`: store feed handling and the reload hook         | `frontend/src/app/devices/devices.store.ts:452-466`, `:990-1012`                                                                         | `frontend/src/app/users/users.store.ts:426-450`, `:843-879`                                         |
| Browser, EK-F1 | `frontend/src/app/entity-kit/entity-api.ts`: the browse request helper                        | Browse requests of `frontend/src/app/devices/devices.store.ts`                                                                           | Browse requests of `frontend/src/app/users/users.store.ts`                                          |
| Browser, EK-F1 | `frontend/src/app/entity-kit/entity-row-refresh.ts`                                           | `frontend/src/app/devices/device-row-refresh.ts`                                                                                         | `frontend/src/app/users/user-row-refresh.ts`                                                        |
| Browser, EK-F1 | `frontend/src/app/entity-kit/entity-freshness.ts`                                             | `frontend/src/app/devices/device-freshness.ts`                                                                                           | `frontend/src/app/users/user-freshness.ts`                                                          |
| Browser, EK-F1 | `frontend/src/app/entity-kit/entity-messages.ts`                                              | `frontend/src/app/devices/device-refresh-messages.ts`, `frontend/src/app/devices/devices.ts:82`                                          | `frontend/src/app/users/user-refresh-messages.ts`                                                   |
| Browser, EK-F2 | `frontend/src/app/entity-kit/entity-datasource.ts`                                            | `frontend/src/app/devices/device-datasource.ts`                                                                                          | `frontend/src/app/users/user-datasource.ts`                                                         |
| Browser, EK-F2 | `frontend/src/app/entity-kit/entity-selection.ts`                                             | `frontend/src/app/devices/device-selection.ts`                                                                                           | `frontend/src/app/users/user-selection.ts`                                                          |

After EK-B1 each slice query file keeps its column map, predicate clauses, sort, and grouping keys.
It also keeps its row mappers and its Fleet Status statements.
The user preview statement `selectionTargetsSql` (`api/src/app/users/user-query.ts:443-470`) also stays. It takes its selection clause from the kit.

The row refresh twins differ on purpose. Users fence detached grids and older record versions (`frontend/src/app/users/user-row-refresh.ts:57`, `:62`). Devices patch named fields (`frontend/src/app/devices/device-row-refresh.ts:50-64`).
The kit row refresh carries both as descriptor options, and each entity keeps its current behavior.

The freshness banner titles differ per entity, so the title is a descriptor field (`frontend/src/app/devices/device-freshness.ts:35`).
The stream ping recheck stays in `api/src/app/events/events-stream.ts`. It calls the kit open rule.

Amended after the build: the ping order stays in `api/src/app/events/events-stream.ts`, and it calls the kit `recheckFeed`. The call sits at `api/src/app/events/events-stream.ts:69` and `:81`, and at `api/src/app/entity-kit/entity-stream.ts:321`.
The recheck keeps the audit-writing `authorize` of its `current` read (fact F6), at `dea8995`.

EK-B4 builds the one read gate (D5) in five steps:

1. It moves `cc.entity_job_reader` from `019:103-124` into `016`, in place of `cc.device_reader` (`016:135-149`). The body stays.
2. Each caller of an old gate calls `cc.entity_job_reader` with the type `device` or `user`.
   - Callers: `016:173`, `:184`, `:218`, `:249`, `:808`, `:829`, `:860`, and `021:45`, `:58`, `:85`, `:184`, `:199`, `:204`.
3. It deletes `cc.user_reader` (`021:6-21`). The revoke lists at `016:988`, `019:230`, and `021:255` follow the move.
4. The `016` block of `deployment/postgres/index.mjs` grants the gate (`deployment/postgres/index.mjs:275-277`). The grant lists at `deployment/postgres/index.mjs:353` and `:372` drop the old entries.
5. The comments that name an old gate follow: `017:396`, `025:7`, and `api/src/app/users/user-attribute-categories.ts:19`.

The move defines the gate before its first caller in `016`.

## 6. Scope slot contract (Q5, N1 to N11)

The slot type and its readers sit in `api/src/app/entity-kit/entity-scope.ts`:

```ts
/** The read scope of one request. OU slice S1 adds the scoped form. */
export interface ReadScope {
  readonly coverage: 'all';
}
export const FULL_ACCESS: ReadScope = Object.freeze({ coverage: 'all' });
```

Rules of the slot:

1. Two producers: the gated read (`entityRead`, EK-B1) and the feed open (`openFeed`, EK-B4). Today both produce `FULL_ACCESS`.
2. Five readers in `entity-scope.ts`: `scopeClause`, `scopeKeyParts`, `scopeIds`, `scopeSync`, and `scopeCoversDomain`. No other code reads `coverage`.
3. Every kit statement builder takes the scope as a required argument. A missing scope throws, so a forgotten argument fails closed.
4. `FULL_ACCESS` adds no SQL text, no parameter, no cache key part, and no ID filter. The snapshot and the kit tests prove it (section 9).
5. S1 adds the scoped form and changes the two producers and the five readers. It changes no statement builder signature.

| No. | S1 need                                                       | Kit place                                                                                                                                                 | Today                                                                                                                                        | Card         |
| --- | ------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------- | ------------ |
| N1  | One scope clause on the OrgUnit path for every grid statement | `entityWhere` calls `scopeClause` once. The builders without the where builder call it too: selection IDs, rows by ID, detail, OU list, the user preview. | `api/src/app/devices/device-query.ts:175-190`, `:483-515`, `api/src/app/users/user-query.ts:164-177`, `:411-436`, `:443-470`                 | EK-B1        |
| N2  | The same clause on the OU list and the Fleet Status counts    | `orgUnitsSql`, and the Fleet Status statements build their WHERE with `entityWhere`. The page total comes from `inventory`.                               | `api/src/app/devices/device-query.ts:381-386`, `:401`, `api/src/app/users/user-query.ts:363-368`, `:380`                                     | EK-B1, EK-B2 |
| N3  | Detail outside the scope answers HTTP 404                     | `detailSql`. No row answers the built 404 reason of the descriptor.                                                                                       | `api/src/app/devices/device-query.ts:323-331`, `api/src/app/devices/devices.service.ts:436`                                                  | EK-B1, EK-B2 |
| N4  | Row reads by ID return in-scope rows, Redis hits included     | `rowsByIdSql` holds the clause. `hydrate` serves a Redis record only for an ID that the SQL answer holds.                                                 | `api/src/app/devices/device-pager.ts:142-167`                                                                                                | EK-B1, EK-B2 |
| N5  | The query cache key adds the scope revision                   | `queryCacheHash` appends `scopeKeyParts(scope)` after the descriptor key parts.                                                                           | `api/src/app/devices/device-pager.ts:43-60`, `api/src/app/users/user-pager.ts:43-59`                                                         | EK-B2        |
| N6  | Refresh sends in-scope IDs only                               | Refresh-on-read takes the scoped stale IDs. Selection refresh resolves through the scoped selection IDs. Domain refresh asks `scopeCoversDomain`.         | `api/src/app/devices/devices.service.ts:280-285`, `api/src/app/devices/device-selection-refresh.ts:88-92`                                    | EK-B1, EK-B3 |
| N7  | The stream forwards in-scope IDs and the in-scope count (E13) | `entityFeed` passes batch IDs through `scopeIds` and the full sync state through `scopeSync`.                                                             | `api/src/app/devices/device-stream.ts:34-74`, `api/src/app/users/user-stream.ts:34-95`                                                       | EK-B4        |
| N8  | The feed open rule and the ping use coverage                  | `feedReadable` is the one open rule. `openFeed` and the ping recheck call it.                                                                             | `api/src/app/events/events-stream.ts:118-145`, `api/src/app/events/events.controller.ts:196-276`                                             | EK-B4        |
| N9  | One read gate that answers coverage                           | `cc.entity_job_reader`, called by `entityRead` and by every SQL caller of the two old gates.                                                              | `019:105-124`, `016:135-149`, `021:7-21`                                                                                                     | EK-B4        |
| N10 | `access-changed`, then a reload of the open rows (E7)         | `EntityFeed` has one reload entry point. A replaced connection calls it today. S1 maps the new event to the same entry point.                             | `frontend/src/app/jobs/live-feeds.ts:9-16`, `frontend/src/app/devices/devices.store.ts:460`, `frontend/src/app/users/users.store.ts:440-442` | EK-F1        |
| N11 | A 409 `access-reloaded` answer repeats the request once (E5)  | `entityRequest` in `entity-api.ts` sends every browse request. S1 adds the single repeat there.                                                           | Browse requests of `frontend/src/app/devices/devices.store.ts` and `frontend/src/app/users/users.store.ts`                                   | EK-F1        |

Amended after the build: both controllers pass `FULL_ACCESS` to the domain refresh (`api/src/app/devices/devices.controller.ts:236`, `api/src/app/users/users.controller.ts:214`). A false answer from `scopeCoversDomain` throws a `TypeError` (`api/src/app/entity-kit/entity-domain-refresh.ts:129` at `dea8995`).
Slice S1 gives the real answer.

Amended after the build: `removedIds` also pass through `scopeIds` (`api/src/app/entity-kit/entity-stream.ts:184-185` at `dea8995`).

Amended after the build: `openFeed` keeps the audit-writing `authorize`, so a denial writes its audit row (`api/src/app/entity-kit/entity-stream.ts:269-291`). `feedReadable` runs for a feed that the stream leaves out (`api/src/app/events/events.controller.ts:208`, `:252`, at `dea8995`).

Amended after the build: the Users landing reads `GET /api/users/fleet-status` with `auth.request`, outside `entityRequest` (`frontend/src/app/users/users.ts:437`). The Fleet Status store reads its counts the same way (`frontend/src/app/fleet-status/fleet-status.store.ts:203`, `:217`, at `dea8995`).

### 6.1 The cached row path (N4)

`hydrate` reads Redis for every requested ID (`api/src/app/devices/device-pager.ts:125-141`).
It then reads Postgres for every requested ID, with the entry version that Redis holds (`api/src/app/devices/device-pager.ts:142-152`).
It serves the Redis record only when the Postgres row of that ID carries the same entry version (`api/src/app/devices/device-pager.ts:158-165`).
An ID without a Postgres row lands in `missing` (`api/src/app/devices/device-pager.ts:169-172`).

So the scope clause in `rowsByIdSql` also covers each Redis hit. An ID outside the scope returns no row, and Redis never serves it.
A cached ID list hydrates its slice the same way. A missing row drops the list and reads Postgres (`api/src/app/devices/device-pager.ts:278-282`).

The query cache key adds the scope parts (N5), so no person reads the cached list of another scope.
Departure from baseline section 4, row N4: the baseline reads "Redis serves hits before SQL". The code reads Postgres for every ID first.
The kit adds no separate record test. A kit test pins the invariant that the SQL answer decides each served ID (section 9.4).

### 6.2 The Fleet Status counts (N2)

`deviceFleetStatusSql` builds its WHERE with `deviceWhere([], values)` (`api/src/app/devices/device-query.ts:401`).
`userFleetStatusSql` builds its WHERE with `userWhere([], values)` (`api/src/app/users/user-query.ts:380`).
EK-B1 points both at `entityWhere(descriptor, scope, [], values)`. The statements stay in the slices (D3).
Both services run them inside the gated read, so they receive the scope of the request (`api/src/app/devices/devices.service.ts:366-416`).

A drill-through link opens the grid with the same predicates. The grid reads the same where builder with the same scope.
So a link count equals the grid count under every scope, as both statement comments state (`api/src/app/devices/device-query.ts:388-391`, `api/src/app/users/user-query.ts:370-377`).
The page total comes from the sync state row (`api/src/app/devices/devices.service.ts:231-245`). The kit `inventory(descriptor, scope)` is its one place.

Callers outside the gated read pass `FULL_ACCESS` until a later slice replaces it.
They are the write previews (`api/src/app/devices/device-actions.ts:272`, `api/src/app/devices/device-updates.ts:543`, `api/src/app/users/users.service.ts:437`), the export (`api/src/app/devices/device-exports.ts:202`), and the selection refresh (`api/src/app/devices/device-selection-refresh.ts:89`, `api/src/app/users/user-selection-refresh.ts:89`).
Section 11 lists them for the S1 addendum.

Amended after the build: eight callers pass `FULL_ACCESS`. The three write previews are `api/src/app/devices/device-actions.ts:282`, `api/src/app/devices/device-updates.ts:553`, and `api/src/app/users/users.service.ts:448`, and the export is `api/src/app/devices/device-exports.ts:209`.
Selection refresh sits at `api/src/app/devices/devices.service.ts:200` and `api/src/app/users/users.service.ts:555`, and the two domain refresh controllers of fact F4 join them at `dea8995`.

## 7. Q3 fix list

Fixes 1 and 2 change event shapes, so one card changes every producer and every consumer of them (EK-E1).
Fix 3 changes no shape, so it rides with the stream kit (EK-B4).
`job-finished` keeps its two shapes (`libs/application-contracts/src/lib/entity-cache.ts:147-150`, `libs/application-contracts/src/lib/users.ts:393-397`). Q3 names neither.
`schema-change` stays a user event (`libs/application-contracts/src/lib/users.ts:403-407`).

### 7.1 Fix 1: one batch event shape

| Event                         | Before                                                                                                                                                                                 | After                                                             |
| ----------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------- |
| Channel `entity-batch`        | `{ type, jobId, entityType, batch, batchCount, deviceIds, removedIds }`. A user batch puts its user IDs in `deviceIds` (`libs/application-contracts/src/lib/entity-cache.ts:109-119`). | `{ type, jobId, entityType, batch, batchCount, ids, removedIds }` |
| Devices stream `entity-batch` | `{ type, entityType, deviceIds, removedIds }` (`libs/application-contracts/src/lib/entity-cache.ts:141-146`)                                                                           | `{ type, entityType, ids, removedIds }`                           |
| Users stream `entity-batch`   | `{ type, entityType: 'user', userIds, removedIds }` (`libs/application-contracts/src/lib/users.ts:387-392`)                                                                            | `{ type, entityType, ids, removedIds }`                           |

Producers that change: `worker/src/entity-sync.ts:430-438`, `worker/src/job-batch-publication.ts:71-82`, `worker/src/user-attribute-update.ts:845-858`, and the API relay `api/src/app/jobs/job-service.ts:675-688`.
The publication rows that the relay and the batch publication read keep their `deviceIds` field (`api/src/app/jobs/job-service.ts:669`, `worker/src/job-batch-publication.ts:60`). They are SQL rows, not events.

Server consumers that change: `api/src/app/devices/device-stream.ts:34-42`, `api/src/app/users/user-stream.ts:34-45`, and the filters of `api/src/app/events/events.controller.ts:112`, `:130`.
Browser consumers that change: `frontend/src/app/devices/devices.store.ts:997-1002` and `frontend/src/app/users/users.store.ts:850-858`.
Today a store drops the batch of the other entity, because its strict schema rejects the other field name. After the fix both entities share one shape, so each store tests `entityType`.

### 7.2 Fix 2: one full sync event shape

| Event                    | Before                                                                                                         | After                                               |
| ------------------------ | -------------------------------------------------------------------------------------------------------------- | --------------------------------------------------- |
| Channel device full sync | `{ type: 'full-sync', sync }` (`libs/application-contracts/src/lib/entity-cache.ts:121`)                       | `{ type: 'full-sync', entityType: 'device', sync }` |
| Channel user full sync   | `{ type: 'user-full-sync', sync }` (`libs/application-contracts/src/lib/entity-cache.ts:123-126`)              | `{ type: 'full-sync', entityType: 'user', sync }`   |
| Devices stream full sync | `{ type: 'full-sync', sync }` (`libs/application-contracts/src/lib/entity-cache.ts:151`)                       | `{ type: 'full-sync', entityType: 'device', sync }` |
| Users stream full sync   | `{ type: 'user-full-sync', entityType: 'user', sync }` (`libs/application-contracts/src/lib/users.ts:398-402`) | `{ type: 'full-sync', entityType: 'user', sync }`   |

The `sync` value keeps the sync state schema of its entity. The frame name `full-sync` then carries both entities.
Producers that change: `worker/src/device-sync.ts:486-489` and `worker/src/user-sync.ts:204-207`.
Server consumers that change: `api/src/app/devices/device-stream.ts:53-74` and `api/src/app/users/user-stream.ts:68-95`.

Browser consumers that change: the frame list drops `user-full-sync` (`frontend/src/app/jobs/live-feeds.ts:13-14`).
The users store subscribes to `user-full-sync` today (`frontend/src/app/users/users.store.ts:437`). After the fix it subscribes to `full-sync`.
After the fix both stores test `entityType` before they apply a sync state (`frontend/src/app/devices/devices.store.ts:1006-1012`, `frontend/src/app/users/users.store.ts:874-878`).
The Fleet Status store subscribes to `full-sync` alone and routes each frame by `entityType` (`frontend/src/app/fleet-status/fleet-status.store.ts:474`, `:498-505`).

### 7.3 Fix 3: one place for the entity filter on the stream

Before: the controller filters each feed (`api/src/app/events/events.controller.ts:110-120`, `:128-135`), and the users feed filters again (`api/src/app/users/user-stream.ts:34-47`).
After: `entityFeed(descriptor, scope, reads)` drops every event whose entity type differs from `descriptor.type`. It is the only filter.

The entity type of an event is `entityType`, or `job.entityType` for `job-finished`. The controller registers one feed per readable descriptor.
No shape changes, so no browser consumer changes. The changed files are `api/src/app/events/events.controller.ts` and `api/src/app/events/events-stream.ts`, beside the deleted twins.

### 7.4 What a person sees

Nothing changes on a screen. Each store refreshes the same rows, recounts, and applies the same sync state as before.
The Fleet Status page reloads the same counts on the same events.
The browser specs keep every screen assertion. EK-E1 changes only the event payloads that the specs build (section 9.2).

## 8. Timing method (Q4)

| Item    | Method                                                                                                                                                                                                        |
| ------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Stack   | The review stack of `api-e2e/auth.test.mjs` on the pinned admin-sdk-mock (`package.json:16`). The `api-e2e:client-review-mock` target sets tier `medium` (`api-e2e/project.json:23-42`). No live Google call. |
| Data    | The Fleet Status runs saw 7,000 devices and 6,703 users on tier `medium` (`docs/current-work.md:267`). QA records the counts that the pinned mock serves.                                                     |
| Tool    | `api-e2e/entity-kit-timing.mjs`, new in EK-Q0. It follows `api-e2e/p3-page-benchmark.mjs:11-14` and `:136-145`: warm-up rounds, `process.hrtime.bigint()`, and the nearest-rank p95.                          |
| Hook    | The harness calls the tool behind `CC_ENTITY_KIT_TIMING=1`, as it calls the page benchmark (`api-e2e/auth.test.mjs:1045-1052`).                                                                               |
| Runs    | 10 warm-up rounds, then 200 timed samples per operation and entity. Rounds alternate devices and users. The p95 is sample 190 of the 200 sorted samples.                                                      |
| Before  | EK-Q0 runs at `main` after G-FS. EK-B1 and EK-E1 start after EK-Q0 merges.                                                                                                                                    |
| After   | EK-Q1 runs at `main` after the last build card merges, on the same machine. Each run starts a fresh stack with no other load.                                                                                 |
| Rule    | Each p95 after the kit stays at most 1.10 times its p95 before the kit. On a failure, QA runs both commits once more. The operation fails when the second pair fails too.                                     |
| Storage | New files: `docs/validation/entity-kit-timing/before.json` (EK-Q0), `after.json` and `README.md` (EK-Q1), with rows in `docs/document-index.csv`.                                                             |
| Record  | Commit, date, Node version, CPU model, mock version, tier, and entity counts. Per operation: samples, warm-ups, and p95, median, minimum, and maximum in milliseconds.                                        |

Amended after the build: the absolute goal replaces the relative failure gate. On 2026-12-07 the owner set it in the main chat:

<!-- prettier-ignore -->
> Shit dont be so pedantic about response speed.  This is a utility, not a interactive game. Make sure we are tailoring out response goals appropriatly. If we are millisecond responses that makes me happy.

Each timed operation keeps a p95 under 1,000 ms. The Rule row records the 1.10 times numbers only.

Amended after the build: EK-Q0 also added `api-e2e/entity-kit-timing.test.mjs` and its entry in `api-e2e:test` (`api-e2e/project.json:67`). Its first run found that the edge refused a Users by-IDs body above 4,096 bytes.
PR #366 gave the users routes the device cap of 98,304 bytes (`deployment/bootstrap/application-edge.mjs:297-305`) before the recorded run, at `dea8995`.

| Operation          | Request for each entity                                                                              |
| ------------------ | ---------------------------------------------------------------------------------------------------- |
| Grid page, miss    | `POST query`, 100 rows, no filter, after a bump of the query generation key, so every sample misses. |
| Grid page, hit     | The same request without the bump, so every sample hits the query cache.                             |
| Row reads          | `POST by-ids` with the 500 IDs of the first page.                                                    |
| Selection change   | `POST selection/ops` with one filter term over the whole result.                                     |
| Selection resolve  | `POST selection/resolve` with 100 row IDs.                                                           |
| Stream, 1 reader   | One channel batch of 100 IDs, timed from the publish to its frame at one open `GET /api/events`.     |
| Stream, 20 readers | The same batch with 20 open streams, timed to the last frame.                                        |

The tool builds each channel event with the shape that `entityEventSchema` of the commit under test accepts. So one tool runs before and after Fix 1.
Scale stays with the scale harness and with OU slice S1 (Q4 option 1 cost, baseline section 8).

## 9. Test method (D7 to D9)

### 9.1 SQL text snapshot (D7)

- Files: `api/src/app/entity-kit/sql-snapshot.test.mjs` and `api/src/app/entity-kit/sql-snapshot.json`, new in EK-B1.
- The first commit of EK-B1 adds both. The old builders produce the snapshot, and the test passes against them at that commit.
- Inputs: every input of `api/src/app/devices/device-query.test.mjs` and `api/src/app/users/user-query.test.mjs`.
- Inputs also cover each predicate operator, each sort field and direction, and each grouping depth. Selection inputs cover terms, groups, additions, exceptions, and the empty selection.
- Builders: every exported statement builder of both slice query files, the Fleet Status statements and `selectionTargetsSql` included.
- Later commits run the kit builders with `FULL_ACCESS`. Each text and each value list must equal its snapshot entry.
- No commit after the first one changes the snapshot. A changed entry fails review.

Amended after the build: the EK-B1 review found two old device test inputs that the snapshot left out. `api/src/app/entity-kit/sql-snapshot-supplement.json` holds their pairs.
The old builders at the EK-B1 base generated it in its own commit, and `api/src/app/entity-kit/sql-snapshot.test.mjs` asserts both files at `dea8995`.

### 9.2 Entity suites (D7)

Each existing test file stays byte-unchanged in every build card. The exceptions are the three edits below and the twin unit tests of section 9.3.
This net holds the route tests, the Postgres suites, and `api-e2e:e2e`.
It also holds the browser specs of grids, pages, filters, and details, and the `frontend-e2e:test` specs.

1. EK-E1 changes the lines that build or assert an old event shape of section 7.
   - Files: `git grep -l -E 'entity-batch|full-sync'` over the test files lists 39 files at the base. EK-E1 edits only the lines with an old shape.
2. EK-B4 changes the lines that name `cc.device_reader` or `cc.user_reader` to `cc.entity_job_reader`.
   - Lines: `api/src/app/devices/device-fleet-status-route.test.mjs:127`, `:341`, `:418`, and `api/src/app/users/user-fleet-status-route.test.mjs:123`, `:289`, `:348`.
   - Lines: `api/src/app/users/users-routes.test.mjs:162`, and `deployment/postgres/fleet-status.integration.mjs:652`, `:1167`, `:1566`, `:1811`.
   - Lines: `deployment/postgres/user-api.integration.mjs:135`, `:142`, `:155`, `:690-691`.
   - Comments: `api/src/app/events/events-route.test.mjs:501`, `:545`.
3. Some tests import a symbol from a module that their card deletes or changes. Such a test edits only that import and the calls of that symbol. Its assertions stay.
   - EK-B1: `deployment/postgres/fleet-status.integration.mjs:21-29` and `deployment/postgres/user-attribute-preview-routes.integration.mjs:3`.
   - EK-B4: `api/src/app/events/events-stream.test.mjs:12`.
   - EK-F1 and EK-F2: `frontend/src/app/users/users.store.spec.ts:19-21` and `frontend/src/app/devices/device-grid.spec.ts:19-25`.
   - These are the known cases at the base. Each card checks its importers at its start commit.

Amended after the build: six more suites changed only imports, loads, and calls. EK-B1 changed `deployment/google-proof/fleet-status-users-live.test.mjs`, and EK-B2 changed `deployment/postgres/entity-entries.integration.mjs`.
EK-B3 changed `deployment/postgres/device-actions.integration.mjs`, `deployment/postgres/device-updates.integration.mjs`, and `deployment/postgres/device-write-confirm.integration.mjs`, and EK-B4 changed `api/src/app/events/entity-event-shapes.test.mjs`, a file of EK-E1, at `dea8995`.

Each exception edit changes only the old name, the old shape, or the import. The card lists each edited line in its hand-off.
`git diff -U0` then shows no other change in those files.

### 9.3 Twin unit tests (D9)

A twin unit test exercises a twin module that its card deletes. Examples: `api/src/app/devices/device-query.test.mjs` and `api/src/app/users/user-query.test.mjs` in EK-B1.
Under Q2 each layer has one card, so the deleting card is the last build card of its layer.

It removes a twin case only with a hand-off row. That row names the kit test or snapshot entry that covers the case.
A case without such a cover moves to a kit test with the descriptor of its entity. Its inputs and expected values stay.

### 9.4 Kit tests with the test entity (D8)

- Every statement builder throws on a missing scope.
- `FULL_ACCESS` adds no SQL text, no parameter, and no cache key part.
- An entity without grouping emits no group text and no group key part. An entity without a scope column builds every statement.
- `hydrate` serves no Redis record for an ID that the Postgres answer leaves out. It serves the record when the Postgres row holds the same entry version.
- The stream feed drops every event of another entity type (Fix 3).
- The browser feed ignores the batch and full sync events of another entity. A replaced connection calls the reload entry point.

## 10. D14 amendment

D14 scoped the first build to device-only code. It bans abstract base classes, a generic repository, and a plugin registry (`docs/superpowers/specs/2026-10-06-entity-cache-decisions.md:125-130`).
EK-T1 adds this amendment under D14 after EK-Q1:

- Amendment, shared entity kit. The second and later entities use the kit for the server read path and the shared contracts. They also use it for the browser data layer.
- Source: the owner's answers "2) After" of 2026-11-29 and "A" and "A to all" of 2026-12-06.
- The kit is a typed entity descriptor with plain functions and small classes. The bans of D14 stay.
- Routes, permission names, grids, filter editors, pages, Google readers, upserts, and the sync lifecycle stay per entity.
- The design record is `docs/research/shared-entity-kit-technical-design.md`.

The D14 record holds this amendment now, in its [amendment of 2026-12-06](../superpowers/specs/2026-10-06-entity-cache-decisions.md#amendment-of-2026-12-06-the-shared-entity-kit).

## 11. Gaps for the S1 addendum

1. Fleet Status counts and their drill-through links shipped after the OU design, and its section 10.2 omits them. The kit gives them the scope slot (section 6.2).
   - S1 scopes the counts, the page total of `inventory`, and the sync state count of the HTTP sync read. E13 names only the stream.
2. Callers outside the gated read pass `FULL_ACCESS` (section 6.2). S1 replaces the export and the selection refresh callers. S2 replaces the write preview callers.
3. N7 costs one record read for each batch and each scoped session. S1 measures it with many open scoped sessions.
4. The cached row path needs no record test (section 6.1). S1 keeps the kit test of that invariant green.
5. S1 changes the gate answer to carry coverage. The API reads the gate in `entityRead` alone, so one S1 card changes the gate and its reader together.
6. S1 adds the scoped form of `ReadScope`. It changes the two producers and the five readers of section 6, and nothing else in the kit.
7. The OU records cite lines that moved or that the kit deletes. After the kit merges, S1 cites kit symbols:

| OU record citation                                                                                                                                             | Kit symbol or current line                                     |
| -------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------- |
| `device-query.ts:146-161` and `device-pager.ts:41-58` (`docs/research/ou-scoped-access-technical-design.md:143`, `:331`)                                       | `entityWhere` and `queryCacheHash`                             |
| `016:132-145` and `021:7-20` (`docs/research/ou-scoped-access-technical-design.md:142`, `:331`, `docs/research/ou-scoped-access-planning-baseline.md:127-128`) | `cc.entity_job_reader` in `016` (section 5)                    |
| `user-query.ts:166`, `:354-356`, `:361-432` (`docs/research/ou-scoped-access-planning-baseline.md:130`)                                                        | `entityWhere`, `orgUnitsSql`, and the kit selection statements |
| `device-pager.ts:41-58`, `user-pager.ts:47` (`docs/research/ou-scoped-access-planning-baseline.md:131`)                                                        | `queryCacheHash`                                               |
| `events-stream.ts:125-141`, `events.controller.ts:206-253` (`docs/research/ou-scoped-access-planning-baseline.md:139`)                                         | `entityFeed`, `feedReadable`, and `openFeed`                   |
| `libs/google-connection/src/lib/devices.ts:102` (`docs/research/ou-scoped-access-technical-design.md:169`)                                                     | `libs/google-connection/src/lib/devices.ts:108`                |
| admin-sdk-mock 0.4.0 at `package.json:16` (`docs/research/ou-scoped-access-technical-design.md:382`)                                                           | The base pins 0.6.0 (`package.json:16`)                        |

8. S1 gives `scopeCoversDomain` its real answer under rule 6 of the OU design for the domain.
   It replaces `FULL_ACCESS` in both domain refresh controllers (fact F4, `docs/research/ou-scoped-access-technical-design.md:332` at `dea8995`).
9. S1 decides which removed IDs a scoped session receives.
   Today `removedIds` pass through `scopeIds` beside `ids` (fact F5).
10. S1 gives the single 409 repeat (N11) to the reads outside `entityRequest`.
    Those reads are the Users landing count read and the Fleet Status store reads (fact F7).
11. S1 adds coverage to the scope that `openFeed` answers and to `recheckFeed`.
    `feedReadable` answers only a feed that the stream leaves out (facts F3 and F6).
12. Item 2 above names old caller files (fact F8).
    S1 replaces the export, selection refresh, and domain refresh callers.
    S2 replaces the three write preview callers.
13. No Postgres check refuses a grant of `users:read` alone at the four device callers of the gate.
    S1 changes the gate, so its tests add that check (`deployment/postgres/migrations/016-device-inventory.sql:182`, `:193`, `:227`, `:258` at `dea8995`).

The [OU technical design](ou-scoped-access-technical-design.md) cites these kit symbols now. The S1 build merged every card that S1 design section 7 names for these items.

## 12. Engineering choices, owner questions, risks, and follow-ups

| No. | Choice                                                                         | Reason                                                                                                                    |
| --- | ------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------- |
| EC1 | The one read gate is the existing `cc.entity_job_reader` (`019:105-124`).      | It already answers both entity types with the checks and messages of both old gates. A new name changes more tests.       |
| EC2 | EK-B4 edits `016`, `019`, and `021` in place and drops the two old gates.      | Development data is disposable (`AGENTS.md:27-28`). Card B10f split the existing `017` file (`docs/current-work.md:740`). |
| EC3 | Each slice query file keeps its entity parts and exports its descriptor.       | The smallest move. The Fleet Status statements stay there (D3).                                                           |
| EC4 | Callers outside the gated read pass `FULL_ACCESS` until S1 or S2.              | No new gate statement enters those paths, so no route test changes.                                                       |
| EC5 | The device refreshing statement keeps its form without an entity type filter.  | The Devices banner shows a running user refresh today. A change is visible, and Q3 forbids it.                            |
| EC6 | The status panels and the drill-through landing stay per entity (section 3).   | Q1 keeps grids and pages per entity.                                                                                      |
| EC7 | Fixes 1 and 2 form one card across contracts, worker, API, and browser.        | An event shape change cannot split by layer without a broken `main` between merges.                                       |
| EC8 | The timing tool follows the page benchmark and runs inside the review harness. | The harness already signs in and reaches Redis (`api-e2e/auth.test.mjs:1045-1052`).                                       |

Owner questions: none. Each decision follows an owner answer, a baseline default, or the code at the base commit.

| Risk                                                                       | Control                                                                                                             |
| -------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------- |
| A twin difference hides inside a merged kit function and changes behavior. | The SQL text snapshot, the unchanged entity suites, and the screenshot comparison of both grids in EK-F1 and EK-F2. |
| A missed consumer of Fixes 1 and 2 stops a live update.                    | EK-E1 lists every producer and consumer from `git grep`. EK-Q1 checks live row updates during a refresh.            |
| A kit call omits the scope, and S1 leaves a path open.                     | The scope is a required argument, and a missing scope throws. S1 greps `FULL_ACCESS` for every caller.              |
| Timing noise passes 10% without a regression.                              | Alternating rounds, 200 samples, and one repeat pair before a failure.                                              |
| Fleet Status work changes a twin file before the kit starts.               | Gate G-FS. Each card re-checks its cited lines at its start commit.                                                 |

Follow-ups outside this plan:

- The Devices freshness read counts a running user refresh (`api/src/app/devices/device-query.ts:316-321`). The owner decides whether the Devices banner shows it.
- `entityEntrySchema` holds device records (`libs/application-contracts/src/lib/entity-cache.ts:71-75`). Its rename touches worker sync code, so it waits for the refresh slice (D4).
- The user full sync imports its shared helpers from the device file (`worker/src/user-sync.ts:21-29`). The refresh slice replaces them (D4).
- `docs/research/fleet-status-counts-addendum.md` and `docs/research/2026-11-30-job-batch-kestra-checks.md` have no row in `docs/document-index.csv`.

Amended after the build: the Devices selection provider has no fence against the late answers of an earlier person. The Users provider has one (`frontend/src/app/entity-kit/entity-selection.ts:177-179`).
The fence is recorded, not active, and a follow-up card adds it after EK-Q1 at `dea8995`.

## 13. Card plan

Gate G-FS: the owner's Fleet Status sign-off. His "A" of 2026-12-06 placed the kit after it (section 1).
EK-Q0 and every build card start after G-FS. The eng-lead quotes the sign-off answer in the first card that starts.

Plan rules:

1. Each card starts from `origin/main` after its dependencies merge, and it re-checks its cited lines.
2. Each build card moves devices and users together and deletes both old copies of its layer (Q2).
3. Parallel cards share no file. EK-E1 runs beside EK-B1, EK-B2, or EK-B3. EK-F1 and EK-F2 run beside EK-B2, EK-B3, or EK-B4.
4. Each card keeps every route, event, and screen working on its own, so `main` works after each merge.
5. EK-Q0 merges before any build card starts. So its numbers come from `main` without the kit.
6. `deployment:postgres-integration` runs the Postgres suites. `frontend-e2e:test` runs the browser specs on route mocks.
7. Size is the estimate of added lines, tests and snapshot included. Each code card stays under about 3,000.

Amended after the build: the EK-B1 review ruling leaves the generated snapshot JSON files out of the size count. Every other size rule stays at `dea8995`.

| Order | Card  | Profile     | Content and file set                                                                                                                                                                                                                                                                                                                                                                               | After        | Gate                                                                                                                                                                                                               | Size  |
| ----- | ----- | ----------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ----- |
| 1     | EK-A1 | architect   | This design and the baseline copy. Files: the two research files and `docs/document-index.csv`.                                                                                                                                                                                                                                                                                                    | None         | Review. Docs PR merged.                                                                                                                                                                                            | Docs  |
| 2     | EK-Q0 | qa          | Timing before the kit (section 8). Files: the new `api-e2e/entity-kit-timing.mjs` and `docs/validation/entity-kit-timing/before.json`, the hook in `api-e2e/auth.test.mjs`, `docs/document-index.csv`.                                                                                                                                                                                             | EK-A1, G-FS  | Report merged. EK-B1 and EK-E1 wait for it.                                                                                                                                                                        | 350   |
| 3     | EK-B1 | backend     | Query kit: descriptor types, `entity-scope.ts`, `entity-sql.ts`, `entity-read.ts`, the snapshot, the test entity. Files: `api/src/app/entity-kit/`, both slice query files, both pagers, and both services. Also the selection refresh twins, `device-actions.ts`, `device-updates.ts`, `device-exports.ts`, and `api/project.json`. Also the twin unit tests and the import edits of section 9.2. | EK-Q0        | Snapshot equal. Entity suites unchanged. `api:test`, `application-contracts:test`, `deployment:postgres-integration`, `api-e2e:e2e`.                                                                               | 1,900 |
| 4     | EK-E1 | backend     | Fixes 1 and 2 (section 7). Files: the producers and consumers of sections 7.1 and 7.2, and the test lines of section 9.2.                                                                                                                                                                                                                                                                          | EK-Q0        | Each changed test line names an old shape. `api:test`, `worker:test`, `application-contracts:test`, `frontend:test`, `deployment:postgres-integration`, `api-e2e:admin-sdk-mock-integration`, `frontend-e2e:test`. | 600   |
| 5     | EK-B2 | backend     | Pager and browse: `entity-pager.ts`, `entity-browse.ts`. Both pager twins leave. Files: the kit, both pagers, both services, the browse routes of both controllers, the twin unit tests.                                                                                                                                                                                                           | EK-B1        | Entity suites unchanged. Gates of EK-B1.                                                                                                                                                                           | 1,300 |
| 6     | EK-B3 | backend     | Refresh and selection: the four kit modules of the refresh layer. Eight twin files leave. Files: the kit, the twins, both services, and both controllers. Also every importer of the twins at its start commit, and the twin unit tests.                                                                                                                                                           | EK-B2        | Entity suites unchanged. Gates of EK-B1.                                                                                                                                                                           | 1,600 |
| 7     | EK-B4 | backend     | Stream and gate: `entity-stream.ts`, Fix 3, the one read gate. Files: the kit, both stream twins, `events.controller.ts`, `events-stream.ts`, and `devices.controller.ts`. Also `016`, `017`, `019`, `021`, `025`, `deployment/postgres/index.mjs`, `user-attribute-categories.ts`, and the EK-B4 test edits of section 9.2.                                                                       | EK-B3, EK-E1 | Gates of EK-B1, plus `deployment:postgres-test` and `api-e2e:admin-sdk-mock-integration`.                                                                                                                          | 1,100 |
| 8     | EK-F1 | frontend    | Browser feed and requests: `entity-feed.ts`, `entity-api.ts`, row refresh, freshness, messages, the browser test entity. Files: the kit, six twin files, both stores, and the Fleet Status store and page. Also both pages and grids (imports), and the import edits of section 9.2.                                                                                                               | EK-E1        | Entity suites unchanged, apart from section 9.2. `frontend:test`, `frontend:lint`, `frontend-e2e:test`. A screenshot comparison of both grids shows no change.                                                     | 1,300 |
| 9     | EK-F2 | frontend    | Datasource and selection provider. Four twin files leave. Files: the kit, the twins, and every importer of the twins at its start commit.                                                                                                                                                                                                                                                          | EK-F1        | Gates of EK-F1.                                                                                                                                                                                                    | 1,500 |
| 10    | EK-Q1 | qa          | Timing after the kit (section 8). Walk the device and user browse steps and the Fleet Status drill-through. Check live row updates during a refresh.                                                                                                                                                                                                                                               | EK-B4, EK-F2 | The Q4 rule holds. Every step passes. Summary for the owner (D10).                                                                                                                                                 | Docs  |
| 11    | EK-T1 | tech-writer | Records: the `docs/current-work.md` entry and the D14 amendment (section 10). Also the "add an entity" checklist and the OU citations of section 11.                                                                                                                                                                                                                                               | EK-Q1        | STE lint clean. Citation check of each moved line. Prettier clean.                                                                                                                                                 | Docs  |

After EK-T1, the design addendum and the card plan of OU slice S1 start (`docs/workflows/ou-scoped-access.md:72`).

## 14. Add an entity

A new entity needs its own workflow record and owner direction first (`AGENTS.md:10`).
This checklist lists the engineering steps only.
Every `path:line` citation in this section names `dea8995`, not the repository base at the top of this document.

### 14.1 Shared contracts and SQL

Each item changes once per new entity.

| Item                | Where and what changes                                                                                                                                                   |
| ------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Entity type         | `entityTypeSchema` gains the type (`libs/application-contracts/src/lib/entity-types.ts:7`).                                                                              |
| Sync job checks     | The `entity_type` checks of `cc.entity_sync_jobs` and `cc.jobs` gain the type (`deployment/postgres/migrations/019-user-inventory.sql:99-101`, `020-user-sync.sql:8-9`). |
| Read gate           | `cc.entity_job_reader` gains the read action and its refusal text (`016-device-inventory.sql:143`, `:153-154`).                                                          |
| Read action schema  | `actionSchema` gains the read action (`libs/application-contracts/src/lib/authorization.ts:3`).                                                                          |
| Sync event          | `entityEventSchema` gains the `full-sync` member (`libs/application-contracts/src/lib/entity-cache.ts:108-130`).                                                         |
| Stream event schema | The stream event schema of the entity holds its frames.                                                                                                                  |

### 14.2 Server descriptor

One table row per field of `EntityDescriptor` (`api/src/app/entity-kit/entity-descriptor.ts:105-182`).

| Field              | What it holds                                                                           |
| ------------------ | --------------------------------------------------------------------------------------- |
| `type`             | The entity type of the gate, the stream, and the events.                                |
| `from`             | The SQL source text with its alias.                                                     |
| `customerColumn`   | The customer ID column, qualified by its alias.                                         |
| `idColumn`         | The ID column, qualified by its alias.                                                  |
| `selectColumns`    | The grid select list.                                                                   |
| `predicateClauses` | The SQL of each typed predicate.                                                        |
| `orderBy`          | The SQL order of one sort.                                                              |
| `grouping`         | The keys, order, and clauses of a grouped entity, or null.                              |
| `scopeColumn`      | The OrgUnit path column of the scope clause (S1).                                       |
| `rowsById`         | The entry version, the record columns, an optional record version, and an extra select. |
| `row`              | The grid row from a record and the freshness cutoff.                                    |
| `detail`           | The detail row from a record and the freshness cutoff.                                  |
| `refreshingFilter` | The entity filter of the refreshing statement, or none.                                 |
| `gateSql`          | The gate statement, which calls `cc.entity_job_reader` with the type.                   |
| `selectionSelect`  | The select list of the selection IDs statement.                                         |
| `detailColumns`    | An optional select expression after the grid columns.                                   |
| `countAlias`       | The row count alias of the OU list and the group list.                                  |
| `inventory`        | The sync state table and its count column.                                              |
| `entry`            | The Redis entry schema and an optional overlay.                                         |
| `freshness`        | The freshness cutoff at a given time.                                                   |
| `cacheKeyParts`    | The query parts of the cache key (N5).                                                  |
| `recordIdField`    | The record field that holds the ID.                                                     |
| `notFound`         | The 404 reason of a detail read (N3).                                                   |
| `storeUnavailable` | The 503 reason of a refresh store failure.                                              |
| `refreshLog`       | The logger context of a swallowed store failure.                                        |
| `selection`        | The rules `prefix`, `predicate`, `group`, and `removedColumn`.                          |
| `readAction`       | The read action of the feed open and its ping.                                          |
| `stream`           | The rules `schema`, `jobFinishedType`, `extraEvents`, and `hiddenFailures`.             |

The `selection` subfield holds `prefix`, `predicate`, `group`, and `removedColumn`.
The `stream` subfield holds `schema`, `jobFinishedType`, `extraEvents`, and `hiddenFailures`.

### 14.3 Browser descriptor

One table row per field of `EntityDescriptor` (`frontend/src/app/entity-kit/entity-descriptor.ts:46-82`).

| Field               | What it holds                                                 |
| ------------------- | ------------------------------------------------------------- |
| `type`              | The entity type of the frames, and the filter of the feed.    |
| `route`             | The route prefix of every request.                            |
| `rowId`             | The row field that holds the row ID.                          |
| `byIdsField`        | The body field of a rows-by-ID request.                       |
| `byIdsLimit`        | The most IDs that one rows-by-ID request carries.             |
| `rowsSchema`        | The rows-by-ID answer schema.                                 |
| `streamEventSchema` | The stream frame schema of the entity.                        |
| `events`            | The frame names that the entity follows.                      |
| `bannerTitle`       | The title of the stale banner.                                |
| `nouns`             | The message nouns `one` and `many`.                           |
| `refreshButton`     | The name of the refresh action.                               |
| `rowVersion`        | The record version of a row, for the older-answer fence (R8). |
| `rowPatch`          | True when the row refresh patches named fields (B4).          |

The datasource rules add `sort`, `filter`, `grouping`, and `view` (`frontend/src/app/entity-kit/entity-descriptor.ts:231-303`).
The selection rules add `gridId`, `tabKey`, `key`, `spec`, `empty`, `unavailableText`, `fence`, `pending`, `terms`, `groups`, `contextPredicates`, `contextColumns`, and `contextGroups`.
`selection.fence` is `true` for users and `false` for devices (`frontend/src/app/users/user-descriptor.ts:172`, `frontend/src/app/devices/device-descriptor.ts:198`).

### 14.4 Files a new entity adds

| Layer          | Files                                                                                                                                                                         |
| -------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Server query   | The slice query file with the descriptor (EC3).                                                                                                                               |
| Server service | The service.                                                                                                                                                                  |
| Migration      | The migration.                                                                                                                                                                |
| Controller     | The controller, with its routes and permission names (D2).                                                                                                                    |
| Feed           | The wiring in `api/src/app/events/events.controller.ts` and `api/src/app/events/events-stream.ts`, with `openFeed`, `feedReadable`, and `recheckFeed` and the new descriptor. |
| Worker         | The worker sync code and the SQL sync lifecycle stay per entity (D4).                                                                                                         |
| Edge           | The route family joins the 98,304-byte branch of `deployment/bootstrap/application-edge.mjs:297-305`. PR #366 shows the cost of a missing family.                             |
| Browser        | The descriptor file beside `frontend/src/app/devices/device-descriptor.ts`, the store, the grid, the filter editor, and the page (Q1).                                        |

### 14.5 Tests

- Twin guards: each behavior that differs from an existing entity is a descriptor field or option.
  Each gets a regression test that fails when a scratch copy drops the guard.
- The slice query tests use the inputs of the new entity.
  Both snapshot files stay byte-unchanged.
- The route tests cover the 404 and 503 reasons of the descriptor.
- A Postgres check proves that the gate refuses the read action of another entity.
- Stream frames run against literals.
  The feed drops the events of another entity type.
- An edge test runs at both bounds of the family.
  One end-to-end batch crosses the edge at the contract limit.
- The browser specs run.
  Every existing entity suite stays byte-unchanged.
- A read outside the gated read passes `FULL_ACCESS` and joins the caller list of section 6.2.
