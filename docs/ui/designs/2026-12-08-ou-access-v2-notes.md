# OrgUnit-scoped access: mockup notes, version 2 (added states)

Status: stored 2026-12-08 with the owner's approval of states 13 to 17. Owner, in the main chat: "Approve A all".

## Approval and build rulings

On 2026-12-08 the owner answered the five questions of the [S1 design](../../research/ou-scoped-access-s1-technical-design.md#8-owner-questions) (section "Owner direction" below).
The main chat then handed off states 13 to 17 and questions 1 and 2 below. The owner answered in the main chat:

> Approve A all

The reply approves states 13 to 17 and chooses option A of both questions.
The [workflow record](../../workflows/ou-scoped-access.md#owner-answers--2026-12-08) quotes each answer with its chosen option.

| Workspace name | Stored file |
| --- | --- |
| `ou-access-mockup.html` | `docs/ui/designs/2026-12-08-ou-access-v2.html` |
| `png/13-collection-refresh.png` to `png/17-scoped-export-omitted.png` | `docs/ui/designs/2026-12-08-ou-access-13-collection-refresh.png` to `-17-scoped-export-omitted.png` |

The version 2 HTML holds states 01 to 17. Its states 01 to 12 render equal to the approved PNGs of [version 1](2026-11-30-ou-access.html).
Version 1 and its [notes](2026-11-30-ou-access-notes.md) stay the source of states 01 to 12. This file pair is the source of states 13 to 17.
The names `brief.md`, `render.cjs`, `check-strings.py`, `snapshots/`, and `work/` name files of the mockup workspace. The repository does not hold them.

| Answer | Ruling | States |
| --- | --- | --- |
| V2-1 A (question 1 below) | The omitted count line shows in the running export dialog, after the export starts. The count comes from the export receipt (choice 26). | 17 |
| V2-2 A (question 2 below) | Fleet Status hides the Refresh Devices and Refresh Users buttons for a person without whole-domain coverage (choice 21). | 16 |
| S1-Q2 A | The Refresh menus of Devices and Users hide the full sync entry for that person. | none |
| S1-Q3 A | The Platform access and Invitations editors list no device or user asset action. Platform Admin keeps its preset. | none |

The owner accepted the stated defaults of the hand-off and the composition that the frames draw:

1. The tooltip of the refresh button covers the right pane header while it shows (choice 16, state 13).
2. The OrgUnit tree stays usable during a refresh (choice 17, state 14).
3. `Write rows` counts the exported devices, not the selection (choice 27, state 17).
4. States 16 and 17 use the current navigation with Fleet Status (choice 25).
5. Building Technician holds Device Export in state 17 (point 3 below). The review seed of card S1-P1 gives the same grant.
6. The four new texts of the section "Drafted strings" stay drafted. The owner approves their wording at the string sign-off at the end of S1.

States 07 and 08 draw `tech.lee` without the export permissions. Card S1-P1 settles how the review walk shows both states with the grant of default 5.
Build note: state 14 draws the moving segment of the progress bar as a still segment (choice 17). The build animates it.

## Mockup

States 01 to 12 stay as the owner approved them on 2026-11-30, and this revision does not change them.
The stored approved copy is `docs/ui/designs/2026-11-30-ou-access.html` with its notes and the PNGs of states 01 to 12.

The mockup is `ou-access-mockup.html`. It holds states 01 to 17, a state switcher, and deep links `#01-roles-list` to `#17-scoped-export-omitted`.
The PNGs in `png/` and the Figma snapshots in `snapshots/` cover states 13 to 17 only.
The snapshot index is `snapshots/ou-access-index.json`.
The switcher marks states 13 to 17 "(proposed)" and state 17 "(later moment)".

## Owner direction

On 2026-12-08 the owner answered the questions S1-Q1 to S1-Q5 of `docs/research/ou-scoped-access-s1-technical-design.md` section 8, verbatim:

> 1) A 2) A 3) Need more info on this 4) A 5) A

He then answered S1-Q3, verbatim:

> A

