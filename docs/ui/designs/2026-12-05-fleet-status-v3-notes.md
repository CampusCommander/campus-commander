# Fleet Status v3: mockup notes

Status: stored 2026-12-05 with the approval of the owner. Owner, in the main chat: "V3-5 A, V3-6 A, approved".

## Approval and build rulings

On 2026-12-05 the main chat handed off mockup version 3, its 12 states, and questions V3-5 and V3-6. The owner answered in the main chat:

<!-- prettier-ignore -->
> V3-5 A, V3-6 A, approved

The reply approves the 12 states of version 3.
The [workflow record](../../workflows/fleet-status.md#status-cards-and-mockup-version-3--2026-12-05) quotes each owner direction and answer of 2026-12-05 with its chosen option.
Version 3 revises the approved [version 1](2026-11-30-fleet-status.html) of 2026-11-30. Version 1 stays stored as the source of its own states.

| Workspace name | Stored file |
| --- | --- |
| `fleet-status-mockup.html` | `docs/ui/designs/2026-12-05-fleet-status-v3.html` |
| `png/01-overview.png` to `png/12-users-admin-role-filter.png` | `docs/ui/designs/2026-12-05-fleet-status-v3-01-overview.png` to `-12-users-admin-role-filter.png` |

| Answer | Ruling | States |
| --- | --- | --- |
| V3-5 A (question 1 below) | Admin role sits right after Status in the Users fields. The chips read Status, Admin role, 2-step verification. A shown column sits beside Status (choice 11). | 11, 12 |
| V3-6 A (question 2 below) | An admin count link sets filters only. It does not show the Admin role column. The column keeps the visibility that the person set (choice 12). | 11 |
| V3-4 A | admin-sdk-mock 0.6.0 seeds delegated admins and admins without 2-step verification. Version 0.6.0 was released on 2026-12-05 (admin-sdk-mock PR #4). It meets point 8 below. | none |

Proposals that a later answer replaced:

| Earlier proposal | Replaced by |
| --- | --- |
| Version 1 section Suspended users, one row for each unit with a suspended user | C1 A and C4 A: Users status shows one Suspended count. |
| Version 2 choice 3, the row `2-step verification off` over users of every status | V2-2: the rows Admins and Admins without 2-step verification. V3-2 A limits both to active admins. |
| Version 2 choice 4, the one-chip 2-step link | V3-2 A: the Admins link carries `Status · Active` and the Admin role chip. The second row adds the 2-step chip. |
| Version 2 stated default "No Admins row" | V3-1 A: Admins shows above Admins without 2-step verification. |

The owner accepted these stated defaults without objection:

1. Admins without 2-step verification counts active admins whose Google field `isEnrolledIn2Sv` is false.
2. A total row reads `In district`. Its link opens the grid with no chip.
3. A Devices status link carries one Status value, such as `Status · Disabled`. This is an exception to design default E14.
4. A count of 0 shows as plain text without a link.
5. The revision adds no permission and no Google scope.
6. The Admin role column has no sort.
7. A user with both admin flags shows as Super admin.

Build rulings:

- Point 5 below names the `active` and `archived` counts of version 2. At the store base, `userCountsSchema` holds only `total` and `suspended`. The build adds `active`, `archived`, `admins`, and `adminsWithoutTwoStep`. No build adds `twoStepOff`.
- Point 8 below names admin-sdk-mock 0.5.0. The build and its tests use 0.6.0.
- The build keeps the drawn section order. Districts will rearrange the cards later (V2-3 A). No behavior depends on the order.
- The PNGs show the review build header. The build lists it as an accepted exception, as for version 1.

Frames 03, 04, 07, and 08 are byte-equal to the frames of version 2.
The build harness (`build.py`, `render.cjs`, `check-strings.py`, the calibration, and the snapshots) stays outside the repository.

## Owner direction

The owner answered the version 2 questions on 2026-12-05:

> 1) A
> 2) Most schools wont require 2FA for students only admins. We will want to record the the admin flags (isAdmin, isDelegatedAdmin). Those account should have 2fa. this should be admins without 2fa
> 3)  A is fine as default. But we will be adding the ability for districts to rearrange the cards.

He then answered the version 3 questions:

> v3-1) A v3-2) A v3-3) A v3-4) A

