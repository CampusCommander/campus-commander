# OrgUnit-scoped access S1: design addendum and card plan

Technical design addendum · Campus Commander · 2026-12-07

Status: a design for review. It authorizes no build card.

Repository base: `6b7130329c3daeeb0677195eb513712444d4d242` (`6b71301`). Every `path:line` citation names this commit.

## 1. Conventions and sources

- "The OU design" is `docs/research/ou-scoped-access-technical-design.md`. "The kit design" is `docs/research/shared-entity-kit-technical-design.md`.
- "The baseline" is `docs/research/ou-scoped-access-planning-baseline.md`. "The record" is `docs/workflows/ou-scoped-access.md`.
- "The notes" is `docs/ui/designs/2026-11-30-ou-access-notes.md`. "State NN" names a state of `docs/ui/designs/2026-11-30-ou-access.html`.
- Labels B1 to B29, Q1 to Q11, M1, and M2 keep their OU design meaning (`docs/research/ou-scoped-access-technical-design.md:41-43`). Defaults 1 to 19 and E1 to E15 keep it too.
- N1 to N11, rules 1 to 5, and kit gaps 1 to 13 follow the kit design (`docs/research/shared-entity-kit-technical-design.md:204-224`, `:429-462`).
- S1-Q1 to S1-Q5 are the owner questions of section 8. EC1 to EC16 are the engineering choices of section 10.

This addendum refines OU design sections 8 (route forms), 10.2 (the S1 rows), and 15 (the S1 order).
It also refines kit design sections 6 (rules 1, 2, and 5), 11, and 13. Every other section of both designs stays in force.

## 2. Approval rulings

The OU design binds where an owner answer, a decision B1 to B29, or a default settles a point. Its other text is engineering text.

**R1, 2026-11-29, main chat.** The question was "OU-level delegation for building technicians: start its workflow record? now / later".
The record holds it (`docs/workflows/ou-scoped-access.md:20-21`).

<!-- prettier-ignore -->
> 3)now

**R2, 2026-11-30, main chat.** The reply chose option 1 of Q1 to Q7 (OU1 to OU7).
OU6 starts S1 after the kit (`docs/workflows/ou-scoped-access.md:23-40`).

<!-- prettier-ignore -->
> OU all A, FS 1B 4A, SS all A

**R3, 2026-11-30, main chat.** The reply approves the 12 states (`docs/workflows/ou-scoped-access.md:42-58`).
It chooses option A of Q8 to Q11, M1, and M2.

<!-- prettier-ignore -->
> approve, all A for everything

**R4, 2026-12-06, main chat.** The first reply chose the kit, then OU-scoped access.
The second reply chose option 1 of kit questions Q1 to Q5 (`docs/current-work.md:304-305`).

<!-- prettier-ignore -->
> A

<!-- prettier-ignore -->
> A to all

**R5, 2026-12-07, main chat.** The timing goal (`docs/current-work.md:315-320`).
Each interactive read keeps a p95 under 1,000 ms. A relative change records numbers only.

<!-- prettier-ignore -->
> Shit dont be so pedantic about response speed.  This is a utility, not a interactive game. Make sure we are tailoring out response goals appropriatly. If we are millisecond responses that makes me happy.

**R6, 2026-12-07, main chat.** The testing direction. Plan rules 7 and 8 of section 9 apply it.
The repository held no copy before this addendum.

<!-- prettier-ignore -->
> We still need to keep the project validated with honest testing.  I just dont want to completely loose all development speed becasue the testing regiment becomes too explicate.  I dont think we need a UI full smoke test for everything.  If we can validate via correct automated testing we shouldnt have to run a full UI test everytime. If we do we may need to engineer a way to streamline that process.

**R7, 2026-12-07, main chat.** The walk library question.
The question read "Should I build the scripted walk-through library?"
Option A read "yes, as one card now, before OU-scoped access starts".
The library target `frontend-e2e:client-review-walk` exists at the base (`frontend-e2e/project.json:23-28`).

<!-- prettier-ignore -->
> 1) A

## 3. Decisions

### 3.1 The gate (kit gap 5)

Today `cc.entity_job_reader` checks the version and a platform or district grant (`deployment/postgres/migrations/016-device-inventory.sql:139-158`).
`entityRead` reads the customer and the generation of its row alone (`api/src/app/entity-kit/entity-read.ts:33-37`).

1. The gate keeps its signature and its return type `cc.google_connection`, because twenty SQL callers assign its row.
2. Its check becomes coverage: the enabled principal holds the version, and `cc.asset_coverage` answers `all` or `scoped` for the read action.
3. A version mismatch raises SQLSTATE 42501 with DETAIL `permission-version` (OU design section 7.3). The refusal texts of `deployment/postgres/migrations/016-device-inventory.sql:153-154` stay.
4. The new `cc.entity_read_scope(p_actor,p_version,p_type)` calls the gate. It answers `customer_id`, `generation`, `coverage`, `scope_revision`, and `covers_domain`.
5. Both gate statements call it (`api/src/app/devices/device-query.ts:197-198`, `api/src/app/users/user-query.ts:198-199`). `entityRead` builds the scope from its row.
6. Card S1-B5 changes the gate, the new function, both statements, and `entityRead` together.

| Caller (`git grep -n entity_job_reader` over the migrations)                | Lines                                                                                                                                                                                                                                                                               | S1 rule                                                                                                        |
| --------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------- |
| `cc.read_device_sync`, `cc.read_user_sync`                                  | `deployment/postgres/migrations/016-device-inventory.sql:182`, `deployment/postgres/migrations/021-user-api.sql:29`                                                                                                                                                                 | Coverage `all` or `scoped`. The API scopes the count (3.6).                                                    |
| `cc.request_device_sync`, `cc.abandon_device_sync`                          | `deployment/postgres/migrations/016-device-inventory.sql:193`, `:227`, `:258`                                                                                                                                                                                                       | Coverage, then `cc.asset_covers_domain` (default 16).                                                          |
| `cc.request_user_sync`, `cc.abandon_user_sync`                              | `deployment/postgres/migrations/020-user-sync.sql:38`, `:64`, `deployment/postgres/migrations/021-user-api.sql:42`, `:69`                                                                                                                                                           | Coverage, then `cc.asset_covers_domain` (default 16).                                                          |
| `cc.create_entity_sync_job`                                                 | `deployment/postgres/migrations/016-device-inventory.sql:817`, `:838`, `deployment/postgres/migrations/019-user-inventory.sql:110`, `:131`, `deployment/postgres/migrations/020-user-sync.sql:422`, `:443`, `deployment/postgres/migrations/022-user-refresh-targets.sql:11`, `:32` | Coverage. For `scoped`, it keeps only the IDs whose row path lies in the scope. `022` holds the body in force. |
| `cc.abandon_entity_sync_job`                                                | `deployment/postgres/migrations/016-device-inventory.sql:869`, `deployment/postgres/migrations/019-user-inventory.sql:164`                                                                                                                                                          | Coverage. No path test, because the caller created the job.                                                    |
| `cc.read_user_attribute_categories`, `cc.replace_user_attribute_categories` | `deployment/postgres/migrations/021-user-api.sql:168`, `:183`, `:188`                                                                                                                                                                                                               | Coverage. No path test, because schema definitions cover the whole domain (B5).                                |