| Answer | Reading | States |
| --- | --- | --- |
| S1-Q1 A | Fleet Status for a scoped person opens with the in-scope counts and the M1 caption under the title. | 16 |
| S1-Q2 A | The Refresh menu hides the full sync entry for a person without whole-domain coverage. | none, see choice 21 |
| S1-Q3 A | The Platform access and Invitations editors list no asset action. Platform Admin keeps its preset. | none |
| S1-Q4 A | The export confirmation shows the omitted count in one drafted line. | 17 |
| S1-Q5 A | An icon button beside the hierarchy read time in the tree head, with a drafted accessible name. | 13, 14, 15 |

S1-Q2 A and S1-Q3 A need no frame.
For S1-Q2 A, the Devices and Users Refresh menus hide the full sync entry.
This applies to each person whose scope does not cover the domain (default 16).
For S1-Q3 A, the Platform access and Invitations editors offer no asset action.
The Platform Admin preset keeps every action.

The screens keep the standing owner rules of version 1:

- No instruction or helper text above a grid.
- No new UI element beyond what an answer requires.
- A status or overview page shows counts only.
- No section grows past the work area.

The shell keeps the review build header: the banner reads "Development review. ..." as the app shows it.
The build card lists this header as an accepted exception, as for the approved mockups.

## Changes from version 1

| State | Change | Design gap that it closes | Earlier choice that it replaces |
| --- | --- | --- | --- |
| 13 | The refresh icon button beside the read time of the tree head, with its open tooltip. | E10 and S1-Q5: state 04 draws the read time without a control. | None. Choice 4 keeps the tree head. |
| 14 | The refresh in progress: the button disabled and an indeterminate progress bar on the tree head edge. | E10: no state draws a running hierarchy read. | None |
| 15 | The refresh failed: a failure band under the tree head in the error pattern of state 09. | E8 and E10: no state draws a failed hierarchy read. | None |
| 16 | Fleet Status as `tech.lee`, with the M1 caption and the counts of Smith Elementary. | S1-Q1 and S1 section 3.6: no frame draws Fleet Status under scope. | None |
| 17 | The export dialog as `tech.lee`, with the omitted count line after the export answers. | S1-Q4 and E12: no frame draws the omitted count. | None |

States 01 to 12 are unchanged.
The version 2 HTML renders each of them pixel-identical to its approved PNG (`work/regression-compare.py`, `work/regression-check.json`).

## States

Every PNG uses the light theme, viewport 1440 x 900, and deviceScaleFactor 1.
A dialog state is a viewport capture, with the dialog fixed to the viewport. A page taller than the viewport is a full-page capture.

| # | State | Content | Capture | Measured page height |
| --- | --- | --- | --- | --- |
| 13 | `collection-refresh` | Edit OrgUnit collection, North Cluster, as state 04. The refresh button has keyboard focus, and its tooltip shows `Refresh Google OrgUnits`. | viewport, dialog | 900 |
| 14 | `collection-refreshing` | As state 13 during the refresh: the button is disabled, and the progress bar runs on the bottom edge of the tree head. The read time stays `Read Nov 30, 8:21 AM`. | viewport, dialog | 900 |
| 15 | `collection-refresh-failed` | As state 13 after a failed refresh: the failure band under the tree head. The read time stays, and the button is enabled again. | viewport, dialog | 900 |
| 16 | `scoped-fleet-status` | Fleet Status as `tech.lee`: the caption `Your access: Smith Elementary`, two freshness lines, and the seven count sections of the built page. | full page 1440 x 1415 | 1,415 |
| 17 | `scoped-export-omitted` | Devices as `tech.lee` with the export dialog of job EXP-012: Write rows 0 of 120, then the omitted line. | viewport, dialog | 954 |

The built Fleet Status page of a Platform Admin measures 1,395 px in the review screenshot. State 16 measures 1,415 px, because the caption line adds 20 px.
Both tree sections keep the bounded tree box of the built page (5.5 rows).
So no section grows past the work area.
The dialogs of states 13 to 15 keep the 804 px dialog of state 04. The tree pane of state 15 grows by the failure band and ends at y 673, inside the dialog body.

Deep links work on a fresh load and on a hash change. `render.cjs` tests seven pairs, three of them with the new states.
`window.mockup` exposes `STATES` and `show(name)`, as in version 1.

## Scenario and data