| Answer | Reading | States |
| --- | --- | --- |
| V2-1 A | The tree box keeps its cap of 5.5 rows. | 05 |
| V2-2 | The 2-step verification off row leaves Users status. Admins without 2-step verification replaces it. The user cache records the Google flags `isAdmin` and `isDelegatedAdmin`. | 01, 02, 05, 06, 09, 10 |
| V2-3 A | The section order of version 2 stays. Card rearranging is future work, and no frame draws it. | every Fleet Status state |
| V3-1 A | Users status shows Admins, then Admins without 2-step verification below it. Both counts open Users with the admin filter. | 01, 02, 05, 06, 09, 10, 11 |
| V3-2 A | Both counts cover Active admins only. An admin has `isAdmin` (Super admin) or `isDelegatedAdmin` (Delegated admin). | 01, 11 |
| V3-3 A | Users gains the Admin role filter with Super admin, Delegated admin, and Not an admin. It also gains the optional Admin role column, hidden by default. A user with both flags shows as Super admin. | 11, 12 |
| V3-4 A | admin-sdk-mock 0.6.0 seeds delegated admins and admins without 2-step verification. No frame depends on it. | none |

Future work (V2-3): districts will rearrange the Fleet Status cards. This revision draws the default order only.

## Changes from version 2

| No. | Change | His words | States | Version 2 choice that it replaces |
| --- | --- | --- | --- | --- |
| 1 | Users status drops the row 2-step verification off 4,897. | "Most schools wont require 2FA for students only admins." | 01, 02, 05, 06, 09, 10 | Choice 3, the aside row 2-step verification off |
| 2 | Users status adds the rows Admins 48 and Admins without 2-step verification 9 after In district. They sit outside the status sum, in the aside group that version 2 gave the 2-step row. | `this should be admins without 2fa`, V3-1 A | 01, 02, 05, 06, 09, 10 | Choice 3 |
| 3 | Both admin counts cover Active users with `isAdmin` or `isDelegatedAdmin`. | "record the the admin flags (isAdmin, isDelegatedAdmin)", V3-2 A | 01, 11 | Stated default "No Admins row" |
| 4 | Admins opens Users with `Status · Active` and `Admin role · Super admin, Delegated admin`. Admins without 2-step verification adds `2-step verification · Not enrolled`. | V3-1 A, V3-2 A | 11 | Choice 4, the one-chip 2-step link |
| 5 | New state 11: the drill-through of Admins without 2-step verification. Three chips, 9 matching users, and the Admin role column shown. | V3-1 A, V3-3 A | 11 | None |
| 6 | New state 12: the Admin role editor open on Users, drawn as the built set editor. | V3-3 A | 12 | None |
| 7 | The tree cap and the section order stay as in version 2. | "1) A", "3) A is fine as default" | 05, every Fleet Status state | None |

Row 2 of the overview grows by 36 px, because Users status gains one row. The page grows from 1,359 px to 1,395 px.
Frames 03, 04, 07, and 08 do not show the changed card. Their PNGs are byte-equal to the version 2 PNGs.

## States

Every PNG uses viewport 1440 x 900 and deviceScaleFactor 1. A page taller than the viewport is a full-page capture. The page heights come from `render-report.json`.

| # | State | Content | Capture and page height | Change |
| --- | --- | --- | --- | --- |
| 01 | `overview` | Fleet Status as the Platform Admin, light theme. Seven sections in three rows. | full page, 1,395 px | changed |
| 02 | `overview-dark` | State 01 in the dark tokens. | full page, 1,395 px | changed |
| 03 | `drill-users-suspended` | Users with the chip `Status · Suspended` and 112 matching users. | full page, 995 px | byte-equal |
| 04 | `drill-devices-disabled` | Devices with the chip `Status · Disabled` and 41 matching devices. | full page, 934 px | byte-equal |
| 05 | `tree-bound` | Devices by organization unit with Carts and Students open, bounded at 5.5 rows. | full page, 1,395 px | changed |
| 06 | `users-only` | Dana Park with User Read only. | viewport, 900 px | changed |
| 07 | `devices-only` | Sam Ruiz with Device Read only. | full page, 1,092 px | byte-equal |
| 08 | `first-run` | A fresh install before the first full sync. | viewport, 900 px | byte-equal |
| 09 | `stale-failed` | The device full sync failed 26 hours ago. | full page, 1,511 px | changed |
| 10 | `telemetry-unavailable` | The battery section after a failed telemetry read. | full page, 1,459 px | changed |
| 11 | `drill-users-admins-no-2sv` | Users after a click on Admins without 2-step verification 9. The chips `Status · Active`, `Admin role · Super admin, Delegated admin`, and `2-step verification · Not enrolled`. 9 matching users. The person has shown the Admin role column. | full page, 1,043 px | new |
| 12 | `users-admin-role-filter` | State 11 with the Admin role chip under edit. The editor shows Super admin and Delegated admin checked, and Not an admin clear. | full page, 995 px | new |

Frame 06 keeps its PNG. The owner approved a `Jobs` menu entry for a person with User Read alone on 2026-12-14. The built menu shows Users, Fleet Status, Jobs, and Your account.