The comments at `deployment/postgres/migrations/017-jobs.sql:396`, `deployment/postgres/migrations/021-user-api.sql:4`, and `deployment/postgres/migrations/025-user-category-plan-routes.sql:7` stay.
The revoke list at `deployment/postgres/migrations/016-device-inventory.sql:997` keeps the signature.
Kit gap 13: an S1-B5 Postgres test proves the refusal of `users:read` alone at the four device callers.
Those callers sit at `deployment/postgres/migrations/016-device-inventory.sql:182`, `:193`, `:227`, and `:258`. The test covers a grant and an assignment.

### 3.2 The scope slot (kit gaps 3, 6, and 9)

The slot sits in `api/src/app/entity-kit/entity-scope.ts:9-60`. `FULL_ACCESS` stays the frozen value `{ coverage: 'all' }` (`:13`).
S1 adds the member `{ coverage: 'scoped', principalId, actions, revision, coversDomain }` to `ReadScope`.
`actions` lists the actions whose coverage is `scoped`. `revision` is the scope revision. `coversDomain` follows OU design section 10.1, rule 5.

| Reader                                                            | `FULL_ACCESS`      | Scoped member                                                                                                | Signature                                     |
| ----------------------------------------------------------------- | ------------------ | ------------------------------------------------------------------------------------------------------------ | --------------------------------------------- |
| `scopeClause` (`api/src/app/entity-kit/entity-scope.ts:27`)       | Null, no parameter | One `EXISTS` on `cc.access_scope_paths` per action, on `descriptor.scopeColumn`, with bound parameters (EC8) | Gains `values: unknown[]`                     |
| `scopeKeyParts` (`api/src/app/entity-kit/entity-scope.ts:39`)     | `[]`               | `['scope', principalId, revision, ...actions]` (N5, default 5)                                               | Unchanged                                     |
| `scopeIds` (`api/src/app/entity-kit/entity-scope.ts:45`)          | The input, no read | One `inScope` read of the batch IDs (kit gap 3)                                                              | Becomes `async scopeIds(scope, ids, inScope)` |
| `scopeSync` (`api/src/app/entity-kit/entity-scope.ts:51`)         | The input, no read | The sync state with the in-scope count (N7, E13)                                                             | Becomes `async scopeSync(scope, sync, count)` |
| `scopeCoversDomain` (`api/src/app/entity-kit/entity-scope.ts:57`) | True               | `coversDomain` (kit gap 8)                                                                                   | Unchanged                                     |

Rule 5 holds: no statement builder changes its signature (`docs/research/shared-entity-kit-technical-design.md:210`).
The builders pass their `values` array at the six `scopeClause` calls (`api/src/app/entity-kit/entity-sql.ts:152`, `:264`, `:321`, `:338`, `:360`, `:447`).

Named signature changes:

1. `scopeClause` gains `values`. The scoped clause binds the principal ID and the actions as parameters.
2. `scopeIds` becomes asynchronous with an `inScope` port. The feed holds no row path (`api/src/app/entity-kit/entity-stream.ts:184-185`).
3. `scopeSync` becomes asynchronous with a `count` port. E13 needs the in-scope count from the entity table.
4. `EntityStreamReads` gains `inScope(ids)` and `count()` (`api/src/app/entity-kit/entity-stream.ts:74-81`). Each controller supplies both.
5. `EntityFeedPort.authorize` takes the customer ID instead of the district resource. The port gains `scope(session)` (`api/src/app/entity-kit/entity-stream.ts:98-112`).

Paths at the feed (kit gap 3): `inScope` runs one statement per batch and scoped session.
It reads the IDs of `ids` and `removedIds` together: `customer_id=$1 AND <id column>=ANY($2) AND <scope clause>`.
A new builder `entityScopedIdsSql` holds it, with no condition on `removed_at`.

Removed IDs (kit gap 9): a scoped session receives each removed ID whose stored row path lies in its scope.
Removal keeps the row and its path (`deployment/postgres/migrations/023-device-removal-fence.sql:222-223`, `api/src/app/users/user-query.ts:63`).
A device that Google moves to a unit outside the scope reaches no scoped session (default 7). Risk R2 records the result.

Rule 1 keeps its two producers: callers outside the gated read take the scope of one gated read (3.3).
Rule 2 holds: producers build the value, and only the five readers read `coverage`.
`FULL_ACCESS` adds no SQL text and no parameter. So `api/src/app/entity-kit/sql-snapshot.json` and `api/src/app/entity-kit/sql-snapshot-supplement.json` stay byte-unchanged.

### 3.3 The `FULL_ACCESS` call sites (kit gaps 2, 8, and 12)

`git grep -n FULL_ACCESS` over `api/src` lists ten production sites, the same sites as at `fa7d122`. Imports and comments are no sites.

| Site                                            | Kind              | Slice | Card  | Replacement                                                                                                                                                                 |
| ----------------------------------------------- | ----------------- | ----- | ----- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `api/src/app/entity-kit/entity-read.ts:36`      | Producer          | S1    | S1-B5 | The scope from the row of `cc.entity_read_scope`. Coverage `all` answers `FULL_ACCESS`.                                                                                     |
| `api/src/app/entity-kit/entity-stream.ts:285`   | Producer          | S1    | S1-B7 | The answer of `port.scope(session)`, one gated read (3.4).                                                                                                                  |
| `api/src/app/devices/devices.service.ts:200`    | Selection refresh | S1    | S1-B5 | The scope of one gated read of the service.                                                                                                                                 |
| `api/src/app/users/users.service.ts:555`        | Selection refresh | S1    | S1-B5 | The scope of one gated read of the service.                                                                                                                                 |
| `api/src/app/devices/devices.controller.ts:236` | Domain refresh    | S1    | S1-B5 | The scope of one gated read. A false `scopeCoversDomain` answers 403 `domain-scope-required`, not the `TypeError` of `api/src/app/entity-kit/entity-domain-refresh.ts:129`. |
| `api/src/app/users/users.controller.ts:214`     | Domain refresh    | S1    | S1-B5 | The same replacement and the same 403 answer.                                                                                                                               |
| `api/src/app/devices/device-exports.ts:209`     | Export            | S1    | S1-B6 | The read scope of one gated read. The export SQL keeps the targets inside the export scope (E12, 3.7).                                                                      |
| `api/src/app/devices/device-actions.ts:282`     | Write preview     | S2    | None  | `FULL_ACCESS` stays. The write gates refuse a scoped person until S2 (3.7).                                                                                                 |
| `api/src/app/devices/device-updates.ts:553`     | Write preview     | S2    | None  | `FULL_ACCESS` stays until S2.                                                                                                                                               |
| `api/src/app/users/users.service.ts:448`        | Write preview     | S2    | None  | `FULL_ACCESS` stays until S2.                                                                                                                                               |

