# Fleet Status

Status: slice FS1 signed off on 2026-12-01. Slices FS2 and FS3 have not started. On 2026-12-04 the owner deferred live checks L1 to L3 (L2-1 A).

On 2026-11-30 the owner approved the screens and answered every question. Owner, in the main chat: "I like the fleet status screens. I do not like the instructions added above the grids on the device and users pages. That is unnessicary."

Source: the owner's direction of 2026-11-30 and his answers of the same day, quoted below.
Design: the approved [Fleet Status mockup](../ui/designs/2026-11-30-fleet-status.html), states 01 to 09, and its [notes](../ui/designs/2026-11-30-fleet-status-notes.md). The screens outrank this record on composition.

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

| ID  | Question                                                          | Chosen option                                                                                               |
| --- | ----------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------- |
| FS1 | Where does Fleet Status sit?                                      | B. Main navigation item. Sign-in still lands on Account.                                                    |
| FS2 | How many pages, and what name?                                    | A. One Fleet Status page with one section per topic. No section uses the word "Reports".                    |
| FS3 | What happens to data freshness when the admin opens Fleet Status? | A. Show cached counts with their age. Start no Google reads. The scheduled sync keeps data within 24 hours. |
| FS4 | What counts as No recent contact?                                 | A. Google's rule: no policy sync for 28 days. Bands 0 to 7, 8 to 28, 29 to 90, over 90 days, and never.     |
| FS5 | Which support date, and which bands?                              | A. Cache `autoUpdateThrough`. Bands Expired, Within 12 months, Later, No data.                              |
| FS6 | When does the suspended-user membership topic arrive?             | A. FS3 shows suspended users by OU now. Memberships wait for the Groups workflow (G21).                     |
| FS7 | Does FS1 include a battery section?                               | A. Yes. Current Google class counts, no history.                                                            |
| FS8 | Do these slices record history for trends and date ranges?        | A. No. Point-in-time counts only.                                                                           |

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

| Slice             | Content                                                                                                                                         | Starts after                                                |
| ----------------- | ----------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------- |
| FS1 Devices now   | The page, the freshness header, Devices by organization unit, No recent contact, Battery, the date operators, and the drill-through to Devices. | Met on 2026-11-30: the approval and the FS9 to FS11 answers |
| FS2 Support dates | Auto-update expiration: the cached date, the optional grid column, the date filter, and the section.                                            | FS1 and mock addition M1                                    |
| FS3 Users         | Users by organization unit and Suspended users, with the drill-through to Users.                                                                | FS1                                                         |
| FS4 Memberships   | Suspended users that keep group memberships.                                                                                                    | The Groups workflow (G21) and its cache                     |

The selection-note card (N1, N2) does not wait for a slice.

## Exclusions

- History, trends, and date ranges (FS8). Charts. An export from Fleet Status: the admin drills through and uses the Export or Reports bulk action.
- District thresholds (G13) and the count-only Google report methods (FS5).
- A landing change: sign-in still lands on Account (FS1). Gap G05 keeps the landing question.

## Completion

Each slice completes when the owner sees it work on admin-sdk-mock. The section counts then come from the mock data, not from [baseline section 8](../research/fleet-status-planning-baseline.md#8-scenario-data).

1. FS1: open Fleet Status from the item after Users. Select a battery count and see Devices open with the two chips and the same count. Select the No recent contact headline and see the chip "before or empty" and the same count, never-synced devices included. Select Refresh Devices and see the counts reload. Test groups T1 to T6, T9, and T10 pass. Live check L2 passes. The owner signed off FS1 on 2026-12-01. Live check L2 waits for a ChromeOS device (L2-1 A).
2. FS2: show the Auto-update expiration column, then select Expired and see the same count in the grid. Test group T8 passes. Live checks L1 and L3 run when the domain holds a ChromeOS device.
3. FS3: select Suspended and see Users with the chip "Status · Suspended" and the same count. Live check L4 passes.
4. Selection-note card: Devices and Users with nothing selected show no note box. The Bulk Actions items stay disabled without text. PR #299 built it. The FS1 sign-off covers it.

The owner signs off each slice. Passing tests approve no screen.