Overview rows: row 1 is 359 px, row 2 is 359 px, and row 3 is 251 px. Users status is now 359 px tall, the height of No recent contact.

State 11 is 48 px taller than state 12. With three chips the filter row wraps, and Refresh and Bulk Actions move to a second line. In state 12 the editor replaces Add a filter, as `user-filter.html` does, so the row fits on one line again. The built filter row behaves the same way.

Deep links work on a fresh load and on a hash change. `render.cjs` tests six pairs and clicks six links:

- Suspended 112 in Users status opens state 03.
- Disabled 41 in Devices status opens state 04.
- Admins without 2-step verification 9 opens state 11, from state 01 and from state 06.
- The Students toggle of the device tree opens state 05, and its toggle in state 05 returns to state 01.

### Dropped states

Version 3 drops no state. The version 2 list of dropped version 1 states stays as written in the version 2 notes.

## Scenario and data

- Monday, November 30, 2026, 9:15 AM US Eastern. Customer `C0123456`, domain `example.org`. These are the example values of every version.
- Every number of version 2 stays. Version 3 adds the admin counts below.

| Unit | Users | Active | Super admin | Delegated admin | Admins | Admins without 2-step verification |
| --- | --- | --- | --- | --- | --- | --- |
| `/Staff` | 850 | 828 | 6 | 42 | 48 | 9 |
| `/Students/High School` | 2,980 | 2,892 | 0 | 0 | 0 | 0 |
| `/Students/Middle School` | 2,410 | 2,350 | 0 | 0 | 0 | 0 |
| District | 6,240 | 6,070 | 6 | 42 | 48 | 9 |

- Every count in this table counts Active users only, by the built precedence Archived over Suspended over Active.
- A user with `isAdmin` true counts as Super admin, also when `isDelegatedAdmin` is true.
- The 9 admins without 2-step verification are 1 Super admin and 8 Delegated admins. State 11 lists them by name.
- The 2-step verification data of version 2 stays in the scenario. The users grid shows it in the 2-step verification column.

## Count checks

`render.cjs` checks each rule in the page of each state. A failed rule fails the run. The last run passed every rule in every state.

| Rule | Numbers |
| --- | --- |
| Users status: Active + Suspended + Archived = In district = the meta total | 6,070 + 112 + 58 = 6,240 |
| Users status: exactly two aside rows outside that sum | Admins 48, Admins without 2-step verification 9 |
| Admins without 2-step verification is at most Admins, and Admins is at most Active | 9 ≤ 48 ≤ 6,070 |
| The scenario split of Admins (template assertion) | 6 Super admin + 42 Delegated admin = 48 |
| Users status In district = the root row of Users by organization unit | 6,240 = 6,240 |
| The drill-through count = the card count (states 11 and 12) | 9 matching users = 9, and the grid holds 9 rows |
| The drill-through rows (template assertion) | 9 rows, 1 Super admin and 8 Delegated admin |
| The chips of states 11 and 12, in column order | `Status · Active`, `Admin role · Super admin, Delegated admin`, `2-step verification · Not enrolled` |
| The editor values of state 12 | Super admin and Delegated admin checked, Not an admin clear |
| State 11 and 12 show the Admin role column | header present |
| Devices status: Active + Disabled + Deprovisioned + Other status = In district = the meta total | 4,771 + 41 + 37 + 0 = 4,849 |
| Devices status Active + Disabled = the population of Devices by organization unit | 4,771 + 41 = 4,812 |
| Devices status Deprovisioned = the Deprovisioned row of the device tree | 37 = 37 |
| Each tree row counts its unit and the units inside it | 775 + 622 + 3,415 = 4,812, and 850 + 5,390 = 6,240 |
| No recent contact, Battery, and Auto-update expiration sum to the population | 4,812 each |
| No tree box passes its bound | 239 px box, 341 px card in state 05 |

No Fleet Status state shows the strings `2-step verification off` or `4,897`. The render fails when one does.

## Fidelity and calibration

Every element is HTML and CSS. In each state `render.cjs` counts 0 `img`, 0 `canvas`, and 0 elements with a background image.

- App source: `origin/main` `6c84e30` of 2026-12-05. `check-strings.py` reads its corpus with `git archive` in memory. Version 2 read `6299613`. The Users page, the Fleet Status page, and `users.ts` are equal at both commits. FS2b changed only device files.
- Playwright and the fonts come from `PLAYWRIGHT_DIR`, the read-only worktree `fleet-status-fs3-flaky-drill-test`. Every script reads that variable and falls back to the same worktree.
- The theme, the Material CSS, the icons, and the shell come from version 2 unchanged.
- The version 2 calibrations still pass. `work/cal/cal-fleet.py` compares state 01 with the built Fleet Status page. Every region stays under 0.2.

