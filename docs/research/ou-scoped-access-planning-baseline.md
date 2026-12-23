# Planning baseline: OrgUnit-scoped resource access

Topic: gap G03 (with the related gap G02) and evaluation finding AR-14.

Repository base: `origin/main` at `500315c`. Citations use `path:line` at that commit.
The draft of 2026-11-30 cited `a3038d3` and a revision of the fan-out design on its branch. The stored copy cites the same text at `500315c`.

Abbreviations: `pa` is `docs/workflows/platform-access.md`. `wg` is `docs/workflow-gaps.md`. `wj` is `docs/superpowers/specs/2026-10-16-device-write-jobs-design.md`. `fo` is `docs/superpowers/specs/2026-11-29-job-fan-out-fan-in-design.md`, merged as PR #280.

Status: planning input, answered. On 2026-11-30 the owner answered every question and approved the mockup ([Owner answers](#owner-answers--2026-11-30)). It authorizes no build.
The [technical design](ou-scoped-access-technical-design.md) cites this baseline as "baseline section N". The [workflow record](../workflows/ou-scoped-access.md) holds the answers.

The platform-access record lists no design for its access pages (`pa:5`). The [OrgUnit-scoped access mockup](../ui/designs/2026-11-30-ou-access.html) sets the pages of this workflow.

## 1. The owner's words and the reading

The question on 2026-11-29 was "OU-level delegation for building technicians: start its workflow record? now / later".
Owner, verbatim: "3)now". Source: row 3 of the eng-lead's batch plan of 2026-11-29, which stays outside the repository.

Earlier owner words that set the model:

- "Access is scoped by OrgUnits or a collection of OrgUnuits" (`pa:767`).
- "A role is a collection of permissions. Like `devices-read`, `users-read`. Is saved as a role named `Librarian`s. A collection of orgUnits /devices/schools/smith/lib1, /devices/schools/smith/lib2 with a name like Smith Elementary. Note: An orgUnit collection is the best representation of a school in google workspace meta. Then you Make the Assignment, mSmith@school.edu is assigned Libraries and Smith Elementary. So Mrs. Smith can now read Devices and Users scoped by the orgUnit collection." (`pa:848`).
- Jobs: "But we need to scope it. Platform Admins can see all jobs, Users can see their jobs, and we will have a permission so we can create a role such as "Job Viewer" that can see job status. If we can come up with a scoping mechanism. Id like to have "You can view jobs of a selection or group of users" like a manager who has techs he looks after." (`wg:157`).

Reading:

1. "OU-level delegation" means resource scope. A building technician works only on the devices and Google users inside named OrgUnits.
2. It does not mean delegated access administration. Only Platform Admin manages users, roles, collections, and assignments (`pa:626-629`).
3. The model is owner-confirmed: roles, OrgUnit collections, and access assignments (`wg:56`). None of it exists in code.
4. Today every grant of a device or user action has platform or district scope (`libs/application-contracts/src/lib/authorization.ts:55-66`). Every platform user is therefore a district-wide operator (AR-14).
5. This workflow builds the confirmed model and its enforcement. It also closes the deferred job-visibility mechanism (D5, `wg:191`).

## 2. Binding decisions already recorded

Each line was read at `a3038d3`.

| No. | Decision                                                                                                                                                                                                                     | Source                                                               |
| --- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------- |
| B1  | Roles hold granular permissions. Per-person exceptions are outside the model.                                                                                                                                                | `pa:573-574`                                                         |
| B2  | Owner-named permissions: Device Read, Device Write, Device Deprovision, Device Bulk Actions, User Read, User Write, User Schema Manage, User Bulk Actions. The list is not complete.                                         | `pa:641-647`                                                         |
| B3  | Write, Deprovision, and Bulk Actions include the Read of their entity, in the same assignment scope.                                                                                                                         | `pa:695-699`                                                         |
| B4  | A bulk operation needs Bulk Actions and the action permission for the applicable scope.                                                                                                                                      | `pa:670-673`                                                         |
| B5  | User Schema Manage covers schema definitions only. OrgUnit collections do not limit it.                                                                                                                                      | `pa:712-716`                                                         |
| B6  | Group access is outside this workflow. G21 defines it.                                                                                                                                                                       | `pa:729-731`                                                         |
| B7  | A device move needs Device Write in the current and the destination OrgUnit. The OU picker offers only writable destinations.                                                                                                | `pa:743-747`                                                         |
| B8  | A Google user move follows the same rule with User Write.                                                                                                                                                                    | `pa:759-761`                                                         |
| B9  | Each OrgUnit in a collection has an Include descendants option.                                                                                                                                                              | `pa:789-792`                                                         |
| B10 | Include descendants defaults to off for each added OrgUnit.                                                                                                                                                                  | `pa:807-808`                                                         |
| B11 | Collections have no exclusions in the initial workflow.                                                                                                                                                                      | `pa:821-824`                                                         |
| B12 | An enabled descendant scope follows the current Google hierarchy. Moved-out descendants leave it.                                                                                                                            | `pa:836-839`                                                         |
| B13 | An access assignment joins one platform user, one role, and one OrgUnit collection.                                                                                                                                          | `pa:850-855`                                                         |
| B14 | A collection represents a school for access. Its name creates no school entity. School creation stays outside.                                                                                                               | `pa:866-868`                                                         |
| B15 | A platform user can hold several assignments. Each role applies only within its own collection.                                                                                                                              | `pa:880-883`                                                         |
| B16 | Overlapping assignments combine. Most permissive wins within the overlap.                                                                                                                                                    | `pa:895-902`                                                         |
| B17 | A saved role or collection change applies at once to every assignment that uses it.                                                                                                                                          | `pa:914-917`                                                         |
| B18 | Effects of a change on work already running stay open (G08).                                                                                                                                                                 | `pa:922`                                                             |
| B19 | Deletion of an assigned role or collection is blocked.                                                                                                                                                                       | `pa:933-937`                                                         |
| B20 | Asset Super Admin is a fixed built-in role with full asset access. Platform Admin holds full asset access through it.                                                                                                        | `pa:586-597`, `pa:610-611`                                           |
| B21 | Platform Users, Platform Roles and Permissions, OrgUnit Collections, and Access Assignments are four separate Settings pages.                                                                                                | `pa:957-965`                                                         |
| B22 | Jobs visibility: the scoping mechanism waits for the platform-access design. The single administrator sees every job until then.                                                                                             | `wg:191`, `docs/workflows/update-device-annotated-location.md:93-94` |
| B23 | Interim rule: holders of `jobs:read` at platform or district scope see every job. Other callers see their own jobs.                                                                                                          | `docs/workflows/update-device-annotated-location.md:120`             |
| B24 | Cancel: the requester, a holder of `jobs:manage`, or a platform administrator cancels a job.                                                                                                                                 | `wg:234`                                                             |
| B25 | Enforce permission on searches, counts, details, selection, preview, confirmation, dispatch, export, artifacts, audit, and SSE. Increment the permission version when grants change. Revalidate queued work before dispatch. | `docs/portfolio/03-architecture.md:176-177`                          |
| B26 | Use stable Google entity IDs in references. OU path is a searchable attribute.                                                                                                                                               | `docs/portfolio/02-domain-model.md:112`                              |
| B27 | School creation and the built invitation workflow are disputed. Do not expand or replace them.                                                                                                                               | `AGENTS.md:8`                                                        |
| B28 | The device grid has no School column. Schools have no defined entity.                                                                                                                                                        | `docs/workflows/device-browsing.md:72-73`                            |
| B29 | Batch input files carry the OrgUnit path of each item. The job keeps `target_org_unit_paths`.                                                                                                                                | `fo:132`, `fo:160` (merged as PR #280)                               |

Relation to the disputed school work: migrations 012 to 014 and `frontend/src/app/schools/` build a school entity.
It has include and exclude rules and a frozen `approved_ids` list (`deployment/postgres/migrations/013-school-definitions.sql:2-28`, `013-school-definitions.sql:30-40`).
That design conflicts with B11 (no exclusions) and B12 (follow the current hierarchy). This workflow does not extend it. Question Q5 settles its treatment.

## 3. Verified API facts and limits

Source: Directory API discovery document, revision `20261117`, fetched 2026-11-30.

| Fact                                                                                                                                                   | Source in the discovery document                                                       |
| ------------------------------------------------------------------------------------------------------------------------------------------------------ | -------------------------------------------------------------------------------------- |
| `OrgUnit` fields: `orgUnitId`, `orgUnitPath`, `parentOrgUnitId`, `parentOrgUnitPath`, `name`, `description`, `etag`. `blockInheritance` is deprecated. | `schemas.OrgUnit.properties`                                                           |
| `orgUnitPath` is derived from the parent path and the name. A rename or a move changes it.                                                             | `schemas.OrgUnit.properties.orgUnitPath`                                               |
| A device `orgUnitId` stays unchanged when a rename changes `orgUnitPath`.                                                                              | `schemas.ChromeOsDevice.properties.orgUnitId`                                          |
| Device path names are case-insensitive.                                                                                                                | `schemas.ChromeOsDevice.properties.orgUnitPath`                                        |
| `orgunits.list` takes `customerId`, `orgUnitPath`, and `type` (`all`, `children`, `allIncludingParent`). It has no page token.                         | `resources.orgunits.methods.list.parameters`                                           |
| `orgunits.list` and `orgunits.get` accept `admin.directory.orgunit.readonly`. Insert, update, patch, and delete need `admin.directory.orgunit`.        | `resources.orgunits.methods.*.scopes`                                                  |
| `chromeosdevices.list` takes `orgUnitPath` and `includeChildOrgunits`. `maxResults` is at most 300.                                                    | `resources.chromeosdevices.methods.list.parameters`                                    |
| `moveDevicesToOu` takes `orgUnitPath` and a body of `deviceIds`.                                                                                       | `resources.chromeosdevices.methods.moveDevicesToOu`, `schemas.ChromeOsMoveDevicesToOu` |
| `users.list` takes `query` and `maxResults` of at most 500.                                                                                            | `resources.users.methods.list.parameters`                                              |
| Google admin role assignments can carry `orgUnitId`. They need `admin.directory.rolemanagement` scopes.                                                | `schemas.RoleAssignment`, `resources.roleAssignments.methods.list.scopes`              |

Consequences:

1. DWD acts as one delegated subject. Google applies no OrgUnit limit to Campus Commander calls. Campus Commander enforces scope itself.
2. Campus Commander does not use Google admin role assignments. The delegation has no rolemanagement scope.
3. A collection entry must store `orgUnitId` (B26). A path breaks on each rename.
4. Devices and users store only `org_unit_path` today (`deployment/postgres/migrations/016-device-inventory.sql:40`, `019-user-inventory.sql:33`). Scope tests therefore need an ID-to-path map of the current hierarchy.

## 4. Platform facts

Delegation scopes: the setup list holds eleven capabilities (`libs/application-contracts/src/lib/google-capabilities.ts:159-171`).
It includes `admin.directory.orgunit.readonly` (`google-capabilities.ts:45`). The owner reported the user scopes as added on 2026-11-16 (`docs/current-work.md:63`).
The credential record lists the live-checked read scopes, including the OrgUnit read (`docs/portfolio/phase-3-google-credentials.md:61-67`, OrgUnit row `:65`).
No new scope is needed. The OrgUnit write scope is not needed, because this workflow reads the hierarchy only.

admin-sdk-mock 0.3.0, read from a local copy of the package outside the repository:

- Routes: `directory.orgunits.list` with `all`, `children`, and `allIncludingParent`, plus get, insert, update, patch, and delete. The route table and the OrgUnit handler of the package hold them.
- Device list, get, patch, update, moveDevicesToOu, commands, and status. User list, get, and writes. Groups and members.
- No `roles`, `roleAssignments`, or `privileges` routes. This workflow needs none.
- A rename or a move through `orgunits.patch` lets tests check B12 and the ID keying.

Existing code (`git ls-tree -d origin/main api/src/app/ frontend/src/app/`):

- API: `auth`, `cache`, `configuration`, `database`, `devices`, `diagnostics`, `drive`, `events`, `health`, `jobs`, `orchestration`, `storage`, `users`.
- Frontend: `account`, `customer-settings`, `devices`, `diagnostics`, `google-connection`, `invitations`, `jobs`, `login`, `platform-access`, `schools`, `setup`, `shell`, `startup`, `users`.
- No module for roles, OrgUnit collections, or access assignments. No PostgreSQL table holds the OrgUnit hierarchy.
- `frontend/src/app/platform-access/scoped-grants.ts` edits raw grants through presets (`authorization.ts:108-154`). The presets are historical. They do not establish the role catalog (`pa:578`).

### 4.1 Code paths and SQL that the workflow touches

| Area                         | Path and lines                                                                                              | Change                                                                                                                  |
| ---------------------------- | ----------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------- |
| Scope contract               | `libs/application-contracts/src/lib/authorization.ts:33-37`, `:41-69`, `:86-106`                            | New assignment scope. Device and user actions accept it.                                                                |
| Action table and grant CHECK | `deployment/postgres/migrations/003-application-grants.sql:1-16`, `:18-30`                                  | New scope kind or new tables for roles, collections, assignments.                                                       |
| Grant change and version     | `005-platform-access.sql:16-21`, `:40-58`, `014-school-grants.sql:60-87` (version bump at `:76`)            | Role, collection, and assignment saves bump each affected version.                                                      |
| Session check                | `api/src/app/auth/auth.service.ts:290-307`                                                                  | A version change ends the session today (Q1).                                                                           |
| Device read gate             | `016-device-inventory.sql:132-145` (`cc.device_reader`)                                                     | Returns the caller's effective scope.                                                                                   |
| User read gate               | `021-user-api.sql:7-20` (`cc.user_reader`)                                                                  | Same.                                                                                                                   |
| Device grid SQL              | `api/src/app/devices/device-query.ts:146-161` (`deviceWhere`), `:350-352` (OU list), `:357-422` (selection) | Adds the scope clause on `d.org_unit_path`.                                                                             |
| User grid SQL                | `api/src/app/users/user-query.ts:166`, `:354-356`, `:361-432`                                               | Adds the scope clause on `u.org_unit_path`.                                                                             |
| Query cache key              | `api/src/app/devices/device-pager.ts:41-58`, `api/src/app/users/user-pager.ts:47`                           | Adds a scope revision. Hierarchy changes do not bump the permission version.                                            |
| OU indexes                   | `016-device-inventory.sql:69`, `019-user-inventory.sql:58`                                                  | Reused. Both use `text_pattern_ops` on the path.                                                                        |
| Write gate                   | `017-jobs.sql:2215-2228` (`cc.write_capable`), `:2238`, `018-device-write-access.sql:4-19`                  | Takes the target OrgUnits and the destination (`docs/superpowers/specs/2026-10-21-update-device-fields-design.md:199`). |
| User write gates             | `028-user-attribute-preview-routes.sql:18`, `:53`, `:151`, `:471`, `029-user-attribute-jobs.sql:105`        | Per-user scope test.                                                                                                    |
| Preview exclusion            | `017-jobs.sql:157-170` (`disposition`, `exclusion_reason`)                                                  | New reason for targets outside the write scope.                                                                         |
| OU picker                    | `api/src/app/devices/device-org-unit-tree.ts:46-50`                                                         | Filters the tree to writable destinations (B7).                                                                         |
| Job visibility               | `017-jobs.sql:549-561` (`cc.job_visible`), 11 callers in 017, more in 020, 021, 026, 029                    | Reads `target_org_unit_paths` (Q3). It does not read them today.                                                        |
| Job target paths             | `017-jobs.sql:33`, `:4457` (confirm), `:955` (export job)                                                   | User category and value jobs (024 to 030) and export jobs leave the column null.                                        |
| Streams                      | `api/src/app/events/events-stream.ts:125-141`, `events.controller.ts:206-253`                               | Device and user feeds carry only in-scope rows.                                                                         |
| District literals            | `'district'` in 23 migration files, `kind: 'district'` in 12 API source files                               | Each grant test moves to the scope test.                                                                                |

### 4.2 Interface with the fan-out design

The fan-out design merged as PR #280. These lines bind the two designs together.

1. `fo:132` states that the job visibility predicate reads `target_org_unit_paths`. On `main` it does not (`017-jobs.sql:549-561`). S3 adds that read.
2. The planner sets `target_org_unit_paths` at confirmation (`fo:132`). S3 needs it on every kind, including user jobs and exports (default 17).
3. Each batch input file item carries its OrgUnit path (`fo:160`). The job detail table copies it (`fo:452`). Q3 option 2 filters on that column.
4. The batch claim revalidates before it runs (`fo:303`, `wj:1026-1032`). Q2 option 1 moves that test from the job to each item.
5. Card B1 defines `cc.claim_job_batch` (`fo:604`). Its signature must let S2 pass the item paths or read them from the input file.
6. Write jobs lose their `cc.job_targets` rows (`fo:94`). The scope tests therefore read item paths from the input files, not from that table.

## 5. Vocabulary

| UI label                                | Design term                | Code or API name                                                     |
| --------------------------------------- | -------------------------- | -------------------------------------------------------------------- |
| Platform user                           | platform user              | `cc.application_principals`                                          |
| Role                                    | role                       | none. Historical presets in `authorization.ts:108`                   |
| Device Read, Device Write, and the rest | permission                 | action, for example `devices:read`                                   |
| OrgUnit collection                      | OrgUnit collection         | none. Disputed `cc.school_definitions` is a different design         |
| Include descendants                     | Include descendants option | none. Disputed rule field `descendants`                              |
| Access assignment                       | access assignment          | none. Today `cc.application_grants` (action, scope)                  |
| Asset Super Admin                       | built-in role              | grant scope `{"kind":"platform"}` for asset actions                  |
| Platform Admin                          | built-in role              | preset `platform-administrator`                                      |
| Organization unit (grid column)         | OrgUnit                    | Google `OrgUnit`, `orgUnitId`, `orgUnitPath`, column `org_unit_path` |
| Scope (Jobs column)                     | target OrgUnits            | `cc.jobs.target_org_unit_paths`                                      |
| none                                    | permission version         | `cc.application_principals.permission_version`                       |
| none                                    | effective scope            | the set of OrgUnit paths where a permission applies                  |

Do not call a collection a "school" in labels. "Access assignment" stays distinct from the job term "Assignment" (`pa:859`).

## 6. Proposed slices

| Slice | Content                                                                                                                                                                                  | Gate                              |
| ----- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------- |
| S0    | Workflow record `docs/workflows/ou-scoped-access.md` and mockups of the three Settings pages and the scoped states.                                                                      | Owner answers and mockup approval |
| S1    | OrgUnit hierarchy table and refresh. Roles, collections, and assignments with their Settings pages. Read scope for devices and users: grid, counts, OU filter, details, streams, export. | Sign-off                          |
| S2    | Write scope: preview exclusions, OU picker, move rule, import validation, and the per-item check at each batch claim.                                                                    | Sign-off                          |
| S3    | Job visibility and cancel by scope, with the Job Read and Job Manage permissions.                                                                                                        | Sign-off                          |

S2 and S3 depend on the fan-out pipeline (`fo` sections 3, 6.1, 10). Q6 sets the start of S1.

## 7. Proposed defaults

1. Ordinary asset permissions apply per resource (B13, B16). A resource is in scope when its current OrgUnit lies in a granting assignment's effective scope.
2. A collection entry stores the Google `orgUnitId`. Pages show the current path (section 3, B26).
3. A new table `cc.org_units` holds the hierarchy from `orgunits.list` with `type=allIncludingParent`. Each full device or user sync refreshes it. The collection editor reads it.
4. The effective scope is a stored set of OrgUnit paths per platform user, permission, and assignment. Each save and each hierarchy refresh recomputes it in one transaction.
5. Each recompute increments a scope revision per platform user. The query cache key adds it beside the permission version (`docs/superpowers/specs/2026-10-06-entity-cache-decisions.md:42-45`).
6. Path comparison is exact, as Google returns the path. Tests cover a case change through the mock.
7. Rows outside the Read scope do not show. This covers rows, counts, OU filter options, details (HTTP 404), stream events, and export rows.
8. In the preview, a target outside the write scope gets `disposition` `excluded` with the reason `outside-write-scope`.
9. An import row outside the write scope is rejected with the reason "Outside your access".
10. A collection entry whose OrgUnit no longer exists stays. It shows "This OrgUnit no longer exists in Google" and grants nothing.
11. A collection needs at least one OrgUnit. Collection and role names are unique, case-insensitive.
12. A collection with `/` and Include descendants covers the whole domain. No separate district choice exists for asset roles. Platform Admin holds each asset action at platform scope; a district grant exists for no asset action.
13. Asset Super Admin needs no collection. Its assignment shows "All assets".
14. Non-asset actions keep their platform and district kinds: connection, customer settings, platform users, and diagnostics. Only Platform Admin holds them (`pa:626`).
15. The role editor marks User Schema Manage "Applies to the whole domain" (B5).
16. Refresh by a scoped person refreshes only in-scope rows by ID. A full domain sync needs a whole-domain collection or Asset Super Admin.
17. User category and value jobs and export jobs record `target_org_unit_paths` from their targets. A schema definition job has no target OrgUnit. Only its requester and full-asset holders see it.
18. No built-in roles beyond Platform Admin and Asset Super Admin. No example roles ship.
19. Tests use admin-sdk-mock only. Live Google checks stay read-only (`AGENTS.md`, standing authorization).

## 8. Scenario data

Customer `C0123456`, domain `example.org`. All values are examples.

| Item                          | Value                                                                                                                                                      |
| ----------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------- |
| OrgUnits                      | `/Schools/Smith` (ID `03ph8a2z1smith`), `/Schools/Smith/Students`, `/Schools/Smith/Staff`, `/Schools/Jones`, `/Schools/Jones/Students`, `/District Office` |
| Devices                       | 420 in `/Schools/Smith/Students`, 35 in `/Schools/Smith/Staff`, 380 in `/Schools/Jones/Students`, 12 in `/District Office`                                 |
| Collection "Smith Elementary" | `/Schools/Smith`, Include descendants on                                                                                                                   |
| Collection "Jones Middle"     | `/Schools/Jones`, Include descendants on                                                                                                                   |
| Collection "North Cluster"    | `/Schools/Smith` and `/Schools/Jones`, both with Include descendants on                                                                                    |
| Role "Building Technician"    | Device Read, Device Write, Device Bulk Actions, Device Commands, Device Status, User Read                                                                  |
| Role "Tech Lead"              | Device Read, User Read, Job Read                                                                                                                           |
| `tech.lee@example.org`        | Building Technician with Smith Elementary                                                                                                                  |
| `lead.diaz@example.org`       | Tech Lead with North Cluster                                                                                                                               |

Walkthrough cases:

1. `tech.lee` opens Devices and sees 455 devices. The OU filter lists the three Smith OrgUnits only.
2. `tech.lee` moves a device to `/Schools/Jones/Students`. The OU picker does not offer it (B7).
3. Google renames `/Schools/Smith` to `/Schools/Smith Elementary`. The collection keeps the entry by ID. The next refresh shows the new path.
4. `tech.lee` confirms job `UPD-041` for 120 devices in `/Schools/Smith/Students`. `lead.diaz` sees it on Jobs.
5. A district job covers Smith and Jones devices. `lead.diaz` sees it. A Smith-only viewer does not see it under Q3 option 1.
6. Platform Admin removes Device Write from Building Technician while `UPD-041` runs. Q2 sets the result.

## 9. Owner questions

Reply shape: "all recommended" or "Q1 1, Q2 2". The recommended option is first.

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

## Owner answers — 2026-11-30

Owner reply, verbatim:

<!-- prettier-ignore -->
> OU all A, FS 1B 4A, SS all A

Reading: questions OU1 to OU7 take option A (the recommendation).
"OU" names the seven questions of section 9, and "A" names option 1 of each. FS and SS answer other workflows.

| Question | Chosen option                                                                                                                                                            |
| -------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Q1 (OU1) | The session continues. The next request uses the new access, and open pages reload their rows.                                                                           |
| Q2 (OU2) | Each later batch skips the items outside the new scope with the reason `permission-changed`. The other items continue.                                                   |
| Q3 (OU3) | Each job whose target OrgUnits all lie inside the collection of that assignment. Each requester still sees the jobs of that requester. Full-asset holders see every job. |
| Q4 (OU4) | Approve as listed: Device Commands, Device Wipe, Device Status, Device Export, Job Read, and Job Manage.                                                                 |
| Q5 (OU5) | Leave the Schools code unchanged and outside the new pages. A later decision removes it.                                                                                 |
| Q6 (OU6) | Start S1 after K1, so the scope test is written once in the shared kit.                                                                                                  |
| Q7 (OU7) | A development seed command creates sample platform users and assignments. No product screen changes.                                                                     |

### Mockup approval and the design questions

The eng-lead then handed off the technical design, the mockup, and six questions. The owner answered in the main chat on 2026-11-30:

<!-- prettier-ignore -->
> approve, all A for everything

Reading: the reply approves the 12 mockup states and chooses option A of each question.

| Question | Option A                                                                                                                                                                               | Frames |
| -------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------ |
| Q8       | Platform Admin stays on the existing Platform access page (Platform Users). Access assignments shows it as a read-only row.                                                            | 05     |
| Q9       | Only the Device permissions include Device Read. Job Manage includes Job Read.                                                                                                         | 02     |
| Q10      | A development seed command links `tech.lee` and `lead.diaz` to one or two test accounts that the owner controls, so he can sign in as a scoped person. Sign-in never matches by email. | none   |
| Q11      | Assignments go to existing platform users only. Invitees wait for the invitation workflow (G01).                                                                                       | 06     |
| M1       | A scoped person sees the caption `Your access: <collection>` under the page title.                                                                                                     | 07, 11 |
| M2       | A preview shows only the count of devices that moved outside the read access of the person.                                                                                            | 08     |

M2 is a named build deviation from frame 08. The frame draws the serial numbers of those devices, and the build shows the count only.

The owner accepted three stated defaults without objection:

1. The Jobs subtitle stays "District activity" for a scoped viewer (frame 11).
2. The permission count of Platform Admin reads "All" (frames 01, 10, and 12).
3. A scoped person sees no domain and no customer ID in the menu (frames 07, 08, and 11). The built app behaves this way today.

The build starts after the shared device and user code, the shared entity kit K1 (Q6). This approval authorizes no build card.