The refusal comes before `authorize` and before the sync request (`api/src/app/entity-kit/entity-domain-refresh.ts:127-131`).

### 3.4 The stream feed check (kit gap 11, E7, N10)

`openFeed` reads the sync state, then authorizes the read action for the district (`api/src/app/entity-kit/entity-stream.ts:276-285`). Default 12 removes that kind from asset actions.

1. `openFeed` keeps the protected sync read first. The gate refuses a caller without coverage with 42501 (3.1).
2. It then calls `port.authorize(session, readAction, customerId, correlationId)`. `AuthService` checks `session.identity.assetCoverage` (3.9), and a refusal writes the built `access-denied` audit row.
3. It answers `{ sync, scope }`. The scope comes from `port.scope(session)`, one gated read of the service.
4. `feedReadable` checks `assetCoverage` instead of the district grant (`api/src/app/entity-kit/entity-stream.ts:298-311`). It still writes no audit row.
   It still runs only for a feed that the stream omits (`api/src/app/events/events.controller.ts:208`, `:252`).
5. `recheckFeed` also compares `permissionVersion` and `scopeRevision` of the ping session with the open values (`api/src/app/entity-kit/entity-stream.ts:321-352`).
   A change answers `accessChanged: true`. The stream writes `{ type: 'access-changed' }`, then closes (E7). The ping runs every 25 seconds (`libs/application-contracts/src/lib/entity-cache.ts:40`).
6. Browser: `access-changed` joins the frame list (`frontend/src/app/jobs/live-feeds.ts:9-15`). The client reloads the identity, then reconnects.
   The new connection calls the one reload entry point `opened(true)` (`frontend/src/app/entity-kit/entity-feed.ts:19-20`, `frontend/src/app/jobs/live-feeds.ts:114-115`). Each store then reloads its rows (N10).

### 3.5 The browser request path (kit gap 10, N11, E5)

Decision: the single repeat sits in `auth.request` (`frontend/src/app/auth.store.ts:146`).
It repeats a request once when the answer is 409 with reason `access-reloaded`. It never repeats a second time.

Every API request of the client passes `auth.request`. So one place covers `entityRequest` (`frontend/src/app/entity-kit/entity-api.ts:34`) and the three bypasses.
The bypasses are `frontend/src/app/users/users.ts:437`, `frontend/src/app/fleet-status/fleet-status.store.ts:203`, and `:217`.
The server answers `access-reloaded` only from a gate that failed inside its transaction, so the repeat finds nothing applied (3.9).
The note at `frontend/src/app/entity-kit/entity-api.ts:24` moves to `auth.request`.

The choice covers the new access store of S1-F1 and 31 files. `git grep -c "auth.request("` over `frontend/src/app` without specs lists them:

- Devices and the kit: `frontend/src/app/devices/device-action-flow.ts`, `frontend/src/app/devices/device-action-sheet.ts`, `frontend/src/app/devices/device-export-import.store.ts`, `frontend/src/app/devices/device-grid-draft.store.ts`, `frontend/src/app/devices/device-org-unit-tree.store.ts`, `frontend/src/app/devices/device-update-flow.ts`, `frontend/src/app/devices/device-update-sheet.ts`, `frontend/src/app/devices/device-write-access.store.ts`, `frontend/src/app/entity-kit/entity-api.ts`.
- Users and Fleet Status: `frontend/src/app/users/user-attribute-bulk-flow.ts`, `frontend/src/app/users/user-attribute-edit-flow.ts`, `frontend/src/app/users/user-category-flow.ts`, `frontend/src/app/users/users.ts`, `frontend/src/app/fleet-status/fleet-status.store.ts`.
- Jobs: `frontend/src/app/jobs/job-activity.store.ts`, `frontend/src/app/jobs/job-detail.store.ts`, `frontend/src/app/jobs/jobs.store.ts`, `frontend/src/app/job-settings/job-settings.store.ts`, `frontend/src/app/job-settings/job-settings.ts`.
- Settings: `frontend/src/app/customer-settings/customer-settings.ts`, `frontend/src/app/customer-settings/customer.store.ts`, `frontend/src/app/google-connection/connection.store.ts`, `frontend/src/app/google-connection/credential-management.ts`.
- Connection, schools, and access: `frontend/src/app/google-connection/drive-settings.ts`, `frontend/src/app/google-connection/google-connection.ts`, `frontend/src/app/google-connection/health.store.ts`, `frontend/src/app/diagnostics/diagnostics.store.ts`, `frontend/src/app/invitations/invitations.ts`, `frontend/src/app/platform-access/platform-access.ts`, `frontend/src/app/schools/school-editor.ts`, `frontend/src/app/schools/schools.store.ts`.

### 3.6 Fleet Status under scope (kit gap 1)

- Counts: `deviceFleetStatusSql` and `userFleetStatusSql` build their WHERE with `entityWhere` and the request scope (kit design section 6.2). The services run them inside the gated read (`api/src/app/devices/devices.service.ts:329`, `api/src/app/users/users.service.ts:643`).
- Page total: for the scoped member, `entityInventorySql` counts the live in-scope rows of the entity table (`api/src/app/entity-kit/entity-sql.ts:351-365`). It still reads `observed_at` from the sync state row.
  `inventory` keeps its signature (`api/src/app/entity-kit/entity-browse.ts:148-164`), and `FULL_ACCESS` keeps its text.
- Sync read: both `sync` reads pass their answer through `scopeSync` (`api/src/app/devices/devices.service.ts:140`, `api/src/app/users/users.service.ts:489`). The scoped `deviceCount` and `userCount` count in-scope rows (`docs/portfolio/phase-3-authorization.md:90`).
- Link equals grid: each drill-through link opens the grid with the same predicates. The count and the grid build their WHERE with one `entityWhere`, one principal, and one scope revision.
  So each link count equals its grid count under every scope (`docs/research/shared-entity-kit-technical-design.md:256-257`). An S1-B5 Postgres test compares each count with its grid count for the `tech.lee` fixture.
- The page for a scoped person waits for S1-Q1. Until the answer, the Fleet Status route stays closed to a person without coverage `all`, as at the base.

### 3.7 Data model

OU design section 7 holds the tables, the effective scope, the hierarchy refresh, and the saves (`docs/research/ou-scoped-access-technical-design.md:173-240`). S1 adds these kit-facing parts:

- Migration number `039`: the highest file at the base is `deployment/postgres/migrations/038-device-write-switch.sql`, and the registry ends there (`deployment/postgres/index.mjs:139`).
  `039-ou-scoped-access.sql` holds all S1 SQL. Later S1 cards append `CREATE OR REPLACE` sections with unchanged signatures (EC3). Its grants follow `deployment/postgres/index.mjs:275-280`.
- Gate answer: `cc.entity_read_scope` (3.1). The scope revision joins the query cache key through `scopeKeyParts` (`api/src/app/entity-kit/entity-pager.ts:95`, N5).
- `cc.asset_covers_domain(p_actor,p_version,p_action)` answers true for coverage `all`. It also answers true for an assignment whose collection holds the root unit with Include descendants (default 16).
- District kind in S1 (defaults 12 and 14): `cc.asset_coverage` also answers `all` for a district grant (EC2). The grant names the connection customer.
  `actionScopeKinds` keeps `district` for the asset actions in S1 (`libs/application-contracts/src/lib/authorization.ts:57-70`).
  Reason: `grantSchema` refuses a stored grant whose kind leaves `actionScopeKinds` (`libs/application-contracts/src/lib/authorization.ts:80-85`). One card cannot remove the kind without breaking every stored grant.
- Write gates keep their grant checks until S2, for example `deployment/postgres/migrations/017-device-file-jobs.sql:350-352`. A scoped person holds no grant, so every write gate refuses that person in S1.
  S2 removes the asset `district` kind, the district branch of `cc.asset_coverage`, and the write gate grant checks together.
- Other direct asset grants (Q8 option 1, `docs/research/ou-scoped-access-technical-design.md:498`): `cc.review_platform_access` refuses a proposed set with an asset action. The full platform set is the one exception.
  The body in force sits at `deployment/postgres/migrations/014-school-grants.sql:22`. The platform access route answers 400 `asset-grant-refused`. The editor behavior waits for S1-Q3.
- Built grant presets (notes point 8, `docs/ui/designs/2026-11-30-ou-access-notes.md:208`): the four presets stay (`libs/application-contracts/src/lib/authorization.ts:112-143`). Only `platform-administrator` holds asset actions.
  The asset labels of `frontend/src/app/action-labels.ts:15-28` take the catalog labels of OU design section 7.2 (Q4). One name then holds for one permission.

### 3.8 Contracts and the edge

The edge admits only `GET`, `HEAD`, and `POST` (`deployment/bootstrap/application-edge.mjs:283-287`). The client sends only `GET` and `POST` (`frontend/src/app/auth.store.ts:160`).
The API holds no `@Put` and no `@Delete` route at the base. So every access write is a `POST`, and no edge method rule changes.

| OU design route                                | S1 route and body                                                                       |
| ---------------------------------------------- | --------------------------------------------------------------------------------------- |
| `PUT /api/access/roles/:roleId`                | `POST /api/access/roles/:roleId` with `{ expectedRevision, name, permissions }`         |
| `DELETE /api/access/roles/:roleId`             | `POST /api/access/roles/:roleId/delete` with `{ expectedRevision }`                     |
| `PUT /api/access/collections/:collectionId`    | `POST /api/access/collections/:collectionId` with `{ expectedRevision, name, entries }` |
| `DELETE /api/access/collections/:collectionId` | `POST /api/access/collections/:collectionId/delete` with `{ expectedRevision }`         |
| `DELETE /api/access/assignments/:assignmentId` | `POST /api/access/assignments/:assignmentId/delete` with `{}`                           |

The precedents are the invitation revoke and the platform access save (`deployment/bootstrap/application-edge.mjs:53-58`). Every other route and answer of OU design section 8 stays.

- Body cap: the `/api/access` write family joins the 98,304-byte branch (`deployment/bootstrap/application-edge.mjs:297-305`). The default cap is 4,096 bytes (`:313`).
  The worst body is a collection save of 500 entries (E4). An entry holds at most 171 bytes, because `orgUnitId` holds at most 128 ASCII characters (EC6).
  The entries reach 85,500 bytes, and the name adds at most 1,200 bytes as escapes. The body stays under 98,304 bytes.
- Pages: `phase3Pages` gains `/access/roles`, `/access/collections`, and `/access/assignments` (`deployment/bootstrap/application-edge.mjs:33-44`). The routes sit beside `platform-users` (`frontend/src/app/app.routes.ts:191`).
- API rules: one read rule and one write rule cover `/api/access` under phase 3. They follow `principalRead` and `principalWrite` (`deployment/bootstrap/application-edge.mjs:55-58`).
- `identitySchema` gains `assetCoverage` and `scopeRevision` (`libs/application-contracts/src/lib/application-contracts.ts:60-67`). `assetCoverage` holds at most 14 `{ action, coverage }` entries.
  Both keys carry defaults (`[]` and 1), so every built identity fixture stays valid (EC13). `grants` keeps the direct grants (P3).

### 3.9 Session behavior (Q1, E5, E7)

- Today a version mismatch swaps the session entry to `access-changed` and answers 401 (`api/src/app/auth/auth.service.ts:293-311`, `api/src/app/security.ts:47-52`).
- S1: for an enabled principal, `authenticate` stores the new version in the session entry and continues (Q1). A missing or disabled principal keeps the 401 path.
  `authenticate` also reads `assetCoverage` and `scopeRevision` (`api/src/app/auth/auth.service.ts:284-319`). So each request carries the current coverage.
- 409: a gate or a save that raises 42501 with DETAIL `permission-version` inside one request answers 409 `access-reloaded` (E5).
  The three `translate` functions map it (`api/src/app/devices/devices.service.ts:69`, `api/src/app/users/users.service.ts:99`, `api/src/app/jobs/jobs.ts:92`). The access service maps it the same way.
- PostgreSQL discards the transaction of the raise, so the repeat of section 3.5 finds nothing applied.

### 3.10 Hierarchy refresh (default 3, E8 to E10)

- Sync path: both full syncs read the tree with `readOrgUnitTree` (`libs/google-connection/src/lib/devices.ts:770`). They call `cc.publish_org_units` before the finish call.
  The finish calls sit at `worker/src/device-sync.ts:433` and `worker/src/user-sync.ts:154`. A failed tree read records `failure`, and the sync continues (E8).
- Manual route (E10): `POST /api/access/org-units/refresh` reads the tree as the OU picker does (`api/src/app/devices/device-org-unit-tree.ts:46-51`).
  It calls `cc.refresh_org_units`, which checks `platform-users:manage` at platform scope and calls `cc.publish_org_units`.
- E9 on the manual route: on `pathsChanged`, the route requests both full syncs through the built paths (`api/src/app/devices/devices.service.ts:151-190`, `api/src/app/users/users.service.ts:510`).
- E9 on the sync path needs a spike. The base starts each full sync from the API with an actor and an orchestration call (`api/src/app/devices/devices.service.ts:159-174`).
  The worker holds no request path. Card S1-B3 starts with that spike, and its hand-off names the path or the blocker (risk R3).