New in version 3: a calibration of the drawn set editor. The built editor of `user-filter.html` holds a native `fieldset`, its `legend`, and native checkboxes. The Figma import keeps none of them, so the mockup draws them with spans.

- `work/cal/cal-editor.cjs` shows state 12 and captures the editor. It then swaps in the built markup with the native elements and captures the same region.
- `work/cal/cal-editor.py` diffs the two captures. The editor gives a mean difference of 0.012, the fieldset rows 0.020, and the checkbox column 0.117. No pixel differs by more than 32.

Checks:

- `render.cjs` fails on each of these faults. The last run found none.
  - a request, a page error, or a console error
  - a broken word, clipped text, or an element past 1,440 px
  - a table wider than its section
  - a missing string, or a string that the state must not show
  - a failed count rule of the table above
  - a tree box past 239 px
- `work/snapshot-check.cjs`: each of the 12 snapshots renders alone and equals its PNG pixel for pixel. Each holds no script and no image and stays under 240 KB.
- `check-strings.py` writes the three string lists below. It also scans every file of the folder for the forbidden terms and for identity values.

## Composition choices (numbered)

Version 2 choices 1, 2, and 5 to 10 stay as written in the version 2 notes. Version 3 replaces choices 3 and 4 and adds choices 11 to 14.

3. Users status. One Material count table with the built row kinds of `fleet-status-rows.ts`. The status rows Active, Suspended, and Archived come first. The `total` row In district follows. Two `aside` rows come last, after a group border and in secondary text: Admins, then Admins without 2-step verification. The aside group shows that both counts stay outside the sum. No new component.
4. Users status links. Active, Suspended, and Archived each open Users with one chip, `Status · <value>`. In district opens Users with no chip. Admins opens Users with `Status · Active` and `Admin role · Super admin, Delegated admin`. Admins without 2-step verification adds `2-step verification · Not enrolled`. Each link count equals the grid count, because the chips hold the same predicates as the count.
11. Admin role field position. The field sits after Status in `USER_FIELDS`. The built chips follow the column order (`canonicalPredicates`). The chips therefore read Status, Admin role, 2-step verification, in the order of his answer. The column, when shown, sits beside Status at the built default width of 165 px.
12. The drill-through and the Admin role column. A count link carries filters only, as every built link does. The Admin role column keeps the visibility that the person set in the Columns panel. Frame 11 shows the column after the person turned it on. A person who never turned it on sees the three chips and the default columns.
13. The Admin role editor. It is the built set editor of `user-filter.html`, the cases `status` and `boolean`. It holds the heading, a fieldset with the field label as its legend, one checkbox per value, Cancel, and Apply. The values are Super admin, Delegated admin, and Not an admin, in that order. A click on the chip opens the editor after the chips, as the built chip edit does. No new component.
14. The Admin role cell. Each row shows one of the three values as plain text, as the Status cell does. The column has no sort, as 2-step verification has none (`user-columns.ts:407`).

## Questions for the owner

Only these points change a behavior. The frames draw option A of each. On 2026-12-05 the owner chose A for both (V3-5 A, V3-6 A).

1. Admin role position (choice 11).
   - A (recommended, drawn): after Status. The chips read in the order of his answer, and the column sits beside Status.
   - B: after 2-step verification. The chips then read Status, 2-step verification, Admin role. A shown column sits further right, off the first screen at 1440 px.
2. The Admin role column after an admin link (choice 12).
   - A (recommended, drawn): the link sets the filters only. The column stays as the person left it in the Columns panel. No new link mechanism.
   - B: an admin link also shows the Admin role column. The drill-through URL then needs a column part, and the link changes the saved grid layout of the person.

Stated defaults that the frames show (no question):

- Admins without 2-step verification uses the built 2-step field, `isEnrolledIn2Sv` false. An admin whom Google enforces 2-step verification on, but who has not enrolled, counts.
- A count of 0 shows as plain secondary text without a link, as built.
- The admin flags change at the next full user sync or row refresh, as every other user field does.
- A person with User Read sees both admin counts. No new permission applies.
- The Columns panel lists Admin role with the other built columns, unchecked by default.

## Points for the engineering lead

The data that each new count and the filter need.