- The scenario of version 1 holds: Monday, November 30, 2026, US Eastern. Customer `C0123456`, domain `example.org`.
- `tech.lee@example.org` shows as Lee Tran. His assignment is Building Technician with Smith Elementary: `/Schools/Smith` with descendants, 455 devices.
- States 13 to 15 keep the data of state 04: North Cluster, two entries, and one access assignment.
  The read time stays `Read Nov 30, 8:21 AM`.
- State 16 is Monday 9:25 AM. The last full device sync ran at 8:21 AM.
  State 04 shows that time as the read time, and state 07 shows it as `Inventory observed`.
  The last full user sync ran at 8:12 AM. Both read `1 hour ago` (`fleetAge`, `fleet-status-time.ts`).

State 16 counts (mockup data, each inside the Smith Elementary scope):

| Section | Rows | Total |
| --- | --- | --- |
| Devices status | Active 449, Disabled 6, Deprovisioned 0 | In your access 455 |
| Devices by organization unit | Smith 455: Staff 35, Students 420. Deprovisioned 0 | 455 devices |
| No recent contact | 0 to 7 days 371, 8 to 28 days 52, 29 to 90 days 21, Over 90 days 8, Never 3 | No recent contact 32 |
| Battery | Normal 318, Replace soon 61, Replace now 27, No battery report 45, Unavailable 4 | 455 devices, No data 49 |
| Auto-update expiration | Expired 38, Within 12 months 71, Later 336, No data 10 | 455 devices, No data 10 |
| Users status | Active 451, Suspended 7, Archived 4 | In your access 462. Admins 2, Admins without 2-step verification 1 |
| Users by organization unit | Smith 462: Staff 48, Students 414 | 462 users |

- The device counts per OrgUnit are the approved ones of baseline section 8: 35 in Staff and 420 in Students.
- The scope holds no deprovisioned device. So the tree counts 455 devices, as the built tree counts no deprovisioned device.
- Every breakdown sums to 455 devices or 462 users. The template asserts the sums at load.
- The two Admins rows count Active admins inside the scope, as the built rows count them over the district.

State 17 is a later moment:

- The Platform Admin added Device Export to Building Technician. In the approved scenario no scoped person holds Device Export.
- `tech.lee` keeps the selection of state 08: 122 devices of `/Schools/Smith/Students`, the 100 rows of page 1 and 22 more.
- The preview of state 08 read the move of `02R9WD4` and `03M5LB2` to `/Schools/Jones/Students`. Its fresh read stored the read rows (`api/src/app/devices/device-updates.ts:589`).
- The grid of `tech.lee` keeps both rows and the selection.
  A scoped feed sends no ID outside the scope (S1 section 3.2).
- The export keeps the 120 devices inside the Device Export scope. Its receipt answers `omittedCount` 2 (S1 card plan, S1-B8).
- EXP-012 is a new job ID. It collides with no job of the approved states.
- The page under the scrim repeats the Devices page of state 08 without the permission note box.
  `tech.lee` now holds the export permissions, so the note box shows no line.

## Fidelity and calibration

Every element is HTML and CSS. No state uses a screenshot or an image. In each new state `render.cjs` counts 0 `img`, 0 `canvas`, and 0 elements with a background image.

- The app source is `origin/main` at `40d8853`. The files that these notes cite are unchanged at `e7453e0`.
- The renders keep the Playwright and the fonts of version 1, so states 01 to 12 stay pixel-identical. The Roboto files of both app trees are byte-identical.
- States 13 to 15 add the Material icon button, tooltip, and progress bar CSS (`work/material/`, Angular Material 22.2.2).
- State 16 copies the Fleet Status sections of the Fleet Status v3 mockup build and its Material table CSS (`work/material/table.css`).
- State 17 copies `device-export-import-dialog.css` (the phases, the note, and the quiet state line).
- `work/icons.py` adds the outlines `refresh` and `fact_check`. Every earlier outline stays byte-identical.

Calibration (`work/cal/cal-v2.py`, `work/cal/cal-v2.json`) compares regions that both captures share with real review-build screenshots:

| Region | Screenshot | Mean difference |
| --- | --- | --- |
| Fleet Status page title and subtitle | fsv3q `01-overview` | 0.000 |
| Devices status head and definition | fsv3q `01-overview` | 0.000 |
| Devices by organization unit head and definition | fsv3q `01-overview` | 0.000 |
| Battery row labels | fsv3q `01-overview` | 0.000 |
| Export dialog title row | xq1 `04-export-running` | 0.000 |
| Write rows label and bar | xq1 `04-export-running` | 0.008 |
| Prepare download row | xq1 `04-export-running` | 0.000 |
| Closing line and Close button | xq1 `04-export-running` | 0.049 |