- Recompute at 10,000 units (`docs/research/ou-scoped-access-technical-design.md:415`): the save or refresh transaction runs `cc.recompute_access_scope`.
  S1-V1 records one recompute of a root collection with descendants and the six actions of Building Technician. It is a write outside the read gate (section 5).

### 3.11 Pages

| State                    | Slice | Card  | Composition source and note                                                       |
| ------------------------ | ----- | ----- | --------------------------------------------------------------------------------- |
| 01 roles list            | S1    | S1-F1 | Choices 1, 2, and 6                                                               |
| 02 role editor           | S1    | S1-F1 | Choice 3                                                                          |
| 03 collections list      | S1    | S1-F2 | Choice 2                                                                          |
| 04 collection editor     | S1    | S1-F2 | Choice 4. The manual refresh control waits for S1-Q5.                             |
| 05 assignments list      | S1    | S1-F1 | Choice 7                                                                          |
| 06 assignment editor     | S1    | S1-F1 | Choice 8                                                                          |
| 07 scoped devices        | S1    | S1-F4 | Choices 5 and 12                                                                  |
| 08 scoped preview        | S2    | None  | Choice 11 and M2. OU design section 10.2 places previews in S2.                   |
| 09 collection missing OU | S1    | S1-F2 | Choice 9                                                                          |
| 10 access saved          | S1    | S1-F1 | Choice 10. The running job line ships in S2 with the per-item check of Q2 (EC14). |
| 11 scoped jobs           | S3    | None  | M1. OU design section 10.2 places job visibility in S3.                           |
| 12 roles empty           | S1    | S1-F1 | Choice 13                                                                         |

- The choices sit at `docs/ui/designs/2026-11-30-ou-access-notes.md:170-192`, the states at `:87-100`, and the drafted strings at `:461-541`.
- Navigation: the three entries follow Platform invitations (choice 1, `frontend/src/app/shell/shell.html:139-147`). Their labels and the subtitle `Settings` are drafted (`docs/ui/designs/2026-11-30-ou-access-notes.md:172`).
- The scoped Users grid follows state 07 (`docs/ui/designs/2026-11-30-ou-access-notes.md:225`). Its caption and status line are drafted strings of S1-F4.
  The editors of states 02 and 04 close the gaps of `docs/ui/designs/2026-11-30-ou-access-notes.md:221-224`. Their copy becomes drafted strings of S1-F1 and S1-F2.
- The scoped OU filter lists the in-scope units only (choice 12, notes point 10). It changes `orgUnitOptions` (`frontend/src/app/devices/device-fields.ts:217`, `frontend/src/app/users/user-fields.ts:349`). No card invents a page, an entry, or a destination.

### 3.12 The review seed (Q7, Q10, E15)

- Sign-in: the simulated provider signs in only a subject of `reviewIdentities` (`api-e2e/client-review-identity.mjs:3-7`, `api-e2e/auth.test.mjs:478-491`). Its page offers one choice per subject (`docs/testing/client-review.md:13-20`).
  S1 adds the subjects `tech-lee` and `lead-diaz` with the names Lee Tran and Ana Diaz (`docs/ui/designs/2026-11-30-ou-access-notes.md:109`).
- The API matches the issuer and the subject only, never the email (Q10, `docs/portfolio/phase-3-authorization.md:62`).
- The new seed command `deployment/operations/seed-access.mjs` creates one platform user per subject under the simulated issuer. It takes `--issuer` and `--subject` pairs (Q10 option 1).
  It then creates the roles, collections, and assignments of baseline section 8 through the S1 save functions (`docs/research/ou-scoped-access-planning-baseline.md:205-228`).
- E15: the seed refuses unless the mock control answer of `GET /domains` lists the stored customer ID (`frontend-e2e/walks/README.md:43`).
- Scenario data: the review mock serves one fixture domain with the units and devices of baseline section 8 (EC15). The mock configuration lists its domains (`admin-sdk-mock.json:8-11`).
  The tier `medium` default stays for every other run (`api-e2e/project.json:39`).
- Order on the stack: the administrator connects the mock and runs one full device sync and one full user sync. The seed runs after them, because collections name hierarchy units.

## 4. Tests

- The kit snapshot files and the entity suites stay byte-unchanged (`docs/research/shared-entity-kit-technical-design.md:361-397`). The named exceptions follow.
- S1-B5: the gate rows of `api/src/app/entity-kit/entity-read.test.mjs` gain `coverage` and `scope_revision`.
  `api/src/app/entity-kit/entity-scope.test.mjs:33-35` awaits `scopeIds` and `scopeSync`, and `:54` tests the scoped member.
  `api/src/app/entity-kit/entity-domain-refresh.test.mjs:122-125` expects the 403 answer instead of the S1 placeholder message.
- S1-B7: `api/src/app/entity-kit/entity-stream-gate.test.mjs:59-61` receives the customer ID in `authorize`.
- S1-B8: each test that saves a direct asset grant outside the full platform set swaps that grant. Each card lists its changed lines in its hand-off.
- Guard tests fail when a scratch copy drops their guard (`docs/research/shared-entity-kit-technical-design.md:626-640`). Each hand-off names the scratch run.
- Each new route has a test where a caller without its platform action gets 403. A detail read outside the scope gets 404 for a device and a user (default 7).

| Card                | Nx targets                                                                                                                     | Guard tests                                                                                                  |
| ------------------- | ------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------ |
| S1-B1               | `deployment:postgres-integration`, `application-contracts:test`                                                                | Descendants off, missing entry, overlap, rename, case change, old generation                                 |
| S1-B3               | `worker:test`, `deployment:postgres-integration`, `api-e2e:admin-sdk-mock-integration`                                         | A failed tree read keeps the last hierarchy (E8)                                                             |
| S1-B2               | `deployment:postgres-integration`, `application-contracts:test`                                                                | Stale revision, assigned delete, built-in edit, duplicate name                                               |
| S1-B4               | `api:test`, `deployment:bootstrap-test`, `api-e2e:e2e`                                                                         | 403 per route without its platform action. Edge bodies of 98,304 and 98,305 bytes                            |
| S1-B5               | `api:test`, `deployment:postgres-integration`, `deployment:postgres-test`, `api-e2e:e2e`, `api-e2e:admin-sdk-mock-integration` | Scope clause, key part, detail 404, kit gap 13, domain 403, refresh ID filter, link equals grid, removed IDs |
| S1-B6               | `deployment:postgres-integration`, `api:test`                                                                                  | The export keeps in-scope targets and answers the omitted count                                              |
| S1-B7               | `api:test`, `application-contracts:test`, `api-e2e:e2e`                                                                        | Continuation, 409 mapping, `access-changed` at the ping, denial audit row                                    |
| S1-B8               | `deployment:postgres-integration`, `api:test`, `frontend:test`                                                                 | Refusal of a district asset grant                                                                            |
| S1-F1, S1-F2, S1-F4 | `frontend:test`, `frontend:lint`, `frontend-e2e:test`                                                                          | Route guards, drafted strings, scoped OU options                                                             |
| S1-F3               | `frontend:test`, `frontend-e2e:test`                                                                                           | One repeat, no second repeat, reload at `access-changed`                                                     |
| S1-P1               | `api-e2e:test`, a start of `api-e2e:client-review-mock`                                                                        | The seed refuses a connection outside the mock (E15)                                                         |

