# Fleet Status: mockup notes

Status: stored 2026-11-30 with the approval of the owner. Owner, in the main chat: "I like the fleet status screens."

## Approval and build rulings

On 2026-11-30 the eng-lead handed off the technical design, the 9 screens, and questions FS9 to FS11. The owner answered in the main chat:

<!-- prettier-ignore -->
> I like the fleet status screens. I do not like the instructions added above the grids on the device and users pages. That is unnessicary.

The reply approves the 9 states.
The instructions that the owner names are the selection notes in the grey note box above the grid. That box is built app behavior on Devices and Users today (`frontend/src/app/devices/devices.html:254-255`, `frontend/src/app/users/users.html:252-255`).
The main chat explained this and asked N1, N2, FS9, FS10, and FS11. The owner answered in the main chat:

<!-- prettier-ignore -->
> N1) A
> N2) A
> FS9) A
> fs10) B
> fs11) A

The [workflow record](../../workflows/fleet-status.md) quotes both replies beside the earlier answers. Section 14.2 of the [technical design](../../research/fleet-status-technical-design.md#142-new-questions-answered-2026-11-30) holds the option texts.

| Workspace name | Stored file |
| --- | --- |
| `fleet-status-mockup.html` | `docs/ui/designs/2026-11-30-fleet-status.html` |
| `png/01-overview.png` to `png/09-devices-only.png` | `docs/ui/designs/2026-11-30-fleet-status-01-overview.png` to `-09-devices-only.png` |

| Answer | Ruling | Frames |
| --- | --- | --- |
| N1 A | The app drops the selection notes on Devices and Users: `Select one or more devices to update.`, `Select one or more devices to export.`, `Select one or more devices to create a report.`, and `Select one or more users to set attributes.` The note box stays for error lines and the import status. It is absent when no such line exists. | 03, 04, 05 |
| N2 A | With nothing selected, the Bulk Actions items stay disabled. They show no extra text and no tooltip. | 03, 04, 05 |
| FS9 A (question 2 below) | Fleet Status sits after Users and before Jobs in the main navigation, as drawn. | every state |
| FS10 B (question 4 below) | Devices that never synced count inside No recent contact. The headline stays 364, as drawn. Its drill-through uses a new date operator, "before or empty". | 01, 02, 06, 08, 09 |
| FS11 A (question 3 below) | After a failed telemetry read, every device shows Unavailable, as the app does today. | 08 |

N1 and N2 change the built Devices and Users pages. A separate frontend card carries them, outside the Fleet Status slices.

FS10 B is a change from the recommendation of the hand-off. The hand-off recommended option A: Never outside the headline, a headline of 337, and revised frames.
The owner chose B. B keeps the composition of question 4 below, so the frames stay as drawn and the headline stays 364.

Build deviation from frame 06: beside `Failed`, the frame draws the time of the failed run.
That text is `Last full sync 26 hours ago`.
The build shows the time of the last successful full sync beside `Failed`. Point 5 below raised the question.

The owner accepted six stated defaults without objection:

1. A device drill-through adds the chip `Status · Active, Disabled` (question 1 below, frame 03).
2. Device counts cover Active and Disabled devices. Deprovisioned and other statuses show on their own lines (frames 01, 02, 06, 08, and 09).
3. The contact bands count whole local days (frames 01, 02, 06, 08, and 09).
4. After a failed sync, the header shows the time of the last successful sync and `Failed`. This is the frame 06 deviation above.
5. Ages under two days read in hours, for example `26 hours ago` (point 7 below, frame 06).
6. A device without an expiration date shows an empty cell (point 10 below, frame 05).

Frames 03, 04, and 05 were revised on 2026-11-30 to remove the selection notes (N1 A). The grey box is absent in the three frames, and the grid moves up by the height of the box.
The other six frames are byte-equal to the frames of the hand-off.

The build of Fleet Status starts with slice FS1 of the technical design. On 2026-11-30 the owner started the build ("A", FB1).
The build harness (`build.py`, `render.cjs`, `check-strings.py`, the calibration, and the snapshots) stays outside the repository.

## Mockup

The mockup holds 9 states with a state switcher and deep links `#01-overview` to `#09-devices-only`.
Each stored PNG shows one state. The workspace also holds the Figma snapshots of the states.

The [planning baseline](../../research/fleet-status-planning-baseline.md) is the governing record.
The [technical design](../../research/fleet-status-technical-design.md) owns data and contracts.
It did not exist during the build. The mockup therefore follows the baseline and lists each assumed contract point under Questions.

## Owner direction

The planning brief asked: `Fleet Status (the main assess-status screen): start its record and mockup next? yes / no`.
The owner answered, verbatim:

> 4. yes

The owner states the product goal in the planning brief as follows (baseline section 1.1, verbatim):

> compared to the Google Admin Console, vastly increase the admin's ability to make quick spot and bulk actions on Google assets (ChromeOS devices, users, OUs, groups) and to quickly assess the status of those assets.

The owner answered the baseline questions on 2026-11-30. First reply, verbatim:

> "OU all A, FS 1B 4A, SS all A"

Second reply after the re-ask, verbatim:

> "approve, all A for everything"

So the answers are FS1 B, FS2 A, FS3 A, FS4 A, FS5 A, FS6 A, FS7 A, FS8 A.
No Figma frame exists for Fleet Status (baseline section 2). The owner labels and the baseline vocabulary set every label.

The screens apply the standing UI rules of the owner:

- No line in the flow explains a control. The page and each section hold an info icon button that leads to the help docs.
- The flow shows state messages only. They are counts, No data counts, observation ages, the failed sync, the stale banner, and the telemetry failure.
- Each section shows one short definition line. It names what the section counts. It is a state label, not an instruction.
- The shell shows `example.org`, `example.org`, and `C0123456` to a Platform Admin. The person of state 09 sees no identity lines, as the built shell draws it.
- Each count link sends a filter to the grid. No link carries a list of entity IDs (default 7).
- No state fills spare width with a file preview or sample rows.

The shell keeps the review build header: the banner reads `Development review. ...` as the app shows it.
The footer shows the version line. For a Platform Admin it also shows `Services ready` and `Google results are out of date`.
The build card lists this header as an accepted exception, as for the approved mockups.

## States

Every PNG uses the light theme, viewport 1440 x 900, and deviceScaleFactor 1.
A page taller than the viewport is a full-page capture. No state draws a dialog or a menu that is fixed to the viewport.
The filter editor of state 05 sits on the filter row. It scrolls with the page, as the built editor does. So state 05 is a full-page capture too.

| # | State | Content | Capture |
| --- | --- | --- | --- |
| 01 | `overview` | Fleet Status as the Platform Admin: the freshness header, then the six sections with counts, No data counts, ages, definitions, and help buttons. Deprovisioned 37 shows as its own row. | full page 1440 x 1056 |
| 02 | `ou-tree-expanded` | The same page with `/Students` open in Devices by organization unit: High School 1,904 and Middle School 1,511 under Students 3,415. | full page 1440 x 1092 |
| 03 | `drill-battery` | Devices after a click on Replace now 205: the chips `Status · Active, Disabled` and `Battery · Replace now`, 205 matching devices. | full page 1440 x 934 |
| 04 | `drill-suspended` | Users after a click on Suspended 112: the chip `Status · Suspended`, 112 matching users. | full page 1440 x 995 |
| 05 | `aue-column-filter` | Devices with the optional Auto-update expiration column shown and its date filter editor open: Before, 11/30/2026. | full page 1440 x 934 |
| 06 | `stale-failed` | The device full sync failed 26 hours ago with the quota reason. The header reads `Last full sync 26 hours ago` and `Failed`. The device counts stay, with Stale in each device section. | full page 1440 x 1172 |
| 07 | `first-run` | A fresh install before the first full sync: the empty-state card with Refresh Devices and Refresh Users. | viewport |
| 08 | `telemetry-unavailable` | The battery section after a failed telemetry read: Unavailable 4,812 and the state message `Battery data is unavailable`. | full page 1440 x 1120 |
| 09 | `devices-only` | Sam Ruiz with Device Read and without User Read: the two user sections, the Users line, and Refresh Users are absent. | full page 1440 x 1056 |

Deep links work on a fresh load and on a hash change. `render.cjs` tests four pairs.
`render.cjs` also clicks four links:

- Replace now 205 opens state 03.
- Suspended 112 opens state 04.
- The Students toggle opens state 02.
- Its toggle in state 02 returns to state 01.

The state switcher sits in a shadow root. No PNG and no snapshot holds it. Its buttons of states 06 to 09 add `(variant)`, `(fresh install)`, or `(other person)`.
`window.mockup` exposes `STATES` and `show(name)`, and also `render` and the parts that `work/cal/cal.cjs` uses.

## Scenario and data

- Monday, November 30, 2026, 9:15 AM US Eastern. Customer `C0123456`, domain `example.org` (baseline section 8).
- The signed-in Platform Admin is `admin@example.org`, shown as Review administrator. State 09 shows `tech.ruiz@example.org` as Sam Ruiz.
- Devices: 4,812 active or disabled and 37 deprovisioned. The grid counts both, so it shows `4,849 in district`.
- Last full sync for devices: Nov 30, 7:12 AM (2 hours ago). For users: Nov 30, 6:08 AM (3 hours ago). The exact time shows on hover.
- Device OU tree: `/Carts/Library` 775, `/Staff` 622, `/Students/High School` 1,904, `/Students/Middle School` 1,511. The top rows Carts 775, Staff 622, and Students 3,415 sum to 4,812.
- No recent contact, first two bands: 0 to 7 days 3,960 and 8 to 28 days 488. Older bands: 29 to 90 days 241, Over 90 days 96, and Never 27. The bands sum to 4,812. No recent contact counts 241 + 96 + 27 = 364.
- Battery: Normal 3,702, Replace soon 418, Replace now 205, No battery report 451, Unavailable 36. The classes sum to 4,812. No data counts 451 + 36 = 487.
- Auto-update expiration: Expired 312, Within 12 months 640, Later 3,801, No data 59. The bands sum to 4,812.
- Users: 6,240. `/Staff` 850, `/Students/High School` 2,980, `/Students/Middle School` 2,410. Suspended: 13, 61, and 38, so 112.
- State 03 adds the Status chip, so the grid count equals the section count of 205 (defaults 3 and 6).
- State 05 shows the whole inventory, 4,849 devices. The editor holds Before and 11/30/2026, the filter of the Expired band. Apply is enabled.
- State 06: the device full sync ran on Nov 29, 7:12 AM, 26 hours ago. It stopped with the quota failure. The counts of that run stay. The user sync stays at 3 hours ago.
- State 08: the telemetry read of the last device full sync failed. The built query then reads every battery as Unavailable, so Unavailable counts 4,812 and every other class 0. `device-query.ts` says: "A failed telemetry read in the published sync makes every battery unavailable."
- State 09: Sam Ruiz holds a custom role with Device Read on a collection that covers `/` with descendants. That is default 12 of the OU-scoped access baseline. So the counts equal state 01.
- Serials follow the 7-character style of the update device fields review inventory. Asset tags `CB` and the models are mockup data. The user names are mockup data.
- `render.cjs` holds the data of each state in `EXPECT` and `ABSENT`. It checks in the page that each band table sums to its section count. A mismatch fails the run.

## Fidelity and calibration

Every element is HTML and CSS. No state uses a screenshot or an image. In each state `render.cjs` counts 0 `img`, 0 `canvas`, and 0 elements with a background image.

- The worktree `mockup-src-main` is at HEAD `a3038d3`, the baseline commit. `origin/main` moved to `500315c` before the build. The trees `frontend` and `libs` are equal between the two commits. `docs/ui` differs only by the added job settings design.
- `check-strings.py` reads the corpus of `a3038d3` with `git archive` in memory. No source snapshot sits in this folder.
- The CSS copies six app files of `a3038d3`: `shell.css`, `devices.css`, `device-filter.css`, `users.css`, `styles.scss`, and `tokens.css`. It also copies the grid geometry of the users and OrgUnit-scoped access mockups.
- `work/material/extract.py` and `work/icons.py` ran on `mockup-src-main` (Angular Material 22.2.2). The extraction adds `table.css` from `table.mjs` for the section tables.
- The section tables use the Material table CSS with proposed token values. The rows are 36 px, the header 40 px, and the row text 14 px with normal tracking. The secondary header is 12 px, and the layout border is the row outline. The app ships no Material table yet. On the 14 px root the default table text is 12.25 px with body tracking.
- Icons are inline SVG paths of the bundled Material Symbols Outlined font, weight 400. Roboto and Roboto Mono are embedded as base64 `@font-face`.
- The mockup draws the native select and date input of the built date editor (state 05) in CSS. Figma therefore keeps them as layers.

Calibration (`work/cal/`): `cal.cjs` re-creates the real Devices screen `users-mockup/ref/devices-ready.png`. It uses the shell, page header, toolbar, action note, and grid parts of the harness.
It injects every calibration string from the harness. `cal.py` diffs the capture.

The calibration keeps the action note, because the built screen still shows it.
The screenshot stays in `users-mockup/ref/`, read only. The heat image keeps only the measured regions.

| Region | Mean without icons | Mean of the region |
| --- | --- | --- |
| Navigation heading | 0.000 | 0.027 |
| Navigation items | 0.000 | 0.379 |
| Top bar | 0.000 | 0.196 |
| Banner | 0.000 | 0.000 |
| Page title and subtitle | 0.000 | 0.000 |
| Toolbar | 0.067 | 0.092 |
| Action note | 0.000 | 0.000 |
| Grid header | 0.023 | 0.362 |
| Grid rows | 0.086 | 0.165 |
| Grid status bar | 0.000 | 0.000 |

- Every text and box region stays under 0.2. The residual sits in the icon boxes only. The app draws icons with the font, and the Figma rule draws SVG paths.
- The first run measured 3.095 in the status bar. The mockup printed `Select All (7,000)`, and the built grid prints `Select All (7000)`. The fix took the region to 0.000.
- No real screenshot shows Fleet Status, the Users grid with a chip, or the date editor. Those parts copy the app CSS without a pixel calibration.

Checks:

- `render.cjs` finds none of these faults, and each fault fails the run:
  - a request, a page error, or a console error
  - a broken word other than the banner break of service-account
  - clipped text, or an element past 1,440 px
  - a table wider than its section
  - a missing expected string, or a string that the state must not show
- `work/snapshot-check.cjs`: each of the 9 snapshots renders alone and equals its PNG pixel for pixel. Each holds no script and no image and stays under 230 KB.
- `check-strings.py` writes the three string lists below and scans every file of the folder. At the build it found 0 forbidden-term hits as bytes. It found no identity value other than `example.org` and `C0123456`.
- `work/scan-terms.py` runs the grep command of the brief on every file. `work/clean-png.py` re-encodes a PNG that holds a chance hit, with identical pixels.

## Composition choices (numbered)

1. Navigation entry: `Fleet Status` with the `fact_check` icon, after Users and before Jobs. Devices and Users keep the first places of the owner entity order (B11). Sign-in still lands on Account (FS1 B). The label, the icon, and the position are drafted. Question 2 offers the first place.
2. Page layout: one page, six sections in a three-column grid in the topic order of the brief. Row 1 holds Devices by organization unit, No recent contact, and Battery. Row 2 holds Auto-update expiration, Users by organization unit, and Suspended users. No tab and no section uses the word Reports (FS2 A). The page subtitle reads `Inventory counts`.
3. Freshness header: the filter/action row of the entity pages, under the page title. The left side holds one line per entity, with the exact time on hover. The lines are `Devices Last full sync 2 hours ago` and `Users Last full sync 3 hours ago`. The right side holds Refresh Devices and Refresh Users as outlined buttons, then the Fleet Status help button (default 13).
4. Count tables: one Material table per section with a label column and a right-aligned count column (default 14, no chart). Each count is a link that opens the grid with the matching chips (default 6). A zero count is plain secondary text, not a link.
5. Section anatomy: the title and the help icon button, one definition line, and a meta line (defaults 4 and 5). An example meta line is `4,812 devices · No data 0 · Observed 2 hours ago`. No data counts the rows with a null source field. For Battery these are No battery report and Unavailable. For Auto-update expiration it is the No data band.
6. Stale and failed (state 06): the Devices line adds `Failed` in the error color. The built stale banner of `devices.html` sits under the header with the built quota text. Each device section keeps its counts and links, adds a warning edge, and shows `Stale` in its head. The user sections stay unchanged.
7. OU trees: a tree in the table, rooted at `All organization units`, with one level open. The unit name is the label, as in the built OU editor. Each row counts its OU and its descendants (default 8). Deprovisioned shows as a secondary row under the tree (default 3).
8. No recent contact (FS4 A): five bands. The three bands past 28 days carry a warning edge. A total row `No recent contact 364` gives one count to drill through. Never counts inside the 364 and not as No data (question 4).
9. Drill-through: a device drill-through adds the chip `Status · Active, Disabled` (defaults 3 and 6, question 1). The grid then leaves the deprovisioned devices out, and its count equals the section count. The chips use the built chip grammar of `chipLabel`, `Battery · Replace now` (question 6). The baseline text was `Battery is Replace now`. The grid keeps every chip editable (default 7).
10. Auto-update expiration column (FS5 A): optional, after Model, because Google sets the date per model. It is 230 px wide, so that its header shows whole. The cell shows a date without a time, `Jun 30, 2026` (default 15). A device without the date shows an empty cell, as the grid shows other null values (question 10). The filter uses the built date editor with Before and On or after.
11. Telemetry failure (state 08): the section keeps its table with Unavailable 4,812 and the other classes at 0. It shows the built state message `Battery data is unavailable` with the built telemetry text. The message sits inside the section, not in a page banner (question 3).
12. Devices only (state 09): the user sections, the Users line, and Refresh Users are absent (default 9). The grid keeps three columns, so Auto-update expiration sits alone on row 2. The shell follows the built visibility rules: no identity lines and no footer health links. The navigation holds Devices, Fleet Status, Jobs, and Your account.
13. First run (state 07): the first-run card pattern of `devices.html` with the title `No inventory yet` and one state line. Refresh Devices is the primary button, and Refresh Users is an outlined button. The help button sits in the card head. No freshness header and no section shows before the first full sync.
14. Relative age: hours up to 48 hours, `2 hours ago` and `26 hours ago`, as the brief writes them. The built `relativeTime` writes `2 h ago` and turns 26 hours into `1 d ago` (question 7).

## Questions that the screens expose

Product questions for the owner (the owner answered questions 1 to 4 on 2026-11-30, see Approval and build rulings):

1. Status chip on a device drill-through (choice 9). The device sections leave Deprovisioned out (default 3), and the grid counts every device. Option 1: add the chip `Status · Active, Disabled`, so the grid shows 205. Option 2: open with the topic chip only, and accept a grid count with the deprovisioned devices. Recommendation: add the chip. (owner)
2. Navigation position (choice 1). Options: after Users, or the first item above Devices. Recommendation: after Users, because the owner kept sign-in on Account and the entity order is binding (B11). (owner)
3. Battery after a failed telemetry read (state 08). The built grid reads every battery as Unavailable. Options: show Unavailable 4,812 as the grid does, or keep the last known classes and mark them stale. Recommendation: Unavailable, so the drill-through count equals the grid count and no missing sample shows as healthy (B6). (owner)
4. Never in No recent contact (choice 8). A device that never synced its policy has no `lastSync`. Options: count Never inside No recent contact and outside No data, or count Never as No data only. Recommendation: inside, because Google counts devices that have not synced in the past 28 days. (owner)

Points for the engineering lead (no owner question):

5. Last full sync in a failed state (state 06). The brief places the failure 26 hours ago and the header text `Last full sync 26 hours ago`. The mockup reads Last full sync as the time of the last full sync run, with Failed beside it. Baseline section 5 maps the label to `observed_at`, and section 6.1 calls that the last successful enumeration. The technical design picks one time. If the last success is older than the failed run, the header shows that time.
6. Chip grammar. Baseline section 8 and the brief write `Battery is Replace now`. The built `chipLabel` writes `Battery · Replace now`, and the drill-through lands in the built grid. Baseline section 8 needs the built text.
7. Relative time. `relativeTime` of `device-fields.ts` writes `26 h` as `1 d ago`. Fleet Status needs an hours format for ages up to 48 hours, or the technical design picks another format.
8. Archived users. Suspended uses the built status precedence, Archived over Suspended, so the 112 leave archived users out. The technical design confirms the rule.
9. Auto-update expiration chip. The built `chipLabel` has a date branch for `lastContact` only. The build adds the new field, for example `Auto-update expiration before: Nov 30, 2026`. No state shows the chip.
10. Auto-update expiration without a date. The mockup shows an empty cell. Option: show `No data` in the cell. The technical design picks one.
11. The technical design did not exist during the build. The mockup assumes one page read of counts from Postgres and a filter in the grid URL for each count. It also assumes the Status chip for device drill-throughs and the battery rule of `device-query.ts`. Re-check each point against the design.
12. Refresh Devices for a Device Read person (state 09). The built Refresh menu shows Refresh Devices to every device reader. The technical design confirms the permission of the full sync buttons.
13. The brief names "the empty state of docs/ui/patterns.md". `patterns.md` holds no empty-state pattern. The mockup follows UI-08 of `rules.md` and the first-run card of `devices.html`.

Defects inherited from the reference builds and the built app:

- The open filter editor covers Clear filters in state 05. The built editor host collapses to 0 px. The editor starts 4 px under the middle of the filter row (`device-filter.css`). The mockup copies it.
- LibreGrid prints Select All without a thousands separator (`Select All (4849)`) beside `1 to 100 of 4,849`. The mockup copies it.
- The built grid draws its text in the quartz font stack, not in Roboto (users mockup question 3). The mockup draws Roboto.
- The review banner breaks service-account at its hyphen. The app does the same.
- The `render.cjs` of the OrgUnit-scoped access build loads the font faces once. Chromium drops an unused face after a capture, so the font check failed on four states here. This `render.cjs` loads every face before each state check.
- The `scan-terms.py` of the OrgUnit-scoped access build allows the quote domain of that build. This copy allows `example.org` and `C0123456` only.

States not finished: none. Every core state and every variant state of the brief is in the folder.

## Map of owner answers and baseline defaults

| Answer or default | States | Note |
| --- | --- | --- |
| Owner: "4. yes" | every state | This mockup is the authorized mockup. |
| Owner UI rules: help behind an info button, state messages in the flow, example identity, filters not IDs, no spare-width fill | every state | See Owner direction. |
| FS1 B: main navigation item, sign-in lands on Account | every state | Choice 1. No screen shows sign-in. |
| FS2 A: one page, one section per topic, no Reports | 01, 02, 06, 08, 09 | Choice 2. |
| FS3 A: cached counts with their age, no Google read on open | 01, 02, 06, 08, 09 | The header and each meta line show the age. |
| FS4 A: Google 28-day rule in bands | 01, 02, 06, 08, 09 | Choice 8. |
| FS5 A: expiration bands, optional column, date filter | 01, 05 | Choice 10. |
| FS6 A: suspended users by OU, no membership section | 01, 04 | No state draws group memberships. |
| FS7 A: battery section with current classes | 01, 03, 08 | Choice 11. |
| FS8 A: no history, no trend | every state | No state draws a trend or a date range. |
| Default 1: Postgres cache only | 01, 06 | No refresh starts on open. |
| Default 2: removed rows left out | none | No screen. |
| Default 3: Deprovisioned on its own line | 01, 02, 03, 06, 08, 09 | Row under the tree, Status chip in 03. |
| Default 4: one definition line and a help icon | 01, 02, 06, 08, 09 | |
| Default 5: count, No data count, observation age | 01, 02, 06, 08, 09 | Choice 5. |
| Default 6: each count a link, grid count equals section count | 03, 04 | 205 and 112. |
| Default 7: filter in the page URL, editable chips | 03, 04 | |
| Default 8: OU row counts its descendants | 01, 02 | |
| Default 9: section only with the entity Read permission | 09 | |
| Default 10: thresholds as code constants | none | No settings control shows. |
| Default 11: relative age, exact time on hover | 01, 02, 06, 08, 09 | Choice 14. |
| Default 12: no export on Fleet Status | 01, 02, 06, 08, 09 | Export stays in Bulk Actions of the grids. |
| Default 13: Last full sync and the two Refresh buttons | 01, 02, 06, 07, 08, 09 | Choice 3. State 07 holds the buttons in its card. |
| Default 14: Material tables and counts, no chart | 01, 02, 06, 08, 09 | Choice 4. |
| Default 15: browser time zone, date without time | 05 | |

## App-sourced strings

Each string passes `check-strings.py` as a whole literal of `frontend/src/app` or `libs/application-contracts/src` at `a3038d3`. The check reads no spec file, no test file, and no code comment.
A string marked template is the output of an app template with data. A string marked composed joins two app literals. A string marked grid package is a literal of LibreGrid or AG Grid in the app lockfile.

<!-- app:begin (written by check-strings.py) -->
- `1 h ago` (03, 05) template
- `1 to 100 of 112` (04) grid package
- `1 to 100 of 205` (03) grid package
- `1 to 100 of 4,849` (05) grid package
- `112 matching users · 6,240 in district` (04) template
- `112 users` (01, 02, 06, 08) template
- `12 d ago` (03) template
- `2 h ago` (03, 05) template
- `2-step verification` (04)
- `205 matching devices · 4,849 in district` (03) template
- `3 h ago` (03, 05) template
- `364 devices` (01, 02, 06, 08, 09) template
- `4 h ago` (03, 05) template
- `4,812 devices` (01, 02, 06, 08, 09) template
- `4,849 matching devices · 4,849 in district` (05) template
- `5 h ago` (03, 05) template
- `6 h ago` (03) template
- `6,240 users` (01, 02, 06, 08) template
- `9 d ago` (05) template
- `Add a filter` (03, 04)
- `All organization units` (01, 02, 06, 08, 09)
- `Apply` (05)
- `Asset tag` (03, 05)
- `Aug 28, 9:41 AM` (04) template
- `Battery` (01, 02, 03, 05, 06, 08, 09)
- `Battery data is unavailable` (08)
- `Battery · Replace now` (03) template
- `Before` (05)
- `Bulk Actions` (03, 04, 05)
- `Campus Commander` (01, 02, 03, 04, 05, 06, 07, 08, 09)
- `Campus Commander could not read battery telemetry during the last refresh.` (08)
- `Cancel` (05)
- `ChromeOS inventory` (03, 05)
- `Clear filters` (03, 04, 05)
- `Columns` (03, 04, 05)
- `Custom attributes` (04)
- `Customer settings` (01, 02, 03, 04, 05, 06, 07, 08)
- `Date` (05)
- `Deprovisioned` (01, 02, 06, 08, 09)
- `Deselect All` (03, 04, 05) grid package
- `Development review. Google sign-in and Workspace data are simulated. Use the sample service-account file. Do not upload real credentials.` (01, 02, 03, 04, 05, 06, 07, 08, 09) composed
- `Device contact` (01, 02, 03, 05, 06, 08, 09)
- `Devices` (01, 02, 03, 04, 05, 06, 07, 08, 09)
- `Diagnostics` (01, 02, 03, 04, 05, 06, 07, 08)
- `Directory observed Nov 30, 6:08 AM` (04) template
- `Enrolled` (04)
- `Failed` (06)
- `Filters` (03, 04, 05) grid package
- `Google connection` (01, 02, 03, 04, 05, 06, 07, 08)
- `Google limited the requests. Refresh again later. Current data stays visible during refresh.` (06) composed
- `Google results are out of date` (01, 02, 03, 04, 05, 06, 07, 08)
- `Google Workspace accounts` (04)
- `Inventory observation is stale` (06)
- `Inventory observed Nov 30, 7:12 AM` (03, 05) template
- `Jobs` (01, 02, 03, 04, 05, 06, 07, 08, 09)
- `Jul 14, 4:02 PM` (04) template
- `Jun 5, 3:18 PM` (04) template
- `Last sign-in` (04)
- `Model` (03, 05)
- `Name` (04)
- `Never` (01, 02, 06, 08, 09)
- `No battery report` (01, 02, 05, 06, 08, 09)
- `Normal` (01, 02, 05, 06, 08, 09)
- `Not enrolled` (04)
- `Oct 19, 8:26 AM` (04) template
- `Oct 2, 11:07 AM` (04) template
- `of 2` (04) grid package
- `of 3` (03) grid package
- `of 49` (05) grid package
- `Operator` (05)
- `Organization unit` (01, 02, 03, 04, 05, 06, 08, 09)
- `Page` (03, 04, 05) grid package
- `Page Size:` (03, 04, 05) grid package
- `Platform access` (01, 02, 03, 04, 05, 06, 07, 08)
- `Platform invitations` (01, 02, 03, 04, 05, 06, 07, 08)
- `Primary email` (04)
- `Refresh` (03, 04, 05)
- `Refresh Devices` (01, 02, 06, 07, 08, 09)
- `Refresh Users` (01, 02, 06, 07, 08)
- `Replace now` (01, 02, 03, 05, 06, 08, 09)
- `Replace soon` (01, 02, 05, 06, 08, 09)
- `Schools` (01, 02, 03, 04, 05, 06, 07, 08)
- `Select All (112)` (04) grid package
- `Select All (205)` (03) grid package
- `Select All (4849)` (05) grid package
- `Selected on current page: 0` (03, 04, 05) grid package
- `Sep 12, 2:10 PM` (04) template
- `Sep 3, 10:37 AM` (04) template
- `Sep 30, 1:55 PM` (04) template
- `Serial` (03, 05)
- `Services ready` (01, 02, 03, 04, 05, 06, 07, 08)
- `Show All Selected (0)` (03, 04, 05) grid package
- `Status` (04)
- `Status · Active, Disabled` (03) template
- `Status · Suspended` (04) template
- `Suspended` (01, 02, 04, 06, 08)
- `Total Selected: 0` (03, 04, 05) grid package
- `Unavailable` (01, 02, 06, 08, 09)
- `Users` (01, 02, 03, 04, 05, 06, 07, 08)
- `Version development · Build client-review` (01, 02, 03, 04, 05, 06, 07, 08, 09) template
- `Your account` (01, 02, 03, 04, 05, 06, 07, 08, 09)
- `·` (01, 02, 06, 08, 09)
<!-- app:end -->

## Mockup data

Names, emails, paths, serials, asset tags, models, counts, and dates of the scenario.

<!-- data:begin (written by check-strings.py) -->
- `/Carts/Library` (03, 05)
- `/Staff` (01, 02, 03, 04, 05, 06, 08)
- `/Students/High School` (01, 02, 03, 04, 05, 06, 08)
- `/Students/Middle School` (01, 02, 03, 04, 05, 06, 08)
- `0` (08)
- `00A3KD7` (05)
- `00B8RT2` (05)
- `00C1WN5` (05)
- `00D6HM9` (05)
- `00F4QS3` (05)
- `00G9LV1` (05)
- `00J2PX8` (05)
- `00K7TB4` (05)
- `01B7XQ2` (03)
- `01K4TR9` (03)
- `01V8MD5` (03)
- `02C3JH6` (03)
- `02N9PL1` (03)
- `03F2WS7` (03)
- `03R6BK4` (03)
- `04D1GZ8` (03)
- `1` (03, 04, 05)
- `1,511` (02)
- `1,904` (02)
- `100` (03, 04, 05)
- `11/30/2026` (05)
- `112` (01, 02, 06, 08)
- `13` (01, 02, 06, 08)
- `205` (01, 02, 06, 09)
- `241` (01, 02, 06, 08, 09)
- `27` (01, 02, 06, 08, 09)
- `3,415` (01, 02, 06, 08, 09)
- `3,702` (01, 02, 06, 09)
- `3,801` (01, 02, 06, 08, 09)
- `3,960` (01, 02, 06, 08, 09)
- `312` (01, 02, 06, 08, 09)
- `36` (01, 02, 06, 09)
- `364` (01, 02, 06, 08, 09)
- `37` (01, 02, 06, 08, 09)
- `38` (01, 02, 06, 08)
- `4,812` (01, 02, 06, 08, 09)
- `418` (01, 02, 06, 09)
- `451` (01, 02, 06, 09)
- `488` (01, 02, 06, 08, 09)
- `5,390` (01, 02, 06, 08)
- `59` (01, 02, 06, 08, 09)
- `6,240` (01, 02, 06, 08)
- `61` (01, 02, 06, 08)
- `622` (01, 02, 06, 08, 09)
- `640` (01, 02, 06, 08, 09)
- `775` (01, 02, 06, 08, 09)
- `850` (01, 02, 06, 08)
- `96` (01, 02, 06, 08, 09)
- `Adam Novak` (04)
- `adam.novak@example.org` (04)
- `Alana Pierce` (04)
- `alana.pierce@example.org` (04)
- `Brandon Lee` (04)
- `brandon.lee@example.org` (04)
- `C0123456` (01, 02, 03, 04, 05, 06, 07, 08)
- `Carmen Ortiz` (04)
- `carmen.ortiz@example.org` (04)
- `Carts` (01, 02, 06, 08, 09)
- `CB401127` (05)
- `CB401338` (05)
- `CB401452` (05)
- `CB401690` (05)
- `CB401805` (05)
- `CB401922` (05)
- `CB402046` (05)
- `CB402288` (03)
- `CB406514` (03)
- `CB410233` (03)
- `CB418720` (03)
- `CB420915` (03)
- `CB431006` (03)
- `CB437791` (03)
- `Dell Chromebook 11 (3180)` (03, 05)
- `Dell Chromebook 3100` (03, 05)
- `Dell Chromebook 3110` (05)
- `Dmitri Volkov` (04)
- `dmitri.volkov@example.org` (04)
- `Elise Martin` (04)
- `elise.martin@example.org` (04)
- `example.org` (01, 02, 03, 04, 05, 06, 07, 08)
- `Felix Grant` (04)
- `felix.grant@example.org` (04)
- `Grace Kim` (04)
- `grace.kim@example.org` (04)
- `High School` (02)
- `Jun 30, 2022` (05)
- `Jun 30, 2026` (05)
- `Jun 30, 2030` (05)
- `Middle School` (02)
- `Review administrator` (01, 02, 03, 04, 05, 06, 07, 08)
- `Sam Ruiz` (09)
- `Staff` (01, 02, 06, 08, 09)
- `Students` (01, 02, 06, 08, 09)
<!-- data:end -->

## Drafted strings

The owner approves each one. A string marked baseline label comes from the baseline vocabulary or the bands of FS4 A and FS5 A. It can also come from the section names of the slices. The app source does not hold it yet.

A string marked new use is an app literal with another meaning here.
Accessible names that no state shows are drafted too. Examples are `Fleet Status help`, `Battery help`, `Expand /Students`, and `205 devices, battery Replace now`.

<!-- drafted:begin (written by check-strings.py) -->
- `0 to 7 days` (01, 02, 06, 08, 09) baseline label
- `29 to 90 days` (01, 02, 06, 08, 09) baseline label
- `8 to 28 days` (01, 02, 06, 08, 09) baseline label
- `Auto-update expiration` (01, 02, 05, 06, 08, 09) baseline label
- `Campus Commander has not read devices or users from Google Workspace.` (07)
- `Date when Chrome updates stop for each device.` (01, 02, 06, 08, 09)
- `Devices by organization unit` (01, 02, 06, 08, 09) baseline label
- `Devices in each unit and the units inside it.` (01, 02, 06, 08, 09)
- `Expired` (01, 02, 06, 08, 09) new use: a device past its auto-update date. The app uses it for an expired export file (device-export-import-dialog.html).
- `Fleet Status` (01, 02, 03, 04, 05, 06, 07, 08, 09) baseline label
- `Google battery health class of each device.` (01, 02, 06, 08, 09)
- `Google users in the Suspended state.` (01, 02, 06, 08)
- `Inventory counts` (01, 02, 06, 07, 08, 09)
- `Last full sync 2 hours ago` (01, 02, 08, 09) baseline label with data
- `Last full sync 26 hours ago` (06) baseline label with data
- `Last full sync 3 hours ago` (01, 02, 06, 08) baseline label with data
- `Later` (01, 02, 06, 08, 09) baseline label
- `No data` (01, 02, 06, 08, 09) baseline label
- `No data 0` (01, 02, 06, 08, 09) baseline label with data
- `No data 4,812` (08) baseline label with data
- `No data 487` (01, 02, 06, 09) baseline label with data
- `No data 59` (01, 02, 06, 08, 09) baseline label with data
- `No inventory yet` (07)
- `No policy sync with Google for 28 days.` (01, 02, 06, 08, 09)
- `No recent contact` (01, 02, 06, 08, 09) baseline label
- `Observed 2 hours ago` (01, 02, 08, 09)
- `Observed 26 hours ago` (06)
- `Observed 3 hours ago` (01, 02, 06, 08)
- `Over 90 days` (01, 02, 06, 08, 09) baseline label
- `Stale` (06) baseline label
- `Suspended users` (01, 02, 06, 08) baseline label
- `Users by organization unit` (01, 02, 06, 08) baseline label
- `Users in each unit and the units inside it.` (01, 02, 06, 08)
- `Within 12 months` (01, 02, 06, 08, 09) baseline label
<!-- drafted:end -->