No real screenshot shows a refresh button in a pane head or a pane failure band. Those parts copy the Material CSS and the state 09 pattern without a pixel calibration.

Checks:

- `render.cjs` finds no request, no page error, and no console error.
  It finds no clipped text, nothing outside an overlay, and nothing past 1,440 px.
  It finds no broken word except the banner break of service-account.
- `work/regression-compare.py`: states 01 to 12 equal their approved PNGs pixel for pixel.
- State 13 differs from state 04 in the tree head and the tooltip.
  Outside them, 6 antialiased corner pixels differ by 1 level of 255.
- State 14 differs from state 04 in the tree head.
  Outside it, 138 antialiased edge pixels differ by at most 3 levels of 255.
  The extra compositing layer of the progress bar moves them.
- `work/snapshot-check.cjs`: each of the 5 new snapshots renders alone and equals its PNG pixel for pixel. Each holds no script and no image and stays under 310 KB.
- `check-strings.py` writes the three string lists below and scans every file of the folder.
  It finds 0 forbidden-term hits as bytes, and no identity value other than `example.org` and `C0123456`.

## Composition choices (numbered)

The numbers continue after choice 13 of version 1, so build specs keep citing the earlier numbers.

14. Refresh control (S1-Q5 A): a `mat-icon-button` with the `refresh` icon.
    It follows the read time at the end of the tree head.
    The 40 px button fits the 41 px tree head, so the head keeps its height. The end margin of -8 px puts the glyph edge where the read time ended in state 04.
    Every column and field keeps its approved width.
15. Accessible name and tooltip: `Refresh Google OrgUnits`, drafted. The owner example read "Refresh organizational units".
    The pane head names the list `Google OrgUnits`, and the app source holds no "organizational". One name then holds for one thing.
16. State 13 shows the tooltip open with keyboard focus (the `cdk-keyboard-focused` state layer).
    So the drafted name shows in the frame.
    The default below position covers part of the `OrgUnit` column head of the right pane while the tooltip shows.
17. Refresh in progress (state 14): the button turns disabled.
    An indeterminate `mat-progress-bar` runs on the bottom edge of the tree head.
    The app uses the indeterminate bar for a read without a percentage (`user-attribute-bulk-dialog.html`, the preparing step). The tree stays usable and carries `aria-busy`.
    The read time stays until the read finishes. The mockup draws the moving segment as a still segment, because Figma keeps no animation.
18. Refresh failure (state 15): a band under the tree head.
    It copies the missing OrgUnit line of state 09: the error icon and the 12 px error text.
    It also copies the 6 % error tint of that row.
    The read time stays, the tree keeps the last read, and the button is enabled again for a retry. The band clears on the next successful read.
19. Who sees the refresh control: the manual route checks `platform-users:manage` at platform scope (S1 section 3.10). The collection editor is a Platform Admin page, so no state draws a disabled variant.
20. Scoped Fleet Status (S1-Q1 A): the caption `Your access: Smith Elementary` sits under the subtitle.
    It carries the `visibility_lock` icon, as in states 07 and 11.
21. The Refresh Devices and Refresh Users buttons of Fleet Status start full syncs. Under S1-Q2 A they stay hidden for `tech.lee`, who has no whole-domain coverage.
    The freshness row keeps both `Last full sync` lines and the help button.
22. The total rows of Devices status and Users status read `In your access` instead of the built `In district`.
    The grid status line of state 07 reads `455 in your access` in the same way (default 7).
23. Both tree sections start at the top in-scope OrgUnit (`Smith`), not at `All organization units`.
    The scoped OU filter of state 07 starts there too (choice 12).
    Each count link opens the grid with the same predicates. So each link count equals its grid count (S1 section 3.6).
24. The Admins rows of Users status stay for a scoped person and count only the Active admins inside the scope.
25. Navigation in states 16 and 17: the shell of `origin/main` 40d8853, with Fleet Status after Users (`shell.html`).
    The approved states 07, 08, and 11 predate the Fleet Status page and stay without that entry. The scoped shell still shows no identity lines and no footer health links.