1. Google mask. `userFields` (`libs/google-connection/src/lib/users.ts:49-50`) gains `isAdmin,isDelegatedAdmin`. Both are read-only boolean fields of the Directory User resource (discovery revision 20261202). The full sync (`users.list`, `projection=full`) and the row refresh (`users.get`) share that mask. The delegation scope `admin.directory.user.readonly` already covers both calls. No new scope.
2. Reader. `userResource` gains `isAdmin` and `isDelegatedAdmin` as optional booleans, and `userObservation` maps each with `?? false`, as `isEnrolledIn2Sv` (`users.ts:72`, `:203`).
3. Contract. `recordShape` (`libs/application-contracts/src/lib/users.ts:89-106`) gains `isAdmin: z.boolean()` and `isDelegatedAdmin: z.boolean()`. `userRowSchema` and `userDetailSchema` carry both. A new `userAdminRoleSchema` holds `super`, `delegated`, and `none`. `userPredicateSchema` (`users.ts:214-256`) gains `{ field: 'adminRole', operator: 'is', values }` with at most 3 values.
4. Cache. A migration adds `is_admin boolean NOT NULL DEFAULT false` and `is_delegated_admin boolean NOT NULL DEFAULT false` to `cc.users`. The upsert of `020-user-sync.sql` writes both. The built `twoStep` expression sets the pattern (`api/src/app/users/user-query.ts:15-16`, `:104-105`).
   The role expression is `CASE WHEN u.is_admin THEN 'super' WHEN u.is_delegated_admin THEN 'delegated' ELSE 'none' END`.
5. Counts. `userCountsSchema` (`libs/application-contracts/src/lib/fleet-status.ts:343-346`) gains `admins` and `adminsWithoutTwoStep`, beside the `active` and `archived` counts of version 2. The version 2 count `twoStepOff` drops. One statement counts them all with `FILTER` clauses.
   - `admins`: not removed, the built status expression equals `active`, and `is_admin OR is_delegated_admin`.
   - `adminsWithoutTwoStep`: `admins` and `NOT two_step_enrolled`.
6. Links. `UserFleetCountKey` (`fleet-status.ts:401-404`) gains the keys `admins` and `adminsWithoutTwoStep`. `userFleetStatusLink` builds the entries `status` `is` `active`, `adminRole` `is` `super` and `delegated`, and for the second key `twoStep` `is` `not-enrolled`. A zero count has no link, as built.
7. Users page. `USER_FIELDS` (`frontend/src/app/users/user-fields.ts:31`) gains `adminRole`, `Admin role`, optional, after `status`. `chipLabel` (`user-fields.ts:226`) gains its branch. The editor gains the Admin role value list beside the `status` and `boolean` cases (`user-filter.html:10-35`). `columnFilter` (`user-columns.ts:94-155`) gains its set filter. `predicateFor` (`user-filter-model.ts:66-72`) already maps a set filter to `is`.
8. Test double. admin-sdk-mock 0.5.0 returns `isAdmin` from its seed and `isDelegatedAdmin: false` for every user (package file `directory/users.js:61-62`). Tests of Delegated admin need a mock release that seeds delegated admins. That release is a precondition of the build card.
9. Design record. Design section 7.2 gains the two admin rows with their chips. Section 8.2 gains the two counts and the predicate.

## Map of owner rules to states

| Owner rule or answer | States | Note |
| --- | --- | --- |
| Counts only, no lists of raw data | every Fleet Status state | Unchanged from version 2. |
| Each count opens the list with its filter | 01, 02, 03, 04, 06, 07, 11 | Choice 4. |
| V2-1 A, no overly long cards | 05 | The 5.5-row cap stays. |
| V2-2, admins without 2-step verification | 01, 02, 05, 06, 09, 10, 11 | Choices 3 and 4. |
| V2-3 A, the default order | every Fleet Status state | Rearranging is future work. |
| V3-1 A and V3-2 A | 01, 11 | Admins and the Active-only scope. |
| V3-3 A | 11, 12 | Choices 11 to 14. |
| No helper text above grids | 03, 04, 11, 12 | No note box. Bulk Actions disabled without text. |

## Review build header

The PNGs show the review build header: the `Development review.` banner and the version line. For a Platform Admin they also show `Services ready` and `Google results are out of date`. The build card lists this header as an accepted exception, as for versions 1 and 2.

## App-sourced strings

Each string passes `check-strings.py` as a whole literal of `frontend/src/app` or `libs/application-contracts/src` at `6c84e30`. A string marked template is the output of an app template with data. A string marked composed joins two app literals. A string marked grid package is a literal of LibreGrid or AG Grid in the app lockfile.

