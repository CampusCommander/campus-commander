# Fleet Status

Status: version 3 signed off on 2026-12-06 ([sign-off](#version-3-sign-off--2026-12-06)). Slice FS1 signed off on 2026-12-01. PRs #347 to #349 and #351 built slice FS3. PRs #353 and #355 built the FS2 grid column and counts. On 2026-12-04 the owner deferred live checks L1 to L3 (L2-1 A). On 2026-12-05 the owner approved mockup version 3, which replaces the Suspended users section. Live check L4 passed the same day.

On 2026-11-30 the owner approved the screens and answered every question. Owner, in the main chat: "I like the fleet status screens. I do not like the instructions added above the grids on the device and users pages. That is unnessicary."

Source: the owner's direction of 2026-11-30 and his answers of the same day, quoted below.
Design: the approved [Fleet Status mockup](../ui/designs/2026-11-30-fleet-status.html), states 01 to 09, and its [notes](../ui/designs/2026-11-30-fleet-status-notes.md). The screens outrank this record on composition.
The approved [mockup version 3](../ui/designs/2026-12-05-fleet-status-v3.html), states 01 to 12, and its [notes](../ui/designs/2026-12-05-fleet-status-v3-notes.md) revise it on 2026-12-05. Version 3 outranks version 1 where they differ.

Technical design: [Fleet Status](../research/fleet-status-technical-design.md). The [planning baseline](../research/fleet-status-planning-baseline.md) holds the binding decisions, the vocabulary, the defaults, and the scenario data.
Replaces: none. This workflow defines gap G22 for the four inventory topics of the product brief.

## User and outcome

An admin opens Fleet Status and reads the state of the fleet in counts. Each count shows its definition and its age.
Each count opens Devices or Users with editable chips, and the grid shows the same number of rows. The bulk actions of the grid act on those rows.
Fleet Status reads the Campus Commander cache only. It sends no Google request and writes nothing to Google.

## Owner direction

Batch decision 4 of the eng-lead started the record and the mockup.
The question was "Fleet Status (the main assess-status screen): start its record and mockup next? yes / no".
The owner answered in the main chat:

<!-- prettier-ignore -->
> 4. yes

The product goal of the planning brief, verbatim ([baseline section 1.1](../research/fleet-status-planning-baseline.md#11-words-verbatim)):

> compared to the Google Admin Console, vastly increase the admin's ability to make quick spot and bulk actions on Google assets (ChromeOS devices, users, OUs, groups) and to quickly assess the status of those assets.

Fleet Status is the "quickly assess the status" half of that goal.

## Owner answers — 2026-11-30

The owner answered the eight baseline questions in the main chat:

<!-- prettier-ignore -->
> OU all A, FS 1B 4A, SS all A

"FS" names the eight questions of this workflow. OU and SS answer other workflows. The eng-lead asked again for FS2, FS3, and FS5 to FS8. The owner answered:

<!-- prettier-ignore -->
> approve, all A for everything

| ID  | Question                                                          | Chosen option                                                                                                                                                  |
| --- | ----------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| FS1 | Where does Fleet Status sit?                                      | B. Main navigation item. Sign-in still lands on Account.                                                                                                       |
| FS2 | How many pages, and what name?                                    | A. One Fleet Status page with one section per topic. No section uses the word "Reports".                                                                       |
| FS3 | What happens to data freshness when the admin opens Fleet Status? | A. Show cached counts with their age. Start no Google reads. The scheduled sync keeps data within 24 hours.                                                    |
| FS4 | What counts as No recent contact?                                 | A. Google's rule: no policy sync for 28 days. Bands 0 to 7, 8 to 28, 29 to 90, over 90 days, and never.                                                        |
| FS5 | Which support date, and which bands?                              | A. Cache `autoUpdateThrough`. Bands Expired, Within 12 months, Later, No data.                                                                                 |
| FS6 | When does the suspended-user membership topic arrive?             | A. FS3 shows suspended users by OU now. Memberships wait for the Groups workflow (G21). Replaced on 2026-12-05: Users status shows one Suspended count (C1 A). |
| FS7 | Does FS1 include a battery section?                               | A. Yes. Current Google class counts, no history.                                                                                                               |
| FS8 | Do these slices record history for trends and date ranges?        | A. No. Point-in-time counts only.                                                                                                                              |

## Approval — 2026-11-30

The eng-lead then handed off the technical design, the 9 screens, and questions FS9 to FS11. The owner answered in the main chat:

<!-- prettier-ignore -->
> I like the fleet status screens. I do not like the instructions added above the grids on the device and users pages. That is unnessicary.

The reply approves the 9 states of the mockup.
The instructions in his reply are the selection notes in the grey note box above the grids. That box is built app behavior today.
The main chat explained this and asked N1, N2, and FS9 to FS11. The owner answered:

<!-- prettier-ignore -->
> N1) A
> N2) A
> FS9) A
> fs10) B
> fs11) A