26. Omitted count (S1-Q4 A): one `.note` line under the phases of the monitor step.
    The monitor step confirms the started export.
    The receipt of the export answers `omittedCount` (S1-B8), so the line needs no new read. The file step keeps the same line under the file card. No frame draws the file step.
27. The Write rows detail counts the kept devices (`0 of 120`), not the selection (122). The omitted line explains the difference.

## Questions that the screens expose

Product questions for the owner:

1. Place of the omitted count line (choice 26). (owner)
   - Option A: after the export starts, from the receipt of the export (as drawn).
   - Option B: before the start, in the Format step.
   - Recommendation: A. The Format step needs a count before the job exists, which adds one read of the selection.
   - Answered on 2026-12-08: option A (V2-1).
2. Fleet Status refresh buttons for a scoped person (choice 21). Options: hide both buttons, as S1-Q2 A hides the full sync menu entry (as drawn), or show them disabled. Recommendation: hide them, because each button starts a full sync that the person cannot run. (owner)
   - Answered on 2026-12-08: option A, hide both buttons (V2-2).

Points for the engineering lead (no owner question):

3. The approved scenario gives no scoped person Device Export. State 17 is a later moment in which Building Technician holds it. The review seed of S1 section 3.12 needs that role change, or a second assignment, to show the line. The owner accepted the role change on 2026-12-08.
4. The omitted line reads "outside your access". For a person whose read scope exceeds the export scope (B16), the left-out devices lie inside the read scope. The drafted line covers both cases. The owner approves the wording with the drafted strings.
5. The writing rules forbid the hedge words, so the failure line avoids the app phrase `Campus Commander ... not read`.
   The build keeps the drafted line that the owner approves.
6. The S1 card plan places the refresh button in S1-F2 (S1 section 8, column Waits).
   Fleet Status under scope and the omitted line follow in S1-F3.

Defects inherited from the reference builds and the built app:

- The dialog scrim starts below the top bar (`device-dialog.css`).
  So the top bar stays undimmed in states 13 to 15 and 17. Version 1 records the same.
- The review banner breaks service-account at its hyphen. The app does the same.
- The tooltip of state 13 sits in a fixed pane.
  So a snapshot keeps it at its position in the 1440 x 900 viewport.
- `snapshot-states.cjs` snapshots every state of the HTML. The folder keeps only the snapshots of states 13 to 17. A new snapshot of states 01 to 12 differs in bytes from the approved one.
  The shared style block grows, and its pixels stay identical.

States not finished: none. States 13 to 17 are stored.

## Map of owner answers and design rows

| Answer or row | States | Note |
| --- | --- | --- |
| S1-Q1 A, M1 caption | 16 | Choices 20, 22, 23, 24. |
| S1-Q2 A | 16 | Choice 21. No Refresh menu frame. |
| S1-Q3 A | none | The two grant editors change without a frame. |
| S1-Q4 A, E12, S1-B8 | 17 | Choices 26 and 27. |
| S1-Q5 A, E10 | 13, 14, 15 | Choices 14 to 19. |
| E8: a failed hierarchy read keeps the last hierarchy | 15 | The band says that the last read stays in use. |
| Default 7: rows outside the read scope hidden | 16, 17 | Scoped counts, and the grid keeps rows that left the scope. |
| Default 16: a full sync needs whole-domain coverage | 16 | Choice 21. |
| Owner rule: counts only on a status page | 16 | Seven count sections, no list. |
| Owner rule: no section past the work area | 16 | The tree boxes keep their bound of 5.5 rows. |
| Owner rule: no helper text above grids | 16, 17 | No new note box. |

## App-sourced strings

Each string passes `check-strings.py` as a whole literal of the app source at `40d8853`.
The corpus is `frontend/src/app` and `libs/application-contracts/src`, without spec files, test files, and code comments.
A string marked template is the output of an app template with data. A string marked grid package is a literal of the grid packages in the app lockfile.
The lists cover states 13 to 17. Version 1 lists the strings of states 01 to 12.