## 5. Timing

- Stack: the review stack of the kit timing on the pinned mock, tier `medium` (`docs/research/shared-entity-kit-technical-design.md:325-334`).
- Tool: `api-e2e/entity-kit-timing.mjs` gains the S1 operations. Each operation runs 10 warm-ups and 200 samples, and the p95 is sample 190.
- Gate G-TIME: each interactive read keeps a p95 under 1,000 ms (R5). Changes against the kit numbers are information only.
- Scoped principal: one Building Technician assignment with a collection of one generated school and its descendants.

| Operation                           | Request                                                              | Scale                                            | Gate          |
| ----------------------------------- | -------------------------------------------------------------------- | ------------------------------------------------ | ------------- |
| Scoped grid page, miss and hit      | `POST query`, 100 rows, both entities                                | 7,000 devices, 6,703 users                       | G-TIME        |
| Scoped row reads                    | `POST by-ids` with 500 IDs                                           | Same                                             | G-TIME        |
| Scoped OU list                      | `GET org-units`, both entities                                       | Same                                             | G-TIME        |
| Scoped Fleet Status counts          | `GET fleet-status`, both entities                                    | Same                                             | G-TIME        |
| Scoped selection change and resolve | `POST selection/ops`, `POST selection/resolve` with 100 IDs          | Same                                             | G-TIME        |
| Access reads                        | `GET` of roles, collections, assignments, `me`, and `org-units`      | E4 maxima: 200 roles, 500 collections            | G-TIME        |
| Stream, scoped sessions             | One batch of 100 IDs, timed to the last frame                        | 20 and 100 open scoped sessions (EC12)           | G-TIME        |
| Recompute                           | `cc.recompute_access_scope` for one root collection with descendants | 10,000 units, six actions, in the Postgres suite | Recorded only |
| Hierarchy publish                   | `cc.publish_org_units` with one renamed unit                         | 10,000 units                                     | Recorded only |
| Role save                           | `POST /api/access/roles/:roleId` that recomputes 50 assignees        | 50 assignments                                   | Recorded only |

The three writes stay outside the read gate. S1-V1 records their p95 values.

## 6. Live checks

One read-only `qa` card, S1-L1, runs L1 to L3 of OU design section 12.2 under the standing authorization (`AGENTS.md:38-48`).

- Preconditions: S1-B3 merged. The credential record lists `admin.directory.orgunit.readonly` as enabled (`libs/application-contracts/src/lib/google-capabilities.ts:45`).
- The card reads one hierarchy and runs one full device sync and one full user sync. It then runs the L2 and L3 queries and writes nothing in Google.
- Pass: the rows of `docs/research/ou-scoped-access-technical-design.md:402-406`, and each live unit ID matches the `orgUnitId` pattern of EC6. Empty collections are valid observations.

## 7. Kit gaps

| Gap | Decision                                                                                                                                                                                                                                                                                                                               | Card                    |
| --- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------- |
| 1   | Scoped counts, page total, and sync read count (3.6)                                                                                                                                                                                                                                                                                   | S1-B5, S1-F4            |
| 2   | Five S1 callers take the scope of a gated read. Three S2 callers keep `FULL_ACCESS` (3.3)                                                                                                                                                                                                                                              | S1-B5, S1-B6            |
| 3   | One `inScope` read per batch and scoped session (3.2). Timed with 100 sessions (section 5)                                                                                                                                                                                                                                             | S1-B5, S1-V1            |
| 4   | No record test. The kit test of `hydrate` stays green (`docs/research/shared-entity-kit-technical-design.md:235-247`)                                                                                                                                                                                                                  | S1-B5                   |
| 5   | The gate and `entityRead` change in one card (3.1)                                                                                                                                                                                                                                                                                     | S1-B5                   |
| 6   | The scoped member, both producers, and the five readers (3.2)                                                                                                                                                                                                                                                                          | S1-B5, S1-B7            |
| 7   | The OU design cites kit symbols that hold at the base: `api/src/app/entity-kit/entity-sql.ts:135`, `api/src/app/entity-kit/entity-scope.ts:27`, `api/src/app/entity-kit/entity-pager.ts:76`, `deployment/postgres/migrations/016-device-inventory.sql:139-158`, `libs/google-connection/src/lib/devices.ts:108`, and `package.json:16` | S1-T1 records the check |
| 8   | `coversDomain` from the gate answer, and 403 `domain-scope-required` (3.3)                                                                                                                                                                                                                                                             | S1-B5                   |
| 9   | Removed IDs whose stored path lies in the scope (3.2)                                                                                                                                                                                                                                                                                  | S1-B5                   |
| 10  | One repeat in `auth.request` (3.5)                                                                                                                                                                                                                                                                                                     | S1-F3                   |
| 11  | Coverage in `openFeed`, `recheckFeed`, and `feedReadable`, with the denial audit row (3.4)                                                                                                                                                                                                                                             | S1-B7                   |
| 12  | Export, selection refresh, and domain refresh in S1. Write previews in S2 (3.3)                                                                                                                                                                                                                                                        | S1-B5, S1-B6            |
| 13  | Postgres check of `users:read` alone at the four device callers (3.1)                                                                                                                                                                                                                                                                  | S1-B5                   |

## 8. Owner questions

Each question names behavior that no frame, owner answer, default, or record settles. Defaults 1 to 19 and E1 to E15 apply without a new question.

