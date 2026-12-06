# Fleet Status v3 addendum: status counts, admin flags, and the card plan

Design addendum · Campus Commander · 2026-12-05

Status: this file decides the data, the contracts, and the build cards for the 12 states of version 3. Ruling 6 below holds the owner's answer on those states.
Base: `origin/main` at `6c84e30096913e255f1e8009d358a7122c9b2dc3` (`6c84e30`). Every `path:line` cites that commit, except the sources that Conventions names.

## Conventions

- `design` is `docs/research/fleet-status-technical-design.md`. `record` is `docs/workflows/fleet-status.md`. This file cites `design` and supersedes it only where version 3 differs (Scope).
- `fs` is `libs/application-contracts/src/lib/fleet-status.ts`. `cu` is `libs/application-contracts/src/lib/users.ts`. `gu` is `libs/google-connection/src/lib/users.ts`.
- `uq` is `api/src/app/users/user-query.ts`, and `us` is `api/src/app/users/users.service.ts`. `dq` is `api/src/app/devices/device-query.ts`, and `ds` is `api/src/app/devices/devices.service.ts`.
- `uf` is `frontend/src/app/users/user-fields.ts`, and `uc` is `frontend/src/app/users/user-columns.ts`.
- `019`, `020`, and `026` name files in `deployment/postgres/migrations/`, for example `019-user-inventory.sql`.
- `notes` is `docs/ui/designs/2026-12-05-fleet-status-v3-notes.md`, and `v3html` is `docs/ui/designs/2026-12-05-fleet-status-v3.html`. Frame NN is `docs/ui/designs/2026-12-05-fleet-status-v3-NN-<state>.png`.
- The store card adds those three paths beside this card. A `notes` citation names a section. A `v3html` line number comes from the workspace copy `~/engineering-team/workspace/fleet-status-mockup-v3/`. The stored copy at commit `e8c8861d` holds the same bytes.
- `v2 notes` is `~/engineering-team/workspace/fleet-status-mockup-v2/notes.md`. `fs2c.head.md` is `~/engineering-team/workspace/eval-fan-out/cards/fs2c.head.md`. `mock` is tag `v0.6.0` of admin-sdk-mock, read in `~/projects/admin-sdk-mock`.
- A section is one block of the Fleet Status page. The word "cards" in rulings 1 and 2 names sections. A build card is one item of the Card plan.
- E1 to E15 are the engineering defaults of `design:564-580`. T4 is the drill-through equality test (`design:422`).

## Approval rulings

The store card records these rulings in the repository. All six messages are from 2026-12-05, in the main chat. Each quote keeps the owner's spelling and spacing.

Ruling 1, the first message:

<!-- prettier-ignore -->
> You Can not have overly long cards. Those have to have a filterable table so the cards fall off the bottom of the work area.

Ruling 2, the correction of ruling 1:

<!-- prettier-ignore -->
> NO Correction. ON the fleet status page we dont have lists of data. We have numbers, counts, aggregations. We dont have lists of raw data. On the fleet status page it would have a users status card that has like X Active X Disables X Suspended, X Admins etc etc. If they click on one of those like X Suspended it takes it to the users list with the suspended filter enabled.

Ruling 3, four lines:

<!-- prettier-ignore -->
> C1) A
> C2) A
> C3) A
> C4) A

- C1 A: Users status shows Active, Suspended, and Archived, with a total row. Admins follow after the app stores the admin flags.
- C2 A: Users by organization unit stays.
- C3 A: a Devices status section with Active, Disabled, and Deprovisioned.
- C4 A: the mockup revision comes first. After its approval, build cards build it and remove the built Suspended users section.

Ruling 4, three lines. Line 3 holds two spaces after `3)`:

<!-- prettier-ignore -->
> 1) A
> 2) Most schools wont require 2FA for students only admins. We will want to record the the admin flags (isAdmin, isDelegatedAdmin). Those account should have 2fa. this should be admins without 2fa
> 3)  A is fine as default. But we will be adding the ability for districts to rearrange the cards.

- V2-1 A: each tree sits in a box of 5.5 rows with internal scroll.
- V2-2: the 2-step verification row becomes Admins without 2-step verification, over stored admin flags.
- V2-3 A: the drawn order is the default. Section rearranging by districts is future work, and no behavior depends on the order.

Ruling 5, four lines:

<!-- prettier-ignore -->
> v3-1) A
> v3-2) A
> v3-3) A
> v3-4) A

