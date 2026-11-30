# OrgUnit-scoped access: mockup notes

Status: stored 2026-11-30 with the owner's approval. Owner, in the main chat: "approve, all A for everything".

## Approval and build rulings

On 2026-11-30 the eng-lead handed off the technical design, the mockup, and six questions. The owner answered in the main chat:

<!-- prettier-ignore -->
> approve, all A for everything

The reply approves the 12 states and chooses option A of each question.
The [workflow record](../../workflows/ou-scoped-access.md) quotes it beside the earlier answers. Section 14.2 of the [technical design](../../research/ou-scoped-access-technical-design.md#142-new-questions-answered-2026-11-30) holds the option texts.

| Workspace name | Stored file |
| --- | --- |
| `ou-access-mockup.html` | `docs/ui/designs/2026-11-30-ou-access.html` |
| `png/01-roles-list.png` to `png/12-roles-empty.png` | `docs/ui/designs/2026-11-30-ou-access-01-roles-list.png` to `-12-roles-empty.png` |

| Answer | Ruling | Frames |
| --- | --- | --- |
| Q8 A (question 3 below) | Platform Admin stays on the existing Platform access page (Platform Users). Access assignments shows it as a read-only row. | 05 |
| Q9 A | Only the Device permissions include Device Read. Job Manage includes Job Read. | 02 |
| Q10 A | A development seed command links `tech.lee` and `lead.diaz` to one or two test accounts that the owner controls, so he can sign in as a scoped person. Sign-in never matches by email. | none |
| Q11 A | Assignments go to existing platform users only. Invitees wait for the invitation workflow (G01). | 06 |
| M1 A (question 1 below) | A scoped person sees the caption `Your access: <collection>` under the page title. | 07, 11 |
| M2 A (question 2 below) | A preview shows only the count of devices that moved outside the read access of the person. | 08 |

Build deviation from frame 08 (M2): the frame draws the serial numbers `02R9WD4` and `03M5LB2` of the two moved devices.
The build shows only the count `2 excluded`. Question 2 below recommended the serial numbers, and M2 A replaces that recommendation.

The owner accepted three stated defaults without objection:

1. The Jobs subtitle stays "District activity" for a scoped viewer (question 4 below, frame 11). It replaces the recommendation of question 4.
2. The permission count of Platform Admin reads "All" (question 5 below, frames 01, 10, and 12).
3. A scoped person sees no domain and no customer ID in the menu (question 6, frames 07, 08, and 11).
   The built app behaves this way today. It replaces the recommendation of question 6.

The build starts after the shared entity kit K1 (OU6). This approval authorizes no build card.
The build harness (`build.py`, `render.cjs`, `check-strings.py`, the calibration, and the snapshots) stays outside the repository.

## Mockup

The mockup holds 12 states with a state switcher and deep links `#01-roles-list` to `#12-roles-empty`.
Each stored PNG shows one state. The workspace also holds the Figma snapshots of the states.
The [planning baseline](../../research/ou-scoped-access-planning-baseline.md) is the governing record.
The [technical design](../../research/ou-scoped-access-technical-design.md) owns data and contracts. The mockup follows its sections 7 to 9 where they touch a screen.

## Owner direction

The question on 2026-11-29 was "OU-level delegation for building technicians: start its workflow record? now / later".
The owner answered, verbatim: "3)now".

Earlier owner words that set the model (baseline section 1, verbatim, typos kept):

> "Access is scoped by OrgUnits or a collection of OrgUnuits"

> "A role is a collection of permissions. Like `devices-read`, `users-read`. Is saved as a role named `Librarian`s. A collection of orgUnits /devices/schools/smith/lib1, /devices/schools/smith/lib2 with a name like Smith Elementary. Note: An orgUnit collection is the best representation of a school in google workspace meta. Then you Make the Assignment, mSmith@school.edu is assigned Libraries and Smith Elementary. So Mrs. Smith can now read Devices and Users scoped by the orgUnit collection."

> "But we need to scope it. Platform Admins can see all jobs, Users can see their jobs, and we will have a permission so we can create a role such as "Job Viewer" that can see job status. If we can come up with a scoping mechanism. Id like to have "You can view jobs of a selection or group of users" like a manager who has techs he looks after."

On 2026-11-30 the owner answered the baseline questions:

<!-- prettier-ignore -->
> OU all A, FS 1B 4A, SS all A

Questions OU1 to OU7 take option 1 of baseline section 9.
The owner labels and rules win over every Figma label. No Figma frame exists for these pages (baseline section 4).

The screens apply the standing UI rules of the owner:

- No line in the flow explains a control. Each page and each dialog holds an info icon button that leads to the help docs.
- The flow shows state messages only: usage counts, the missing OrgUnit, the saved access, the exclusions, counts, and freshness.
- The shell shows `example.org`, `example.org`, and `C0123456` to a Platform Admin. A scoped person sees no identity lines, as the built shell draws it (question 6).
- State 08 starts from the grid selection key (`Total Selected: 122`). No state sends a list of entity IDs.
- No state fills spare width with a file preview or sample rows.

The shell keeps the review build header: the banner reads "Development review. ..." as the app shows it.
The footer shows the version line. For a Platform Admin it also shows `Services ready` and `Google results are out of date`.
The build card lists this header as an accepted exception, as for the approved mockups.

## States

Every PNG uses the light theme, viewport 1440 x 900, and deviceScaleFactor 1.
A dialog or sheet state is a viewport capture, with the overlay fixed to the viewport. A page taller than the viewport is a full-page capture.

| # | State | Content | Capture |
| --- | --- | --- | --- |
| 01 | `roles-list` | Roles page under Settings: Asset Super Admin, Platform Admin, Building Technician, and Tech Lead with permission and assignment counts. | viewport |
| 02 | `role-editor` | Edit role, Building Technician: three area panels, included Read locked, each Device permission with `Includes Device Read`, User Schema Manage with `Applies to the whole domain`. | viewport, dialog |
| 03 | `collections-list` | OrgUnit collections page: Jones Middle, North Cluster, and Smith Elementary with OrgUnit, path, and assignment columns. | viewport |
| 04 | `collection-editor` | Edit OrgUnit collection, North Cluster: the hierarchy tree with checkboxes, the two entries, and Include descendants per entry. | viewport, dialog |
| 05 | `assignments-list` | Access assignments page: four rows, two of them with `All assets`. | viewport |
| 06 | `assignment-editor` | Create access assignment: `tech.ruiz@example.org`, Building Technician, Jones Middle. | viewport, dialog |
| 07 | `scoped-devices` | Devices as `tech.lee`: 455 devices, the OU filter editor lists Smith, Staff, and Students only. | full page 1440 x 1116 |
| 08 | `scoped-preview` | Update device review as `tech.lee`: 122 devices, 120 field changes, 2 excluded with `Excluded · Outside your access`. | viewport, sheet |
| 09 | `collection-missing-ou` | Edit OrgUnit collection, Jones Middle, at a later moment: one entry shows `This OrgUnit no longer exists in Google`. | viewport, dialog |
| 10 | `access-saved` | Roles page after the save of Building Technician without Device Write: the saved note with the session line and the running job line. | viewport |
| 11 | `scoped-jobs` | Jobs as `lead.diaz`: UPD-042 (Smith and Jones) and UPD-041 (Smith). | full page 1440 x 1014 |
| 12 | `roles-empty` | Fresh install: only the two built-in roles, then the empty-state card with Create role. | viewport |

Deep links work on a fresh load and on a hash change. `render.cjs` tests four pairs.
The state switcher sits in a shadow root. No PNG and no snapshot holds it. Its button of state 09 adds "(later moment)".
`window.mockup` exposes `STATES` and `show(name)`, and also `render` and the parts that `work/cal/cal.cjs` uses.

## Scenario and data

- Monday, November 30, 2026, US Eastern. Customer `C0123456`, domain `example.org` (baseline section 8).
- The signed-in Platform Admin is `admin@example.org`, shown as Review administrator. `tech.lee@example.org` shows as Lee Tran, `lead.diaz@example.org` as Ana Diaz.
- Hierarchy: `/District Office` (12 devices), `/Schools/Jones/Students` (380), `/Schools/Smith/Staff` (35), `/Schools/Smith/Students` (420). The district holds 847 devices.
- Smith Elementary covers 455 devices. Jones Middle covers 380. North Cluster covers 835.
- Roles: Building Technician holds 6 permissions, Tech Lead 3, Asset Super Admin all 14 asset permissions, Platform Admin all permissions.
- Access assignments: `admin@example.org` holds Platform Admin, and `it.park@example.org` holds Asset Super Admin.
  `lead.diaz@example.org` holds Tech Lead with North Cluster. `tech.lee@example.org` holds Building Technician with Smith Elementary.
  Each role and each assigned collection counts 1 assignment. Jones Middle counts 0.
- State 06 assigns `tech.ruiz@example.org`, an existing platform user without an assignment (technical design Q11 option 1). The list under the scrim keeps four rows.
- State 08: `tech.lee` selected 122 devices of `/Schools/Smith/Students`, the 100 rows of page 1 and 22 more. Google then moved `02R9WD4` and `03M5LB2` to `/Schools/Jones/Students`.
  The grid still shows the cached OrgUnit. The preview reads the move and excludes both. So `122 devices · 120 field changes · 2 excluded`. The change sets Notes to `Reimaged Nov 30`.
  Its confirmation creates UPD-041 for 120 devices (scenario case 4).
- State 11, 9:46 AM: UPD-041 runs, 64 of 120 complete. UPD-042 of Review administrator updated the 800 Students devices of Smith and Jones (scenario case 5). Under Q3 option 1 `lead.diaz` sees both. A Smith-only viewer sees UPD-041 only.
- State 10 follows scenario case 6. Platform Admin removes Device Write from Building Technician while UPD-041 runs, at 72 of 120. Building Technician then counts 5 permissions, and UPD-041 skips its 48 remaining devices (Q2 option 1).
- State 09 is a later moment. Jones Middle then holds a second entry, `/Schools/Jones Annex`, which Google deleted after its devices moved. Its list under the scrim counts 2 OrgUnits for Jones Middle. No other state shows this entry.
- State 12 is a fresh install: Platform Admin counts 1 assignment and Asset Super Admin 0.
- Device serials follow the style of the update device fields review inventory. Asset tags `SM-` and the models are mockup data.

## Fidelity and calibration

Every element is HTML and CSS. No state uses a screenshot or an image. In each state `render.cjs` counts 0 `img`, 0 `canvas`, and 0 elements with a background image.

- The source tree of the build is at `a3038d3`. `origin/main` moved to `3149a32` during the build. The trees `frontend`, `libs`, and `docs/ui` are equal between the two commits.
  The trees `frontend` and `libs` are also equal at `500315c`, the base of the store. Every code citation holds at `500315c`.
- The CSS copies seven files of `a3038d3`: `shell.css`, `devices.css`, `device-filter.css`, `bulk-action-sheet.css`, `jobs.css`, `styles.scss`, and `tokens.css`.
  It also copies the grid geometry of the users mockup.
- `work/material/extract.py` and `work/icons.py` ran on the source tree (Angular Material 22.2.2). Every Material CSS file and the compiled theme equal the files of `custom-attributes-mockup-v2` byte for byte.
- Icons are inline SVG paths of the bundled Material Symbols Outlined font, weight 400. Roboto and Roboto Mono are embedded as base64 `@font-face`.
- The mockup draws the native fieldset and checkboxes of the built OU filter editor (state 07) in CSS. Figma keeps them as layers.

Calibration (`work/cal/`): `cal.cjs` re-creates real screens with the parts of the deliverable and injects every calibration string from the harness. `cal.py` diffs the captures.
The screenshots stay in `users-mockup/ref/` and `custom-attributes-mockup/ref/`, read only. The heat images keep only the measured regions.

| Region | Screenshot | Mean without icons | Mean of the region |
| --- | --- | --- | --- |
| Navigation heading | devices-ready | 0.000 | 0.027 |
| Navigation items | devices-ready | 0.000 | 0.379 |
| Top bar | devices-ready | 0.000 | 0.196 |
| Banner | devices-ready | 0.000 | 0.000 |
| Page title and subtitle | devices-ready | 0.000 | 0.000 |
| Toolbar | devices-ready | 0.067 | 0.092 |
| Action note | devices-ready | 0.000 | 0.000 |
| Grid header | devices-ready | 0.023 | 0.362 |
| Grid rows | devices-ready | 0.086 | 0.165 |
| Grid status bar | devices-ready | 0.000 | 0.000 |
| Wide dialog head | 13-review-proposed | 0.000 | 0.029 |
| Field with resting label | 45-phrase-gate-disabled | 0.000 | 0.000 |
| Field with floated label | 47-phrase-ready | 0.000 | 0.000 |

- Every text and box region stays under 0.2. The residual sits in the icon boxes only. The app draws icons with the font, and the Figma rule draws SVG paths.
- The grid case sets the quartz font stack of the built grid on the grid, as the users mockup did. The deliverable draws the grid in the embedded Roboto.
- No real screenshot shows the Jobs page, the bulk sheet, or a Material checkbox list. Those parts copy the app CSS without a pixel calibration.

Checks:

- `render.cjs` finds no request, no page error, and no console error. It finds no broken word except the banner break of service-account.
  It finds no clipped text, nothing outside an overlay, nothing past 1,440 px, and no scrolling dialog body. Every check fails the run.
- `work/snapshot-check.cjs`: each of the 12 snapshots renders alone and equals its PNG pixel for pixel. Each holds no script and no image and stays under 290 KB.
- `check-strings.py` writes the three string lists below and scans every file of the folder. It finds 0 forbidden-term hits as bytes.
  It finds no identity value other than `example.org` and `C0123456`, except the domain of the owner quote above.
- `work/scan-terms.py` runs the grep command of the brief on every file. `work/clean-png.py` re-encodes a PNG that holds a chance hit, with identical pixels.

## Composition choices (numbered)

1. Settings placement: the three pages follow Platform invitations in the built navigation, as Roles, OrgUnit collections, and Access assignments. The built app draws no Settings group, so the mockup adds none. Each page subtitle reads `Settings`. All three entry labels and the subtitle are drafted.
2. List pages: the grid look of the approved custom attributes list (UI-11, prefer grid views). The primary create button sits at the left of the toolbar, the info icon button at the right.
   Roles lists the built-in roles first, then by name (technical design section 8.2). Collections and assignments sort by name.
3. Role editor: a wide dialog with three area panels side by side (Devices, Google users, Jobs). All 14 permissions show without scrolling.
   A Read that a selected permission includes shows checked and locked with `Included` (pa, Included Read permission). Each including permission names its included Read, and each permission that the code splits names its actions (Q4 option 1).
   User Schema Manage carries a globe icon and `Applies to the whole domain` (default 15). Job Manage includes Job Read (technical design Q9 option 1).
   Delete role stays disabled while an assignment uses the role, and the action bar counts those assignments (B19). Save role enables after a change.
4. Collection editor: a tree with checkboxes inside the dialog, beside a table of the chosen entries, not a picker dialog.
   Reason: a picker opens a dialog over a dialog. The inline tree shows the effect of Include descendants (`Included` on each covered OrgUnit, B12) beside the per-entry option (B9). The tree reuses the built OU tree pattern (TREE-01).
   The tree head shows when Campus Commander last read the hierarchy (technical design section 8.3).
5. Scope of a scoped person: a caption under the page subtitle, `Your access: Smith Elementary`, with the visibility lock icon. Devices and Jobs show it.
   The grid status line reads `455 in your access` instead of `in district` (default 7). Question 1 asked the owner, and M1 A keeps the caption.
6. Built-in roles: plain text with a lock icon and the type `Built-in`, not a link. Their definitions stay fixed (pa, fixed built-in role definitions).
   Platform Admin shows `All` as its permission count.
7. Access assignments: one row per assignment. The two built-in roles show `All assets` with a globe icon (default 13). The Platform Admin row is read-only (technical design Q8 option 1). Other rows offer a delete icon button, because an assignment has no edit (technical design E3).
8. Assignment dialog: the 480 px dialog with three selects. The OrgUnit collection hint names the paths and the device count of the collection. A built-in role hides the collection select (technical design section 9). No state draws it.
9. Missing OrgUnit (state 09): the entry keeps its last known path in a tinted row. The row shows the error icon and the default 10 text. Its Include descendants option is disabled. Its remove button stays.
10. Saved access (state 10): an action-note band above the roles list with a success edge. It names the saved role and its assignment count. It also states the session rule of Q1 and the running job rule of Q2. It is not a transient snackbar (JOB-01).
11. Excluded targets (state 08): the built review table. The device group line reads `Excluded · Outside your access`, as the built exclusions do. The approved value cell reads `Not updated`. The built count line carries the exclusion count.
12. Scoped OU filter (state 07): the built filter editor lists only the in-scope OrgUnits, from the top in-scope OrgUnit down. `All organization units` and `/Schools` do not show.
13. Empty state (state 12): the built-in rows stay in the grid. The empty-state card under it holds Create role, so the toolbar holds none (the empty-state pattern of devices.html and UI-08).

## Questions that the screens expose

Product questions for the owner. The section "Approval and build rulings" above records the answer to each one.

1. Scope indicator (choice 5). The caption under the page subtitle shows the collection of the person. Options: the caption, a fixed chip in the filter row, or the scope in the grid status line only. Recommendation: the caption. (owner)
2. Excluded rows outside the read scope (state 08). The two moved devices left the read scope of `tech.lee`, and the preview still names their serials. Options: show the serials, or show only the count `2 excluded`. Recommendation: show the serials, because the person selected those rows. (owner)
3. Platform Admin on Access assignments (state 05). The page lists `admin@example.org` as a read-only row, so the role counts add up (technical design Q8). Options: keep the row, or list Platform Admin on Platform Users only. Recommendation: keep the row. (owner)
4. Jobs subtitle for a scoped viewer (state 11). The built subtitle `District activity · Updates, commands, imports and exports` stays. The viewer sees the jobs of one collection. Options: keep it, or drop `District activity` for a scoped viewer. Recommendation: drop it. (owner)
5. Permission count of Platform Admin (states 01, 10, 12). The role editor lists 14 asset permissions. Platform Admin also holds the platform permissions. Options: `All`, or a number of every action. Recommendation: `All`. (owner)
6. Identity lines for a scoped person (states 07, 08, 11). The built shell shows the domain and customer ID only with customer or connection read access, so `tech.lee` sees neither. Options: keep, or show the domain to every signed-in person. Recommendation: show the domain. (owner)

Points for the engineering lead (no owner question):

7. The brief lists the permission labels without Device Deprovision. B2 names it, the code holds `devices:deprovision`, and the technical design lists it. The mockup shows it, so Devices holds 8 permissions and the catalog 14.
8. The built Platform access page labels the same actions with other words (`action-labels.ts`: `View devices`, `Update devices`, `Device Deprovision`). The role editor uses the baseline labels. The build aligns `action-labels.ts` with the catalog or retires it with the grant presets.
9. State 09 is a later moment with one added entry. The build needs a fixture with a deleted OrgUnit in `admin-sdk-mock`.
10. The built OU filter adds every ancestor of each unit and the root (`orgUnitOptions`, `frontend/src/app/devices/device-fields.ts:160-186`). Choice 12 needs the scoped unit list without the ancestors outside the scope.
11. The scope caption and `in your access` need `GET /api/access/me` (technical design section 8.1) on Devices, Users, and Jobs.

Per-field limits (for the technical design):

- Role name and collection name: required, unique without regard to letter case (default 11). The baseline sets no maximum length. The technical design answers `name-invalid` for an overlong name but names no number.
- A collection holds at least one OrgUnit (default 11) and at most 500 entries (technical design E4). No state draws the empty-collection error.
- Counts: 200 roles, 500 collections, and 50 assignments for each platform user (technical design E4).
- An assignment joins one platform user, one role, and one collection (B13). The same three again answer `assignment-exists`. No state draws that error.
- A built-in role takes no collection, and an ordinary role needs one (`collection-required`).

Design gaps that the build closes with these choices (no owner question):

- No state draws a new role, a new collection, a name conflict, or an empty collection. The build reuses the editors of states 02 and 04. It takes the field error pattern of the approved custom attributes mockup.
- No state draws the delete confirmation of a role or a collection without assignments.
- No state draws the scoped Users grid. It follows state 07.
- No state draws the OU picker of a move (B7) or the import rejection `Outside your access` (default 9).

Defects inherited from the reference builds and the built app:

- The shared snapshot script requires Playwright from a checkout that no longer exists. The command of the brief stops with `Cannot find module`.
  `work/snapshot-states.cjs` is an unchanged copy with the Playwright path of the source tree. It wrote the snapshots.
- The built Jobs table marks Created as sorted descending but draws an upward arrow (`jobs.html`). The mockup copies it.
- The dialog scrim starts below the top bar (`device-dialog.css`). The top bar stays undimmed in states 02, 04, 06, and 09.
- The review banner breaks service-account at its hyphen. The app does the same.
- The built grid draws its text in the quartz font stack, not in Roboto (users mockup question 3). The mockup draws Roboto.
- The users mockup drew the grid check glyph inline on the 41 px cell line. That line pushes the glyph out of a checked box. This mockup centers it.

States not finished: none. Every core state and every variant state of the brief is in the folder.

## Map of owner rules and baseline defaults

| Rule or default | States | Note |
| --- | --- | --- |
| Owner: access scoped by OrgUnits or a collection | 03, 04, 07, 09 | Collections and the scoped grid. |
| Owner: a role is a collection of permissions | 01, 02, 10, 12 | Roles page and editor. |
| Owner: the assignment of a role and a collection | 05, 06 | Access assignments. |
| Owner: jobs scoped for a viewer of a group | 11 | Tech Lead with Job Read. |
| Owner: "3)now" | every state | This mockup is slice S0. |
| Owner UI rules: help behind an info button, state messages in the flow, example identity, selection key, no spare-width fill | every state | See Owner direction. |
| OU1 (Q1 option 1): sessions continue | 10 | Saved note, second line. |
| OU2 (Q2 option 1): later batches skip | 10 | Saved note, third line. |
| OU3 (Q3 option 1): jobs inside the collection | 11 | UPD-042 shows for North Cluster. |
| OU4 (Q4 option 1): the new labels | 02 | Device Commands, Wipe, Status, Export, Job Read, Job Manage. |
| OU5 (Q5 option 1): Schools unchanged | 01 to 06, 09, 10, 12 | Schools stays in the navigation. |
| OU6 (Q6 option 1), OU7 (Q7 option 1) | none | No screen changes. |
| Default 1: per-resource scope | 07, 08 | |
| Default 2: entry stores the ID, pages show the path | 04, 09 | State 09 shows the last known path. |
| Default 3: hierarchy table | 04, 09 | The tree and its read time. |
| Default 4, 5, 6: stored scope, scope revision, exact path | none | No screen. |
| Default 7: rows outside the read scope hidden | 07, 11 | Counts, OU filter, and jobs. |
| Default 8: preview exclusion | 08 | `Excluded · Outside your access`. |
| Default 9: import rejection | none | Design gap above. |
| Default 10: missing OrgUnit | 09 | |
| Default 11: at least one OrgUnit, unique names | none | Per-field limits above. |
| Default 12: `/` with descendants covers the domain | 04, 09 | The tree root `All organization units`. |
| Default 13: Asset Super Admin needs no collection | 05 | `All assets`. |
| Default 14: non-asset actions for Platform Admin only | 07, 08, 11 | A scoped person sees no settings entry. |
| Default 15: User Schema Manage whole domain | 02 | |
| Default 16: scoped refresh | none | The Refresh menu stays closed. |
| Default 17: job target paths | 11 | |
| Default 18: no other built-in roles | 01, 12 | |
| Default 19: tests on the mock | none | |
| B3 included Read | 02 | |
| B9, B10 Include descendants per entry | 04, 09 | The scenario entries hold it on. A new entry starts off. |
| B12 descendants follow the hierarchy | 04 | `Included` on covered OrgUnits. |
| B17 a save applies at once | 10 | |
| B19 delete blocked while assigned | 02, 04 | Delete disabled. State 09 enables it at 0 assignments. |
| B20 built-in roles | 01, 05, 12 | |

## App-sourced strings

Each string passes `check-strings.py` as a whole literal of `frontend/src/app` or `libs/application-contracts/src` at `a3038d3`. The check skips spec files, test files, and code comments.
A string marked template is the output of an app template with data. A string marked grid package is a literal of LibreGrid 1.3.5 or AG Grid 36.2.0 in the app lockfile.

<!-- app:begin (written by check-strings.py) -->
- `1 h ago` (07, 08) template
- `1 to 100 of 420` (08) grid package
- `1 to 100 of 455` (07) grid package
- `120 devices` (11) template
- `122 devices · 120 field changes · 2 excluded` (08) template
- `2 h ago` (07, 08) template
- `2 jobs · Updated Nov 30, 9:46 AM` (11) template
- `3 h ago` (07, 08) template
- `4 h ago` (07, 08) template
- `4m 12s` (11) template
- `5 h ago` (07) template
- `56 pending` (11) template
- `6 h ago` (07, 08) template
- `64 of 120 complete` (11) template
- `800 devices` (11) template
- `800 of 800 complete` (11) template
- `Add a filter` (08, 11)
- `All organization units` (04, 09)
- `All updates confirmed` (11)
- `Apply` (07)
- `Approved value` (08)
- `Asset tag` (07, 08)
- `Battery` (07, 08)
- `Bulk Actions` (07, 08)
- `Campus Commander` (01, 02, 03, 04, 05, 06, 07, 08, 09, 10, 11, 12)
- `Cancel` (02, 04, 06, 07, 09)
- `Choosing a unit includes the units inside it.` (07)
- `ChromeOS inventory` (07, 08)
- `Clear filters` (07, 08)
- `Columns` (07, 08)
- `Completed` (11)
- `Confirm` (08)
- `Continue to confirmation` (08)
- `Created` (11)
- `Customer settings` (01, 02, 03, 04, 05, 06, 09, 10, 12)
- `Deselect All` (07, 08) grid package
- `Development review. Google sign-in and Workspace data are simulated. Use the sample service-account file. Do not upload real credentials.` (01, 02, 03, 04, 05, 06, 07, 08, 09, 10, 11, 12) composed
- `Device contact` (07, 08)
- `Device Deprovision` (02)
- `Devices` (01, 02, 03, 04, 05, 06, 07, 08, 09, 10, 11, 12)
- `Diagnostics` (01, 02, 03, 04, 05, 06, 09, 10, 12)
- `District activity · Updates, commands, imports and exports` (11)
- `Edit` (08)
- `Edit draft` (08)
- `Elapsed 26m 05s` (11) template
- `Field` (08)
- `Field changes` (08)
- `Filters` (07, 08) grid package
- `Find an organization unit` (07)
- `Frozen preview · Prepared Nov 30, 9:14 AM` (08) template
- `Google connection` (01, 02, 03, 04, 05, 06, 09, 10, 12)
- `Google results are out of date` (01, 02, 03, 04, 05, 06, 09, 10, 12)
- `Inventory observed Nov 30, 8:21 AM` (07, 08) template
- `Job` (11)
- `Jobs` (01, 02, 03, 04, 05, 06, 07, 08, 09, 10, 11, 12)
- `Model` (07, 08)
- `No battery report` (07, 08)
- `No value` (08)
- `Normal` (07, 08)
- `Not updated` (08)
- `Notes` (08)
- `Nov 30, 9:20 AM` (11) template
- `Nov 30, 9:31 AM` (11) template
- `Observed value` (08)
- `of 5` (07, 08) grid package
- `Organization unit` (07, 08)
- `Organization unit · /Schools/Smith/Students` (08) template
- `Organization units` (07)
- `Page` (07, 08) grid package
- `Page Size:` (07, 08) grid package
- `Platform access` (01, 02, 03, 04, 05, 06, 09, 10, 12)
- `Platform invitations` (01, 02, 03, 04, 05, 06, 09, 10, 12)
- `Prepared Nov 30, 9:14 AM · Expires Nov 30, 9:29 AM · Preview PV‑118` (08) template
- `Progress` (11)
- `Reboot` (02)
- `Refresh` (07, 08, 11)
- `Replace now` (07, 08)
- `Replace soon` (07, 08)
- `Requested by` (11)
- `Review` (08)
- `Review 122 device updates` (08) template
- `Rows 1–2 of 2` (11) template
- `Running` (11)
- `Schools` (01, 02, 03, 04, 05, 06, 09, 10, 12)
- `Scope` (11)
- `Select All (420)` (08) grid package
- `Select All (455)` (07) grid package
- `Select one or more devices to update.` (07)
- `Selected on current page: 0` (07) grid package
- `Selected on current page: 100` (08) grid package
- `Serial` (07, 08)
- `Services ready` (01, 02, 03, 04, 05, 06, 09, 10, 12)
- `Show All Selected (0)` (07) grid package
- `Show All Selected (122)` (08) grid package
- `Status` (11)
- `Targets and final values are frozen. New matching devices will not join this job.` (08)
- `Total Selected: 0` (07) grid package
- `Total Selected: 122` (08) grid package
- `Update device annotations` (11)
- `Users` (01, 02, 03, 04, 05, 06, 07, 08, 09, 10, 11, 12)
- `Version development · Build client-review` (01, 02, 03, 04, 05, 06, 07, 08, 09, 10, 11, 12) template
- `You need the devices:read, devices:export, and devices:bulk-actions permissions to create a report. Ask your administrator for access.` (07, 08)
- `You need the devices:read, devices:export, and devices:bulk-actions permissions to export devices. Ask your administrator for access.` (07, 08)
- `Your account` (01, 02, 03, 04, 05, 06, 07, 08, 09, 10, 11, 12)
- `·` (02)
<!-- app:end -->

## Mockup data

Names, emails, paths, serials, asset tags, models, counts, IDs, and times of the scenario.
The tree node `Schools` of states 04 and 09 equals the app literal of the navigation. It counts as app-sourced.

<!-- data:begin (written by check-strings.py) -->
- `/Schools/Jones` (03, 04, 09)
- `/Schools/Jones Annex` (09)
- `/Schools/Jones, /Schools/Jones Annex` (09)
- `/Schools/Smith` (03, 04, 09)
- `/Schools/Smith, /Schools/Jones` (03, 04, 09)
- `/Schools/Smith/Staff` (07)
- `/Schools/Smith/Students` (07, 08)
- `0` (03, 04, 09, 12)
- `02F7KQ1` (07, 08)
- `02R9WD4` (07, 08)
- `03C1NV8` (07, 08)
- `03HT6ZP` (07)
- `03M5LB2` (07, 08)
- `04B2XJ7` (07, 08)
- `04K8DS3` (07, 08)
- `04TQ0RM` (07)
- `05A6GH9` (08)
- `05D3PW6` (08)
- `1` (01, 02, 03, 04, 07, 08, 09, 10, 12)
- `100` (07, 08)
- `14` (01, 02, 10, 12)
- `2` (03, 04, 08, 09)
- `3` (01, 02, 08, 10)
- `5` (10)
- `6` (01, 02)
- `admin@example.org` (05, 06)
- `Ana Diaz` (11)
- `Building Technician` (01, 02, 05, 06, 10)
- `C0123456` (01, 02, 03, 04, 05, 06, 09, 10, 12)
- `Dell Chromebook 11 (3180)` (07, 08)
- `Dell Chromebook 3100` (07, 08)
- `Dell Chromebook 3110` (07, 08)
- `District Office` (04, 09)
- `example.org` (01, 02, 03, 04, 05, 06, 09, 10, 12)
- `it.park@example.org` (05, 06)
- `Jones` (04, 09)
- `Jones Middle` (03, 04, 06, 09)
- `lead.diaz@example.org` (05, 06)
- `Lee Tran` (07, 08, 11)
- `North Cluster` (03, 04, 05, 06, 09)
- `Reimaged Nov 30` (08)
- `Review administrator` (01, 02, 03, 04, 05, 06, 09, 10, 11, 12)
- `SM-0712` (07, 08)
- `SM-0981` (07, 08)
- `SM-0990` (07, 08)
- `SM-0995` (08)
- `SM-1042` (07, 08)
- `SM-1047` (07, 08)
- `SM-1051` (07, 08)
- `SM-1055` (07)
- `SM-1060` (08)
- `Smith` (04, 07, 09)
- `Smith Elementary` (03, 04, 05, 06, 09)
- `Staff` (04, 07, 09)
- `Students` (04, 07, 09)
- `Tech Lead` (01, 02, 05, 06, 10)
- `tech.lee@example.org` (05, 06)
- `tech.ruiz@example.org` (06)
- `UPD-041` (11)
- `UPD-042` (11)
<!-- data:end -->

## Drafted strings

The owner approves each one. A string marked baseline label comes from the baseline vocabulary or the permission labels of B2 and Q4. The app source does not hold it yet.
A string marked new use is an app literal with another meaning here.
Accessible names that no state shows are drafted too, for example `Roles help`, `Remove /Schools/Jones`, and `Include descendants of /Schools/Smith`.

<!-- drafted:begin (written by check-strings.py) -->
- `/Schools/Jones · 380 devices` (06)
- `0 of 2` (02)
- `1 access assignment uses this collection` (04)
- `1 access assignment uses this role` (02)
- `1 of 4` (02)
- `2 OrgUnits` (04, 09)
- `420 matching devices · 455 in your access` (08)
- `455 matching devices · 455 in your access` (07)
- `5 of 8` (02)
- `Access assignments` (01, 02, 03, 04, 05, 06, 09, 10, 12) baseline label
- `All` (01, 02, 10, 12) new use. The app uses it as the label of a results view tab (ALL_ROWS_LABEL). The mockup uses it as the permission count of Platform Admin.
- `All assets` (05, 06) baseline label
- `Applies to the whole domain` (02) baseline label
- `Asset Super Admin` (01, 02, 05, 06, 10, 12) baseline label
- `Building Technician saved · 1 access assignment uses it` (10)
- `Built-in` (01, 02, 10, 12)
- `Collection name` (04, 09)
- `Create access assignment` (05, 06)
- `Create OrgUnit collection` (03, 04, 09)
- `Create role` (01, 02, 10, 12)
- `Custom` (01, 02, 10)
- `Delete collection` (04, 09)
- `Delete role` (02)
- `Device Bulk Actions` (02) baseline label
- `Device Commands` (02) baseline label
- `Device Export` (02) baseline label
- `Device Read` (02) baseline label
- `Device Status` (02) baseline label
- `Device Wipe` (02) baseline label
- `Device Write` (02) baseline label
- `Disable, Re-enable` (02)
- `Edit OrgUnit collection` (04, 09)
- `Edit role` (02)
- `Excluded · Outside your access` (08)
- `Export, Reports` (02)
- `Google OrgUnits` (04, 09)
- `Google users` (02)
- `In this collection` (04, 09)
- `Include descendants` (04, 09) baseline label
- `Included` (02, 04, 09)
- `Includes Device Read` (02)
- `Includes Job Read` (02)
- `Includes User Read` (02)
- `Job Manage` (02) baseline label
- `Job Read` (02) baseline label
- `Job UPD-041 skips its 48 remaining devices.` (10)
- `No access assignment uses this collection` (09)
- `No custom roles yet` (12)
- `Only the built-in roles exist.` (12)
- `OrgUnit` (04, 09)
- `OrgUnit collection` (03, 04, 05, 06, 09) baseline label
- `OrgUnit collections` (01, 02, 03, 04, 05, 06, 09, 10, 12) baseline label
- `OrgUnits` (03, 04, 09)
- `Paths` (03, 04, 09)
- `Permissions` (01, 02, 10, 12)
- `Platform Admin` (01, 02, 05, 06, 10, 12) baseline label
- `Platform user` (05, 06)
- `Read Nov 30, 8:21 AM` (04, 09)
- `Role` (01, 02, 05, 06, 10, 12)
- `Role name` (02)
- `Roles` (01, 02, 03, 04, 05, 06, 09, 10, 12)
- `Save collection` (04, 09)
- `Save role` (02)
- `Settings` (01, 02, 03, 04, 05, 06, 09, 10, 12)
- `Signed-in people keep their session. Their next request uses the new permissions.` (10)
- `This OrgUnit no longer exists in Google` (09) baseline label
- `Type` (01, 02, 10, 12) new use. It is a false literal pass. The app holds it only as the first word of a confirmation label.
- `User Bulk Actions` (02) baseline label
- `User Read` (02) baseline label
- `User Schema Manage` (02) baseline label
- `User Write` (02) baseline label
- `Wipe user data, Powerwash` (02)
- `Your access: North Cluster` (11)
- `Your access: Smith Elementary` (07, 08)
<!-- drafted:end -->