<!-- app:begin (written by check-strings.py) -->
- `0 of 120` (17) template
- `0 to 7 days` (16)
- `1 h ago` (17) template
- `1 to 100 of 420` (17) grid package
- `2 h ago` (17) template
- `29 to 90 days` (16)
- `3 h ago` (17) template
- `32 devices` (16) template
- `4 h ago` (17) template
- `455 devices` (16) template
- `462 users` (16) template
- `6 h ago` (17) template
- `8 to 28 days` (16)
- `Active` (16)
- `Add a filter` (17)
- `Admins` (16)
- `Admins without 2-step verification` (16)
- `All organization units` (13, 14, 15)
- `Archived` (16)
- `Asset tag` (17)
- `Auto-update expiration` (16)
- `Battery` (16, 17)
- `Bulk Actions` (17)
- `Campus Commander` (13, 14, 15, 16, 17)
- `Cancel` (13, 14, 15)
- `ChromeOS inventory` (17)
- `Clear filters` (17)
- `Close` (17)
- `Closing this dialog keeps the export running.` (17)
- `Columns` (17)
- `Customer settings` (13, 14, 15)
- `Date when Chrome updates stop for each device.` (16)
- `Deprovisioned` (16)
- `Deselect All` (17) grid package
- `Development review. Google sign-in and Workspace data are simulated. Use the sample service-account file. Do not upload real credentials.` (13, 14, 15, 16, 17) composed
- `Device contact` (16, 17)
- `Devices` (13, 14, 15, 16, 17)
- `Devices by organization unit` (16)
- `Devices in each unit and the units inside it.` (16)
- `Devices status` (16)
- `Diagnostics` (13, 14, 15)
- `Disabled` (16)
- `Expired` (16)
- `Export devices` (17)
- `Filters` (17) grid package
- `Fleet Status` (16, 17)
- `Google battery health class of each device.` (16)
- `Google connection` (13, 14, 15)
- `Google results are out of date` (13, 14, 15)
- `Google status of each device.` (16)
- `Google status of each user.` (16)
- `Inventory counts` (16)
- `Inventory observed Nov 30, 8:21 AM` (17) template
- `Job EXP-012 · Running` (17) template
- `Jobs` (13, 14, 15, 16, 17)
- `Last full sync 1 hour ago` (16) template
- `Later` (16)
- `Model` (17)
- `Never` (16)
- `No battery report` (16, 17)
- `No data` (16)
- `No data 0` (16) template
- `No data 10` (16) template
- `No data 49` (16) template
- `No policy sync with Google for 28 days.` (16)
- `No recent contact` (16)
- `Normal` (16, 17)
- `Observed 1 hour ago` (16) template
- `of 5` (17) grid package
- `Organization unit` (16, 17)
- `Organization unit · /Schools/Smith/Students` (17) template
- `Over 90 days` (16)
- `Page` (17) grid package
- `Page Size:` (17) grid package
- `Platform access` (13, 14, 15)
- `Platform invitations` (13, 14, 15)
- `Prepare download` (17)
- `Refresh` (17)
- `Replace now` (16, 17)
- `Replace soon` (16, 17)
- `Schools` (13, 14, 15)
- `Select All (420)` (17) grid package
- `Selected on current page: 100` (17) grid package
- `Serial` (17)
- `Services ready` (13, 14, 15)
- `Show All Selected (122)` (17) grid package
- `Status` (16)
- `Suspended` (16)
- `Total Selected: 122` (17) grid package
- `Unavailable` (16)
- `Users` (13, 14, 15, 16, 17)
- `Users by organization unit` (16)
- `Users in each unit and the units inside it.` (16)
- `Users status` (16)
- `Version development · Build client-review` (13, 14, 15, 16, 17) template
- `Within 12 months` (16)
- `Write rows` (17)
- `Your account` (13, 14, 15, 16, 17)
- `·` (16)
<!-- app:end -->

## Mockup data

Names, emails, paths, serials, asset tags, models, counts, IDs, and times of the scenario.