| ID    | Question                                                                                                                                                                                           | Options, recommended first                                                                                                                                                                 | Cost of each option                                                                                                                                         | Waits |
| ----- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------- | ----- |
| S1-Q1 | Fleet Status for a scoped person. No frame draws it, and the counts follow the scope either way (3.6).                                                                                             | 1. The page opens with the in-scope counts and the M1 caption under the title. 2. The page opens with the in-scope counts and no caption. 3. The page stays closed without coverage `all`. | 1: a fourth page reads `GET /api/access/me`, and the caption place is drafted. 2: scoped counts show without a cue. 3: technicians lose the landing counts. | S1-F4 |
| S1-Q2 | The full sync entry of the Refresh menu without whole-domain coverage (default 16). The Devices entry is Refresh Devices (`frontend/src/app/devices/devices.spec.ts:604`), and Users has its twin. | 1. The menu hides the entry for that person. 2. The entry shows disabled with a drafted hint. 3. The entry shows, and a click shows the refusal `domain-scope-required` with drafted text. | 1: a control disappears without a cue. 2: one drafted string. 3: an action that always fails.                                                               | S1-F4 |
| S1-Q3 | Asset rows of the Platform access grant editor. The editor offers each action of the chosen kind (`frontend/src/app/platform-access/scoped-grants.ts:63-65`), and Q8 refuses each asset row.       | 1. The editor lists no asset action, and Platform Admin keeps its preset. 2. The rows stay, and a save shows the refusal with drafted text. 3. The refusal waits for S2 with default 12.   | 1: a built screen changes without a frame. 2: rows that always fail. 3: a second grant path for asset access stays through S1.                              | S1-B8 |
| S1-Q4 | The omitted count of an export (E12). The export answers how many selected devices lie outside the Device Export scope. No frame draws the count.                                                  | 1. The export confirmation shows the count in one drafted line. 2. The export shows nothing.                                                                                               | 1: one drafted string. 2: the file holds fewer rows than the selection without a cue.                                                                       | S1-F4 |
| S1-Q5 | The manual hierarchy refresh of the collection editor (E10). State 04 draws the read time without a control (`docs/ui/designs/2026-11-30-ou-access.html:3362`).                                    | 1. A refresh icon button beside the read time in the tree head, with a drafted name. 2. No control in S1, and each full sync refreshes the hierarchy (default 3).                          | 1: a control that no frame draws. 2: a new OrgUnit stays out of the editor until the next full sync.                                                        | S1-F2 |

## 9. Card plan

Gate G-WALK: the scripted walk library merged. It holds at the base (`frontend-e2e/project.json:23-28`).
Gate G-TIME: each interactive read keeps a p95 under 1,000 ms (R5). Relative changes are information only.

1. Each card starts from `origin/main` after its dependencies merge, and re-checks its cited lines.
2. `main` works after each merge. S1-B1 and S1-B2 add the coverage objects without a caller. S1-B5 then moves every S1 read caller in one switch.
3. Until S1-B7, `openFeed` refuses a person without a grant, so no scoped feed opens.
4. Parallel cards share no file. Chain 1: `039-ou-scoped-access.sql` and `deployment/postgres/index.mjs`. Chain 2: the new `libs/application-contracts/src/lib/access.ts` and the contracts index.
5. Chain 3: `frontend/src/app/app.routes.ts` and `frontend/src/app/shell/shell.html`. Chain 4: `api/src/app/entity-kit/entity-stream.ts`. The edge has one card, S1-B4.
6. Size counts added lines with tests and without generated JSON. Each code card stays at most about 3,000.
7. A card without a visible change runs guard tests, CI suites, and a screenshot comparison of each touched screen. It runs no agent-driven UI walk (R6).
8. Owner-visible flows get a scripted walk of the changed flows on `frontend-e2e:client-review-walk` behind G-WALK. The walk adds steps for new screens only.
9. Each card that adds a route, a gate, or a SQL function keeps authorization and credential protection. No card adds a Google scope or a Google write.
10. A frontend card waits for its API card and lists its drafted strings. The owner rules on them at the end of S1.

| Order | Card  | Profile     | Content and file set                                                                                                                                                                                                                                                                                                                                                                                     | After                     | Gate                                                                      | Size  |
| ----- | ----- | ----------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------- | ------------------------------------------------------------------------- | ----- |
| 1     | S1-A1 | architect   | This design. Files: `docs/research/ou-scoped-access-s1-technical-design.md`, `docs/document-index.csv`.                                                                                                                                                                                                                                                                                                  | None                      | Review. Docs PR merged.                                                   | Docs  |
| 2     | S1-B1 | backend     | Schema and scope SQL (3.7): new `039-ou-scoped-access.sql` with the tables of OU design 7.1, `scope_revision`, built-in roles, events, `cc.asset_coverage`, `cc.asset_covers_domain`, `cc.recompute_access_scope`, `cc.publish_org_units`, and `cc.refresh_org_units`. Chains 1 and 2 with the catalog, the hierarchy answer, and the E4 limits. New `deployment/postgres/access-scope.integration.mjs`. | S1-A1                     | Section 4 row. Entity suites unchanged.                                   | 2,200 |
| 3     | S1-B3 | backend     | Hierarchy refresh in both full syncs (3.10). The E9 spike comes first. Files: `worker/src/device-sync.ts`, `worker/src/user-sync.ts`, their tests, and chain 1 when the spike needs SQL.                                                                                                                                                                                                                 | S1-B1                     | Spike result in the hand-off. Section 4 row.                              | 900   |
| 4     | S1-B2 | backend     | Saves of OU design 7.5 with receipts, events, and the B19 and B20 refusals. Chains 1 and 2 with the section 8 schemas. New `deployment/postgres/access-saves.integration.mjs`.                                                                                                                                                                                                                           | S1-B3                     | Section 4 row.                                                            | 2,000 |
| 5     | S1-B4 | backend     | Access routes (3.8, 3.10): a new module under `api/src/app/access/` with its registration and route tests, the test folder in `api/project.json`, and `deployment/bootstrap/application-edge.mjs` with its test.                                                                                                                                                                                         | S1-B2                     | Section 4 row.                                                            | 2,400 |
| 6     | S1-B5 | backend     | Read scope switch (3.1 to 3.3, 3.6): chain 1 for the gate, `cc.entity_read_scope`, and the caller rules. Both gate statements, `entity-read.ts`, `entity-scope.ts`, `entity-sql.ts`, `entity-browse.ts`, `entity-domain-refresh.ts`, chain 4 for the async readers, `events.controller.ts` for the two new reads, both services, both controllers, and the section 4 exceptions.                         | S1-B2                     | Snapshot byte-unchanged. Section 4 row.                                   | 2,600 |
| 7     | S1-B6 | backend     | Export scope (E12): chain 1 replaces `cc.create_device_export_job` and `cc.device_export_credential` (`deployment/postgres/migrations/017-device-file-jobs.sql:202`, `:252-254`, `:280`, `:289-291`). Also `device-exports.ts` and the receipt `omittedCount` with default 0.                                                                                                                            | S1-B5                     | Section 4 row.                                                            | 900   |
| 8     | S1-B7 | backend     | Session and stream (3.4, 3.9): `auth.service.ts`, `identitySchema`, the three `translate` maps, chain 4 for `openFeed`, `recheckFeed`, and `feedReadable`, `events.controller.ts`, `events-stream.ts`, and the `access-changed` frame.                                                                                                                                                                   | S1-B5                     | Section 4 row.                                                            | 1,800 |
| 9     | S1-B8 | backend     | Direct asset grants (3.7): chain 1 for the `cc.review_platform_access` refusal, the platform access route answer, the S1-Q3 editor change in `scoped-grants.ts`, and the labels of `action-labels.ts`.                                                                                                                                                                                                   | S1-B6                     | S1-Q3 answered. Screenshot comparison of Platform access and invitations. | 800   |
| 10    | S1-F1 | frontend    | Roles and Access assignments: states 01, 02, 05, 06, 10, and 12. New files under `frontend/src/app/access/`, the access store, and chain 3.                                                                                                                                                                                                                                                              | S1-B4, S1-B7              | Section 4 row. Drafted strings listed.                                    | 2,600 |
| 11    | S1-F2 | frontend    | OrgUnit collections: states 03, 04, and 09, and the S1-Q5 control. Collection files under `frontend/src/app/access/` and chain 3.                                                                                                                                                                                                                                                                        | S1-F1                     | S1-Q5 answered. Section 4 row.                                            | 2,200 |
| 12    | S1-F3 | frontend    | Request repeat and reload (3.4, 3.5): `auth.store.ts`, `live-feeds.ts`, and the note of `entity-api.ts`. No visible change.                                                                                                                                                                                                                                                                              | S1-B7                     | Guard tests. Screenshot comparison of Devices and Users shows no change.  | 600   |
| 13    | S1-F4 | frontend    | Scoped Devices, Users, Fleet Status, and export: read gates on `assetCoverage` (`frontend/src/app/devices/devices.store.ts:61`, `frontend/src/app/users/users.store.ts:63`), the M1 caption, the status line, the scoped OU options, chain 3, and the answers of S1-Q1, S1-Q2, and S1-Q4.                                                                                                                | S1-F2, S1-F3, S1-B6       | S1-Q1, S1-Q2, and S1-Q4 answered. Section 4 row.                          | 2,000 |
| 14    | S1-P1 | platform    | Review seed (3.12): the new `deployment/operations/seed-access.mjs`, `api-e2e/client-review-identity.mjs`, the fixture domain and its switch in `api-e2e/auth.test.mjs` and `admin-sdk-mock.json`, and `docs/testing/client-review.md`.                                                                                                                                                                  | S1-B2                     | Section 4 row.                                                            | 900   |
| 15    | S1-V1 | qa          | Timing of section 5. New rows in `api-e2e/entity-kit-timing.mjs` and a report under `docs/validation/`.                                                                                                                                                                                                                                                                                                  | S1-B8, S1-F4, S1-P1       | G-TIME.                                                                   | Docs  |
| 16    | S1-V2 | qa          | Scripted walk of the changed flows: new steps for states 01 to 07, 09, 10, and 12, and for Completion item 1 with cases 1 and 3. New walk files under `frontend-e2e/walks/`.                                                                                                                                                                                                                             | S1-B8, S1-F4, S1-P1       | G-WALK. Every step passes.                                                | 600   |
| 17    | S1-L1 | qa          | Live checks L1 to L3 (section 6). Read-only.                                                                                                                                                                                                                                                                                                                                                             | S1-V1, S1-V2              | Pass rows of OU design 12.2.                                              | Docs  |
| 18    | S1-T1 | tech-writer | Records: the record, the OU design citations, the kit design, `docs/current-work.md`, and rows G02, G03, and G05.                                                                                                                                                                                                                                                                                        | S1-L1, owner review of S1 | STE lint clean. Citation check of each moved line.                        | Docs  |

