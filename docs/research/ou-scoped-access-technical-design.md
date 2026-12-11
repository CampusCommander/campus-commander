# OrgUnit-scoped resource access

Technical design · Campus Commander · 2026-11-30

Status: on 2026-11-30 the owner approved the mockup and answered every question. Owner, in the main chat: "approve, all A for everything". The owner authorized the S1 build on 2026-12-06 ("A") and on 2026-12-08 ("Go ahead with this work"). S1 is built and waits for the owner review.

On 2026-11-30 the owner answered the seven baseline questions. Each question takes option 1 ([section 14.1](#141-baseline-questions-answered-2026-11-30)).
Later that day he chose option 1 (A) of Q8 to Q11, M1, and M2 ([section 14.2](#142-new-questions-answered-2026-11-30)). He accepted three stated defaults ([section 14.3](#143-engineering-defaults)).
S1 starts after the shared entity kit K1 (Q6). The [workflow record](../workflows/ou-scoped-access.md) holds the slices and the completion steps.

Scope: roles, OrgUnit collections, and access assignments, with their enforcement on every device, user, and job path.
Workflow gaps: G02, G03, and G05 in `docs/workflow-gaps.md`, with the evaluation finding AR-14.

Source: the planning baseline of 2026-11-30, the owner's words, and the repository records that each section cites.
The [planning baseline](ou-scoped-access-planning-baseline.md) sits beside this document. This document cites it as "baseline section N".

Repository base: `origin/main` at `500315c`. Fan-out design: `fo`, merged as PR #280.
The draft of 2026-11-30 cited `a3038d3` and a revision of the fan-out design on its branch. The stored copy cites the same text at `500315c`. Five citations moved to kit symbols, and each names `dea8995`.

Mockup: the approved [OrgUnit-scoped access mockup](../ui/designs/2026-11-30-ou-access.html) and its [notes](../ui/designs/2026-11-30-ou-access-notes.md) own the composition of the pages.
This document owns the data and the contracts. The screens outrank this document on composition.

Reading guide:

- [Purpose and authority](#1-purpose-and-authority), [scope](#2-outcome-and-scope), [vocabulary](#3-vocabulary), and [user workflows](#4-user-workflows)
- [Architecture](#5-architecture-and-reuse), [external API usage](#6-external-api-usage), [data model](#7-data-model), and [API contracts](#8-api-contracts)
- [UI integration](#9-ui-integration), [authorization](#10-authorization), [states and failures](#11-states-and-failures), and [testing](#12-testing-and-live-checks)
- [Risks](#13-risks), [owner questions and defaults](#14-owner-questions-and-engineering-defaults), [delivery plan](#15-delivery-plan), and the [Figma summary](#16-summary-for-the-figma-start-frame)

## 1. Purpose and authority

This document states the data, the contracts, the enforcement, and the tests that slices S1 to S3 need.
It leaves the layout to the mockup and the small choices to the engineering defaults (section 14.3).

### Conventions

- `pa` is `docs/workflows/platform-access.md`. `wg` is `docs/workflow-gaps.md`.
- `wj` is `docs/superpowers/specs/2026-10-16-device-write-jobs-design.md`.
- `fo` is `docs/superpowers/specs/2026-11-29-job-fan-out-fan-in-design.md`, merged as PR #280.
- `NNN` names a file in `deployment/postgres/migrations/`, for example `017` for `017-jobs.sql`.
- B1 to B29 name the binding decisions. "Default N" names a baseline default. E1 to E15 name the defaults of this document.
- Q1 to Q7 are the baseline questions. The owner's reply calls them OU1 to OU7.
- Q8 to Q11 are the questions of this document. M1 and M2 are the questions of the mockup.

### Owner direction

| Date       | Direction, verbatim                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             | Source    |
| ---------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------- |
| 2026-09-17 | "Access is scoped by OrgUnits or a collection of OrgUnuits"                                                                                                                                                                                                                                                                                                                                                                                                                                                     | `pa:767`  |
| 2026-09-17 | "A role is a collection of permissions. Like `devices-read`, `users-read`. Is saved as a role named `Librarian`s. A collection of orgUnits /devices/schools/smith/lib1, /devices/schools/smith/lib2 with a name like Smith Elementary. Note: An orgUnit collection is the best representation of a school in google workspace meta. Then you Make the Assignment, mSmith@school.edu is assigned Libraries and Smith Elementary. So Mrs. Smith can now read Devices and Users scoped by the orgUnit collection." | `pa:848`  |
| 2026-10-16 | "But we need to scope it. Platform Admins can see all jobs, Users can see their jobs, and we will have a permission so we can create a role such as \"Job Viewer\" that can see job status. If we can come up with a scoping mechanism. Id like to have \"You can view jobs of a selection or group of users\" like a manager who has techs he looks after."                                                                                                                                                    | `wg:155`  |
| 2026-11-29 | Question: "OU-level delegation for building technicians: start its workflow record? now / later". Answer: "3)now".                                                                                                                                                                                                                                                                                                                                                                                              | Main chat |
| 2026-11-30 | "OU all A, FS 1B 4A, SS all A"                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  | Main chat |
| 2026-11-30 | "approve, all A for everything"                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 | Main chat |

Reading of the first reply: "OU" names the seven questions of this workflow, and "A" names option 1. FS and SS answer other workflows.
Reading of the second reply: it approves the 12 mockup states. It chooses option 1 (A) of Q8 to Q11, M1, and M2.
Model reading ([baseline section 1](ou-scoped-access-planning-baseline.md#1-the-owners-words-and-the-reading)): a building technician works only on the devices and Google users inside named OrgUnits.
Only Platform Admin manages access (`pa:626-629`).

### Binding decisions

| No.           | Decision                                                                                                                                                                                                      | Source                                                             |
| ------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------ |
| B1, B2        | Roles hold granular permissions, without per-person exceptions. Owner-named: Device Read, Write, Deprovision, Bulk Actions, and User Read, Write, Schema Manage, Bulk Actions.                                | `pa:573-574`, `pa:641-647`                                         |
| B3, B4        | Write, Deprovision, and Bulk Actions include the Read of their entity, in the same scope. A bulk operation needs Bulk Actions and the action permission for the applicable scope.                             | `pa:695-699`, `pa:670-673`                                         |
| B5, B6        | User Schema Manage covers schema definitions only, and collections do not limit it. Group access is outside this workflow (G21).                                                                              | `pa:712-716`, `pa:729-731`                                         |
| B7, B8        | A device move needs Device Write in the current and the destination OrgUnit. The picker offers only writable destinations. A user move follows the same rule with User Write.                                 | `pa:743-747`, `pa:759-761`                                         |
| B9, B10       | Each OrgUnit in a collection has an Include descendants option. It defaults to off.                                                                                                                           | `pa:789-792`, `pa:807-808`                                         |
| B11, B12      | Collections have no exclusions. An enabled descendant scope follows the current Google hierarchy.                                                                                                             | `pa:821-824`, `pa:836-839`                                         |
| B13, B14      | An access assignment joins one platform user, one role, and one collection. A collection represents a school for access and creates no school entity.                                                         | `pa:850-855`, `pa:866-868`                                         |
| B15, B16      | A platform user can hold several assignments. Each role applies only within its own collection. Overlaps combine, and most permissive wins.                                                                   | `pa:880-883`, `pa:895-902`                                         |
| B17, B18, B19 | A saved role or collection change applies at once to every assignment that uses it. Effects on running work stay open (G08), and Q2 settles them here. Deletion of an assigned role or collection is blocked. | `pa:914-917`, `pa:922`, `pa:933-937`                               |
| B20, B21      | Asset Super Admin is a fixed built-in role with full asset access, and Platform Admin holds it. The four access pages stay separate.                                                                          | `pa:586-597`, `pa:610-611`, `pa:957-965`                           |
| B22, B23      | Job scoping waits for this design. Interim: `jobs:read` at platform or district scope sees every job. Others see their own jobs.                                                                              | `wg:189`, `docs/workflows/update-device-annotated-location.md:120` |
| B24           | The requester, a holder of `jobs:manage`, or a platform administrator cancels a job.                                                                                                                          | `wg:232`                                                           |
| B25           | Enforce permission on searches, counts, details, selection, preview, confirmation, dispatch, export, artifacts, audit, and SSE. Revalidate queued work.                                                       | `docs/portfolio/03-architecture.md:176-177`                        |
| B26           | Use stable Google entity IDs in references. OU path is a searchable attribute.                                                                                                                                | `docs/portfolio/02-domain-model.md:112`                            |
| B27, B28      | School creation and the built invitation workflow are disputed. Do not expand them. The device grid has no School column.                                                                                     | `AGENTS.md:8`, `docs/workflows/device-browsing.md:72-73`           |
| B29           | Each batch input item carries its OrgUnit path. The job keeps `target_org_unit_paths`.                                                                                                                        | `fo:132`, `fo:160`                                                 |

## 2. Outcome and scope

Platform Admin defines roles, OrgUnit collections, and access assignments on three Settings pages.
A scoped person then sees, changes, exports, and follows only the devices, Google users, and jobs inside the assigned collections.
PostgreSQL applies one scope test on every path. The fourth access page, Platform Users, keeps its built behavior (Q8).

| Included capability                                                                                                  | Slice | Source                    |
| -------------------------------------------------------------------------------------------------------------------- | ----- | ------------------------- |
| OrgUnit hierarchy table and its refresh                                                                              | S1    | Default 3, B12, B26       |
| Roles, collections, assignments, effective scope, and their three Settings pages                                     | S1    | B1 to B21                 |
| Read scope: grid, counts, OU filter, groups, selection, details, streams, export, refresh                            | S1    | B25, defaults 7, 16       |
| Session behavior after a saved access change, and the development seed                                               | S1    | Q1, Q7                    |
| Write scope: preview exclusions, OU picker, move rule, import validation, and the per-item check at each batch claim | S2    | B4, B7, Q2, defaults 8, 9 |
| Job visibility and cancel by scope, with Job Read and Job Manage                                                     | S3    | Q3, B24                   |

Excluded:

- Delegated access administration (`pa:626-629`), group access (B6), collection exclusions (B11), and Google admin role assignments.
- The Schools page, its routes, and migrations `012` to `014`. They stay unchanged (Q5, B27).
- Google user moves. No user move exists in the code today. B8 applies when one ships.
- Assignments for pending invitees (Q11), and data migration (`AGENTS.md:28-29`).

## 3. Vocabulary

The baseline vocabulary ([baseline section 5](ou-scoped-access-planning-baseline.md#5-vocabulary)) applies unchanged. These design terms add to it.

| Term              | Meaning                                                                                      | Code name                     |
| ----------------- | -------------------------------------------------------------------------------------------- | ----------------------------- |
| Asset action      | A device, user, or job action that a role can hold (section 7.2).                            | `ASSET_ACTIONS` (new)         |
| Full asset access | Every asset action everywhere: Platform Admin, or an Asset Super Admin assignment.           | coverage `all`                |
| Scope path        | One OrgUnit path where one assignment grants one action to one platform user.                | `cc.access_scope_paths` (new) |
| Coverage          | The answer for one person and one action: `all`, `scoped`, or none.                          | `cc.asset_coverage` (new)     |
| Scope revision    | A counter per platform user. Each recompute of that person's scope paths increments it.      | `scope_revision` (new column) |
| Missing entry     | A collection entry whose OrgUnit ID is absent from the current hierarchy. It grants nothing. | `missing: true`               |

Do not call a collection a "school" in labels. "Access assignment" stays distinct from the job term "Assignment" (`pa:859`).

## 4. User workflows

Scenario data: [baseline section 8](ou-scoped-access-planning-baseline.md#8-scenario-data). Customer `C0123456`, domain `example.org`.

1. **Define.** Platform Admin creates the role Building Technician. The editor shows each included Read (B3).
2. **Collect.** Platform Admin creates Smith Elementary with `/Schools/Smith` and turns on Include descendants (B10).
3. **Assign.** Platform Admin assigns Building Technician with Smith Elementary to `tech.lee@example.org`.
4. **Work in scope.** `tech.lee` opens Devices and sees 455 devices. The OU filter lists the three Smith OrgUnits only.
   A bulk update preview excludes devices outside the Device Write scope. The OU picker offers no Jones OrgUnit (B7).
5. **Follow jobs.** `lead.diaz` holds Tech Lead with North Cluster. Jobs lists each job whose target OrgUnits all lie inside North Cluster (Q3).
6. **Change access during work.** Platform Admin removes Device Write from Building Technician while `UPD-041` runs.
   The session of `tech.lee` continues with the new access (Q1). Each later batch of `UPD-041` skips its items with `permission-changed` (Q2).
7. **Google renames an OrgUnit.** The collection keeps its entry by ID. The next refresh recomputes the scope with the new path (B12, B26).

## 5. Architecture and reuse

| Responsibility                  | Component                                                                                | Mirrors the built component                                                                                                                                 |
| ------------------------------- | ---------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Hierarchy read from Google      | `GoogleDeviceReader.readOrgUnitTree`, unchanged                                          | `libs/google-connection/src/lib/devices.ts:655`, worker use at `worker/src/device-import.ts:1534`                                                           |
| Hierarchy store and refresh     | `cc.publish_org_units` (new), called by the device and user full syncs                   | The full sync publication of `worker/src/device-sync.ts`                                                                                                    |
| Manual hierarchy refresh        | `POST /api/access/org-units/refresh` (new)                                               | `api/src/app/devices/device-org-unit-tree.ts`: deadline, states, denied codes                                                                               |
| Saves, receipts, and their lock | SECURITY DEFINER functions, `cc.access_definition_changes` (new), the global access lock | `014-school-grants.sql:60-87`, `005-platform-access.sql:1-14`, `018-device-write-access.sql:30`                                                             |
| Effective scope                 | `cc.recompute_access_scope` (new) and `cc.access_scope_paths`                            | Baseline default 4                                                                                                                                          |
| Read gates                      | `cc.entity_job_reader`, changed to coverage                                              | `016-device-inventory.sql:139-158` at `dea8995`                                                                                                             |
| Grid scope clause and cache key | One `scopeClause` in the shared entity kit (K1). The key adds the scope revision         | `entityWhere` (`api/src/app/entity-kit/entity-sql.ts:135`), `scopeClause` (`entity-scope.ts:27`), and `queryCacheHash` (`entity-pager.ts:76`), at `dea8995` |
| Session continuation and reload | `AuthService.authenticate`, and an `access-changed` stream event                         | `api/src/app/auth/auth.service.ts:290-307`, `api/src/app/events/events-stream.ts`                                                                           |
| Write gates and previews        | `cc.write_capable`, `cc.device_writer`, and the user write gates, changed                | `017-device-write-jobs.sql:171-184` at `165e9aba`, `018-device-write-access.sql:4-19`, `028`, `029`                                                         |
| Per-item check at a batch claim | `cc.screen_job_batch_scope` (new)                                                        | The revalidation of `017-device-write-jobs.sql:194` at `165e9aba` and `wj:1026-1032`                                                                        |
| Job visibility                  | `cc.job_visible`, changed signature                                                      | `017-jobs.sql:120-133` at `165e9aba`                                                                                                                        |
| Development seed                | `seed-access.mjs` (new) in `deployment/operations/`                                      | The operator commands of `deployment/operations/cli.mjs`                                                                                                    |

## 6. External API usage

This workflow adds no Google call and no scope. It reuses one built read and adds a scope test before every built call.
It uses no `roleAssignments` call, no `privileges` call, and no OrgUnit write.
The setup list already holds `admin.directory.orgunit.readonly` (`libs/application-contracts/src/lib/google-capabilities.ts:45`).
Google applies no OrgUnit limit to a delegated call, so Campus Commander enforces scope itself ([baseline section 3](ou-scoped-access-planning-baseline.md#3-verified-api-facts-and-limits)).

| Production call                                                                                                                         | Use in this design                                   | Test double                              | Live read-only check  |
| --------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------- | ---------------------------------------- | --------------------- |
| [orgunits.list](https://developers.google.com/workspace/admin/directory/reference/rest/v1/orgunits/list)                                | Hierarchy refresh and the OU picker                  | admin-sdk-mock `directory.orgunits.list` | L1, L2, L3            |
| [chromeosdevices.list](https://developers.google.com/workspace/admin/directory/reference/rest/v1/chromeosdevices/list) and the ID reads | Unchanged. A scoped refresh sends only in-scope IDs. | admin-sdk-mock device routes             | L2                    |
| [users.list](https://developers.google.com/workspace/admin/directory/reference/rest/v1/users/list) and the ID reads                     | Unchanged. A scoped refresh sends only in-scope IDs. | admin-sdk-mock user routes               | L2                    |
| Device and user writes and commands                                                                                                     | Unchanged. The scope test runs before each send.     | admin-sdk-mock write routes              | None. No live writes. |

### Provider behavior not verified

| No. | Behavior                                                                   | Evidence                                                                                                                                                  | Live check                                     |
| --- | -------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------- |
| N1  | Google accepts `type=all_including_parent` and returns the root `/` entry. | The code sends that form (`libs/google-connection/src/lib/devices.ts:697-700`). The discovery document lists `allIncludingParent`. The mock accepts both. | L1                                             |
| N2  | One `orgunits.list` answer holds the whole hierarchy.                      | The discovery document shows no page token and no size limit. The code caps 10,000 units (`libs/google-connection/src/lib/devices.ts:108` at `dea8995`).  | L2                                             |
| N3  | Device and user paths use the same letter case as `orgunits.list` paths.   | The discovery document calls device paths case-insensitive. The update read-back compares without case (`worker/src/device-update.ts:701-711`).           | L3                                             |
| N4  | After a rename, the next device and user lists answer the new path.        | The discovery document derives `orgUnitPath` from the name and keeps the device `orgUnitId`.                                                              | L4, observation only. The mock test covers it. |

## 7. Data model

### 7.1 Tables

| Table                            | Columns and rules                                                                                                                                                  |
| -------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `cc.org_units`                   | `customer_id`, `org_unit_id` (key with the customer), `org_unit_path` (unique per customer), `parent_org_unit_id` (null for the root), `name`, `observed_at`.      |
| `cc.org_unit_hierarchy`          | One row per customer: `revision`, `refreshed_at`, `unit_count`, `failure`, `failed_at`.                                                                            |
| `cc.access_roles`                | `role_id`, `name` (1 to 100 code points, unique without case), `builtin` (null, `platform-admin`, or `asset-super-admin`), `revision`, `changed_at`, `changed_by`. |
| `cc.access_role_actions`         | `(role_id, action)` with an asset action. Built-in roles hold no rows, because their coverage is fixed (B20).                                                      |
| `cc.org_unit_collections`        | `collection_id`, `customer_id`, `name` (1 to 100 code points, unique without case), `revision`, `changed_at`, `changed_by`.                                        |
| `cc.org_unit_collection_entries` | `(collection_id, org_unit_id)`, `include_descendants` (default false, B10), `last_known_path`.                                                                     |
| `cc.access_assignments`          | `assignment_id`, `principal_id`, `role_id`, `collection_id`. Both references use `ON DELETE RESTRICT` (B19). The collection is null exactly for Asset Super Admin. |
| `cc.access_scope_paths`          | `(principal_id, action, org_unit_path, assignment_id)`. The effective scope of default 4.                                                                          |
| `cc.access_definition_changes`   | `id`, `actor_id`, `correlation_id`, `subject` (`role`, `collection`, `assignment`), `subject_id`, `previous`, `next`, `affected_principals`, `created_at`.         |

- One new migration holds these objects, with the next free number at build time.
- `cc.application_principals` gains `scope_revision integer NOT NULL DEFAULT 1`.
- The migration inserts the two built-in roles (default 18). Under Q8 option 1, no assignment names Platform Admin.
- `cc.security_events` gains `role-changed`, `collection-changed`, `assignment-changed`, and `org-units-refreshed` (pattern: `003-application-grants.sql:56-65`).
- The runtime role reads the scope paths and the hierarchy. Only SECURITY DEFINER functions write them (`docs/portfolio/phase-3-authorization.md:100-102`).

### 7.2 Asset actions and included permissions

The actions exist today (`libs/application-contracts/src/lib/authorization.ts:15-28`). Q4 sets the labels.

| Area    | Labels and actions                                                                                                                                                                                                                                 | Includes                          |
| ------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------- |
| Devices | Device Read `devices:read`                                                                                                                                                                                                                         | none                              |
| Devices | Device Write `devices:write`, Device Deprovision `devices:deprovision`, Device Bulk Actions `devices:bulk-actions`, Device Commands `devices:commands`, Device Wipe `devices:wipe`, Device Status `devices:status`, Device Export `devices:export` | Device Read                       |
| Users   | User Read `users:read`, User Schema Manage `users:schema-manage` (whole domain, B5)                                                                                                                                                                | none                              |
| Users   | User Write `users:write`, User Bulk Actions `users:bulk-actions`                                                                                                                                                                                   | User Read                         |
| Jobs    | Job Read `jobs:read`, Job Manage `jobs:manage`                                                                                                                                                                                                     | Job Manage includes Job Read (Q9) |

Asset actions lose the `district` scope kind (default 12). Non-asset actions keep `platform` and `district` (default 14).

### 7.3 Effective scope

`cc.recompute_access_scope(p_principals uuid[])` replaces the scope paths of each named platform user.

1. For each ordinary assignment, it takes the role actions with their included actions, without `users:schema-manage` (B5).
2. For each entry whose `org_unit_id` exists in `cc.org_units`, it takes the current path of that unit.
3. For an entry with Include descendants, it adds every descendant through `parent_org_unit_id` with a recursive query (B9, B12).
4. It writes one row per action, path, and assignment, and increments `scope_revision`.

- A missing entry adds no path (default 10). Asset Super Admin and Platform Admin write no rows.
- `cc.asset_coverage(p_actor, p_version, p_action)` answers `all`, `scoped`, or null.
  It answers `all` for an Asset Super Admin assignment, or for the action at platform scope in `cc.application_grants`.
  It answers `scoped` when a scope path exists. For `users:schema-manage`, a role that holds it answers `scoped`.
- A version mismatch raises SQLSTATE 42501 with DETAIL `permission-version` (section 8.1).

### 7.4 Hierarchy refresh

`cc.publish_org_units(p_customer, p_generation, p_units jsonb)` stores one complete `readOrgUnitTree` answer.

1. It takes the global access lock, then refuses an old connection generation.
2. It upserts each unit by ID, deletes each absent unit, and updates `last_known_path` of each entry.
3. When any path or parent changed, it increments the hierarchy revision and recomputes each user with an ordinary assignment.
   It increments `scope_revision` of those users only. It leaves `permission_version` unchanged ([baseline section 4.1](ou-scoped-access-planning-baseline.md#41-code-paths-and-sql-that-the-workflow-touches)).
4. When the path of a known unit changed, it requests a full device sync and a full user sync (E9).

The device and user full syncs call it before they publish their entities (default 3). A failed read changes nothing but `failure` (E8).

### 7.5 Saves

Each save function takes the global access lock and checks the actor with `platform-users:manage` at platform scope.
It checks `expectedRevision`, writes the change, and recomputes each affected platform user (B17).
It increments `permission_version` of each affected user, and writes the receipt and one security event in the same transaction.

## 8. API contracts

All routes answer JSON and validate with Zod schemas in `libs/application-contracts`.
Access routes need `platform-users:read` to read and `platform-users:manage` to write, both at platform scope (`pa:626`).

### 8.1 Session and identity

- `identitySchema` (`libs/application-contracts/src/lib/application-contracts.ts:60`) gains `assetCoverage` and `scopeRevision`. `grants` keeps the direct grants (P3).
- `assetCoverage` lists `{ action, coverage }` with `all` or `scoped`. The client enables controls from it (`docs/portfolio/phase-3-authorization.md:111`).
- On a version mismatch of an enabled user, `authenticate` stores the new version and continues (Q1). Others receive 401 `access-changed`.
- A gate that raises DETAIL `permission-version` inside one request answers 409 `access-reloaded`. The client repeats that request once (E5).
- After a change of either counter, the stream sends `{ type: 'access-changed' }` at its next ping, then closes (E7).
- The client then reloads the identity and the open rows. The ping runs every 25 seconds (`libs/application-contracts/src/lib/entity-cache.ts:40`).
- `GET /api/access/me` answers any signed-in person: `assetCoverage`, `scopeRevision`, and `assignments` of `{ roleName, collectionName }`.
- `GET /api/access/permissions` answers the section 7.2 catalog: `areas`, each with `{ action, label, includes, wholeDomain }`.

### 8.2 Platform Roles and Permissions

| Route                              | Body or query                             | Answer                                                                                                                                                                                                                      |
| ---------------------------------- | ----------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `GET /api/access/roles`            | none                                      | `items` of `{ roleId, name, builtin, permissionCount, assignmentCount, revision }`. Built-in roles first, then by name. Platform Admin counts the holders of the full platform grant set (`005-platform-access.sql:25-32`). |
| `GET /api/access/roles/:roleId`    | none                                      | The role with `permissions` (selected) and `coverage` (selected and included).                                                                                                                                              |
| `POST /api/access/roles`           | `{ name, permissions }`                   | 201 with the role.                                                                                                                                                                                                          |
| `PUT /api/access/roles/:roleId`    | `{ expectedRevision, name, permissions }` | The role and `affectedPrincipals`, a count.                                                                                                                                                                                 |
| `DELETE /api/access/roles/:roleId` | `?expectedRevision=`                      | 204, or 409 `in-use` with `assignmentCount`.                                                                                                                                                                                |

### 8.3 OrgUnit Collections

| Route                                          | Body or query                         | Answer                                                                                                                                         |
| ---------------------------------------------- | ------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------- |
| `GET /api/access/org-units`                    | none                                  | `hierarchy` of `{ revision, refreshedAt, unitCount, failure }`, and `units` of `{ orgUnitId, orgUnitPath, name, parentOrgUnitId }`.            |
| `POST /api/access/org-units/refresh`           | none                                  | The same answer, with `state` `granted`, `denied`, or `unavailable`, as the tree route answers.                                                |
| `GET /api/access/collections`                  | none                                  | `items` of `{ collectionId, name, entryCount, missingCount, assignmentCount, revision }`, by name.                                             |
| `GET /api/access/collections/:collectionId`    | none                                  | `entries` of `{ orgUnitId, orgUnitPath, lastKnownPath, includeDescendants, missing, coveredUnitCount }`.                                       |
| `POST /api/access/collections`                 | `{ name, entries }`                   | 201 with the collection. Each entry is `{ orgUnitId, includeDescendants }` and names a current unit. A saved missing entry stays (default 10). |
| `PUT /api/access/collections/:collectionId`    | `{ expectedRevision, name, entries }` | The collection and `affectedPrincipals`.                                                                                                       |
| `DELETE /api/access/collections/:collectionId` | `?expectedRevision=`                  | 204, or 409 `in-use` with `assignmentCount`.                                                                                                   |

### 8.4 Access Assignments

| Route                                          | Body or query                             | Answer                                                                          |
| ---------------------------------------------- | ----------------------------------------- | ------------------------------------------------------------------------------- |
| `GET /api/access/assignments`                  | `offset`, `limit` 1 to 100, `principalId` | `total` and `items` of `{ assignmentId, principal, role, collection, source }`. |
| `POST /api/access/assignments`                 | `{ principalId, roleId, collectionId }`   | 201 with the assignment. `collectionId` is null exactly for Asset Super Admin.  |
| `DELETE /api/access/assignments/:assignmentId` | none                                      | 204.                                                                            |

- `source` is `assignment`, or `platform-users` for a read-only Platform Admin row (Q8). A null `collection` reads "All assets" (default 13).
- The dialog lists platform users through `GET /api/platform-users` (`api/src/app/auth/platform-access.controller.ts:39`). An assignment has no edit (E3).

### 8.5 Errors

| HTTP     | Reason                                 | Cause                                                                                                       |
| -------- | -------------------------------------- | ----------------------------------------------------------------------------------------------------------- |
| 400      | `name-invalid`, `collection-empty`     | An empty or overlong name. A collection without an entry (default 11).                                      |
| 400      | `entry-unknown`, `permission-invalid`  | An entry outside the current hierarchy. An empty list, or a permission outside section 7.2.                 |
| 400      | `collection-required`                  | An ordinary role without a collection, or a built-in role with one.                                         |
| 403, 404 | none                                   | The caller is not Platform Admin, or the ID is unknown. The built texts apply.                              |
| 409      | `name-taken`, `revision-changed`       | A name that differs from another only by letter case (default 11). A stale `expectedRevision`.              |
| 409      | `in-use`, `builtin-fixed`              | Delete of an assigned role or collection (B19). An edit or a delete of a built-in role (B20).               |
| 409      | `assignment-exists`, `access-reloaded` | The same user, role, and collection already form an assignment. A version mismatch inside one request (E5). |

## 9. UI integration

The mockup owns the composition. The pages sit under Settings, one page per concern (UI-11, `docs/ui/rules.md:154-190`).

| Page or state                   | Data from the API                                                                                                                                                                                 |
| ------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Roles list and editor           | Section 8.2. A fresh install answers only the two built-in roles. The editor reads the section 8.1 catalog.                                                                                       |
| Collections list and editor     | Section 8.3, with `missingCount`. The tree, `refreshedAt`, and `failure` come from `GET /api/access/org-units`.                                                                                   |
| Assignments list and dialog     | Section 8.4 list with `source`, platform users, roles, and collections. A built-in role hides the collection choice.                                                                              |
| Scoped Devices, Users, and Jobs | The built routes, already scoped. `GET /api/access/me` feeds the caption `Your access: <collection>` under the page title (M1).                                                                   |
| Scoped preview and saved access | `exclusion_reason` `outside-write-scope` (default 8). A target outside the read scope shows only in the excluded count, without its serial number (M2). `affectedPrincipals` from each save (Q1). |

Frontend routes sit beside the built `platform-users` route (`frontend/src/app/app.routes.ts:167`). Controls follow `assetCoverage`, and the server stays authoritative.

## 10. Authorization

### 10.1 Rules

1. A resource is in scope for an action when coverage is `all`. Otherwise a scope path must match its current `org_unit_path` exactly (defaults 1, 6).
2. Overlapping assignments combine through the scope path rows (B16). Each row keeps its own assignment (B15).
3. A bulk operation needs the item inside the `*:bulk-actions` scope and inside the action scope (B4).
4. A device move needs the current and the destination path inside the Device Write scope (B7).
5. `users:schema-manage` needs coverage `all` or `scoped`, without a path (B5). A full domain refresh needs coverage `all`, or an entry for `/` with Include descendants (default 16).

### 10.2 Enforcement on every path

| Path                                                        | Today                                                                                                                                                                                    | Change                                                                                | Slice |
| ----------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------- | ----- |
| Read gates, grid rows, counts, groups, OU filter, selection | `cc.entity_job_reader` (`016:139-158`), and `entityWhere`, `entityOrgUnitsSql`, `entitySelectionIdsSql`, and `entitySelectedInSql` (`api/src/app/entity-kit/entity-sql.ts`) at `dea8995` | Coverage not null, then `scopeClause` on `org_unit_path` for coverage `scoped`        | S1    |
| Details, fresh reads, and refreshes                         | District grant                                                                                                                                                                           | HTTP 404 outside scope (default 7). In-scope IDs only. Rule 6 for the domain          | S1    |
| Stream `entity-batch` and sync state                        | Every ID and the domain `deviceCount`                                                                                                                                                    | In-scope IDs only. The in-scope count for coverage `scoped` (E13)                     | S1    |
| Export and Reports                                          | Three export actions (`017-device-file-jobs.sql:200-202` at `165e9aba`)                                                                                                                  | Targets inside the Device Export scope only (E12)                                     | S1    |
| Update, command, and status previews                        | `cc.write_capable` (`017-device-write-jobs.sql:171-184` at `165e9aba`)                                                                                                                   | `excluded` with `outside-write-scope` per target (default 8)                          | S2    |
| OU picker, move, and confirmation                           | Live tree (`api/src/app/devices/device-org-unit-tree.ts:46-50`), version, and digest                                                                                                     | `writable` per entry (E11). 400 `destination-outside-scope`. 409 `scope-changed` (E6) | S2    |
| Import validation                                           | Field rules (`worker/src/device-import.ts`)                                                                                                                                              | Rejected row "Outside your access" for the device or the new OrgUnit (default 9)      | S2    |
| User attribute previews and jobs                            | `028:18`, `:53`, `:151`, `:471`, `029:105`                                                                                                                                               | Per-user scope of `users:write`                                                       | S2    |
| Batch claim                                                 | Whole-job revalidation (`017-device-write-jobs.sql:194` at `165e9aba`)                                                                                                                   | Section 10.3                                                                          | S2    |
| Jobs, artifacts, and cancel                                 | `cc.job_visible` (`017-jobs.sql:120-133` at `165e9aba`) and its callers in `017`, `020`, `021`, `026`, `029`                                                                             | Section 10.4. Artifacts follow their job                                              | S3    |

Each `kind: 'district'` test of an asset action moves to coverage. [Baseline section 4.1](ou-scoped-access-planning-baseline.md#41-code-paths-and-sql-that-the-workflow-touches) counts 23 migration files and 12 API files.

### 10.3 Per-item check at a batch claim (Q2)

1. The revalidation stops the whole job only when the confirmer is disabled or holds the job action nowhere.
   The version equality of `017-device-write-jobs.sql:194` at `165e9aba` leaves the revalidation, because every access save increments the version.
2. After a `claimed` answer (`fo:297-306`), the runner reads the input file and calls `cc.screen_job_batch_scope`.
3. The call passes each operation number, entity ID, input path, and destination path. It answers the operation numbers outside scope.
4. An item is outside scope when its input path or its current inventory path leaves the confirmer's scope (E14).
5. The runner writes those items as `skipped` with `permission-changed` in its first result version. It sends the other items.

`cc.claim_job_batch` keeps its signature (`fo:604`). The input files carry the item paths (`fo:160`), because write jobs lose their `cc.job_targets` rows (`fo:94`).
User kinds keep their current scheduler until their fan-out slice (`fo:100`). Their batch revalidation calls the same function.

### 10.4 Job visibility (Q3)

`cc.job_visible` gains the parameter `p_paths`, the job's `target_org_unit_paths`. It answers true in three cases:

1. The viewer requested the job.
2. The viewer holds coverage `all` for `jobs:read` or `jobs:manage`.
3. One assignment grants `jobs:read` or `jobs:manage`, and every path of a non-empty `p_paths` lies in its scope paths.

`cc.jobs.target_org_unit_paths` (`017-jobs.sql:27` at `165e9aba`) holds the distinct target paths. S3 sets it on every job kind (default 17).
A schema definition job keeps an empty list, so only its requester and full asset holders see it.
The job stream keeps `seesEveryJob` for coverage `all`. Cancel uses the same test with `jobs:manage` (B24). This replaces the interim rule B23.

## 11. States and failures

| State or failure                              | Behavior                                                                                                      |
| --------------------------------------------- | ------------------------------------------------------------------------------------------------------------- |
| No hierarchy yet                              | The collection editor shows an empty tree and the refresh. Every collection grants nothing.                   |
| Hierarchy read denied or unavailable          | Refresh answers `denied` or `unavailable` with the failure code. The last hierarchy stays.                    |
| OrgUnit deleted in Google                     | The entry shows "This OrgUnit no longer exists in Google" and grants nothing (default 10).                    |
| OrgUnit renamed in Google                     | The entry keeps its ID. Rows of the old path hide until the requested syncs finish (E9).                      |
| Device in an OrgUnit newer than the hierarchy | The row hides until the next full sync refreshes the hierarchy. Scope fails closed.                           |
| Platform user without an assignment           | Devices, Users, and Jobs answer the built 403 text. Own jobs stay visible.                                    |
| Access saved during a session or a preview    | The next request uses the new access, and open pages reload. A confirmation answers 409 `scope-changed` (E6). |

## 12. Testing and live checks

Tests use admin-sdk-mock only (default 19). The repository pins version 0.6.0 (`package.json:16` at `dea8995`). No test writes to Google.

Mock additions: none in the mock itself. It serves `orgunits.list` with its three types and the OrgUnit writes.
One fixture holds the data of [baseline section 8](ou-scoped-access-planning-baseline.md#8-scenario-data). The tests rename `/Schools/Smith` through `orgunits.patch`, change one letter case, and delete one OrgUnit.
Scope preconditions: each test first states the platform user, each assignment with its role and collection, and the hierarchy revision.
It also states the expected scope path count and the coverage of each action that it calls.

### 12.1 Test groups

| Group                           | Checks                                                                                                                    | Slice    |
| ------------------------------- | ------------------------------------------------------------------------------------------------------------------------- | -------- |
| Scope and hierarchy (SQL)       | Descendants on and off, missing entry, overlap, root collection, rename, delete, case change, failed read, old generation | S1       |
| Contracts and saves             | Every section 8 schema. Revisions, duplicate names, blocked deletes, built-in roles, receipts, events, and both counters  | S1       |
| Read paths, stream, and session | Every S1 row of section 10.2 as `tech.lee`: 455 devices, 0 Jones devices. A save during a session, and a disabled user    | S1       |
| Write paths and batch claim     | Every S2 row of section 10.2, and scenario case 6 on the mock stack                                                       | S2       |
| Job visibility                  | Scenario cases 4 and 5, a schema definition job, and cancel by `jobs:manage`                                              | S3       |
| Frontend end-to-end             | The three pages, scoped Devices, scoped preview, and the reload, with route mocks                                         | S1 to S3 |

### 12.2 Live checks

| Check | Steps                                                                                                   | Pass                                                 |
| ----- | ------------------------------------------------------------------------------------------------------- | ---------------------------------------------------- |
| L1    | One hierarchy refresh through the built reader against the authorized test domain                       | HTTP 200 and exactly one entry without a parent (N1) |
| L2    | One full device sync and one full user sync, then a query of inventory paths absent from `cc.org_units` | 0 rows (N2)                                          |
| L3    | The L2 query counts the paths that match only without letter case                                       | 0 (N3)                                               |
| L4    | Observation after a rename that the owner makes in the Admin console. Not required for sign-off         | The next sync shows the new path (N4)                |

L1 to L3 read only, under the standing live test authorization (`AGENTS.md:38`). It permits no Google data mutation (`AGENTS.md:48`).

## 13. Risks

| Risk                                                                                                | Control                                                                                       |
| --------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------- |
| A root collection with descendants writes many scope path rows: up to 10,000 units for each action. | The unit cap of the reader. S1 measures one recompute of 10,000 units.                        |
| A rename hides the rows of the old path until the next syncs.                                       | E9 requests both full syncs at once.                                                          |
| A path that differs only by letter case hides rows (default 6).                                     | Live check L3. Exact comparison fails closed.                                                 |
| Open pages show old rows until the next ping after a save.                                          | Every request uses the new access. The page reloads at `access-changed`.                      |
| S2 and S3 depend on the fan-out build, which the merged fan-out design plans.                       | Section 10.3 uses only `fo` sections 3, 6.1, 10, and 11. A change there reopens section 10.3. |

## 14. Owner questions and engineering defaults

### 14.1 Baseline questions, answered 2026-11-30

<!-- prettier-ignore -->
> OU all A, FS 1B 4A, SS all A

Result: Q1 to Q7 take option 1. The text below is the baseline text with the chosen marks.

Q1. Saved access changes and open sessions. Platform Admin saves a role, a collection, or an assignment. What happens to each affected open session?

1. The session continues. The next request uses the new access, and open pages reload their rows. (Recommended, chosen)
2. The session ends, and the person signs in again. The current code does this (`api/src/app/auth/auth.service.ts:290-307`).

Cost: option 1 changes the session check and adds a reload in the client. Option 2 costs nothing now, but each collection save signs out every assigned technician.

Q2. Running jobs after narrowed access. A saved change removes write access to some targets of a running job. What happens to that job?

1. Each later batch skips the items outside the new scope with the reason `permission-changed`. The other items continue. (Recommended, chosen)
2. The whole job stops at its next batch, as the current rule does (`wj:1026-1032`).
3. The job keeps the scope of its confirmation until it ends.

Cost: option 1 adds a per-item OrgUnit test at each batch claim in the fan-out runner. Option 2 adds no work, but any role or collection save stops every running job of its assignees. Option 3 lets the work of a removed technician continue, against B25.

Q3. Job visibility for scoped viewers. This closes D5 and the request of 2026-10-16. Which jobs does a Job Read permission show?

1. Each job whose target OrgUnits all lie inside the collection of that assignment. Each requester still sees the jobs of that requester. Full-asset holders see every job. (Recommended, chosen)
2. Each job with at least one target inside the collection. The job detail hides the other rows, and its counts cover the shown rows only.
3. The jobs of named platform users. Platform Admin lists the people whose jobs each viewer sees.

Cost: option 1 reads `target_org_unit_paths` only. Option 2 filters the job detail table and recounts each job for each viewer. Option 3 adds a new entity, a Settings page, and a design.

Q4. Permissions that the code has and the owner has not named. Approve these role editor labels? Each includes Device Read, as Write does (B3).

Device Commands (Reboot). Device Wipe (Wipe user data, Powerwash). Device Status (Disable, Re-enable).
Device Export (Export, Reports). Job Read. Job Manage (Cancel).

1. Approve as listed. (Recommended, chosen)
2. Merge Device Commands, Device Wipe, and Device Status into Device Write.
3. Name your own labels or splits.

Cost: option 2 removes the separate grant for the destructive Wipe actions. A later split changes every saved role.

Q5. The built Schools page and the `school` scope kind.

1. Leave the Schools code unchanged and outside the new pages. A later decision removes it. (Recommended, chosen, `AGENTS.md:8`, `AGENTS.md:33`)
2. Remove the Schools page, its routes, and migrations 012 to 014 in S1. OrgUnit collections replace them.

Cost: option 1 keeps two OrgUnit-set mechanisms until the removal. Option 2 removes disputed code before the schools dispute has a resolved workflow.

Q6. Start of S1. The entity kit (K1) comes after the first fan-out slice (your answer "2) After", 2026-11-29).

1. Start S1 after K1, so the scope test is written once in the shared kit. (Recommended, chosen, AR-14)
2. Start S1 now, before K1. The scope test is written in the device code and the user code, and K1 absorbs both copies.

Cost: option 1 waits for the fan-out Q1 run and K1. Option 2 doubles the S1 query work and enlarges K1.

Q7. Test platform users for review. Your review of S1 needs a second platform user with an assignment.

1. A development seed command creates sample platform users and assignments. No product screen changes. (Recommended, chosen)
2. Use the built invitation pages as they are.
3. Build the invitation workflow of G01 first.

Cost: option 2 depends on disputed code (`AGENTS.md:8`). Option 3 puts a full workflow before this one.

### 14.2 New questions, answered 2026-11-30

After the hand-off of this design, the mockup, and six questions, the owner answered in the main chat:

<!-- prettier-ignore -->
> approve, all A for everything

Result: the 12 mockup states are approved, and Q8 to Q11, M1, and M2 take option 1 (A). Each option 1 below is the recommendation.

Q8. Platform Admin and direct asset grants. The Platform Users page edits raw grants through presets (`frontend/src/app/platform-access/scoped-grants.ts`).
Platform Admin holds full asset access through the `platform-administrator` preset (`libs/application-contracts/src/lib/authorization.ts:124`).

1. Keep Platform Admin on Platform Users as built. Access Assignments shows each Platform Admin as a read-only row. The API refuses other direct asset grants (B1). (Recommended, chosen)
2. Move the Platform Admin assignment to Access Assignments. Platform Users keeps enablement only.

Cost: option 1 shows Platform Admin on two pages. Option 2 rewrites the built grant editor, `cc.change_platform_access`, and its last-administrator protection.

Q9. Included permissions of the job labels. Q4 says that each new label includes Device Read. This design applies that to the Device labels only.

1. The Device labels include Device Read. Job Manage includes Job Read. Neither job label includes Device Read. (Recommended, chosen)
2. Every Q4 label includes Device Read, Job Read and Job Manage too.

Cost: option 2 gives every job viewer the device grid of the collection. Option 1 needs an explicit Device Read for a lead who browses devices.

Q10. Sign-in identity of the review accounts. A platform user signs in by OIDC issuer and subject, never by email (`docs/portfolio/phase-3-authorization.md:62`).

1. The seed command takes the issuer and subject of one or two test accounts that you control. It binds `tech.lee` and `lead.diaz` to them. (Recommended, chosen)
2. The seed creates identities that only automated tests use. You review through test reports and screenshots.

Cost: option 1 needs a second account at the configured sign-in provider. Option 2 gives you no hands-on review as a scoped person.

Q11. Assignments for pending invitees. G02 records that Platform Admin configures assignments for pending invitees (`wg:55`). The invitation workflow is disputed (`AGENTS.md:8`).

1. S1 assigns access to existing platform users only. Pending invitees wait for the G01 invitation workflow. (Recommended, chosen)
2. S1 adds assignments to pending invitations in the built invitation code.

Cost: option 1 leaves an owner-confirmed behavior for later. Option 2 expands disputed code.

M1. Scope indicator. Frames 07 and 11 show the collection of a scoped person.

1. A caption under the page title: `Your access: <collection>`, as frames 07 and 11 draw it. (Recommended, chosen)
2. A fixed chip in the filter row.
3. The scope in the grid status line only.

Cost: option 1 needs `GET /api/access/me` on Devices, Users, and Jobs. Options 2 and 3 change frames 07 and 11.

M2. Excluded rows outside the read scope. Frame 08 excludes two devices that Google moved out of the read scope of `tech.lee`.

1. The preview shows only the count of those devices. (Recommended, chosen)
2. The preview names the serial number of each of those devices, as frame 08 draws it.

Cost: option 1 changes frame 08 in the build. Option 2 shows serial numbers of devices outside the read scope of the person.

### 14.3 Engineering defaults

Baseline defaults 1 to 19 ([baseline section 7](ou-scoped-access-planning-baseline.md#7-proposed-defaults)) apply as written. Each section cites the ones that it applies.
The defaults below belong to this document. The owner can change each one.

The hand-off of 2026-11-30 stated three composition defaults. The owner accepted them without objection:

| Accepted default                                                                               | Frames     |
| ---------------------------------------------------------------------------------------------- | ---------- |
| The Jobs subtitle stays "District activity" for a scoped viewer.                               | 11         |
| The permission count of Platform Admin reads "All".                                            | 01, 10, 12 |
| A scoped person sees no domain and no customer ID in the menu, as the built app behaves today. | 07, 08, 11 |

The engineering defaults of this document follow.

| No. | Default                                                                                           | Reason                                                           |
| --- | ------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------- |
| E1  | Access routes sit under `/api/access`.                                                            | One prefix for the three pages, beside `/api/platform-users`.    |
| E2  | Saves use `expectedRevision` without a separate review step.                                      | A save changes shared definitions, not the grants of one person. |
| E3  | An assignment has no edit. Delete and create replace it.                                          | B13 makes its three parts its identity.                          |
| E4  | Limits: 200 roles, 500 collections, 500 entries per collection, 50 assignments per platform user. | Bounded answers without paging on two pages.                     |
| E5  | A version mismatch inside one request answers 409 `access-reloaded`. The client repeats it once.  | Q1 without a failed request after a save.                        |
| E6  | Confirmation answers 409 `scope-changed` when the scope revision differs from the preview.        | B25: confirmation enforces the current scope.                    |
| E7  | `access-changed` rides the one stream at its next ping.                                           | It reuses the built 25-second recheck.                           |
| E8  | A failed hierarchy read keeps the last hierarchy, and the sync continues.                         | Scope fails closed for new OrgUnits only.                        |
| E9  | A refresh that sees a changed path requests a full device sync and a full user sync.              | It shortens the hidden period after a rename.                    |
| E10 | The collection editor offers a manual hierarchy refresh.                                          | Default 3 gives the editor no other fresh source.                |
| E11 | The OU picker keeps its live read and marks `writable` per entry.                                 | B7. The picker reads a fresh tree today.                         |
| E12 | The export keeps the targets inside the Device Export scope and answers the left-out count.       | B16: a Read scope can exceed an Export scope.                    |
| E13 | Scoped streams answer the in-scope `deviceCount`.                                                 | Default 7, and `docs/portfolio/phase-3-authorization.md:90`.     |
| E14 | The per-item check tests the input path and the current inventory path.                           | Default 1 names the current OrgUnit. B25 revalidates.            |
| E15 | The seed refuses to run unless the connection points at admin-sdk-mock.                           | Default 19. No seed reaches a real domain.                       |

### 14.4 Departures from the baseline

| No. | Baseline text                                                                                                                                                                              | This design                                                                                                        | Reason                                                                                                                     |
| --- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------- |
| P1  | The draft baseline cited the first revision of the fan-out design on its branch (B29, [baseline section 4.2](ou-scoped-access-planning-baseline.md#42-interface-with-the-fan-out-design)). | Both stored documents cite the merged fan-out design: `fo:94`, `:100`, `:132`, `:160`, `:297-306`, `:452`, `:604`. | Later revisions moved its lines. The stored baseline cites the same text at the new lines.                                 |
| P2  | admin-sdk-mock 0.3.0 from a local copy ([baseline section 4](ou-scoped-access-planning-baseline.md#4-platform-facts))                                                                      | admin-sdk-mock 0.4.0 (`package.json:16`)                                                                           | The repository pin. Version 0.4.0 serves the same OrgUnit routes.                                                          |
| P3  | "New assignment scope. Device and user actions accept it." ([baseline section 4.1](ou-scoped-access-planning-baseline.md#41-code-paths-and-sql-that-the-workflow-touches))                 | No new `ResourceScope` kind. The session holds `assetCoverage`, and PostgreSQL holds the paths.                    | `grantsSchema` caps 256 grants (`libs/application-contracts/src/lib/authorization.ts:83`). Each resource test needs paths. |
| P4  | The scope tests read item paths from the input files ([baseline section 4.2](ou-scoped-access-planning-baseline.md#42-interface-with-the-fan-out-design), item 6)                          | The input path and the current inventory path (E14)                                                                | Default 1 and B25.                                                                                                         |
| P5  | The claim signature carries the item paths ([baseline section 4.2](ou-scoped-access-planning-baseline.md#42-interface-with-the-fan-out-design), item 5)                                    | The claim keeps its signature. A separate call runs after the input file read.                                     | The claim answers before the runner reads the input file (`fo:297-306`).                                                   |

## 15. Delivery plan

No card plan. Each slice ends with an owner sign-off.

| Slice | Content                                                                                                         | Starts after                                   | Done when                                             |
| ----- | --------------------------------------------------------------------------------------------------------------- | ---------------------------------------------- | ----------------------------------------------------- |
| S0    | The [workflow record](../workflows/ou-scoped-access.md), mockup approval, and answers to Q8 to Q11, M1, and M2. | Now                                            | Done on 2026-11-30: "approve, all A for everything".  |
| S1    | Sections 7, 8, and 9, the S1 rows of section 10.2, the session behavior, the seed, and live checks L1 to L3.    | S0 and the shared entity kit K1 (Q6)           | The owner walks scenario cases 1 and 3 as `tech.lee`. |
| S2    | The S2 rows of section 10.2, and section 10.3.                                                                  | S1 and the fan-out runner (`fo` section 6.1)   | Scenario cases 2 and 6 pass on the mock stack.        |
| S3    | Section 10.4.                                                                                                   | S2 and the fan-out job reads (`fo` section 10) | Scenario cases 4 and 5 pass as `lead.diaz`.           |

S1 order: schema and hierarchy refresh, saves and pages, read paths, session and stream, then the seed.
The workflow record, row G03 of `docs/workflow-gaps.md`, and `docs/current-work.md` record the approval. Rows G02 and G05 change at a slice sign-off.

## 16. Summary for the Figma start frame

1. Three new Settings pages: Roles, OrgUnit Collections, Access Assignments.
2. A role is a named set of permissions.
3. A collection is a named set of OrgUnits.
4. Each OrgUnit entry has Include descendants, off at first.
5. An assignment joins one person, one role, one collection.
6. Asset Super Admin needs no collection: "All assets".
7. Platform Admin rows show read-only on Access Assignments.
8. Scoped people see only rows inside their collections.
9. Previews exclude targets outside the write scope.
10. The OU picker offers only writable OrgUnits.
11. Saved access applies at once. Sessions stay open.
12. Job viewers see jobs fully inside one collection.
13. A deleted OrgUnit shows a warning and grants nothing.
14. A scoped person sees "Your access" and the collection under the page title.
15. A preview counts devices outside the read scope and names none.