<!-- app:begin (written by check-strings.py) -->
- `0 to 7 days` (01, 02, 05, 07, 09, 10)
- `1 to 100 of 112` (03) grid package
- `1 to 41 of 41` (04) grid package
- `1 to 9 of 9` (11, 12) grid package
- `112 matching users · 6,240 in district` (03) template
- `121 d ago` (04) template
- `152 d ago` (04) template
- `18 d ago` (04) template
- `2-step verification` (03, 11, 12)
- `2-step verification · Not enrolled` (11, 12) template
- `209 d ago` (04) template
- `29 to 90 days` (01, 02, 05, 07, 09, 10)
- `364 devices` (01, 02, 05, 07, 09, 10) template
- `37 d ago` (04) template
- `4,812 devices` (01, 02, 05, 07, 09, 10) template
- `4,849 devices` (01, 02, 05, 07, 09, 10) template
- `41 matching devices · 4,849 in district` (04) template
- `45 d ago` (04) template
- `6,240 users` (01, 02, 05, 06, 09, 10) template
- `64 d ago` (04) template
- `8 to 28 days` (01, 02, 05, 07, 09, 10)
- `9 matching users · 6,240 in district` (11, 12) template
- `96 d ago` (04) template
- `Active` (01, 02, 05, 06, 07, 09, 10, 11, 12)
- `Add a filter` (03, 04, 11)
- `All organization units` (01, 02, 05, 06, 07, 09, 10)
- `Apply` (12)
- `Archived` (01, 02, 05, 06, 09, 10)
- `Asset tag` (04)
- `Aug 28, 9:41 AM` (03) template
- `Auto-update expiration` (01, 02, 05, 07, 09, 10)
- `Battery` (01, 02, 04, 05, 07, 09, 10)
- `Battery data is unavailable` (10)
- `Bulk Actions` (03, 04, 11, 12)
- `Campus Commander` (01, 02, 03, 04, 05, 06, 07, 08, 09, 10, 11, 12)
- `Campus Commander could not read battery telemetry during the last refresh.` (10)
- `Campus Commander has not read devices or users from Google Workspace.` (08)
- `Cancel` (12)
- `ChromeOS inventory` (04)
- `Clear filters` (03, 04, 11, 12)
- `Columns` (03, 04, 11, 12)
- `Custom attributes` (03, 11, 12)
- `Customer settings` (01, 02, 03, 04, 05, 08, 09, 10, 11, 12)
- `Deprovisioned` (01, 02, 05, 07, 09, 10)
- `Deselect All` (03, 04, 11, 12) grid package
- `Development review. Google sign-in and Workspace data are simulated. Use the sample service-account file. Do not upload real credentials.` (01, 02, 03, 04, 05, 06, 07, 08, 09, 10, 11, 12) composed
- `Device contact` (01, 02, 04, 05, 07, 09, 10)
- `Devices` (01, 02, 03, 04, 05, 07, 08, 09, 10, 11, 12)
- `Devices by organization unit` (01, 02, 05, 07, 09, 10)
- `Devices in each unit and the units inside it.` (01, 02, 05, 07, 09, 10)
- `Diagnostics` (01, 02, 03, 04, 05, 08, 09, 10, 11, 12)
- `Directory observed Nov 30, 6:08 AM` (03, 11, 12) template
- `Disabled` (01, 02, 05, 07, 09, 10)
- `Enrolled` (03)
- `Failed` (09)
- `Filters` (03, 04, 11, 12) grid package
- `Fleet Status` (01, 02, 03, 04, 05, 06, 07, 08, 09, 10, 11, 12)
- `Google battery health class of each device.` (01, 02, 05, 07, 09, 10)
- `Google connection` (01, 02, 03, 04, 05, 08, 09, 10, 11, 12)
- `Google limited the requests. Refresh again later. Current data stays visible during refresh.` (09) composed
- `Google results are out of date` (01, 02, 03, 04, 05, 08, 09, 10, 11, 12)
- `Google Workspace accounts` (03, 11, 12)
- `Inventory counts` (01, 02, 05, 06, 07, 08, 09, 10)
- `Inventory observation is stale` (09)
- `Inventory observed Nov 30, 7:12 AM` (04) template
- `Job settings` (01, 02, 03, 04, 05, 08, 09, 10, 11, 12)
- `Jobs` (01, 02, 03, 04, 05, 07, 08, 09, 10, 11, 12)
- `Jul 14, 4:02 PM` (03) template
- `Jun 5, 3:18 PM` (03) template
- `Last sign-in` (03, 11, 12)
- `Model` (04)
- `Name` (03, 11, 12)
- `Never` (01, 02, 05, 07, 09, 10)
- `No battery report` (01, 02, 04, 05, 07, 09, 10)
- `No inventory yet` (08)
- `No policy sync with Google for 28 days.` (01, 02, 05, 07, 09, 10)
- `No recent contact` (01, 02, 05, 07, 09, 10)
- `Normal` (01, 02, 04, 05, 07, 09, 10)
- `Not enrolled` (03, 11, 12)
- `Nov 24, 9:52 AM` (11, 12) template
- `Nov 25, 10:18 AM` (11, 12) template
- `Nov 26, 1:09 PM` (11, 12) template
- `Nov 27, 2:31 PM` (11, 12) template
- `Nov 29, 4:12 PM` (11, 12) template
- `Nov 30, 6:40 AM` (11, 12) template
- `Nov 30, 7:55 AM` (11, 12) template
- `Nov 30, 8:03 AM` (11, 12) template
- `Nov 30, 8:47 AM` (11, 12) template
- `Oct 19, 8:26 AM` (03) template
- `Oct 2, 11:07 AM` (03) template
- `of 1` (04, 11, 12) grid package
- `of 2` (03) grid package
- `Organization unit` (01, 02, 03, 04, 05, 06, 07, 09, 10, 11, 12)
- `Over 90 days` (01, 02, 05, 07, 09, 10)
- `Page` (03, 04, 11, 12) grid package
- `Page Size:` (03, 04, 11, 12) grid package
- `Platform access` (01, 02, 03, 04, 05, 08, 09, 10, 11, 12)
- `Platform invitations` (01, 02, 03, 04, 05, 08, 09, 10, 11, 12)
- `Primary email` (03, 11, 12)
- `Refresh` (03, 04, 11, 12)
- `Refresh Devices` (01, 02, 05, 07, 08, 09, 10)
- `Refresh Users` (01, 02, 05, 06, 08, 09, 10)
- `Replace now` (01, 02, 04, 05, 07, 09, 10)
- `Replace soon` (01, 02, 04, 05, 07, 09, 10)
- `Schools` (01, 02, 03, 04, 05, 08, 09, 10, 11, 12)
- `Select All (112)` (03) grid package
- `Select All (41)` (04) grid package
- `Select All (9)` (11, 12) grid package
- `Selected on current page: 0` (03, 04, 11, 12) grid package
- `Sep 12, 2:10 PM` (03) template
- `Sep 3, 10:37 AM` (03) template
- `Sep 30, 1:55 PM` (03) template
- `Serial` (04)
- `Services ready` (01, 02, 03, 04, 05, 08, 09, 10, 11, 12)
- `Show All Selected (0)` (03, 04, 11, 12) grid package
- `Stale` (09)
- `Status` (01, 02, 03, 05, 06, 07, 09, 10, 11, 12)
- `Status · Active` (11, 12) template
- `Status · Disabled` (04) template
- `Status · Suspended` (03) template
- `Suspended` (01, 02, 03, 05, 06, 09, 10)
- `Total Selected: 0` (03, 04, 11, 12) grid package
- `Unavailable` (01, 02, 05, 07, 09, 10)
- `Users` (01, 02, 03, 04, 05, 06, 08, 09, 10, 11, 12)
- `Users by organization unit` (01, 02, 05, 06, 09, 10)
- `Users in each unit and the units inside it.` (01, 02, 05, 06, 09, 10)
- `Version development · Build client-review` (01, 02, 03, 04, 05, 06, 07, 08, 09, 10, 11, 12) template
- `Your account` (01, 02, 03, 04, 05, 06, 07, 08, 09, 10, 11, 12)
- `·` (01, 02, 05, 06, 07, 09, 10)
<!-- app:end -->