- V3-1 A: a plain Admins row, then Admins without 2-step verification.
- V3-2 A: both count active admins only.
- V3-3 A: Users gains the Admin role filter with Super admin, Delegated admin, and Not an admin. Users also gains an optional Admin role column.
- V3-4 A: admin-sdk-mock 0.6.0. Its release came on 2026-12-05 (admin-sdk-mock PR #4). Card m2pin pins it in Campus Commander.

Ruling 6, one line:

<!-- prettier-ignore -->
> V3-5 A, V3-6 A, approved

- V3-5 A: Admin role sits right after Status.
- V3-6 A: an admin count link sets filters only. It does not turn on the Admin role column.
- The reply approves the 12 states of version 3.

Stated defaults that the owner accepted:

- "Without 2-step verification" means that Google reports `isEnrolledIn2Sv` false.
- A total row reads `In district`. Its link carries no chip.
- A Devices status link carries one Status value. This is an exception to E14 (`design:579`). Decision 2 records it.
- A count of 0 is plain text without a link.
- No new permission and no new delegation scope.
- The Admin role column has no sort.
- A user with both admin flags shows as Super admin.

Other facts of 2026-12-05:

- Live check L4 passed (PR #354). It read 2 users, both active, and every compared total was equal (`deployment/evidence/fleet-status-l4-2026-12-05.json:4`, `:22-26`, `:49-67`).
- The read-only scope `admin.directory.user.readonly` answered HTTP 200 on the owner's domain (`deployment/evidence/fleet-status-l4-2026-12-05.json:10`, `:46-48`). Version 3 needs no other scope.

## Scope

The built page holds five sections (`frontend/src/app/fleet-status/fleet-status.html:201`, `:305`, `:387`, `:475`, `:579`). No section shows Auto-update expiration yet. The FS2 counts exist in the device answer (`fs:62-67`, `:81`).

Version 3 adds Devices status and Users status, and it places Auto-update expiration. It bounds both trees, removes Suspended users, and gives Users the Admin role field.

The section order follows frame 01 (V2-3 A). Row 1 holds Devices status, Devices by organization unit, and No recent contact. Row 2 holds Battery, Auto-update expiration, and Users status. Row 3 holds Users by organization unit.

A person with one Read permission sees the permitted sections in the first cells (`v2 notes`, Composition choices, item 1). The page grid keeps three columns (`frontend/src/app/fleet-status/fleet-status.css:97-99`).

| Part of `design`                                                                   | Version 3                                          | Here           |
| ---------------------------------------------------------------------------------- | -------------------------------------------------- | -------------- |
| Rows `Suspended in P` and `Suspended` (`design:208-209`)                           | Removed. Users status shows the district count.    | Decisions 1, 3 |
| `devices` and `UserFleetStatus` of section 8.2 (`design:261-265`, `:292-306`)      | New count keys. The per-unit suspended keys leave. | Decisions 1, 3 |
| E14 (`design:579`)                                                                 | Each Devices status link carries one Status value. | Decision 2     |
| Suspended users in sections 2, 4, 15, and 16 (`design:86`, `:117`, `:602`, `:621`) | Users status and Devices status replace it.        | Decision 3     |
| Live checks (`design:444-449`)                                                     | Live check L5 joins L4.                            | Card plan      |

## Decision 1: count definitions

Every count reads rows with `removed_at IS NULL` (`uq:167`, `dq:184`). One statement per route keeps the counts of one snapshot (E2, `design:567`).
Each statement groups by `org_unit_path`, and the service sums the groups (`us:683-691`, `ds:371-382`).

Users status: `userFleetStatusSql` (`uq:367-374`) gains four `FILTER` columns. `userCountsSchema` (`fs:343-346`) gains `active`, `archived`, `admins`, and `adminsWithoutTwoStep`.

| Row                                | Key                         | Definition                                                   | Link entries, in chip order                                        |
| ---------------------------------- | --------------------------- | ------------------------------------------------------------ | ------------------------------------------------------------------ |
| Active                             | `active`, new               | `status = 'active'`                                          | `status` `is` `active`                                             |
| Suspended                          | `suspended` (`fs:345`)      | `status = 'suspended'`                                       | `status` `is` `suspended` (`fs:406-408`)                           |
| Archived                           | `archived`, new             | `status = 'archived'`                                        | `status` `is` `archived`                                           |
| In district                        | `total` (`fs:344`)          | every row                                                    | none, the list `[]` (`fs:428`)                                     |
| Admins                             | `admins`, new               | `status = 'active'` and `adminRole IN ('super','delegated')` | `status` `is` `active`, then `adminRole` `is` `super`, `delegated` |
| Admins without 2-step verification | `adminsWithoutTwoStep`, new | the Admins definition and `twoStep = 'not-enrolled'`         | the Admins entries, then `twoStep` `is` `not-enrolled`             |

`status`, `adminRole`, and `twoStep` name the SQL expressions of `uq:13-16` and Decision 5. The count columns and the grid clauses use the same expressions.
The status expression gives each row one value, Archived over Suspended over Active (`uq:12-14`). Active, Suspended, and Archived therefore add up to In district.

An archived and suspended user counts once, as Archived. Both admin counts stay outside that sum (V3-1 A).
A suspended admin and an archived admin fall outside both admin counts (V3-2 A). A user with both flags counts once in Admins.

Devices status: `deviceFleetStatusSql` (`dq:420-423`) gains three `FILTER` columns. `deviceCountsSchema` (`fs:17-21`) gains `total`, `active`, and `disabled`.

| Row           | Key                        | Definition                     | Link entries                                 |
| ------------- | -------------------------- | ------------------------------ | -------------------------------------------- |
| Active        | `active`, new              | `d.status = 'ACTIVE'`          | `status` `is` `ACTIVE`                       |
| Disabled      | `disabled`, new            | `d.status = 'DISABLED'`        | `status` `is` `DISABLED`                     |
| Deprovisioned | `deprovisioned` (`dq:422`) | `d.status = 'DEPROVISIONED'`   | `status` `is` `DEPROVISIONED` (`fs:249-250`) |
| Other status  | `otherStatus` (`dq:423`)   | any other status, or no status | no link (E3, `fs:247`)                       |
| In district   | `total`, new               | every row, `count(*)`          | none, the list `[]` (Decision 2)             |

The four status rows partition the rows (`dq:421-423`). Active, Disabled, Deprovisioned, and Other status therefore add up to In district.
The server sends In district as `total`. The other device sections keep `population` (`dq:408`, `:421`), which equals Active plus Disabled.

Other status shows only above 0, without a link (`v2 notes`, Composition choices, item 6).
Both status sections show `No data 0`. A user status reads two NOT NULL columns (`019:37`, `:39`). A device without a status counts as Other status (`dq:423`).

Drill-through equality: each count statement and the grid query share one WHERE builder, `userWhere` (`uq:159-172`) or `deviceWhere` (`dq:175-190`).
Each link entry adds the clause of the expression that its count filters on (`uq:102-105`, `dq:97-98`). The grid `matching` then equals the count when no sync ran between the two reads (`design:346`).

## Decision 2: links and chips

- One function builds each link: `userFleetStatusLink` (`fs:420-458`) or `deviceFleetStatusLink` (`fs:238-303`). Tests call the same functions.
- The `users` count key widens from `'total' | 'suspended'` (`fs:402`) to every key of `UserFleetUsers`. The `devices` key already spans every count key (`fs:118`).
- A zero count has no link, as built (`fs:245`, `:427`). The entry lists of Decision 1 hold the chip order of V3-5 A: Status, Admin role, 2-step verification.
- The Users page also orders chips by column (`frontend/src/app/users/user-filter-model.ts:288-289`). Admin role sits right after Status (Decision 5).
- A link never shows a column (V3-6 A). The URL carries `filters` only, and the landing removes it after `setPredicates` (`frontend/src/app/users/users.ts:419-425`).
- E14 exception: Active, Disabled, and Deprovisioned of Devices status each carry one Status value. The other device links keep the E14 chip `Status · Active, Disabled` (`fs:139-141`). The built Deprovisioned link already carries one value (`fs:249-250`).
- Devices In district: `deviceDrillThroughSchema` refuses an empty list (`fs:105-107`), and so does the parse in `expandDeviceDrillThrough` (`fs:335-339`).
  Build card fsv3a drops both `.min(1)` calls. The link then encodes `[]`, as the user total link does (`fs:390-392`, `:428`).
- The Devices landing parses the list (`frontend/src/app/devices/devices.ts:631`), expands it (`:652`), and sets no chip (`:657`). The grid then counts every row that `dq:182-184` admits.
- Rejected for Devices In district: a Status chip with three values misses Other status. The option of no link departs from frame 01, which draws 4,849 as a link.

Two examples, decoded. Admins: `[{"field":"status","operator":"is","values":["active"]},{"field":"adminRole","operator":"is","values":["super","delegated"]}]`.
Admins without 2-step verification adds `{"field":"twoStep","operator":"is","values":["not-enrolled"]}` as the third entry.

## Decision 3: removals

Version 3 removes the Suspended users section with each of its parts (C4 A).

| Part                                                    | Base                                                                                                                              | Build card |
| ------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------- | ---------- |
| The page section                                        | `frontend/src/app/fleet-status/fleet-status.html:573-656`                                                                         | fsv3c      |
| Its rows and its component values                       | `frontend/src/app/fleet-status/fleet-status-rows.ts:340-378`, `frontend/src/app/fleet-status/fleet-status.ts:196-198`, `:216-217` | fsv3c      |
| `suspendedUnitRows`                                     | `fs:497-509`                                                                                                                      | fsv3d      |
| The `suspended` section key and its link branch         | `fs:404`, `:447-457`                                                                                                              | fsv3d      |
| The per-unit counts `ownSuspended` and `totalSuspended` | `fs:354-357`, `api/src/app/users/user-fleet-status.ts:11`, `:28-52`                                                               | fsv3d      |
| The `suspended_users` count by unit                     | `us:696`                                                                                                                          | fsv3d      |

The district `suspended` count stays, because Users status shows it. The statement keeps its `suspended_users` column for that sum (`uq:371`, `us:690`).
No build card adds `twoStepOff`. Version 2 proposed it (`v2 notes`, Points for the engineering lead, item 1). Ruling 4 replaced it with Admins without 2-step verification.

`git grep -l -E "ownSuspended|totalSuspended|suspendedUnitRows" 6c84e30` lists 19 files:

- Contracts and API: `fs`, `libs/application-contracts/src/lib/fleet-status.test.mjs`, `api/src/app/users/user-fleet-status.ts`, `us`, `api/src/app/users/user-fleet-status.test.mjs`, and `api/src/app/users/user-fleet-status-route.test.mjs`.
- Integration and live: `deployment/postgres/fleet-status.integration.mjs`, the API end-to-end mock suite `api-e2e/admin-sdk-mock-integration.mjs`, the L4 script `deployment/google-proof/fleet-status-users-live.mjs`, and its test `deployment/google-proof/fleet-status-users-live.test.mjs`.
- Frontend: `frontend/src/app/fleet-status/fleet-status-rows.ts`, its folder specs `fleet-status-rows.spec.ts`, `fleet-status.spec.ts`, and `fleet-status.store.spec.ts`, then `frontend/src/app/users/users.spec.ts`, `frontend-e2e/src/fleet-status.spec.ts`, and `frontend-e2e/src/users-drill-through.spec.ts`.
- Records that stay unchanged: the L4 evidence `deployment/evidence/fleet-status-l4-2026-12-05.json`, a record of the run of 2026-12-05, and `design`.

## Decision 4: tree bound

Both trees sit in a box of at most 239 px (`v2 notes`, Composition choices, item 2, and V2-1 A).
The box holds a 1 px top border, a 40 px sticky header, and 5.5 rows of 36 px (`v3html:1686-1690`). The rows scroll inside the box with `overflow-y: auto` (`v3html:1688`).

The header row is the Material sticky header row, `matHeaderRowDef` with `sticky: true`. Opening a unit never makes the page taller.
The trees keep their built toggles and the 10,000-row answer limit (`fs:40`, `:361`, `api/src/app/users/user-fleet-status.ts:57-59`).
The bound is CSS in `frontend/src/app/fleet-status/fleet-status.css` on the two built tree tables (`frontend/src/app/fleet-status/fleet-status.html:233-240`, `:507-514`).

## Decision 5: Admin role field

- Values `super`, `delegated`, and `none` in a new `userAdminRoleSchema`, beside `userTwoStepSchema` (`cu:142-143`).
- SQL: a new `adminRole` expression beside `twoStep` (`uq:15-16`): `CASE WHEN u.is_admin THEN 'super' WHEN u.is_delegated_admin THEN 'delegated' ELSE 'none' END`.
- A user with both flags therefore reads `super`. Both columns are NOT NULL (Decision 7), so `adminRole IN ('super','delegated')` equals `is_admin OR is_delegated_admin`.
- Predicate: `{ field: 'adminRole', operator: 'is', values }` with at most 3 values. The `twoStep` entry sets its form (`cu:240-244`). The server clause sits beside the `twoStep` clause (`uq:104-105`).
- No sort: the sort enum stays (`cu:144`). The column turns sorting off, as 2-step verification does (`uc:407`).
- The row carries the two booleans `isAdmin` and `isDelegatedAdmin` in `recordShape` (`cu:89-106`), not a derived role. `recordShape` also shapes the Google observation and the Redis record (`cu:109`, `:113-117`).
- Frontend helper: `adminRoleValue(row)` in `uf` derives the value, as `twoStepValue` does (`uf:92-94`). `ADMIN_ROLE_LABELS` in `uf` labels it, as `TWO_STEP_LABELS` does (`uf:66-72`).
- Field: `{ id: 'adminRole', label: 'Admin role', kind: 'adminRole', optional: true }`, right after Status in `USER_FIELDS` (`uf:40`, V3-5 A). An optional field starts hidden (`uf:26-27`).
- The new kind widens `UserFieldKind` (`uf:12-17`). Build card fsv3b adds a branch to each switch over the kind. The switches include the editor (`frontend/src/app/users/user-filter.html:10-35`), `columnFilter` (`uc:94-155`), and the cell text (`uc:43-63`).
- `UserColumnId` gains `adminRole` (`uf:20`). The set filter maps to `is` with no change (`frontend/src/app/users/user-filter-model.ts:66-72`).
- Required consumer: after its set-valued branches, `chipLabel` reads `predicate.value` (`uf:248-267`). The `adminRole` entry has no `value`, so the frontend build fails at `uf:267` without a branch.
- Build card fsv3a widens the predicate. It also adds `ADMIN_ROLE_LABELS` and the `adminRole` branch beside the `twoStep` branch (`uf:250-251`).
- The branch takes its label from `fieldFor` (`uf:247`), which throws on an unknown field (`uf:101-107`). Build card fsv3b adds the field, so its unit test checks the chip text.
- The `?filters=` schema accepts each predicate (`fs:379-380`), so it accepts `adminRole` after fsv3a. No page builds that entry before fsv3b merges: the editor lacks the field, and fsv3c merges after fsv3b.

## Decision 6: Google mask and reader

- `userFields` (`gu:49-50`) gains `isAdmin,isDelegatedAdmin`. Both are read-only booleans of the Directory User resource (`notes`, Points for the engineering lead, item 1).
- `userResource` (`gu:56-72`) reads both as optional booleans. `userObservation` maps a missing value to `false`, as it maps `isEnrolledIn2Sv` (`gu:203`).
- Production calls: `users.list` for the full sync (`gu:383-390`) and `users.get` in batch form for the row refresh (`gu:425-433`). Both send the one mask.
- Test double: admin-sdk-mock 0.6.0. A mask that selects both flags returns both (`mock` `CHANGELOG.md:11`). No production source imports the double.
- The scope stays `admin.directory.user.readonly` (`deployment/evidence/fleet-status-l4-2026-12-05.json:10`).

## Decision 7: user table columns

- `cc.users` gains `is_admin boolean NOT NULL DEFAULT false` and `is_delegated_admin boolean NOT NULL DEFAULT false` after `two_step_enrolled` (`019:43`). Build card fsv3a edits `019` in place.
- No build card adds a migration file, so this file names no migration number. No data migration applies (`AGENTS.md:27-29`). The FS2 precedent edited `016` in place (commit `c5c3f108`).
- The runner refuses an applied file whose checksum changed (`deployment/postgres/index.mjs:148`, `:176-178`). Each development stack therefore recreates its database (`AGENTS.md:27`).
- Both `cc.upsert_users` bodies write the flags with `COALESCE(..., false)`, as they write `two_step_enrolled` (`020:185`, `:191`, `:200`, `026:552`, `:558`, `:567`). `026` replaces the `020` body (`026:532`).
- The upsert guard stays (`020:203-204`, `026:574-575`). A newer observation replaces both flags, and an older observation never changes them.
- `cc.user_record` (`020:154-162`) adds `isAdmin` and `isDelegatedAdmin`, so the Redis record carries both.
- The row reads add both columns: `userColumns` (`uq:40`), the ID read list (`uq:248-262`), and `userRow` (`uq:316-334`).
- The record version trigger compares whole rows (`019:69-72`). A flag change therefore raises `record_version` with no trigger edit.

## Decision 8: the admin-sdk-mock 0.6.0 dependency

- The base pins 0.5.0 (`package.json:16`). Card m2pin pins 0.6.0 in `package.json`, `package-lock.json`, `docs/testing/admin-sdk-mock.md`, `docs/testing/client-review.md`, and `api-e2e/admin-sdk-mock-fixture.mjs`.
- Build cards fsv3a, fsv3d, and fsv3q test against the mock. Each starts after m2pin merges, because fsv3a starts after m2pin and the others follow fsv3a.
- 0.6.0 seeds super admins and delegated admins, and one user can hold both flags (`mock` `CHANGELOG.md:10-13`).
- The opt-in scenario is the custom attribute scenario. The seed field `customSchemas: true` turns it on (`mock` `src/seed/spec.ts:284-290`, `src/seed/seed.ts:111-112`).
- With it, a share of the active admins reads `isEnrolledIn2Sv` false. Without it, no user holds a two-step value (`mock` `src/seed/admins.ts:76-77`), and every user reads as not enrolled (`gu:203`).
- The review harness sets `customSchemas: true` (`api-e2e/admin-sdk-mock-fixture.mjs:337`). The root `admin-sdk-mock.json` sets none (`admin-sdk-mock.json:10-15`), so the rehearsal runs on the harness.
- The Admin rows of the mock calibration stay `open` (`mock` `docs/calibration.md:250-266`). No live check has observed a delegated admin.

## Decision 9: test points

| Layer and target                                     | Proves                                                                                                                                                                                                | Build card |
| ---------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------- |
| Unit, `google-connection:test`                       | The mask holds both flags. A missing flag reads `false`. A user with both flags reads both as `true`.                                                                                                 | fsv3a      |
| Unit, `application-contracts:test`                   | `recordShape` requires both flags. `adminRole` takes at most 3 values. Each count key builds the entries of Decision 1. A zero count has no link. An empty device list parses and expands to no chip. | fsv3a      |
| Unit, `api:test` and `worker:test`                   | The `adminRole` clause and the new count columns use the expressions of `uq:13-16`. Each service sums each new column. The worker fixtures carry both flags.                                          | fsv3a      |
| Postgres, `deployment:postgres-integration`          | Both upserts write the flags. An older observation never changes them, and a newer one does. A flag change raises `record_version`. `cc.user_record` carries both.                                    | fsv3a      |
| Postgres, `deployment:postgres-integration`          | T4 for each new link on seeded rows. The status rows of each route add up to In district. The cases of the next row hold.                                                                             | fsv3a      |
| Same target, seeded cases                            | A user with both flags counts once in Admins and reads `super`. A suspended admin counts in no admin count. An archived and suspended user counts once, as Archived.                                  | fsv3a      |
| API end to end, `api-e2e:admin-sdk-mock-integration` | After a full user sync on 0.6.0 with the opt-in scenario, both admin counts exceed 0. Each equals the grid `matching` of its link. The `adminRole` value `delegated` selects at least one user.       | fsv3a      |
| Unit, `deployment:google-proof-test`                 | The L4 script still parses its answer with the widened `userCountsSchema`.                                                                                                                            | fsv3a      |
| Build and unit, `frontend:build` and `frontend:test` | The widened `UserPredicate` compiles, because `chipLabel` handles `adminRole` (`uf:267`). The changed frontend fixtures pass.                                                                         | fsv3a      |
| Unit, `frontend:test`                                | The field order, the chip `Admin role · Super admin, Delegated admin`, the editor values, the cell values, and no sort. The column starts hidden.                                                     | fsv3b      |
| Browser, `frontend-e2e:e2e`                          | States 11 and 12 on mocked routes. A landing with the URL of `userFleetStatusLink` shows three chips in column order and no Admin role column.                                                        | fsv3b      |
| Unit, `frontend:test`                                | The rows, links, and accessible names of Devices status, Users status, and Auto-update expiration. A zero count shows plain text.                                                                     | fsv3c      |
| Browser, `frontend-e2e:e2e`                          | States 01, 02, and 05 to 10 at 1440 px. Each link equals the link function output. The page shows no `2-step verification off` and no Suspended users section.                                        | fsv3c      |
| Browser, `frontend-e2e:e2e`, tree                    | A tree box with Carts and Students open stays at most 239 px, and the page height stays (frame 05). A click on Devices In district lands with no chip.                                                | fsv3c      |
| Every target of fsv3a to fsv3c                       | The removed fields leave each source and test, and each target still passes.                                                                                                                          | fsv3d      |

The rehearsal (fsv3q) and the live check L5 (fsl5) have their own acceptance in the Card plan.

## Decision 10: drafted strings

The owner accepts each string at the build review. This list copies `notes`, section Drafted strings.

New in version 3:

- `Admins` and `Admins without 2-step verification` (Users status rows)
- `Admin role` (filter field, editor heading, fieldset legend, and column header)
- `Super admin`, `Delegated admin`, and `Not an admin` (filter values and cell values)

Accessible names that no state shows, new in version 3:

- `48 users, admins` and `9 users, admins without 2-step verification` (the two count links)
- `Remove filter Admin role · Super admin, Delegated admin` (the chip remove button, from the built `Remove filter` prefix)
- The editor dialog takes its name from its heading, `Admin role`, as the built editor does.

Version 3 removes the drafted string `2-step verification off` and the accessible name `4,897 users, 2-step verification off`.
The full drafted list of `notes`, with its states:

- `Admin role` (11, 12)
- `Admin role · Super admin, Delegated admin` (11, 12)
- `Admins` (01, 02, 05, 06, 09, 10)
- `Admins without 2-step verification` (01, 02, 05, 06, 09, 10)
- `Date when Chrome updates stop for each device.` (01, 02, 05, 07, 09, 10)
- `Delegated admin` (11, 12)
- `Devices status` (01, 02, 05, 07, 09, 10)
- `Expired` (01, 02, 05, 07, 09, 10) new use: a device past its auto-update date. The app uses it for an expired export file (device-export-import-dialog.html).
- `Google status of each device.` (01, 02, 05, 07, 09, 10)
- `Google status of each user.` (01, 02, 05, 06, 09, 10)
- `In district` (01, 02, 05, 06, 07, 09, 10)
- `Last full sync 2 hours ago` (01, 02, 05, 07, 10) baseline label with data
- `Last full sync 26 hours ago` (09) baseline label with data
- `Last full sync 3 hours ago` (01, 02, 05, 06, 09, 10) baseline label with data
- `Later` (01, 02, 05, 07, 09, 10) baseline label
- `No data` (01, 02, 05, 07, 09, 10) baseline label
- `No data 0` (01, 02, 05, 06, 07, 09, 10) baseline label with data
- `No data 4,812` (10) baseline label with data
- `No data 487` (01, 02, 05, 07, 09) baseline label with data
- `No data 59` (01, 02, 05, 07, 09, 10) baseline label with data
- `Not an admin` (12)
- `Observed 2 hours ago` (01, 02, 05, 07, 10)
- `Observed 26 hours ago` (09)
- `Observed 3 hours ago` (01, 02, 05, 06, 09, 10)
- `Super admin` (11, 12)
- `Users status` (01, 02, 05, 06, 09, 10)
- `Within 12 months` (01, 02, 05, 07, 09, 10) baseline label

## Decision 11: engineering choices

No owner answer sets these choices. Each row gives its reason.

| Choice                                                                                      | Reason                                                                                                                                       |
| ------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------- |
| The server sends Devices In district as `total`, `count(*)`.                                | The link key spans `keyof DeviceFleetDevices` (`fs:118`), as the user `total` does (`fs:344`). A test checks the sum, not client arithmetic. |
| Devices In district links with `[]`. Both `.min(1)` calls go.                               | The user total link already lands with `[]` (`fs:428`). A three-value Status chip misses Other status.                                       |
| The row carries both booleans, and `adminRoleValue` derives the role.                       | `recordShape` also shapes the observation and the Redis record (`cu:109`, `:113-117`). The SQL derives the same role for the filter.         |
| Both columns are `NOT NULL DEFAULT false`.                                                  | Nine test files insert into `cc.users` with an explicit column list, for example `deployment/postgres/fleet-status.integration.mjs:489`.     |
| `019`, `020`, and `026` change in place. No new migration file.                             | `AGENTS.md:27-29`. The FS2 precedent edited `016` in place.                                                                                  |
| One count statement per route, one `FILTER` column per count.                               | E2: one snapshot, so the status rows add up (`design:567`).                                                                                  |
| The counts and the grid clauses share the `status`, `adminRole`, and `twoStep` expressions. | One SQL text per definition keeps T4 equal by construction.                                                                                  |
| A new field kind `adminRole` in `UserFieldKind`.                                            | The `status` and `boolean` editor cases hold fixed value lists (`frontend/src/app/users/user-filter.ts:88-95`).                              |
| The Admin role column takes the built default width of 165 px.                              | `uc:411` and `notes`, Composition choices, item 11.                                                                                          |
| The tree box: `max-height` 239 px, `overflow-y: auto`, and a sticky header.                 | `v2 notes`, Composition choices, item 2. V2-1 A sets only the 5.5 rows.                                                                      |
| Build card fsv3c merges after fsv3b.                                                        | An Admins link lands on Users with an `adminRole` chip, and `fieldFor` throws on an unknown field (`uf:101-107`).                            |
| Build card fsv3a keeps the L4 script parsing.                                               | The script parses an answer with `userFleetStatusSchema` (`deployment/google-proof/fleet-status-users-live.mjs:225-240`).                    |
| Build card fsv3a adds the `adminRole` branch of `chipLabel` and `ADMIN_ROLE_LABELS`.        | The widened union breaks `chipLabel` at `uf:267`. A contract merges with each consumer edit that its widening requires.                      |

## Card plan

Order: m2pin, then fsv3a, then fsv3b, fsv3c, and fsl5 in parallel, then fsv3d, then fsv3q. Build card fsv3c merges after fsv3b.

Each merge keeps `main` working. No build card removes a field, a route, or a section that `main` still reads. No two parallel build cards edit the same file.
A build card that widens a contract also edits each consumer that the widening breaks.

In the parallel step, build card fsv3b owns `frontend/src/app/users/` and `frontend-e2e/src/users-drill-through.spec.ts`. Build card fsv3c owns `frontend/src/app/fleet-status/` and `frontend-e2e/src/fleet-status.spec.ts`.
Build card fsl5 owns the L4 script, its test, and a new evidence file.

Every code build card runs the affected gate and `npm exec nx format:check`, and names what it did not verify.

1. **fsv3a: admin flags and status counts** (`backend`). Starts after m2pin merges. About 1,600 added lines, tests included.
   - Scope: Decisions 1, 5 (contracts and SQL), 6, and 7, and the device and link parts of Decision 2. It also adds the required `chipLabel` branch of Decision 5.
     It keeps every per-unit suspended field and the built page.
   - Source files: `gu`, `cu`, `fs`, `019`, `020`, `026`, `uq`, `us`, `dq`, `ds`, and `uf` (`ADMIN_ROLE_LABELS` and the `chipLabel` branch only). It also edits the L4 script (`deployment/google-proof/fleet-status-users-live.mjs:238`) and its test, so the answer parse keeps passing.
   - Fixtures that build a user record (`git grep -l twoStepEnrolled 6c84e30`, tests only): `api/src/app/users/user-pager.test.mjs`, `deployment/postgres/user-api-http.integration.mjs`, `deployment/postgres/user-category-jobs.integration.mjs`, and `deployment/postgres/user-inventory.integration.mjs`.
   - More user record fixtures: `frontend-e2e/src/` `fleet-status`, `grid-column-filter`, `user-attribute-categories`, `user-details`, `users-drill-through`, `users-grid-draft`, and `users-grid` (each `.spec.ts`).
   - More user record fixtures: `frontend/src/app/users/` `user-attribute-draft-cell`, `user-attribute-editor`, `user-attribute-grid-draft`, `user-datasource`, `user-detail`, `user-fields`, `user-grid-cells`, `user-row-refresh`, `users`, and `users.store` (each `.spec.ts`).
   - More user record fixtures: `libs/application-contracts/src/lib/entity-cache.test.mjs`, `users.test.mjs` beside it, `libs/google-connection/src/lib/users.test.mjs`, and `worker/src/` `entity-sync`, `user-batch-claim`, `user-sync-mock-db`, and `user-sync` (each `.test.mjs`).
   - Fixtures that build a count answer (`git grep -l -E "totalUsers|otherStatus"`, tests only): `api-e2e/admin-sdk-mock-integration.mjs`, `api/src/app/users/user-fleet-status-route.test.mjs`, `api/src/app/users/user-fleet-status.test.mjs`, and `api/src/app/devices/device-fleet-status-route.test.mjs`.
   - More count answer fixtures: `deployment/postgres/fleet-status.integration.mjs`, `frontend/src/app/devices/device-fields.spec.ts`, `frontend/src/app/devices/devices.spec.ts`, the three specs of `frontend/src/app/fleet-status/`, and `libs/application-contracts/src/lib/fleet-status.test.mjs`.
   - Acceptance: `GET /api/users/fleet-status` answers the six user counts, and `GET /api/devices/fleet-status` answers `total`, `active`, and `disabled`. T4 passes for each new link.
   - Acceptance, more: a full user sync on 0.6.0 stores both flags. The Users filter accepts `adminRole` on the API. The built page still shows its five sections. Every row of Decision 9 marked fsv3a passes.
   - Acceptance, frontend: `frontend:build` and `frontend:test` pass with the widened `UserPredicate`. The Users page offers no Admin role field yet.
   - Collides: with fsv3b on `uf` and `frontend/src/app/users/user-fields.spec.ts`, in sequence. With fsv3b, fsv3c, fsl5, and fsv3d on fixture files, in sequence.
     With fsv3d on `fs`, `us`, and the user count tests.
2. **fsv3b: Admin role on Users** (`frontend`). Starts after fsv3a merges. About 700 added lines.
   - Scope: the frontend parts of Decision 5 that fsv3a leaves: the field, its kind, `adminRoleValue`, the editor, and the column.
     Frames 11 and 12, and the `?filters=` landing with `adminRole`.
   - Files: `uf`, `uc`, `frontend/src/app/users/user-filter.html`, `frontend/src/app/users/user-filter.ts`, their specs, `frontend/src/app/users/users.spec.ts`, and `frontend-e2e/src/users-drill-through.spec.ts`.
   - Acceptance: states 11 and 12 match frames 11 and 12 at 1440 px on mocked routes. The chips read Status, Admin role, 2-step verification.
   - Acceptance, more: the Columns panel lists Admin role unchecked. The Admin role header has no sort. The editor lists Super admin, Delegated admin, and Not an admin.
   - Collides: with fsv3a on `uf` and `frontend/src/app/users/user-fields.spec.ts`, in sequence.
     With fsv3a and fsv3d on `frontend/src/app/users/users.spec.ts` and `frontend-e2e/src/users-drill-through.spec.ts`, in sequence. No file of fsv3c or fsl5.
3. **fsv3c: Fleet Status version 3 composition** (`frontend`). Starts after fsv3a merges, and merges after fsv3b. About 1,800 added lines.
   - Scope: Devices status, Users status, Auto-update expiration, the section order, and the tree bound. It removes the Suspended users section. Frames 01, 02, and 05 to 10, and the links that open frames 03, 04, and 11.
   - Eng-lead ruling: card fs2c folds into this build card. Version 3 moves Auto-update expiration to row 2, column 2, and both cards edit the same page files.
   - This build card builds scope items 1 to 4 of `fs2c.head.md:40-49` at the version 3 position. No fs2c card exists.
   - Files: `frontend/src/app/fleet-status/` (`fleet-status.html`, `fleet-status.css`, `fleet-status.ts`, `fleet-status-rows.ts`, and their specs) and `frontend-e2e/src/fleet-status.spec.ts`.
   - Acceptance: frames 01, 02, and 05 to 10 match at 1440 px on mocked routes. Two exceptions stay accepted: the review build header (`notes`, Review build header) and the failed-run time (`record:221`).
   - Acceptance, more: every row of Decision 9 marked fsv3c passes.
   - Collides: with fsv3a and fsv3d on the specs of its folder and `frontend-e2e/src/fleet-status.spec.ts`, in sequence. No file of fsv3b or fsl5.
4. **fsl5: live check L5 of the admin counts** (`qa`). Starts after fsv3a merges. Runs beside fsv3b and fsv3c. About 400 added lines.
   - Scope: the L4 script gains tallies of both flags and both admin counts. One read-only run on the owner's domain follows, under the standing authorization (`AGENTS.md:38-48`).
     The script lists every user with the built reader (`deployment/google-proof/fleet-status-users-live.mjs:19-22`), as L4 did. It writes nothing to Google.
   - Files: `deployment/google-proof/fleet-status-users-live.mjs`, its test, and a new `deployment/evidence/fleet-status-l5-<run date>.json`. The scope stays `admin.directory.user.readonly`.
   - Acceptance: the list call answers HTTP 200 with a mask that holds `isAdmin` and `isDelegatedAdmin`. The evidence tallies each flag as true, false, or missing.
   - Acceptance, more: `admins` is at least 1, because the credential record names the delegated subject as a Super Admin (`docs/portfolio/phase-3-google-credentials.md:17`).
   - Acceptance, equality: `admins` and `adminsWithoutTwoStep` equal the counts that their link entries select. The evidence holds counts and value forms only (`design:441-442`).
   - Collides: with fsv3a before it and fsv3d after it, on the L4 script and its test.
5. **fsv3d: remove the per-unit suspended fields** (`backend`). Starts after fsv3b, fsv3c, and fsl5 merge. About 150 added lines, mostly removals.
   - Eng-lead ruling: a separate small build card, so `main` keeps working after each merge. fsv3c stops reading the fields first.
   - Scope: the rows of Decision 3 marked fsv3d. Files: the files of Decision 3 except the two unchanged records and `frontend/src/app/fleet-status/fleet-status-rows.ts`.
   - Acceptance: `git grep -l -E "ownSuspended|totalSuspended|suspendedUnitRows" -- ':!docs' ':!deployment/evidence'` prints nothing. Users status still shows `users.suspended`. Every row of Decision 9 still passes.
   - Collides: with fsv3a, fsv3b, fsv3c, and fsl5 on their test files. All of them merge first.
6. **fsv3q: rehearsal of version 3 on the mock** (`qa`). Starts after fsv3b, fsv3c, and fsv3d merge. It commits nothing: 0 added lines.
   - Scope: walk the Completion step of `record` for version 3, as the store card records it, on admin-sdk-mock 0.6.0. The harness `api-e2e:client-review-mock` turns on the opt-in scenario (Decision 8).
   - Acceptance: each link of the page opens Devices or Users with its chips and the same count. The admin links and both In district links count among them. Frames 11 and 12 show on the mock data.
   - Acceptance, more: the counts come from the mock data, not from the mockup scenario (`record:158`). The report lists each count, each grid count, and one screenshot for each state.