| ID   | Question                                  | Chosen option                                                                                                                                                                                                                                                                                                                        | Frames             |
| ---- | ----------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------ |
| N1   | The selection notes above the grids       | A. Remove them from the app on Devices and Users: `Select one or more devices to update.`, `Select one or more devices to export.`, `Select one or more devices to create a report.`, and `Select one or more users to set attributes.` The note box stays for errors and the import status, and is absent when no such line exists. | 03, 04, 05         |
| N2   | Bulk Actions with nothing selected        | A. The items stay disabled, with no extra text and no tooltip.                                                                                                                                                                                                                                                                       | 03, 04, 05         |
| FS9  | Position of the navigation item           | A. After Users, before Jobs, as drawn.                                                                                                                                                                                                                                                                                               | every state        |
| FS10 | Never-synced devices in No recent contact | B. They count inside No recent contact. The headline stays 364, as drawn. The drill-through uses a new date operator, "before or empty".                                                                                                                                                                                             | 01, 02, 06, 08, 09 |
| FS11 | Battery after a failed telemetry read     | A. Every device shows Unavailable, as the app does today.                                                                                                                                                                                                                                                                            | 08                 |

N1 and N2 change the built Devices and Users pages. A separate frontend card carries them, outside the Fleet Status slices ([design section 9.1](../research/fleet-status-technical-design.md#91-selection-notes-on-devices-and-users-n1-a-n2-a)).
Frames 03, 04, and 05 were revised on 2026-11-30 to draw N1. The other frames are the frames of the hand-off.

## Build start and slice FS1 sign-off

On 2026-11-30 the owner started the Fleet Status build.
The main chat asked "FB1, when the Fleet Status build starts."
Option A read "now, as the one active user workflow beside the backend pipeline work."
Owner, in the main chat: "A".

On 2026-12-01 the owner signed off slice FS1, Devices now, of Fleet Status.
The main chat asked FS-A (package item 1), FS-B (package item 3), and FS-C, "Everything else in the package".
FS-C option A read "sign off on the rest as recommended:".
It kept items 2, 4, 5, 6, and 7, and it gave item 8 a small fix.
It also listed "the 29 new strings and 26 defaults in the wording file".
Owner, in the main chat: "fs-a) A", "fs-b) A", and "fs-c) A".

On 2026-12-01 the owner chose the quota rule of the device and user refreshes (FS-A, package item 1).
The question was "Quota retry limit for device and user refreshes".
Option A read "the refreshes follow Retry-After and stop at the Job settings quota wait limit, the same as job batches."
Owner, in the main chat: "fs-a) A".
A change card builds it. It replaces the fixed limit of 25 retries for each page.

On 2026-12-01 the owner chose to remove the permission note box above the Devices grid (FS-B, package item 3).
The question was "Permission note box on Devices for a Device-Read-only person".
Option A read "remove the box when the person has none of those permissions. Buttons stay disabled."
Owner, in the main chat: "fs-b) A".
A change card builds it.

## Live checks deferred — 2026-12-04

The main chat ran one read-only device list call on the owner's domain. It answered HTTP 200 with 0 devices.
With no device, live checks L1, L2, and L3 prove only the connection.

The question was "L2-1. How should we handle the live check?"
Option A read "skip it for now. Keep the design's safe handling, record both questions as open, and move on to the Users and support-date slices. We run the live checks once the domain has a Chromebook."
Owner, in the main chat: "L2-1 A".

Questions N1 to N5 of [design section 6](../research/fleet-status-technical-design.md#provider-behavior-not-verified) stay open. The design defaults E3, FS10 B, and E10 stay.
Slice FS2 no longer waits for live check L1. Live checks L1 to L3 run when the domain holds a ChromeOS device.

## Status cards and mockup version 3 — 2026-12-05

During the slice FS3 sign-off on 2026-12-05, the owner wrote in the main chat:

<!-- prettier-ignore -->
> You Can not have overly long cards. Those have to have a filterable table so the cards fall off the bottom of the work area.

He then corrected it in the main chat. This direction replaces the filterable table of his first message:

<!-- prettier-ignore -->
> NO Correction. ON the fleet status page we dont have lists of data. We have numbers, counts, aggregations. We dont have lists of raw data. On the fleet status page it would have a users status card that has like X Active X Disables X Suspended, X Admins etc etc. If they click on one of those like X Suspended it takes it to the users list with the suspended filter enabled.

The main chat asked questions FS3-C1 to FS3-C4. The owner answered:

<!-- prettier-ignore -->
> C1) A
> C2) A
> C3) A
> C4) A