<!-- data:begin (written by check-strings.py) -->
- `/Schools/Jones` (13, 14, 15)
- `/Schools/Smith` (13, 14, 15)
- `/Schools/Smith, /Schools/Jones` (13, 14, 15)
- `/Schools/Smith/Students` (17)
- `0` (13, 14, 15, 16)
- `02F7KQ1` (17)
- `02R9WD4` (17)
- `03C1NV8` (17)
- `03M5LB2` (17)
- `04B2XJ7` (17)
- `04K8DS3` (17)
- `05A6GH9` (17)
- `05D3PW6` (17)
- `1` (13, 14, 15, 16, 17)
- `10` (16)
- `100` (17)
- `2` (13, 14, 15, 16, 17)
- `21` (16)
- `27` (16)
- `3` (16)
- `318` (16)
- `32` (16)
- `336` (16)
- `35` (16)
- `371` (16)
- `38` (16)
- `4` (16)
- `414` (16)
- `420` (16)
- `449` (16)
- `45` (16)
- `451` (16)
- `455` (16)
- `462` (16)
- `48` (16)
- `52` (16)
- `6` (16)
- `61` (16)
- `7` (16)
- `71` (16)
- `8` (16)
- `C0123456` (13, 14, 15)
- `Dell Chromebook 11 (3180)` (17)
- `Dell Chromebook 3100` (17)
- `Dell Chromebook 3110` (17)
- `District Office` (13, 14, 15)
- `example.org` (13, 14, 15)
- `Jones` (13, 14, 15)
- `Jones Middle` (13, 14, 15)
- `Lee Tran` (16, 17)
- `North Cluster` (13, 14, 15)
- `Review administrator` (13, 14, 15)
- `SM-0712` (17)
- `SM-0981` (17)
- `SM-0990` (17)
- `SM-0995` (17)
- `SM-1042` (17)
- `SM-1047` (17)
- `SM-1051` (17)
- `SM-1060` (17)
- `Smith` (13, 14, 15, 16)
- `Smith Elementary` (13, 14, 15)
- `Staff` (13, 14, 15, 16)
- `Students` (13, 14, 15, 16)
<!-- data:end -->

## Drafted strings

The owner approves each one. A string marked approved in version 1 shipped with the approval of 2026-11-30. A string marked new in version 2 waits for his approval.
Drafted strings new in version 2:

- `Refresh Google OrgUnits`: the accessible name and the tooltip of the refresh button (states 13 to 15).
- `Reading the OrgUnits from Google failed. The last read stays in use.` (state 15).
- `In your access`: the total rows of Devices status and Users status (state 16).
- `2 selected devices are outside your access and are left out of the export.` (state 17). The build forms it from the count, with `1 selected device is ... is left out` for one device.

Accessible names that no state shows are drafted too.
The progress bar of state 14 reads `Reading OrgUnits from Google`.
The total count links of state 16 read `455 devices in your access` and `462 users in your access`.

<!-- drafted:begin (written by check-strings.py) -->
- `1 access assignment uses this collection` (13, 14, 15) approved in version 1
- `2 OrgUnits` (13, 14, 15) approved in version 1
- `2 selected devices are outside your access and are left out of the export.` (17) new in version 2
- `420 matching devices · 455 in your access` (17) approved in version 1
- `Access assignments` (13, 14, 15) approved in version 1, baseline label
- `Collection name` (13, 14, 15) approved in version 1
- `Create OrgUnit collection` (13, 14, 15) approved in version 1
- `Delete collection` (13, 14, 15) approved in version 1
- `Edit OrgUnit collection` (13, 14, 15) approved in version 1
- `Google OrgUnits` (13, 14, 15) approved in version 1
- `In this collection` (13, 14, 15) approved in version 1
- `In your access` (16) new in version 2
- `Include descendants` (13, 14, 15) approved in version 1, baseline label
- `Included` (13, 14, 15) approved in version 1
- `OrgUnit` (13, 14, 15) approved in version 1
- `OrgUnit collection` (13, 14, 15) approved in version 1, baseline label
- `OrgUnit collections` (13, 14, 15) approved in version 1, baseline label
- `OrgUnits` (13, 14, 15) approved in version 1
- `Paths` (13, 14, 15) approved in version 1
- `Read Nov 30, 8:21 AM` (13, 14, 15) approved in version 1
- `Reading the OrgUnits from Google failed. The last read stays in use.` (15) new in version 2
- `Refresh Google OrgUnits` (13) new in version 2
- `Roles` (13, 14, 15) approved in version 1
- `Save collection` (13, 14, 15) approved in version 1
- `Settings` (13, 14, 15) approved in version 1
- `Your access: Smith Elementary` (16, 17) approved in version 1
<!-- drafted:end -->
