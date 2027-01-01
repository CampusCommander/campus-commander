# Current work

**Not in production.** On 2026-12-22 the owner directed: "Again I want it recorded THIS IS NOT IN PRODUCTION ANYWHERE. We can change anything in any order. We do not have to worry about customer impact of changes yet." Updated: 2026-12-31. The active workflow is [Users S5 user export and import (G19)](#active-workflow-users-s5-user-export-and-import-g19).
The [feature map](feature-map.md) holds the status of every feature area and the v0 scope.

## Authorized now

On 2026-10-20 the owner signed off development order step 4 after a walkthrough of the review build.
On 2026-10-22 the owner signed off the step 5 first build: Reboot, Disable, and Re-enable. The owner chose the answer "Signed off as built" to "Step 5 (Reboot, Disable, Re-enable from Bulk Actions): do you sign it off?".
On 2026-10-22 the owner signed off the Update device fields workflow after he tried the review build at `c92e0ba`. Owner: "Signed off".
On 2026-10-23 the owner confirmed the [Wipe user data, Powerwash, and Deprovision record](workflows/wipe-powerwash-deprovision.md). Owner, in the main chat: "1", which chose the option "Confirmed: build it as written".
On 2026-10-23 the owner approved the Wipe user data, Powerwash, and Deprovision screens. Owner, in the main chat: "All the screens look good. Go ahead and execute."
The approved mockup is [2026-10-23-wipe-powerwash-deprovision.html](ui/designs/2026-10-23-wipe-powerwash-deprovision.html). The [record](workflows/wipe-powerwash-deprovision.md#design) marks each design gap that the screens close.
On 2026-10-23 the owner signed off the step 5 second build: Wipe user data, Powerwash, and Deprovision. The owner chose the answer "Signed off as built" to "Wipe user data, Powerwash, and Deprovision (the three destructive device actions): do you sign them off?".
On 2026-10-23 the owner chose the next workflow. Question: "Pick the next workflow".
Owner, in the main chat: "2", which chose the option "In-grid editing and the single-device update". On 2026-10-23 the owner confirmed the [in-grid editing record](workflows/in-grid-editing.md). He chose the answer "Confirmed: build it as written".
The [in-grid editing record](workflows/in-grid-editing.md) is owner-confirmed. Its [design addendum](superpowers/specs/2026-10-23-in-grid-editing-design.md) comes before the build.
On 2026-10-23 the owner approved the in-grid editing mockup. Owner: "Yea go ahead with this visual design." The approved mockup is [2026-10-23-in-grid-editing.html](ui/designs/2026-10-23-in-grid-editing.html).
On 2026-10-24 the owner signed off the in-grid editing build. Owner, in the main chat: "I sign off." The build merged at `1e5f9d3`.
On 2026-10-24 the owner started the CSV and Google Drive export and import workflow (gap G16). Owner: "We need to start the work on the CSV/Google Drive import export. For google drive we will use the google drive picker."
On 2026-10-26 the owner supplied his reference design, answered decisions D1 to D4, and added the import modes (D5).
Later that day he answered the open defaults, directed a universal job cancel (D6), and set its rules.
On 2026-10-26 the owner approved the job cancel mockup. Owner: "Thats fine." The approved mockup is [2026-10-26-job-cancel.html](ui/designs/2026-10-26-job-cancel.html).
On 2026-10-28 the owner signed off the universal job cancel. He asked "What do 2 and 6 reresent?" and then replied: "Agreed I sign off on that."

On 2026-10-28 the owner kept HTTP/2 at the edge. Owner: "Yea keep with http/2 if it wont turn into a development blocker."
Push runs on `main` then failed the all-Docker restart test while the edge served HTTP/2. After diagnosis `t_a4e965a3`, the owner picked option 2, the edge fix. Owner: "2". Option 2 said to revert if `main` was not green after one round.

PR #163 changed the edge sessions and merged as `3262e6a`. The gated full run of PR #164 then failed twice on the same restart test (`api-e2e/all-docker.test.mjs`).
Under that fallback, PR #165 reverted PRs #156 and #163. It merged as `567c602` on 2026-10-29. The edge serves HTTP/1.1 again, and finding 7 is open again.

On 2026-10-29 the owner chose option 1 for finding 7, the page freeze with many tabs open. Option 1 pauses the live updates of a background tab, and the tab catches up when the person switches back. Point 2 was one live connection per tab, as Firestore does. Owner: "1 for now, but persue point 2".
Card `t_51ec6f43` builds option 1 and the frontend part of point 2. Each tab opens each feed once, and a background tab holds no feed.

On 2026-10-29 the eng-lead asked: "Rest of point 2 (the server change that gets the Devices page to 1 connection): reply yes (build it now) or no (not now, recommended)."
The owner replied: "yes".

PR #177 (card `t_51ec6f43`, merged as `c47a5b1`) built `LiveFeeds`. Each tab opens each feed once, and a hidden tab holds no feed.

PR #178 (card `t_a74f4a7c`, merged as `8108fb6`) built `GET /api/events`. It is one Server-Sent Events stream with the job feed and the device feed.
The device feed joins under the open rule of the Devices stream. Without `devices:read` or a sync, the stream carries the job feed only. A ping closes the stream when that changes.

PR #181 (card `t_31ebc0b2`, merged as `e770ee5`) moved every live feed of the browser to `/api/events`. `GET /api/jobs/events` and `GET /api/devices/events` no longer exist. A visible tab holds one live connection, and a hidden tab holds none.

Early on 2026-10-28 the owner directed the export and import build. Owner: "Go ahead and execute on the import and export work."
On 2026-10-28 the owner sent UI changes for export and import. Owner: "Seperate the export for editing and export for reporting as two bulk edit actions. Call one export and the other reports." He asked for a dialog instead of a sidebar, a validation progress indicator and its report in the same dialog, and a help icon button for instructions outside the normal flow. Owner: "Go ahead and make those changes then we will do the next polish pass on the design." The [record](workflows/batch-update-export-import.md#2026-10-28-main-chat-ui-changes-for-export-and-import) holds the full message.
On 2026-10-28 the owner approved version 4 of the CSV slice mockup. Owner: "This is perfect. Please go ahead and execute on this." He also approved a Failed tab on the execution results: "yes".

On 2026-10-28 the owner approved an Unknown outcome on the Failed tab. Owner: "Unknown yes".

The approved mockup is [2026-10-28-device-export-import.html](ui/designs/2026-10-28-device-export-import.html).
The CSV slice of the [batch update through export and import record](workflows/batch-update-export-import.md) builds from it. Its design addendum comes first.

On 2026-10-30 the owner approved version 1 of the Google Drive slice mockup. Owner: "approve, all recommended".
The approved mockup is [2026-10-30-device-drive-slice.html](ui/designs/2026-10-30-device-drive-slice.html).
Its six answers sit in the record under "2026-10-30, main chat: the Google Drive slice mockup".

On 2026-10-30 the owner signed off the CSV slice. The sign-off package README asked: "Reply `sign off` to accept the CSV slice as built." Owner, in the main chat: "sign off".

On 2026-11-01 the owner started development order step 6 with Google users and their custom attributes (gap G19). Owner, in the main chat: "I want you to start the plan to add user entity managment to the app. This should have the look and feel of the device managment to keep a consistant UI/UX. One big diffrence is that users have custom schema. We will need a unique UI/UX to manage this, both in creating the schema and assigning it. Create both Technical Design Docs as Views in Figma."

On 2026-11-16 the owner answered questions U1 to U7 of the [Google users and custom attributes record](workflows/user-management.md). Owner: "All recommended".
Later that day he approved the screens of both Figma pages. Owner: "1) Approved". He also answered: "2) Scopes Added" and "3) Yes to 0.4.0".

The approved mockups are [2026-11-16-user-management.html](ui/designs/2026-11-16-user-management.html) and [2026-11-16-custom-attributes.html](ui/designs/2026-11-16-custom-attributes.html).
The [design addendum](superpowers/specs/2026-11-16-user-management-design.md) holds the card plan K1 to K30.
On 2026-11-18 the owner approved the number range states 13 to 15. Owner: "approve". He first answered the two range questions: "R1) No" and "R2) yes".
The approved mockup is [2026-11-18-custom-attributes-ranges.html](ui/designs/2026-11-18-custom-attributes-ranges.html).

On 2026-11-18 the owner signed off slice S1, Browse users. The sign-off package README asked: "Reply `sign off` to accept slice S1 as built." Owner, in the main chat: "sign off".

On 2026-11-18 the owner chose a signed review release from `main` for a real-domain test of the users pages. Question: "Release from `main`: should I have a card built that publishes a signed release from `main` whenever I start it, and updates `install.sh` to trust it?" Owner, in the main chat: "1 Yes". He chose to test slice S1 first, with a fresh installation for each later slice: "2 a".

On 2026-11-24 the owner signed off slice S2, Custom attributes. The sign-off package README asked: "Reply `sign off` to accept slice S2 as built." Owner, in the main chat: "S2 Sign off". In the same message he started slice S3: "S3 go".

On 2026-11-28 the owner signed off slice S3, Attribute values. The sign-off package README asked: "Reply `sign off` to accept slice S3 as built, or name the item numbers to change." Owner, in the main chat: "1) sign off".

On 2026-11-28 the owner approved an installer fix for a normal account on port 443. The question was: "Should I fix the installer so a normal account can install on port 443?" Owner, in the main chat: "2) 2 yes". Card `t_8aef320c` builds the fix.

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

On 2026-12-04 the owner signed off the first slice of the job fan-out, with the single import job (SO-1).
The main chat asked: "Do you sign off on the job fan-out and single import job screens shown above?"
Option A read "yes".
Owner, in the main chat: "SO-1 A, SO-2 A, SO-3 A".

On 2026-12-04 the owner chose the status of a device job before its first batch starts (SO-2). The question and option A, as sent:

<!-- prettier-ignore -->
> A device job that hasn't started yet. The activity panel says "Queued — Will start automatically…", but the Jobs page and the job page call the same job "Running" (UPD-004 in the first screenshot).
>
> A (recommended): show "Queued" on the Jobs page and the job page too, until its first batch starts. That status label already exists for user jobs, so it isn't new screen design.

Owner, in the main chat: "SO-1 A, SO-2 A, SO-3 A". A change card builds it.

On 2026-12-04 the owner approved drafted string 11 of card F1 (SO-3). The question and option A, as sent:

<!-- prettier-ignore -->
> The count line of an import job: "`<time> · <n> changes confirmed.`"
>
> A (recommended): approve it.

Owner, in the main chat: "SO-1 A, SO-2 A, SO-3 A".

On 2026-12-04 the owner deferred Fleet Status live checks L1 to L3 until his domain holds a ChromeOS device.
A read-only device list call on his domain that day answered HTTP 200 with 0 devices.
With no device, the three checks prove only the connection.

The question was "L2-1. How should we handle the live check?"
Option A read "skip it for now. Keep the design's safe handling, record both questions as open, and move on to the Users and support-date slices. We run the live checks once the domain has a Chromebook."
Owner, in the main chat: "L2-1 A".

On 2026-10-21 the owner authorized development order step 5 with device commands first.
The owner chose the answer "Device commands (Reboot, Disable, Wipe, and others)" to "What should step 5 build first?".
The owner chose the answer "Reboot, Disable, Re-enable first; Wipe, Powerwash, Deprovision next" to "If device commands come first: which commands go in the first build?".
The [device commands record](workflows/device-commands.md) defines this build.
On 2026-10-19 the owner queued two items after the bulk-actions stage. PRs #70 and #71 built them:

1. Verify every Google scope that Campus Commander uses in the Google health check. Show the result in Diagnostics.
2. Then add pre-filled delegation links to Diagnostics and to the denied prompt on the Devices page.

Device write tests use admin-sdk-mock. The existing test authorization does not include device writes.

### Job fan-out and the single import job (first slice signed off 2026-12-04)

The [direction record](research/job-fan-out-fan-in-direction.md) holds the owner's direction, rules J1 to J18, and his rulings during the build.
The [design addendum](superpowers/specs/2026-11-29-job-fan-out-fan-in-design.md) holds the pipeline and the card plan.
The [single import job design](superpowers/specs/2026-12-03-import-single-job-design.md) holds IMP-2 and its approved screen text.
The approved [Job settings mockup](ui/designs/2026-11-30-job-settings.html) sets the Job settings page.

These PRs hold the build of the first slice:

| Cards          | Built                                                                                    | PRs                          |
| -------------- | ---------------------------------------------------------------------------------------- | ---------------------------- |
| P1, B1 to B4   | The Kestra checks, the batch table, GoogleBatchRequest, the planner, and the dispatcher  | #288, #292, #287, #295, #296 |
| B5a to B5c     | The batch runner and the command poll                                                    | #301, #305, #308             |
| B6a to B6c     | The job detail table, its reads, the batch cancel, and the batch reconcile               | #312, #317, #318, #319       |
| M1, B7, B8, F2 | The Job settings mockup, the installer value, the settings routes, and the settings page | #283, #298, #303, #307       |
| IMP-1          | The import check that rejects a Deprovision row with field changes                       | #320                         |
| B9a to B9c     | The switch of the device write jobs to the pipeline                                      | #321, #322, #323             |
| B10a to B10h   | The removal of the old device write path                                                 | #324 to #329, #333, #334     |
| IMP2a to IMP2c | The single import job, after the store of its design (PR #336)                           | #337, #338, #339             |
| F1             | The client rules of the pipeline jobs and the approved strings                           | #341                         |

PR #332 fixed an intermittent test of the batch reservation. PRs #280, #335, and #340 recorded the direction and the rulings.
No fix merged between card Q1 and the sign-off. `main` was `c623636` at the sign-off.

On 2026-12-04 the owner signed off the build. Owner, in the main chat:

<!-- prettier-ignore -->
> SO-1 A, SO-2 A, SO-3 A

Each answer chose the recommended option:

- SO-1: the screens of the slice stay as built.
- SO-2: a device job shows `Queued` on the Jobs page and the job page until its first batch starts. The activity panel already shows it in Waiting. PR #344 built it.
- SO-3: the counter line of an import job, `<time> · <n> changes confirmed.`, stays as built.

The sign-off accepts the 11 drafted strings of card F1 as built.
Strings 1 and 2 come from the answers F1-1 A and F1-2 B. Strings 3 to 10 come from the answer "all A" to G1 to G17.
SO-3 approved string 11.

Two examples follow. The Waiting row of the activity panel shows `Queued — Will start automatically as soon as resources free up.`
The import review shows `Execute creates one job. It runs the field changes and the status changes side by side.`

The sign-off adds no default. The engineering choices of design section 13 and of single import job design section 14 stay recorded there.

These design gaps stay recorded:

- The stored CSV slice mockup and its notes draw four jobs of an import. The build shows one job (IMP-2). The [import record](workflows/batch-update-export-import.md) names the expected differences.
- The Jobs activity mockup draws a Held row (note 5). No device job reaches `held`, and F1-4 A removed that text.

Card Q1 (`t_d586cb7e`) supports the sign-off. It ran at `c623636` on admin-sdk-mock 0.4.0:

- Part A: the mock stack checks passed. The 20 attacks ran 93 checks, and no check failed.
- Part B ran on tier `large` with 60,000 devices and 4 parallel batches.
- Two overlapping Notes jobs of 10,000 devices ran side by side. At most 4 batches ran at once, and each job completed 10,000 of 10,000. UPD-004 waited 3.7 s for its first batch claim.
- A cancel during a run ended the pending batches at once. The running batches stopped at their next publish. The job ended Cancelled with 2,400 succeeded, 600 unknown, and 7,000 cancelled.
- After a worker kill, the batches returned when the lease and its 30-second grace ended. The second attempt completed 2,000 of 2,000, and no device took a second write.
- After a refused Kestra start, the batch returned at its 120-second start deadline. The second attempt completed 500 of 500.
- A Reboot job of 20 devices waited in Awaiting devices, and its poll completed 20 of 20.
- A four-field update changed Annotated location, Annotated user, Notes, and Organization unit. The card named Asset ID, which the bulk update does not offer.
- An import execution created one job, CHG-001. It completed 24 changes on 22 devices in 0.6 s. Its three batches ran side by side, and each batch held both change types.
- A second import with a mock fault showed 2 succeeded and 1 failed. The failed change showed its Google reason.

Card Q1 did not verify these points:

- The log line of a refused Kestra start. The dispatcher writes none. It leaves the batch `starting` until its start deadline (`api/src/app/jobs/job-batch-dispatcher.ts:196-197`).
- A batch in Awaiting devices frees its slot. No other job ran during the wait.
- The parts of each Google batch request, and one action and one reason in each status part. The mock reports no request.

This is the surface that stays unverified:

- Live Google writes. Device write tests use admin-sdk-mock.
- The three points above.

These follow-ups stay open:

- Card `t_ee0faef5`: PR #343 merged the export dialog fix. The dialog stayed on `Write rows 0 of 30` after its job completed, and card Q1 found it on the HTTP/1.1 review stack.
  The download route returned the file.
- The SO-2 change card merged as PR #344. A docs card updates design sections 2.1 and 10.3 for the shown status.

### Fleet Status (version 3 signed off 2026-12-06)

The [record](workflows/fleet-status.md) defines the workflow. The [technical design](research/fleet-status-technical-design.md) holds the slices, the contracts, and the defaults.
The approved [Fleet Status mockup](ui/designs/2026-11-30-fleet-status.html) sets states 01 to 09. [Version 3](ui/designs/2026-12-05-fleet-status-v3.html) of 2026-12-05 revises it.

PRs #297, #299, #300, #302, #304, and #306 hold the slice FS1 build.
PR #297 stored the approved mockup, and PR #299 removed the selection notes (N1).

Three fixes merged before the sign-off. PR #309 gives a count of 1 the singular noun. PR #310 makes Filter in the column menu apply the filter. PR #311 keeps the lease of a refresh through a long quota wait.
`main` was `56c53df` at the sign-off.

On 2026-12-01 the owner signed off the build. Owner, in the main chat:

<!-- prettier-ignore -->
> fs-a) A
> fs-b) A
> fs-c) A

FS-A and FS-B each chose a change. FS-C kept every other item as the package recommended:

- Item 1: the device and user refreshes follow Retry-After and stop at the Job settings `Quota wait limit`. A change card builds it.
- Item 2: the quota reason shows only to the person who pressed Refresh and to a person who reads jobs. It stays as built.
- Item 3: the Devices page shows no permission note box to a person who holds none of its six permissions. Bulk Actions stays disabled. A change card builds it.
- Item 4: the first-run sentence names devices and users, and FS1 offers Refresh Devices only. It stays as built. Slice FS3 adds Refresh Users.
- Item 5: the stale Users page shows a second `Refresh users` button in its banner. It stays as built.
- Item 6: a Between filter with one empty date or a reversed range disables Apply with no message. It stays as built.
- Item 7: the help buttons of Fleet Status open the general help section of Your account. They stay as built.
- Item 8: the popup of the header filter button takes no focus when it opens. A small fix card follows.

The sign-off accepts the drafted wording in the package's `owner-review-wording.md` as built: 29 strings and 26 defaults. The changes of items 1, 3, and 8 apply on top.
D1 to D10 are defaults E1, E2, E5 to E9, E12, E13, and E15 of design section 14.3.
The nine singular labels of PR #309 also stay as built.

Two examples follow. "The device counts did not load." shows on a failed count read. "Before or empty" names the new Device contact operator.

These design gaps stay recorded:

- Frame 06 draws the time of the failed run beside `Failed`. The build shows the time of the last successful sync (stated default 4 of the record).
- Frame 07 draws Refresh Users. Slice FS1 offers Refresh Devices only (item 4).
- No approved frame draws the Devices page for a person with Device Read alone (item 3).
- No Fleet Status help section exists (item 7).

Three runs support the sign-off. Each ran on admin-sdk-mock 0.4.0, tier `medium`, with 7,000 devices and 6,703 users:

- Rehearsal FS1q (`t_d11c6772`) ran Completion item 1 of the record at `febcaa0`. It passed 13 steps and failed steps 4, 11, and 14.
- Diagnosis fs1diag (`t_ff640a5b`) signed in the Device Read person of step 16 at `0b2a887`. Its walk of frame 09 passed.
- Re-run fs1r (`t_fdcc023c`) passed steps 4, 11, and 14 at `56c53df`, after PRs #310 and #311.

This is the surface that stays unverified:

- Live Google reads. Live checks L1 to L3 wait for a ChromeOS device on the owner's domain (L2-1 A).
- A stale state by age after a ready sync. The mock has no lever for it.
- The failed count read with `Try again`, and the loading line.
- The `Other status` row. The mock gives every device a known status.
- `Never` above 0. Postgres tests T1, T4, and T10 cover it.
- The 409 answer to a second Refresh from another tab. Re-run fs1r proved it through the API only.
- The quota reason for a second person, and the column filter with one empty Between date.
- A screen reader, Firefox, and WebKit.

The reviewer follow-ups of the slice FS1 cards wait in the `swe` board triage. The owner handles triage in his own session.

On 2026-12-04 the owner deferred live checks L1 to L3 until his domain holds a ChromeOS device (L2-1 A).
His answer moves the build to slice FS3 Users and slice FS2 Support dates.
Slice FS2 no longer waits for live check L1. It still waits for mock addition M1 in a pinned admin-sdk-mock release.
Questions N1 to N5 of design section 6 stay open with the design defaults E3, FS10 B, and E10.

On 2026-12-05 the owner directed a counts-only Fleet Status page and approved [mockup version 3](ui/designs/2026-12-05-fleet-status-v3.html), states 01 to 12. Owner, in the main chat: "V3-5 A, V3-6 A, approved".
Version 3 replaces the Suspended users section with the Users status and Devices status cards. It bounds both trees and adds the Admin role filter on Users. The card order stays the drawn default, and districts will rearrange the cards later (V2-3 A).
On 2026-12-06 the owner signed off version 3 as built. The build merged in PRs #356 to #363. Owner, in the main chat: "All A, Create a backlog ticket to add remembering column settings in all grids." The [record](workflows/fleet-status.md#version-3-sign-off--2026-12-06) quotes the three answers.

The shared entity kit built after this sign-off ([Shared entity kit](#shared-entity-kit-signed-off-2026-12-19)). Its [technical design](research/shared-entity-kit-technical-design.md) holds the plan.

Live check L4 passed on 2026-12-05 (PR #354). It read 2 users on the owner's domain, both active, and each compared total was equal.
The read-only user scope `admin.directory.user.readonly` answered HTTP 200 on his domain that day. The [credential record](portfolio/phase-3-google-credentials.md#enabled-capabilities) lists it.

### Shared entity kit (signed off 2026-12-19)

The [technical design](research/shared-entity-kit-technical-design.md) holds the plan and the card plan.
The owner placed the kit after the first fan-out slice on 2026-11-29. Owner, in the main chat: "2) After".

On 2026-12-06 the owner chose the kit, then OU-scoped access. Owner, in the main chat: "A".
The same day he chose option 1 of baseline questions Q1 to Q5. Owner, in the main chat: "A to all".

The design merged in PR #364, and the build merged in PRs #367 to #374.
PR #366 gave the users routes the device body cap at the edge.
Card EK-Q1 timed the kit and walked the browse steps in PR #375.
`main` was `7728d09` after the last build PR. The owner signed off the kit on 2026-12-19 ([sign-off](#jobs-drive-slice-and-entity-kit-sign-off--2026-12-19)).

Card EK-Q1 records the result in its [README](validation/entity-kit-timing/README.md): "All 14 timed operations pass the owner gate of 1,000 ms. The slowest p95 is 25.91 ms at grid page miss for devices. The browse walk finds no kit regression. Fifteen steps pass, and C12 matches every fixed count and sum. C14 and C15 fail the same in-sync request check before and after the kit."

The design rule was each p95 at most 1.10 times its before value ([design section 8](research/shared-entity-kit-technical-design.md#8-timing-method-q4)).
Amended after the build: on 2026-12-07 the owner set an absolute goal. Owner, in the main chat:

<!-- prettier-ignore -->
> Shit dont be so pedantic about response speed.  This is a utility, not a interactive game. Make sure we are tailoring out response goals appropriatly. If we are millisecond responses that makes me happy.

Each timed operation keeps a p95 under 1,000 ms. The 1.10 times rule records numbers only.

Two steps fail the same way before and after the kit. C14 and C15 fail the in-sync request check, because the row read lands after the sync ends. The row removal, restoration, count changes, marker, and navigation count pass on both commits.

The README records no NOT VERIFIED step. Its limits leave live Google writes, browser timing, and district scale unverified.

The design holds an "Amended after the build" note for each contradicted statement.
The [D14 record](superpowers/specs/2026-10-06-entity-cache-decisions.md) holds the amendment of 2026-12-06.
The new [add an entity checklist](research/shared-entity-kit-technical-design.md#14-add-an-entity) lists the steps for the next entity.

[Design section 11](research/shared-entity-kit-technical-design.md#11-gaps-for-the-s1-addendum) holds the S1 gaps.
Items 1 to 7 come from the design, and items 8 to 13 come from the build.
The Devices selection fence is recorded, not active.
The Users provider drops the late answers of an earlier person, and the Devices provider keeps them.

The S1 design addendum and its card plan come next (`docs/workflows/ou-scoped-access.md:72` at `dea8995`).

### OrgUnit-scoped access S1 (signed off 2026-12-11)

The [record](workflows/ou-scoped-access.md) and the [S1 design](research/ou-scoped-access-s1-technical-design.md) define the slice.

On 2026-11-30 the owner approved the screens of [OrgUnit-scoped resource access](workflows/ou-scoped-access.md) (gap G03) and answered its questions. Owner, in the main chat: "approve, all A for everything".
The shared entity kit merged on 2026-12-06, and the S1 design addendum merged on 2026-12-07 (OU6). On 2026-12-08 the owner answered the S1 questions and approved the added states 13 to 17 ([answers](workflows/ou-scoped-access.md#owner-answers--2026-12-08)). Owner, in the main chat: "Approve A all". The owner authorized the S1 build on 2026-12-06 ("A") and on 2026-12-08 ("Go ahead with this work").

PRs #382 to #385, #387 to #389, #391, #392, and #394 to #405 hold the S1 build.
`main` was `165e9aba` after the last S1 build PR.
The [timing record](validation/ou-access-timing/README.md) holds the S1 timing.
The scripted walk steps of the changed flows sit in `frontend-e2e/walks/70-ou-access-review.walk.ts`.

The live checks L1 to L3 are owed. The owner signed off S1 on 2026-12-11. Owner, in the main chat: "Yes, as built with the items below."
[The S1 sign-off section](workflows/ou-scoped-access.md#s1-sign-off--2026-12-11) lists the items of the sign-off.

### Google users slice S3 Attribute values (signed off 2026-11-28)

The [record](workflows/user-management.md) and its documents A and B define the workflow. The [design addendum](superpowers/specs/2026-11-16-user-management-design.md) holds the card plan.
The approved [user management mockup](ui/designs/2026-11-16-user-management.html) sets states 01 to 13.

PRs #249, #252, #254, #256 to #259, and #261 to #265 hold the slice S3 build.
PRs #255 and #260 record the owner's answers of 2026-11-25.
Two fixes merged before the sign-off. PR #267 keeps an uncertain value confirmation through a page reload. PR #268 keys each row of a value job page by its user and its attribute.
`main` was `87410bf` at the sign-off.

On 2026-11-28 the owner signed off the build. Owner, in the main chat: "1) sign off".
He named no change. Each item stays as the package recommended:

- Item 1: the details card lists the categories in alphabetical order. It stays as built.
- Item 2: the filter of a Text attribute matches part of the value, with the chip word `contains`. It stays as built.
- Item 3: the job page of a category job shows one table of changes. It stays as built.
- Item 4: the Columns panel of the rehearsal screenshot opened below its top rows. The owner's real-domain test checks it. A fix card follows only when the panel opens below its top rows.
- Item 5: Bulk Actions shows disabled while no user is selected. It stays as built.
- Item 6: Set attributes takes one attribute change for each run. It stays as built.
- Items 7 and 8: one wording card changes three texts. They are the footer of the category job page, five sentences of the grid and of Set attributes, and the number `2,500`. The owner approves its drafted strings before its release.
- Item 9: the same card removes the unused strings. No screen changes.

The sign-off accepts the drafted wording in the package's `owner-review-wording.md` as built: 138 strings and 31 defaults. The changes of items 7 to 9 apply on top.
Two examples follow. "Select one or more users to set attributes." showed under the toolbar until PR #299 removed it on 2026-11-30. "The request exceeds the size limit." shows on a refused preview.

On 2026-11-28 the owner approved the drafted strings W1 to W7 of the wording card for items 7 to 9.
The ask: "(new S3 wording) Approve W1 to W7, or edit any row. Reply `5 approve` or give the row and your text." Owner, in the main chat: "5 approve".
PR #276 merged the wording card as `6bba604`. These are the approved strings:

- W1: "No change needed. Google already holds these values."
- W2: "Campus Commander could not read the users from Google. Your changes are still here."
- W3: "Campus Commander could not read the preview. Select Retry."
- W4: "Cannot reach Campus Commander. Your changes are still here."
- W5: "Campus Commander could not read the job. Open the job to see the result."
- W6: the footer of the category job page reads `1–1 of 1 change`, without `Rows`.
- W7: the draft limit sentence writes `2,500`.

Rehearsal K28 (`t_d3a38306`) ran completion step 3 at `193e5a9` on admin-sdk-mock 0.4.0. All 16 steps passed.

This is the surface that stays unverified:

- Live Google and its real limits. Card K29 runs the live read-only check.
- A screen reader, keyboard-only use, and an automated accessibility run.
- Grants for one district, Google failures other than a deleted user, and the quota faults of the mock.
- A value preview request near the 64 MiB limit outside the tests of card K23b.

Three follow-ups sit in the `swe` board triage. None blocks slice S3:

- `t_a79d4e4a`: the rows of a value job with several attributes.
- `t_3fa09a19`: the lock and expiry races of the S2 category plan.
- `t_b0bd58a3`: an intermittent failure of the suite `phase3-auth-integration`.

### Google users slice S2 Custom attributes (signed off 2026-11-24)

The [record](workflows/user-management.md) and its documents A and B define the workflow. The [design addendum](superpowers/specs/2026-11-16-user-management-design.md) holds the card plan.
The approved [custom attributes mockup](ui/designs/2026-11-16-custom-attributes.html) sets states 01 to 12. The approved [range mockup](ui/designs/2026-11-18-custom-attributes-ranges.html) sets states 13 to 15.

PRs #230, #231, #237 to #240, #244, and #245 hold the slice S2 build.
PR #246 fixed the result count of one change before the sign-off.
`main` was `1d24673` at the sign-off.

On 2026-11-24 the owner signed off the build. Owner, in the main chat: "S2 Sign off".
He named no change. Each finding stays as the package recommended:

- Finding 1: the Jobs list and the job page name a category job as a device job. A fix card follows. The title takes the action of the category dialog: Create category, Edit category, or Delete category. The scope line takes the category display name. The operation table takes the result table of state 07.
- Finding 2: the editor shows the field errors and the range errors after the first press of Review changes. It stays as built.
- Finding 3: the saving step shows Accepted before Running. It keeps the true job status. A small fix card stops the step back from Running to Accepted.
- Finding 4: the editor adds the error "Each attribute needs a unique display name." for two rows with one display name (design change C2). It stays as built.
- Finding 5: the tab shows a Refresh button beside the info icon. It stays as built.
- Finding 6: not a defect. The struck text of a removal row measures 6.07:1 in the dark theme. Card `t_b7fb1a19` was withdrawn.
- Finding 7: Close and Escape both close the editor and discard an edited draft without a question. They stay as built.
- Finding 8: the activity badge keeps "1 job running" for a moment after the result shows. It stays as built.
- Finding 9: the saving step and the result of a delete keep the title "Edit category". A fix card shows "Delete category" there.
- Finding 10: the result counts read "1 Changes" for one change. PR #246 fixed it.

The sign-off accepts the drafted wording in the package's `owner-review-wording.md` as built: 75 strings and 18 defaults.
Two examples are "Each attribute needs a unique display name." in the editor and "The change could not be prepared. Try again." on review.

Two runs support the sign-off:

- Rehearsal K20 (`t_74e0be2d`) ran completion step 2 at `2e749d9` on admin-sdk-mock 0.4.0. All 14 steps passed.
- The walkthrough dry run `t_a7f6e22c` passed each step at `2e749d9` after four corrections of the guide.

This is the surface that stays unverified:

- Live Google and its real limits. Card K29 runs the live read-only check after slice S3.
- The Failed view of state 07, and the Jobs page of a failed or a cancelled category job.
- Two saves at the same time, the 24-hour expiry of the category cache, and quota faults.
- Screen reader and keyboard-only use beyond the focus return after Close.

Two follow-ups sit in the `swe` board triage. None blocks slice S2:

- `t_1d07d698`: the interim range defaults of card K19.
- `t_aa0fa4f5`: a race between the attribute columns and the grid start on the Users grid.

### Google users slice S1 Browse users (signed off 2026-11-18)

The [record](workflows/user-management.md) and its documents A and B define the workflow. The [design addendum](superpowers/specs/2026-11-16-user-management-design.md) holds the card plan.
The approved [users mockup](ui/designs/2026-11-16-user-management.html) sets the screens of slice S1.

PRs #210 to #224, #226, #227, and #229 hold the slice S1 build and its records and designs.
They also hold the live checks L2 to L4 and the pin of admin-sdk-mock 0.4.0.
PRs #232, #233, #234, and #235 fixed the findings of the rehearsal and the dry run.
`main` was `55893cc` at the sign-off. PR #235 then released the Jobs page wording that the sign-off approved.

On 2026-11-18 the owner signed off the build. Owner, in the main chat: "sign off".
He named no change. Each finding stays as the package recommended:

- Finding 1: the Jobs page named a user job as a device job. PRs #234 and #235 fixed it. A user job now reads, for example, "4 users read" and "All users". The Entity type filter offers User.
- Finding 2: a keyboard user did not reach a move control in the Columns panel. PR #232 fixed it. A row shows its move controls only while it has keyboard focus or the pointer.
- Finding 3: the categories sort by display name. The approved screens show Student information first. The order stays as built.
- Finding 4: the Columns panel keeps the approved width of 258 px. It shows no pin or move control at rest.
- Finding 5: the band stays absent. PR #299 removed the selection notes on 2026-11-30 (Fleet Status answer N1). State 01 draws the band "Select one or more users to set attributes."
- Finding 6: the details page disables Next user on a direct link. It shows a "Read from Google" age line for a stale or a removed user. It shows the raw key of an unknown attribute.
- Finding 7: a text attribute filters with Contains only, as baseline default 4 states. State 13 draws "Homeroom is: 999", and the build shows "Homeroom contains: 999".
- Finding 8: not a defect. A column that a second Columns panel session adds before a shown column moves the shown column out of view. Diagnosis `t_33268e7d` proved it.
- Finding 9: the application edge refused a direct link or a reload of a Users page. PR #233 added the Users pages to the edge.

The sign-off accepts the drafted wording in the package's `owner-review-wording.md` as built: 73 strings and 18 defaults.
Two examples are "Refresh started for 4 users. Rows update as Google answers." in the status bar and "Google no longer returns this user (since {time})." on the details page.

Four runs support the sign-off:

- Rehearsal K12 (`t_589fc48b`) ran completion step 1 at `8a18abe` on admin-sdk-mock 0.4.0 with 6,703 users.
- The walkthrough dry run `t_3bb1e49f` passed each step at `8a18abe` after one correction of the mock commands. It also verified a person with View users alone.
- Diagnosis `t_a3724210` found that a drag moves a column. The keyboard did not reach a move control (finding 2).
- Diagnosis `t_33268e7d` closed finding 8 and found finding 9.

This is the surface that stays unverified:

- Live Google. Card K29 runs the live read-only check after slice S3.
- Firefox, WebKit, a screen reader, and browser zoom. The runs used Chromium at 1440 x 900.

Nine follow-ups sit in the `swe` board triage. None blocks slice S1:

- `t_23ef7d0e`: remove the untrusted test role of K5.
- `t_33fc720d`: inherited abandon races and SQL read grants (from K8).
- `t_ff0c9e54`: drop the temporary outsider test role (from K8).
- `t_28aa0be8`: align the users feed fixtures with the deferred Jobs gate (from K9).
- `t_c8e9410d`: verify the response order of Devices rows and selections (from K10).
- `t_b8097415`: scope the Refresh locators of the Job detail test during recovery (from K10).
- `t_50ae5233`: the non-blocking review follow-ups of K11.
- `t_6a0f45fc`: admin-sdk-mock keeps a restored user out of its user list until an index flush.
- `t_14e5bb4e`: two users specs write screenshots to a folder that `.gitignore` does not cover.

### Batch update through export and import (record proposed 2026-10-26)

The [record](workflows/batch-update-export-import.md) and its [technical design](research/batch-update-export-import-technical-design.md) define it.
The record quotes the owner's answers D1 to D4 and his import modes direction (D5).
It also quotes his answers on the defaults and the universal job cancel (D6).

He signed off the cancel slice on 2026-10-28.

Version 4 of the CSV slice mockup applies the UI changes of 2026-10-28 and two polish rounds.
The owner approved it on 2026-10-28: "This is perfect. Please go ahead and execute on this."
The [mockup](ui/designs/2026-10-28-device-export-import.html) and its [notes](ui/designs/2026-10-28-device-export-import-notes.md) set the screens. A design addendum comes before the build cards.

The universal job cancel is built. The owner signed off the CSV slice on 2026-10-30. Owner, in the main chat: "sign off".
The sign-off accepts the 124 drafted strings of the package's `owner-review-wording.md` as built.

Rehearsal XQ1 (card `t_dabeb6f5`) passed steps 1 to 9 at `1d6bc38`, on a review build whose worker it patched.
PR #184 fixed that review build worker, and PR #185 fixed the status chip of a partial job.
The dry run (card `t_6cc7c0df`) then passed every walkthrough step at `c734ada`, on the review build as it ships.
Finding 7 held in both runs. On 2026-12-03 the owner chose one job for each import execution (IMP-2). PRs #337, #338, and #339 built it, and Execute now creates one job named Import changes.

PRs #189 to #200 and #203 to #207 built the Google Drive slice from its [design addendum](superpowers/specs/2026-10-30-device-drive-slice-design.md). The owner signed off the Drive slice on 2026-12-19 ([sign-off](#jobs-drive-slice-and-entity-kit-sign-off--2026-12-19)).
The live Drive demonstration stays open for a later owner session. A live Google Sheet export creates a Google file.

### Cancel pending work on any job (signed off 2026-10-28)

The [record](workflows/batch-update-export-import.md#cancel-pending-work-on-any-job-d6) section defines the cancel rules.
The [design addendum](superpowers/specs/2026-10-26-job-cancel-design.md) and the approved [mockup](ui/designs/2026-10-26-job-cancel.html) hold the design.
The owner approved the mockup on 2026-10-26 with "Thats fine."

PRs #143 and #144 hold the records and the designs.
PRs #146 and #148 to #153 hold the build, and PR #154 holds the singular forms.
`main` was `d6a482f` at the sign-off.

On 2026-10-28 the owner signed off the build.
He asked "What do 2 and 6 reresent?" and then replied: "Agreed I sign off on that."
He named two changes: finding 2, the Refresh all count, and finding 6, the command job banner.
PR #157 built them with the wording that the owner approved. Owner: "approve changes 2 and 6".

The sign-off accepts these defaults as built:

- Record engineering default 15: a Sheet export offers no Cancel pending work after its Sheet write starts.
- Record engineering default 16: Manage jobs includes the job visibility of View jobs.
- Record engineering default 17: a cancelled job with a failed or Unknown operation raises the Jobs attention dot.
- The control reads "Cancelling…" and stays disabled while the request travels. The dismiss button, Escape, and a click on the scrim still close the question, and the request continues.
- A click on the scrim outside the question closes it, as Escape and the dismiss button do. No request starts.
- The request is not optimistic. The banner and the disabled Cancellation requested control show after the server answers and the page reads the job again.
- A refused request closes the question and shows an alert above the identity card. After a 404 or a 409, the page reads the job again. The next request clears the alert.
- Focus returns to the control when the question closes. A job that ends at once moves focus to Refresh. A job that no longer exists moves focus to Back to jobs.
- The question shows the live counts while it stays open. A page stops updating when the browser already holds six connections to the app (finding 7). PR #181 fixed finding 7.
- While the page reports offline, Cancel pending work stays available on the cached job, and Refresh is disabled. A request then shows "Cannot reach Campus Commander. Cancel did not start."
- The running question names "confirmed status changes" for a status job and "confirmed commands" for a command job. PR #154 changed four sentences to the singular form for a count of 1.

The sign-off accepts the drafted wording in the package's `owner-review-wording.md` as built: 18 items and 11 defaults.
Two examples are "This job no longer exists." for a missing job and "Cancellation stopped 1 operation before it reached Google." for a single operation.

Findings 1, 3, 4, and 5 stay as built.
PR #156 fixed finding 7 at the edge (card `t_82e670d2`), and revert PR #165 reopened it.
PRs #177, #178, and #181 fixed finding 7. A visible tab holds one live connection, and a hidden tab holds none.

Three runs support the sign-off:

- Rehearsal CQ1 (`t_75a718b3`) cancelled a queued job and a running job of each kind on admin-sdk-mock 0.2.0 at `e90a14a`. Steps 1 to 6 and step 8 passed, and step 7 is partial because no cancelled job held an Unknown operation.
- The walkthrough dry run `t_5d39b795` found finding 7 and needed five guide corrections, which the eng-lead applied.
- The diagnosis `t_8e0b269a` reproduced finding 7 with four tabs and saw the page recover when two tabs closed.

This is the surface that stays unverified:

- An Unknown operation of a cancelled job keeps Reconcile. Tests cover it with test answers.
- Live Google writes. The test domain holds no ChromeOS device.
- A person with Manage jobs alone in the review environment. The CQ1 observer held View jobs as well.
- A cancelled job with only Expired outcomes, and no attention dot. Follow-up `t_5c4cabd1` adds stored-row checks.
- A request that reaches a running write job after its last operation left the worker. CB2 test S8 covers the rule.
- Recovery of a lost worker run that holds a cancel request. CB2 test S5 covers it.
- The validation, export, and import jobs and record engineering default 15. The CSV slice builds them.
- The Chromium end-to-end suites at `e90a14a`. CQ1 did not run them.
- Dark theme, Firefox, WebKit, a screen reader, 200 percent text zoom, and a 320 px width. CQ1 used Chromium at 1440 x 900 in the light theme.
- Parts of the walkthrough: the Cancelling… label, the counts in an open question, the 5-day expiry, and the attention dot of an Unknown operation.
- The Cancellation requested banner on a refresh job.

Three follow-ups sit in the `swe` board triage. None blocks this build:

- `t_0790df3f` (CB3): the test of a failed cancel read never checks that the worker keeps sending after that read.
- `t_5c4cabd1` (CB6): the attention and running-count tests use fixed database answers.
- `t_a9905796` (CF1): the browser fixture of PNG 07 lists REF-001 before newer jobs and shows 3m 00s, not 2m 58s.

### Update device fields (signed off 2026-10-22)

The Update device expansion is the next workflow after the step 5 first build.
The [Update device fields record](workflows/update-device-fields.md) defines it. The owner confirmed that record on 2026-10-21.

On the evening of 2026-10-21 the owner approved the Update device fields screens:

<!-- prettier-ignore -->
> Yea These screens are fine. I agree we can leave asset tag off of the bulk update.  We will be doing in-grid editing as well as individual device update like you show in the screens. That is the correct place to set asset tag. As well as import and export for bulk edit. If you dont know about that there should be sone notes.

Asset tag leaves the bulk Update device. The approved mockup is [2026-10-21-update-device-fields.html](ui/designs/2026-10-21-update-device-fields.html).
The owner places Asset tag in in-grid editing and the individual device update.
The owner names three later workflows: in-grid editing, the individual device update, and import and export for bulk edit (gap G16).
These workflows are direction, not authorization to build.

On 2026-10-22 the owner tried the review build at `c92e0ba`.
The owner then signed off the Update device fields workflow. Owner: "Signed off".

The sign-off accepts the drafted wording and these defaults as built:

- The organization unit picker shows the device count without "Current: N organization units".
- Review and the job page order rows by the internal device ID.
- The picker and the job page keep their small layout differences from approved screens 03 and 09.
- Asset tag stays off the bulk sheet.

PR #106 aligned three items with approved screens before the sign-off: the step 5 review tables, the organization unit scope sentence, and the Schools tree behavior.

The update leaves these follow-ups. None is scheduled:

- The "Current: N organization units" count needs a new read of the selected devices' units.
- An unparseable confirmation entry stays in tab storage.
- A Confirm sentence can read "on 0 devices".
- Long email addresses break inside a word in the Review table.
- The capability label "School OU references" also serves the device picker.
- An organization unit tree above 10,000 units answers unavailable.

Live device writes stay unverified. The test domain has no ChromeOS device (read-only check on 2026-10-22).

### In-grid editing and the single-device update (signed off 2026-10-24)

The [in-grid editing record](workflows/in-grid-editing.md) defines this build.
The owner confirmed the record on 2026-10-23 with "Confirmed: build it as written".
The owner approved the mockup the same day with "Yea go ahead with this visual design".

The build merged at `1e5f9d3` in PRs #126 to #141.
On 2026-10-24 the owner signed off the build. Owner: "I sign off."

The sign-off accepts these defaults as built:

- Asset tag is set in the grid and on device details. It stays out of the bulk Update device sheet.
- "Save changes" with one pending change creates the job directly, with no Review and Confirm step. This is the owner's exception to UI-07.
- A conflict blocks Save changes until the person keeps the current value or keeps the draft.
- A duplicate Asset tag warns and does not block.
- The edit route accepts 98,304 bytes. The selection preview and confirm routes keep 4,096 bytes.

IQ1 rehearsed the seven completion steps on admin-sdk-mock 0.2.0 in 45.0 seconds with 44 screenshots.
Live device writes stay unverified. They need explicit authorization and an enrolled test device.

Three design gaps stay recorded in the workflow record:

- No drawn in-cell editor for Annotated location, Annotated user, or Notes, and no drawn Clear value cell. The editors are built.
- No drawn duplicate Asset tag warning. The warning appears on Review.
- No drawn "Update device" button without permission. The build uses the disabled-with-a-note pattern from `docs/ui/rules.md:73`.

Four follow-ups from review sit in the `swe` board triage. None blocks this build:

- Classify a missed S13.refresh interleaving as Not verified.
- Preserve focused regression coverage for the review session configuration.
- Check bulk sheet focus when reduced motion is enabled.
- Isolate the U6 test runner and align its unchanged-row fixture.

### Step 5 device commands (first build signed off 2026-10-22)

On 2026-10-21 the owner approved the step 5 screens: "That looks good".
The [device commands record](workflows/device-commands.md) holds the approved composition and the wording defaults.
The owner also gave this direction. Owner: "I also want to give the hint now that update device needs to be expanded to include the other editable fields."
The step 4 record excludes four fields: org unit, asset ID, user, and notes (`docs/workflows/update-device-annotated-location.md:196`).

On 2026-10-22 the owner signed off the step 5 first build.
Question: "Step 5 (Reboot, Disable, Re-enable from Bulk Actions): do you sign it off?"
Answer: "Signed off as built".
The sign-off accepts the drafted wording and the defaults of the review package as built: "already active" for Re-enable, Google's raw reason code on a refused command row, the `0s` duration, the two-line Disable review title, the "Status change" column, the error color of the failure reason, "Awaiting devices" for a waiting Reboot job, and "All updates confirmed" on the Jobs page.

The step 5 first build leaves these follow-ups. None is scheduled:

- The expired Latest activity line names no device.
- The offline note names Update device.
- The note band style differs from PNG 10.
- Status sorts by the raw Google value.
- The selection checkboxes stay enabled without a bulk action.
- No database check limits `google_status`.
- A B5 test fixture still stores status 0.

Live device writes stay unverified. The test domain has no ChromeOS device (read-only check on 2026-10-22). A live check needs an enrolled test device and the owner's authorization (risk DEVICE-01 of the design).

### Wipe user data, Powerwash, and Deprovision (second build signed off 2026-10-23)

The [record](workflows/wipe-powerwash-deprovision.md) defines this build.
On 2026-10-23 the owner signed off the step 5 second build.
Question: "Wipe user data, Powerwash, and Deprovision (the three destructive device actions): do you sign them off?"
Answer: "Signed off as built".
The sign-off accepts the drafted wording and these defaults as built:

- Change status shows the Deprovision line "5 of 6 selected devices are active or disabled." after the reason choice. PNG 05 shows the line before the choice. The reason choice prepares the preview at once.
- A job whose commands all expired shows the job chip Failed.
- The Wipe user data button reads "Send Wipe to N devices". The option, the titles, and the job name the action "Wipe user data".
- The typed phrase is case-sensitive. The phrase "powerwash" keeps Send disabled.
- A Google `CANCELLED` command settles Failed with "Google cancelled the command." This covers Reboot too.
- Waiting and Unknown command rows show the Google expiry. Reboot rows show it too, and the first build's Reboot job page showed none. Wipe user data and Powerwash rows add "No result in 30 days" after the watch window.
- A new reason discards the old Deprovision preview. A switch to another action and back keeps the reason. Review and Confirm clear the typed phrase on entry. A phrase of spaces alone shows the mismatch error.
- The drafted wording in the review package's `owner-review-wording.md`.

The second build leaves these follow-ups. None is scheduled:

- Security: four read call sites in `api/src/app/devices/device-actions.controller.ts` skip the action callbacks on the nullable-sync fallback. Future connection-removal work must keep these reads fail-closed.
- After a 403 or a permission change, the sheet shows the step 5 permission note. It names `devices:commands` for Wipe user data and Powerwash. It names `devices:status` for Deprovision. The permission checks stay correct.
- A Reboot row that settles Unknown after its watch window shows no sentence.
- Every reported command result other than SUCCESS settles Failed, an unspecified result included.
- The inventory does not keep the deprovision reason that Google stores.
- The F2 activity mock omits `recent.nextExpiryAt`. The reason-change fixtures reuse one preview ID across reasons. api-e2e holds no Disable or Re-enable case. admin-sdk-mock returns no `IGNORED` result.
- The [record](workflows/wipe-powerwash-deprovision.md) still calls the mockup and the DEVICE-01 update pending. `docs/portfolio/02-domain-model.md:83` lists a cached deprovision reason that the inventory does not hold.

Live device writes stay unverified. The test domain has no ChromeOS device (read-only check on 2026-10-22).

### Device update record (signed off 2026-10-20)

The owner authorized development order step 4 after the device browsing sign-off. The owner chose the first device edit: "Update the annotated location".
Step 4 builds that edit on selected devices through preview, confirmation, a job, and visible results.
The owner chose to build the jobs UI as part of this first edit. The [owner decisions of 2026-10-16](workflow-gaps.md#owner-decisions--2026-10-16) record the jobs scope.
The [workflow record](workflows/update-device-annotated-location.md) defines this edit and the jobs UI.
Before the sign-off, the owner named three changes on 2026-10-20: 8-hour sessions, a bulk action side sheet, and Material 3 dropdown buttons with Refresh Selected and Refresh Domain.
PRs #62, #63, #65, #66, and #67 built them.

### Device browsing record (signed off 2026-10-16)

Source: development order steps 2 and 3 below, and owner decisions on 2026-10-05.
The owner authorized implementation on 2026-10-05, after the workflow record.

The slice reads data only. It covers the device grid, typed filters, device details, battery health, and the designed states.
Battery health uses Google's classification. The owner added grid tools, paging, server-side selection, and grouping on 2026-10-05.
On 2026-10-06 the owner authorized per-device freshness as infrastructure under this workflow, on branch `codex/entity-cache`.
The [entity cache record](superpowers/specs/2026-10-06-entity-cache-decisions.md) holds the confirmed decisions. It is not a new workflow.
On 2026-10-07 the owner requested a Google batch service for the entity sync job, on branch `codex/batch-service`.
The [batch service record](superpowers/specs/2026-10-07-google-batch-service-decisions.md) holds the confirmed decisions. It is not a new workflow.
On 2026-10-15 the owner requested admin-sdk-mock setup for this project, on branch `codex/admin-sdk-mock`. The mock is development infrastructure under this workflow. It is not a new workflow.
On 2026-10-16 the mock presents `Easton Consulting` on `easton-consulting.com` with the `medium` tier by default, on branch `codex/easton-review-tenant`.
The School column, Bulk Actions, and every device change are excluded.
Inspect the [linked Figma frames](workflows/device-browsing.md#design) before implementing each screen.
Use focused `codex/` branches. Do not merge without owner authorization.

## Authorized build: job fan-out and fan-in

On 2026-11-29 the owner directed parallel fan-out and fan-in for every job. Owner:

<!-- prettier-ignore -->
> NO job should be blocking. All jobs can run side by side.

The [fan-out direction record](research/job-fan-out-fan-in-direction.md) quotes him in full and holds the gap analysis. The owner signed off the first slice on 2026-12-04 ([its section](#job-fan-out-and-the-single-import-job-first-slice-signed-off-2026-12-04)). On 2026-12-02 the owner ruled that no job waits for another job. The [direction record](research/job-fan-out-fan-in-direction.md#owner-rulings-during-the-build--2026-12-02) quotes him, and [its IMP-2 section](research/job-fan-out-fan-in-direction.md#owner-ruling-on-the-import-execution--2026-12-03) quotes his ruling of 2026-12-03. Records written before card B9 describe the old device write path, and the fan-out design replaces those parts. Their `017-jobs.sql` line citations name the file before card B10f split it.

It replaces the single write slot. The owner answered its decisions O1 to O5 the same day. He answered the seven questions of the [design addendum](superpowers/specs/2026-11-29-job-fan-out-fan-in-design.md).
He then authorized the build. The direction record quotes his words. The addendum card plan (section 16) carries the build.

The shared entity kit starts after the first fan-out slice (owner answer "2) After", 2026-11-29).
The application data layer stays in the `deployment` project for now (owner answer "8) later", 2026-11-29).

<!-- prettier-ignore -->
> 2) After
> 8) later

## Recorded, not active

[Add a platform user and assign access](workflows/platform-access.md) holds the owner's access decisions through 2026-10-05.
The workflow file is the only description of those decisions. Do not restate them here.
The remaining items are screen compositions and control details. Settle them against Figma when that workflow is built.
Implementation of platform access is not authorized.

Saved column layouts left this list on 2026-12-09. The owner asked for a backlog item on 2026-12-06.
The Fleet Status sign-off records the request. PR #390 built the layouts for the Devices and Users grids ([GRID-01](ui/patterns.md#entity-grid)).

The Devices selection fence left this list on 2026-12-14. PR #428 made the Devices provider drop the late answers of an earlier person.

On 2026-10-05, the owner warned against designing "curtains for a dog house."
Ask the owner only about decisions that are expensive to change or that block the next buildable step.
Choose sensible defaults for other details during implementation and record them in the workflow.

The documentation reset was committed and pushed as `a19acd0`. Do not repeat the documentation audit.
Do not require resolution of all 27 gaps before progress.
Exclude feature removal, broad qualification suites, branch merges, Jira synchronization, and deferred infrastructure work.
Existing code remains available for inspection. Its existence does not settle product choices.

## Standing constraints

- This is greenfield development. It is not in production anywhere. Development data is disposable. Any change can happen in any order, without regard to customer impact.
- Phases organize development. They are not a customer upgrade journey.
- Do not add cross-phase migration, legacy compatibility, or development-data preservation work.
- Defer new backup, restore, deployment-matrix, and capacity projects until a usable product requires them.
- Preserve authorization and credential protection.
- Reuse the approved Easton read-only fixture within the [recorded boundary](portfolio/phase-3-google-credentials.md#standing-test-authorization--2026-09-17).
- Do not require an Education domain or populated collections for ordinary API plumbing.
- Keep real credentials out of the simulated client-review environment.
- Do not merge branches or remove existing application features without owner authorization.

## Development order after the reset

This order replaces execution by historical phase checklist. It does not silently resolve the product questions below.

1. Resolve the access and navigation decisions in G01–G07 before changing those workflows.
2. Use the existing administrator access and connection to build the first usable device browsing workflow.
3. Demonstrate device filtering, battery health, and details against the linked Figma designs.
4. Add selection and one agreed device edit through preview, confirmation, a job, and visible results.
5. Expand device actions and CSV workflows after resolving their specific open decisions.
6. Reuse the working interaction patterns for Google users, OUs, and groups, in that order.
7. Define Fleet Status and reports before implementing them.
8. Schedule deferred operational work when an actual deployment or release requires it.

Product decisions about adding other administrators do not require rebuilding the existing single-administrator foundation.
Read-only device work does not depend on school creation, invitations, or completion of every historical Phase 3 gate.
Device-specific Google scopes and method support still require verification before real provider access.
The existing test authorization does not include device writes.

Steps 2, 3, and 4 are complete. The owner signed off device browsing on 2026-10-16 and device update on 2026-10-20. The owner signed off the step 5 first build on 2026-10-22. The owner signed off the Update device fields workflow on 2026-10-22. The owner signed off the step 5 second build on 2026-10-23. Later steps require their own authorization.
Keep one workflow active. Finish its usable result before expanding the feature surface.

## How to choose and finish a task

Name the user task, its source, the relevant design, and its exclusions before implementation.
Use a short workflow record in the format from [the documentation entry point](README.md#small-workflow-format).
Routine implementation details do not require another permission request.
Ask about missing product behavior only when it affects the current task.

Demonstrate the actual interaction and run checks appropriate to the change.
Do not treat passing tests as visual approval or create a release qualification project for a small UI change.
Do not keep repeating completed checks without a new change, failure, or unresolved concern.
Report what changed, the demonstration, the checks, and material limitations.

## Implementation and historical status

Phase 1 is closed. The owner accepted Phase 2 as it was.
Phase 3 has substantial implementation, but the owner rejected its UI and disputes parts of its product scope.
No phase acceptance or feature approval follows from this audit.
Historical builds, PRs, reports, and Jira statuses remain point-in-time records.
Use the working Git revision when describing current source. Do not describe an older published candidate as current UI.

## Job execution redesign (signed off 2026-12-19)

Status: on 2026-12-11 the owner approved the [job execution technical design](research/job-execution-technical-design.md). Owner: "That is correct go ahead".
Slices 1 to 13 of [design section 14](research/job-execution-technical-design.md#14-delivery-slices) are merged. The owner signed off the redesign on 2026-12-19 ([sign-off](#jobs-drive-slice-and-entity-kit-sign-off--2026-12-19)).

Source: the owner's job concept, his decisions A to F, and his eight answers, all of 2026-12-11.
[Design section 2](research/job-execution-technical-design.md#2-owner-sources) quotes each one.
The owner placed Jobs before Audit planning. Owner:

<!-- prettier-ignore -->
> Before we move on to audit we need to get Jobs squared away.

Design: the [technical design](research/job-execution-technical-design.md) holds the backend.
On 2026-12-13 the owner approved the [job schedule mockup](ui/designs/2026-12-13-job-schedule-notes.md) (gap G28). His answer: "all recommended". On 2026-12-14 the owner ruled that a pending record shows the approved [stale cell marker](ui/designs/2026-12-12-stale-cell-marker-notes.md) ([design section 13](research/job-execution-technical-design.md#13-open-items)).

Replaces: the [fan-out design addendum](superpowers/specs/2026-11-29-job-fan-out-fan-in-design.md) and the job sections of the [architecture](portfolio/03-architecture.md), where they conflict.
[Design section 15](research/job-execution-technical-design.md#15-superseded-designs) lists the replaced parts.

Exclusions:

- Audit planning. It started after the Jobs work. The owner signed it off on 2026-12-21 ([sign-off](workflows/audit.md#owner-sign-off--2026-12-21)).
- The schedule start flow of user attribute updates. No approved frame draws it (gap G28).
- Smart sync, the rule-based dynamic lists. The owner placed it after v0 (gap G29).

Completion:

1. Every job type of [design section 7](research/job-execution-technical-design.md#7-job-types) runs on the pattern of design section 6.
2. The slices of [design section 14](research/job-execution-technical-design.md#14-delivery-slices) merge.
3. The owner signs off the redesign.

### Jobs, Drive slice, and entity kit sign-off — 2026-12-19

On 2026-12-19 the owner signed off three areas as built. They are the job execution redesign, the Google Drive export and import slice, and the shared entity kit.
The sign-off package asked two questions. Owner, in the main chat: "1) A 2) A".
The owner chose answer A to both questions:

- Question 1: accept the three areas as built. This covers defaults D-1 to D-5, behaviors B-1 to B-8, and the 109 screen strings of the package. The follow-ups stay in the backlog.
- Question 2: sign off the Drive slice now, and run the live Drive demonstration in a later owner session. A live failure becomes a fix card.

`main` was `c9c3e69` at the sign-off. PR #475 merged the Jobs branch into `main`. Fixes FX-1 to FX-7 followed in PRs #476 to #482.

The sign-off accepts these defaults:

- D-1: before Google connects, both Job settings tabs show the `Connect Google customer` link. Above it they show `Connect your Google Workspace account before saving these settings.`
- D-2: three older focus items stay known items: F4a, F4b, and F6. Follow-ups FU-1 and FU-2 fix them.
- D-3: device writes by a person who is not a platform administrator wait for OrgUnit-scoped access S2.
- D-4: Campus Commander creates the two sync schedules when Google connects. Full device sync runs every day at 2:00 AM Eastern Time. Full user sync runs every day at 3:00 AM Eastern Time.
- D-5: before Google connects, the Schedules tab of the Jobs page shows `Schedule state is unavailable.`

Behaviors B-1 to B-8 stay as built.
The sign-off accepts the 109 screen strings of the package as built.
Two examples follow:

- The Repeat card of When to run: `Each run starts this job again.`
- The Jobs grid after a Sheet export: `Google Sheet ready`

These known items stay recorded:

- F4a: Recheck leaves focus nowhere (D-2).
- F4b: Continue to confirmation leaves focus nowhere (D-2).
- F6: the 320 px grid checkbox takes no pointer click (D-2).
- An invitation cannot grant a device action. Device writes of a person who is not a platform administrator wait for OrgUnit-scoped access S2 (D-3).

Three qa runs support the sign-off. Each ran on admin-sdk-mock 0.6.0, tier `medium`, with no live Google call:

- Rehearsal `t_403e2b5c` ran 17 steps at `75215dd`. Fixes FX-1 to FX-4 (PRs #476 to #479) followed it.
- Re-check 1 (`t_6ee60a34`) ran at `5f8bfe8`. Fixes FX-5 to FX-7 (PRs #480 to #482) followed it.
- Re-check 2 (`t_55e51f61`) ran at `c9c3e69`. It found no failure.

This is the surface that stays unverified:

- The Drive Picker import and every live Google Sheet path. The live Drive demonstration covers them.
- WebKit and a real screen reader session.
- Cancel states 05 and 06, the skip of an overlapping run, and a clock change. The mock does not produce them.
- The stale marker on the organization unit field. Its browser test passed in CI.

The live Drive demonstration stays open for a later owner session. It runs the Picker import and a live Google Sheet export on the owner's domain.
A live failure becomes a fix card.

These follow-ups stay in the backlog:

- FU-1: Recheck returns focus to Bulk Actions. A step change in the device sheets focuses the new step heading (F4a, F4b).
- FU-2: the Devices grid body keeps a usable height at 320 px. The scroll bar then leaves the first row visible (F6).
- FU-3, security backlog: a scheduled export of a person with OrgUnit-scoped access checks no device scope at each run start. The approved schedule notes say that each run skips the devices outside the scope.
- FU-4: the job page of a refused scheduled run names a Google refusal (B-1). No Google call happened.
- FU-5: Kestra ends the flows of a refused run as FAILED. The run record and the paused schedule stay correct.

## Audit records and entity history (signed off 2026-12-21)

The [record](workflows/audit.md) and the [technical design](research/audit-technical-design.md) define the area.
The [feature map](feature-map.md#v0-order) holds the order of the v0 areas.
Audit planning (G23) was the first v0 area after the job execution redesign. The owner asked for a planning session before any Audit build.
His Audit statement of 2026-12-10:

<!-- prettier-ignore -->
> The audit is a record of any changes made to an entity. What changed, who changed it, when it was changed. This will also record platform changes. Who logged in/out. Who gave permissions to whom. Who made any platform changes.  As you can see without a strong system archetecture this data can absolutly blow up. We will need to make a robust design and avoid fast naive implementations.  Most likle for entity changes. We will need an index of entities to jobs.  Since we never delete the results of the jobs(they are stored as flat files) if we need to recover the history of a device we can rebuild it from the job files.  No need to duplicate data.  The index stays in postgress so we can present a list of jobs that changes the device along with any data we keep on the job in postgress. Then for details we get that from the job file.  This is just off the cuff thinking. When it is time to do this work we can have a planning session to assess our options. That time isnt untill the current inflight work is done.

His statement on the Audit permission, 2026-12-10:

<!-- prettier-ignore -->
> we explained what audit means. Someone with audit access can see job results and security events. think of it as a platform wide read-access

His design proposal of 2026-12-19, in the planning session:

<!-- prettier-ignore -->
> Check my idea.  In reality when it comes to entity changes the job table is the durable record.  We need to have a quick lookup to know what device was changed by what job. That index is just a DeviceId to JobId lookup table.  Plus we need to record platform actions.
> So three tables: The Job Table, The DeviceToJob Index, and platform actions table.  We use these three to build the audit table.
> The jobs table should have a record of who, job type, when, and results(x success, x failure, etc) The index gives us a way to show on the single entity view what jobs changed it. Those link to the single job view.  We also have a button to create a report show the change details for that entity.  If we ever need to see specifics like what values were changed those come from the files from the job saved to disk.
>
> So on the audit list we show a list of Jobs and platform actions. Filters allow for ( jobs or actions), jobs by entity type, jobs by entity ID, by date range,  by job owner, by action type.

His answer to the eng-lead check, 2026-12-19:

<!-- prettier-ignore -->
> Go, and the suggestions are correct.  plus adding the entity type to the lookup is ok.  On the note of the disapearing "WHO" I initially spected out that all delete need to be a soft delete. No hard deletes from the tables. This allows us to always have the data of what action happened and when.
>
> We will add an archive action for jobs(their files) and entity index to do in the future. So we retain the last 2 years of data hot then if they go past that we lets them know they will have to wait while an async process rebulld the audit history form the archive. Possibly even soft deletes are removed from the main table and moved to an archive table.

The workflow record is [Audit records and entity history](workflows/audit.md). Status: owner-confirmed on 2026-12-19 and signed off on 2026-12-21.

### Audit records and entity history sign-off — 2026-12-21

On 2026-12-21 the owner signed off the Audit build. The [sign-off section](workflows/audit.md#owner-sign-off--2026-12-21) quotes the three questions, the chosen answers, and the four owner replies verbatim.

Both hold conditions were met. PR #506 merged the cancel fix. PR #507 merged the speed check scripts under `deployment/postgres/perf/audit/`.
At two years of high volume, about 158,000 Audit records over about 1,040,000 index rows, every filtered page read had p95 under 300 ms in the database, and every API page read was under 500 ms.

The build is PRs #484 to #505, the Audit edge routes (#503), and the built UI/UX review fixes (#505). The qa rehearsal passed steps Q1 to Q12.

These known items stay recorded:

- The screen reader item is NOT VERIFIED. The accessibility tree is attached.
- The soft-delete class of a job without an execution was proved in SQL only. Its client path is NOT VERIFIED.

These follow-ups stay open:

- Card `t_3b55b5b4` is parked. It moves the Jobs list to the AG Grid server-side row model.
- The Audit page has no browser page cache.

## OrgUnit-scoped access S2 and S3 (signed off 2026-12-24)

The [record](workflows/ou-scoped-access.md) defines the workflow and its [slices](workflows/ou-scoped-access.md#slices). The [technical design](research/ou-scoped-access-technical-design.md) and the [S2 and S3 design](research/ou-scoped-access-s2-s3-technical-design.md) hold the contracts.
The [feature map](feature-map.md#v0-order) holds the order of the v0 areas.
OrgUnit-scoped access S2 and S3 (G03) was the next v0 area after Audit records and entity history.
S1 was signed off on 2026-12-11 ([S1 sign-off](workflows/ou-scoped-access.md#s1-sign-off--2026-12-11)).

- S2 adds the write scope: preview exclusions, the OU picker, the move rule, import validation, and the per-item check at each batch claim.
- S3 adds job visibility and cancel by scope, with Job Read and Job Manage.

### OrgUnit-scoped access S2 and S3 sign-off — 2026-12-24

On 2026-12-24 the owner signed off S2 and S3. The eng-lead asked four questions in the main chat, and the owner gave one answer to all. Two questions concern this area:

1. "Do you sign off OU access? One known problem would follow separately: the Jobs list, bell and Audit show cancelled and unknown results as failed."
2. "Should technicians be able to use Reconcile on their own jobs? I recommend yes."

Owner, in the main chat: "yes to all".

The [sign-off section](workflows/ou-scoped-access.md#s2-and-s3-sign-off--2026-12-24) holds the build PRs, the rehearsal, the accepted texts and defaults, and the known limits.
The answer covers no live Google call and no new live scope. The live checks L1 to L3 of S1 stay open.

These items follow separately:

- Cancelled and unknown results count as failed on the Jobs list, in the bell, and in Audit.
- Reconcile on an own job without Job Read is allowed. It is not built yet.

## Users S4 account actions (signed off 2026-12-30)

Users S4 account actions (G19) is the next v0 area after OrgUnit-scoped access S2 and S3. The [feature map](feature-map.md#v0-order) holds the order of the later v0 areas.

On 2026-12-23 the owner started the design and mockups of Users S4 account actions beside OrgUnit-scoped access S2 and S3.
Owner, in the main chat: "A, go ahead and start the design and mockups now. Though I would like to add password reset now. For now we will just add that as a single user action. Do not plan on a bulk action for that yet."
The [S4 section](workflows/user-management.md#slice-s4-account-actions) of the record holds the actions, the defaults, and the exclusions.

On 2026-12-23 the owner approved the S4 screens, states 01 to 20. Owner, in the main chat: "I accept all recommendations".
The S4 build started. The [notes](ui/designs/2026-12-23-user-account-actions-notes.md) hold the states and the build rulings.

### Users S4 sign-off — 2026-12-30

On 2026-12-30 the eng-lead offered three numbered choices in the main chat, after the rehearsal. The choices are eng-lead wording. Choice 1 was: "Accept as built, including the wording (my recommendation)."
Owner, in the main chat: "1", which chose choice 1. The [S4 sign-off section](workflows/user-management.md#s4-sign-off--2026-12-30) of the record holds the choices, the accepted behaviors, the evidence, and the open live check.

No live check covers a Google administrator role that a person holds through a group. The mock test refuses the reset. Prove this case before live password resets.

## Active workflow: Users S5 user export and import (G19)

Users S5 user export and import (G19) is the next v0 area after Users S4 account actions. The [feature map](feature-map.md#v0-order) holds the order of the later v0 areas.

On 2026-12-24 the owner answered the four questions about Users S5 export and import.
Owner, in the main chat: "A for all, BUT we WILL want to create new users, one at a time, or by import in the future. That is intended work."
The [S5 section](workflows/user-management.md#slice-s5-export-and-import) of the record holds the questions, the answers, the scope, the access rules, and the defaults.
[Later: create Google users](workflows/user-management.md#later-create-google-users) records user creation as intended work.

On 2026-12-24 the owner approved the S5 screens, states 01 to 30. The question was: "Do you approve the export and import screens? That build can't start until you do." Owner, in the main chat: "yes to all".
The S5 build started. The [notes](ui/designs/2026-12-24-user-export-import-notes.md) hold the states and the build rulings.

The same answer allows a test with made-up files only. The question was: "Can a test open Excel and LibreOffice in the background on your PC, using only made-up files? I recommend yes."
The answer covers no live Google call and no new live scope.

Earlier on 2026-12-30 the owner chose the answer "Drop the shared test environment. Rehearse both on the stock mock stack, then sign-offs, then Import." This is eng-lead wording.

On 2026-12-31 the owner signed off part 1 of Users S5, Export and Reports. The eng-lead offered three numbered choices in the main chat, after the rehearsal. The choices are eng-lead wording. Choice 1 was: "Accept (my recommendation): I record it and start Import."

Owner, in the main chat: "1 accept, go ahead and start Import". This is the whole owner text, and it chose choice 1. The [sign-off section](workflows/user-management.md#s5-export-and-reports-sign-off--2026-12-31) of the record holds the choices, the accepted items, the evidence, and the limits.

Part 2, Import, is in build.