## Mockup data

Names, emails, paths, serials, asset tags, models, counts, and dates of the scenario.

<!-- data:begin (written by check-strings.py) -->
- `/Carts/Library` (04)
- `/Staff` (03, 04, 11, 12)
- `/Students/High School` (03, 04)
- `/Students/Middle School` (03, 04)
- `0` (10)
- `05A2LK8` (04)
- `05H7QN3` (04)
- `05T4WB6` (04)
- `06C9RM1` (04)
- `06K3DV5` (04)
- `06P8GX2` (04)
- `07B1ZT9` (04)
- `07M6HS4` (04)
- `1` (03, 04, 11, 12)
- `1,511` (05)
- `1,904` (05)
- `100` (03, 04, 11, 12)
- `112` (01, 02, 05, 06, 09, 10)
- `205` (01, 02, 05, 07, 09)
- `241` (01, 02, 05, 07, 09, 10)
- `27` (01, 02, 05, 07, 09, 10)
- `3,415` (01, 02, 05, 07, 09, 10)
- `3,702` (01, 02, 05, 07, 09)
- `3,801` (01, 02, 05, 07, 09, 10)
- `3,960` (01, 02, 05, 07, 09, 10)
- `312` (01, 02, 05, 07, 09, 10)
- `36` (01, 02, 05, 07, 09)
- `364` (01, 02, 05, 07, 09, 10)
- `37` (01, 02, 05, 07, 09, 10)
- `4,771` (01, 02, 05, 07, 09, 10)
- `4,812` (01, 02, 05, 07, 09, 10)
- `4,849` (01, 02, 05, 07, 09, 10)
- `41` (01, 02, 05, 07, 09, 10)
- `418` (01, 02, 05, 07, 09)
- `451` (01, 02, 05, 07, 09)
- `48` (01, 02, 05, 06, 09, 10)
- `488` (01, 02, 05, 07, 09, 10)
- `5,390` (01, 02, 05, 06, 09, 10)
- `58` (01, 02, 05, 06, 09, 10)
- `59` (01, 02, 05, 07, 09, 10)
- `6,070` (01, 02, 05, 06, 09, 10)
- `6,240` (01, 02, 05, 06, 09, 10)
- `622` (01, 02, 05, 07, 09, 10)
- `640` (01, 02, 05, 07, 09, 10)
- `775` (01, 02, 05, 07, 09, 10)
- `850` (01, 02, 05, 06, 09, 10)
- `9` (01, 02, 05, 06, 09, 10)
- `96` (01, 02, 05, 07, 09, 10)
- `Adam Novak` (03)
- `adam.novak@example.org` (03)
- `Alana Pierce` (03)
- `alana.pierce@example.org` (03)
- `Andrea Walsh` (11, 12)
- `andrea.walsh@example.org` (11, 12)
- `Ben Okafor` (11, 12)
- `ben.okafor@example.org` (11, 12)
- `Brandon Lee` (03)
- `brandon.lee@example.org` (03)
- `C0123456` (01, 02, 03, 04, 05, 08, 09, 10, 11, 12)
- `Carmen Ortiz` (03)
- `carmen.ortiz@example.org` (03)
- `Carts` (01, 02, 05, 07, 09, 10)
- `CB403517` (04)
- `CB409284` (04)
- `CB412690` (04)
- `CB415803` (04)
- `CB419476` (04)
- `CB422158` (04)
- `CB426931` (04)
- `Chris Delgado` (11, 12)
- `chris.delgado@example.org` (11, 12)
- `Dana Park` (06)
- `Dell Chromebook 11 (3180)` (04)
- `Dell Chromebook 3100` (04)
- `Dell Chromebook 3110` (04)
- `Diane Foster` (11, 12)
- `diane.foster@example.org` (11, 12)
- `Dmitri Volkov` (03)
- `dmitri.volkov@example.org` (03)
- `Elise Martin` (03)
- `elise.martin@example.org` (03)
- `Eric Lindqvist` (11, 12)
- `eric.lindqvist@example.org` (11, 12)
- `example.org` (01, 02, 03, 04, 05, 08, 09, 10, 11, 12)
- `Felix Grant` (03)
- `felix.grant@example.org` (03)
- `Grace Kim` (03)
- `grace.kim@example.org` (03)
- `Hannah Cole` (11, 12)
- `hannah.cole@example.org` (11, 12)
- `High School` (05)
- `Library` (05)
- `Marcus Reid` (11, 12)
- `marcus.reid@example.org` (11, 12)
- `Middle School` (05)
- `Priya Nair` (11, 12)
- `priya.nair@example.org` (11, 12)
- `Review administrator` (01, 02, 03, 04, 05, 08, 09, 10, 11, 12)
- `Sam Ruiz` (07)
- `Staff` (01, 02, 05, 06, 07, 09, 10)
- `Students` (01, 02, 05, 06, 07, 09, 10)
- `Tom Becker` (11, 12)
- `tom.becker@example.org` (11, 12)
<!-- data:end -->

## Drafted strings

The owner approves each one. A string marked baseline label comes from the baseline vocabulary or the bands of FS4 A and FS5 A.
The chip `Admin role · Super admin, Delegated admin` puts new words in the built chip grammar. It counts as drafted.

New in version 3:

- `Admins` and `Admins without 2-step verification` (Users status rows)
- `Admin role` (filter field, editor heading, fieldset legend, and column header)
- `Super admin`, `Delegated admin`, and `Not an admin` (filter values and cell values)

Accessible names that no state shows are drafted too. The new ones follow.

- `48 users, admins` and `9 users, admins without 2-step verification` (the two count links)
- `Remove filter Admin role · Super admin, Delegated admin` (the chip remove button, from the built `Remove filter` prefix)
- The editor dialog takes its name from its heading, `Admin role`, as the built editor does.

Version 3 removes the drafted string `2-step verification off` and the accessible name `4,897 users, 2-step verification off`.

<!-- drafted:begin (written by check-strings.py) -->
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
<!-- drafted:end -->