The order follows the S1 order of `docs/research/ou-scoped-access-technical-design.md:593`. S1-F1 waits for S1-B7, because state 10 states the session rule of Q1.
S1 ends with the owner's review of the walk of Completion item 1 (`docs/workflows/ou-scoped-access.md:93`, `:97`).

## 10. Engineering choices and risks

| No.  | Choice                                                                                      | Reason                                                                                                 |
| ---- | ------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------ |
| EC1  | The gate keeps its return type, and `cc.entity_read_scope` carries coverage to the API.     | Twenty SQL callers assign the gate row.                                                                |
| EC2  | `cc.asset_coverage` answers `all` for a district grant of the connection customer until S2. | `grantSchema` refuses a kind that leaves `actionScopeKinds`. S2 removes the kind with the write gates. |
| EC3  | All S1 SQL sits in `039`. Later S1 cards append `CREATE OR REPLACE` sections.               | Development data is disposable (`AGENTS.md:27`). One file holds the S1 schema.                         |
| EC4  | Access writes use `POST`, and deletes use a `/delete` suffix.                               | The edge and the client admit only `GET`, `HEAD`, and `POST`.                                          |
| EC5  | The `/api/access` write family joins the 98,304-byte branch.                                | A 500-entry collection save reaches 86,700 bytes at most.                                              |
| EC6  | `orgUnitId` holds 1 to 128 letters, digits, colons, hyphens, or underscores.                | It bounds the body. L1 checks the live IDs against it.                                                 |
| EC7  | The single 409 repeat sits in `auth.request`.                                               | One place covers 31 caller files and the new pages.                                                    |
| EC8  | The scoped clause is an `EXISTS` on `cc.access_scope_paths` with bound parameters.          | Exact path match (default 6). No session value enters the SQL text.                                    |
| EC9  | The feed reads in-scope IDs once per batch and scoped session, with removed rows.           | `scopeIds` holds no path. Removal keeps the row path.                                                  |
| EC10 | A domain refresh without domain coverage answers 403 `domain-scope-required`.               | Default 16. A `TypeError` answers 500.                                                                 |
| EC11 | Callers outside the gated read take the scope of one gated read.                            | Rule 1 keeps two producers.                                                                            |
| EC12 | The stream timing uses 20 and 100 open scoped sessions.                                     | Kit gap 3 names many sessions. The kit timed 20 readers.                                               |
| EC13 | `identitySchema` adds both keys with defaults.                                              | Built fixtures stay valid without a sweep.                                                             |
| EC14 | The S1 build of state 10 omits the running job line.                                        | S1 has no per-item skip. Q2 lands in S2.                                                               |
| EC15 | The review mock serves a fixture domain with the baseline scenario.                         | Completion item 1 counts 455 devices and three Smith units. The tier `medium` holds other units.       |
| EC16 | `access-changed` reloads the identity, and the reconnect reloads the rows.                  | N10 names one reload entry point.                                                                      |

| Risk                                                                                                                       | Control                                                                  |
| -------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------ |
| R1: a missed `FULL_ACCESS` caller leaves a path open.                                                                      | S1-B5 re-runs the grep of section 3.3 at its start commit.               |
| R2: a device that Google moves outside the scope stays on an open page.                                                    | Every later read omits the row. The next grid read removes it.           |
| R3: E9 on the sync path has no request without an actor.                                                                   | The S1-B3 spike. The manual route keeps E9 meanwhile.                    |
| R4: a root collection writes 10,000 rows per action.                                                                       | S1-V1 records the recompute.                                             |
| R5: the OU design cites `017` lines from before the file split (`docs/research/ou-scoped-access-technical-design.md:334`). | S1 cites `017-device-file-jobs.sql`. S1-T1 re-points the S2 and S3 rows. |