| ID  | Question                                         | Chosen option                                                                                                                                          |
| --- | ------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------ |
| C1  | What goes on the Users status card?              | A. Active, Suspended, Archived, and a 2-step verification row. Admins follow after the app stores the admin flags. V2-2 later replaced the 2-step row. |
| C2  | Does Users by organization unit stay?            | A. Yes. It shows counts, not raw data.                                                                                                                 |
| C3  | Does Devices get a matching Devices status card? | A. Yes, with Active, Disabled, and Deprovisioned, in the same mockup revision.                                                                         |
| C4  | Is the new design drawn first?                   | A. Yes. The mockup is revised first. After its approval, cards build it and remove the built Suspended users section.                                  |

Mockup version 2 drew these answers. The owner answered its three questions in the main chat:

<!-- prettier-ignore -->
> 1) A
> 2) Most schools wont require 2FA for students only admins. We will want to record the the admin flags (isAdmin, isDelegatedAdmin). Those account should have 2fa. this should be admins without 2fa
> 3)  A is fine as default. But we will be adding the ability for districts to rearrange the cards.

| ID   | Question                                            | Chosen option                                                                                                                        |
| ---- | --------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------ |
| V2-1 | How is a growing tree bounded?                      | A. A box of 5.5 rows under a fixed header. The rows scroll inside the box, and opening a unit never makes the page taller.           |
| V2-2 | Which users does the 2-step verification row count? | His words replace the row with Admins without 2-step verification. The app stores the Google flags `isAdmin` and `isDelegatedAdmin`. |
| V2-3 | Which section order?                                | A. The order as drawn is the default. Districts rearranging the cards is future work.                                                |

The main chat asked V3-1 to V3-4. The owner answered:

<!-- prettier-ignore -->
> v3-1) A
> v3-2) A
> v3-3) A
> v3-4) A

| ID   | Question                                                                               | Chosen option                                                                                                    |
| ---- | -------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------- |
| V3-1 | Does Users status also show a plain Admins count?                                      | A. Admins, then Admins without 2-step verification. Both open Users with the admin filter.                       |
| V3-2 | Do these counts include suspended and archived admins?                                 | A. No. They count active admins only.                                                                            |
| V3-3 | How does the Users list filter by admin role?                                          | A. An Admin role filter with Super admin, Delegated admin, and Not an admin, plus an optional Admin role column. |
| V3-4 | Does admin-sdk-mock 0.6.0 add delegated admins and admins without 2-step verification? | A. Yes. Version 0.6.0 was released on 2026-12-05 (admin-sdk-mock PR #4).                                         |

Mockup version 3 drew these answers in 12 states. The owner answered its two questions and approved it in the main chat:

<!-- prettier-ignore -->
> V3-5 A, V3-6 A, approved

| ID   | Question                                                  | Chosen option                                                                                                         | States |
| ---- | --------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------- | ------ |
| V3-5 | Where does Admin role go on the Users page?               | A. Right after Status. The chips read Status, Admin role, 2-step verification, and a shown column sits beside Status. | 11, 12 |
| V3-6 | Does an admin count link also show the Admin role column? | A. No. The link sets filters only. The columns stay as the person set them.                                           | 11     |

The reply approves the 12 states of [mockup version 3](../ui/designs/2026-12-05-fleet-status-v3.html) and its [notes](../ui/designs/2026-12-05-fleet-status-v3-notes.md).
Version 3 has seven sections. Row 1 holds Devices status, Devices by organization unit, and No recent contact. Row 2 holds Battery, Auto-update expiration, and Users status. Row 3 holds Users by organization unit.

The owner accepted these stated defaults without objection:

1. Admins without 2-step verification counts active admins whose Google field `isEnrolledIn2Sv` is false.
2. A total row reads `In district`. Its link opens the grid with no chip.
3. A Devices status link carries one Status value, such as `Status · Disabled`. This is an exception to design default E14, which gives every other device link the chip `Status · Active, Disabled`.
4. A count of 0 shows as plain text without a link.
5. The revision adds no permission and no Google scope.
6. The Admin role column has no sort.
7. A user with both admin flags shows as Super admin.

Replaced: the Suspended users section of the 2026-11-30 mockup and of the slice FS3 build. Users status shows the Suspended count, and its link opens Users with the chip `Status · Suspended`.
Future work: districts will rearrange the Fleet Status cards (V2-3). The build keeps the drawn order and builds no behavior that depends on it.

## Live check L4 — 2026-12-05

Live check L4 passed on 2026-12-05 (PR #354). One built full user sync read 2 users on the owner's domain. Both users are active.

The users total equaled the distinct users listed. The Suspended count and the root row equaled their status counts.
The [evidence](../../deployment/evidence/fleet-status-l4-2026-12-05.json) records counts only. The run used the read-only scope `admin.directory.user.readonly`.
A read-only probe of the main chat with that scope answered HTTP 200 on the owner's domain the same day.

## Version 3 sign-off — 2026-12-06

The owner signed off Fleet Status version 3 on 2026-12-06 as built.
The sign-off covers the page, the Users Admin role filter and column, and the Auto-update expiration section.
It also covers the wording file of the 2026-12-06 sign-off package.
Slice FS2 is the Auto-update expiration section. The FS3 Users slice is signed off as rebuilt to version 3.
Owner, in the main chat: "All A, Create a backlog ticket to add remembering column settings in all grids."

The main chat asked three questions. Each answer chose option A:

1. "Do you sign off Fleet Status version 3?" Option A: "sign off as built."
2. "Should the Users grid remember a column you turn on, even after a page reload?" Option A: "keep it as built. Saving column layouts across reloads, for Users and Devices, becomes its own change later, if you want it."
3. Screen-reader names for the Auto-update links. Option A: "keep the built form "4 devices, auto-update Expired", which matches the battery links."

The column behavior stays as built. An optional Users column stays on during in-app navigation. A reload or a new session turns it off.
Saved column layouts in all grids are a backlog item, not active. The owner asked for it on 2026-12-06. It sits on the board as a triage card.
The Auto-update links keep the built screen-reader form, for example "4 devices, auto-update Expired".

## Accepted defaults

The hand-off stated six defaults. The owner accepted them without objection:

1. A device drill-through adds the chip "Status · Active, Disabled" (frame 03).
2. Device counts cover Active and Disabled devices. Deprovisioned and other statuses show on their own lines (frame 01).
3. The contact bands count whole local days.
4. After a failed sync, the header shows the time of the last successful sync and "Failed". Frame 06 draws the time of the failed run, so this is a named build deviation from frame 06.
5. An age under two days reads in hours, for example "26 hours ago" (frame 06).
6. A device without an expiration date shows an empty cell (frame 05).

The other defaults are [baseline section 7](../research/fleet-status-planning-baseline.md#7-proposed-defaults) and the engineering defaults of the technical design, section 14.3. The owner can change each one.

## Slices

Each slice ends in a demonstration and its own owner sign-off. The [technical design, section 15](../research/fleet-status-technical-design.md#15-delivery-plan), holds the content of each slice.

| Slice             | Content                                                                                                                                                                                          | Starts after                                                |
| ----------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ----------------------------------------------------------- |
| FS1 Devices now   | The page, the freshness header, Devices by organization unit, No recent contact, Battery, the date operators, and the drill-through to Devices.                                                  | Met on 2026-11-30: the approval and the FS9 to FS11 answers |
| FS2 Support dates | Auto-update expiration: the cached date, the optional grid column, the date filter, and the section.                                                                                             | FS1 and mock addition M1                                    |
| FS3 Users         | Users by organization unit and Suspended users, with the drill-through to Users. Mockup version 3 replaces Suspended users with Users status and Devices status, and adds the Admin role filter. | FS1. The version 3 build starts after the design addendum.  |
| FS4 Memberships   | Suspended users that keep group memberships.                                                                                                                                                     | The Groups workflow (G21) and its cache                     |

The selection-note card (N1, N2) does not wait for a slice.

## Exclusions

- History, trends, and date ranges (FS8). Charts. An export from Fleet Status: the admin drills through and uses the Export or Reports bulk action.
- District thresholds (G13) and the count-only Google report methods (FS5).
- A landing change: sign-in still lands on Account (FS1). Gap G05 keeps the landing question.
- Card rearranging by districts: future work (V2-3). The build keeps the drawn order.

## Completion

Each slice completes when the owner sees it work on admin-sdk-mock. The section counts then come from the mock data, not from [baseline section 8](../research/fleet-status-planning-baseline.md#8-scenario-data).

1. FS1: open Fleet Status from the item after Users. Select a battery count and see Devices open with the two chips and the same count. Select the No recent contact headline and see the chip "before or empty" and the same count, never-synced devices included. Select Refresh Devices and see the counts reload. Test groups T1 to T6, T9, and T10 pass. Live check L2 passes. The owner signed off FS1 on 2026-12-01. Live check L2 waits for a ChromeOS device (L2-1 A).
2. FS2: show the Auto-update expiration column, then select Expired and see the same count in the grid. Test group T8 passes. Live checks L1 and L3 run when the domain holds a ChromeOS device.
3. FS3: in Users status, select Suspended and see Users with the chip "Status · Suspended" and the same count. Select Admins without 2-step verification and see three chips and the same count. In Devices status, select Disabled and see Devices with the chip "Status · Disabled" and the same count. Live check L4 passed on 2026-12-05 (PR #354).
4. Selection-note card: Devices and Users with nothing selected show no note box. The Bulk Actions items stay disabled without text. PR #299 built it. The FS1 sign-off covers it.

The owner signs off each slice. Passing tests approve no screen.
