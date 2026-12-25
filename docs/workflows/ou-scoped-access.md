# OrgUnit-scoped resource access

Status: on 2026-11-30 the owner approved the screens and answered every question. Owner, in the main chat: "approve, all A for everything".
The owner authorized the S1 build on 2026-12-06 ("A": the shared entity kit, then OrgUnit-scoped access) and on 2026-12-08 ("Go ahead with this work"). The S1 design addendum merged on 2026-12-07 (OU6). On 2026-12-08 the owner answered its five questions and approved the added states 13 to 17 ([answers](#owner-answers--2026-12-08)). The S1 build merged on 2026-12-10 and the owner signed off S1 on 2026-12-11 ([S1 sign-off](#s1-sign-off--2026-12-11)). The owner signed off S2 and S3 on 2026-12-24 ([S2 and S3 sign-off](#s2-and-s3-sign-off--2026-12-24)).

Source: the owner's direction of 2026-11-29 and his answers of 2026-11-30 and 2026-12-08, quoted below.
Design: the approved [OrgUnit-scoped access mockup](../ui/designs/2026-11-30-ou-access.html), states 01 to 12, and its [notes](../ui/designs/2026-11-30-ou-access-notes.md). The [version 2 mockup](../ui/designs/2026-12-08-ou-access-v2.html) adds states 13 to 17. The screens outrank this record on composition.

Technical design: [OrgUnit-scoped resource access](../research/ou-scoped-access-technical-design.md). The [planning baseline](../research/ou-scoped-access-planning-baseline.md) holds the binding decisions, the vocabulary, the defaults, and the scenario data.
Replaces: none. This workflow builds the model of the [platform-access record](platform-access.md#roles-orgunit-collections-and-access-assignments--2026-09-17) for gap G03.

## User and outcome

Platform Admin defines roles, OrgUnit collections, and access assignments on three Settings pages.
A building technician then sees, changes, and follows only the devices, Google users, and jobs inside the assigned collections.
Only Platform Admin manages access. Campus Commander enforces the scope itself, because Google applies no OrgUnit limit to a delegated call.

## Owner direction

The question on 2026-11-29 was "OU-level delegation for building technicians: start its workflow record? now / later".
Owner, in the main chat: "3)now".

## Owner answers — 2026-11-30

The owner answered the seven baseline questions in the main chat:

<!-- prettier-ignore -->
> OU all A, FS 1B 4A, SS all A

"OU" names the seven questions of this workflow, and "A" names option 1 of each. FS and SS answer other workflows.

| ID  | Question                                                  | Chosen option                                                                                                                                                                                                                                                                                                                                                                                                                             |
| --- | --------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| OU1 | Saved access changes and open sessions                    | The session continues. The next request uses the new access, and open pages reload their rows.                                                                                                                                                                                                                                                                                                                                            |
| OU2 | Running jobs after narrowed access                        | Each later batch skips the items outside the new scope with the reason `permission-changed`. The other items continue.                                                                                                                                                                                                                                                                                                                    |
| OU3 | Job visibility for scoped viewers                         | Each job whose target OrgUnits all lie inside the collection of that assignment. Each requester still sees the jobs of that requester. Full-asset holders see every job. A full-asset holder holds Platform Admin, or Job Read or Job Manage for the whole domain. The application has no Audit permission. Owner ruling, 2026-12-09: "A person who doent have platform admin, or Jobs/Audit permissions should only see their own jobs." |
| OU4 | Permissions that the code has and the owner has not named | Approve the labels as listed: Device Commands, Device Wipe, Device Status, Device Export, Job Read, and Job Manage.                                                                                                                                                                                                                                                                                                                       |
| OU5 | The built Schools page and the `school` scope kind        | Leave the Schools code unchanged and outside the new pages. A later decision removes it.                                                                                                                                                                                                                                                                                                                                                  |
| OU6 | Start of S1                                               | Start S1 after the shared entity kit K1, so the scope test is written once in the shared kit.                                                                                                                                                                                                                                                                                                                                             |
| OU7 | Test platform users for review                            | A development seed command creates sample platform users and assignments. No product screen changes.                                                                                                                                                                                                                                                                                                                                      |

The eng-lead then handed off the technical design, the mockup, and six questions. The owner answered in the main chat:

<!-- prettier-ignore -->
> approve, all A for everything

The reply approves the 12 states of the mockup and chooses option A of each question.

| ID  | Question                                | Chosen option                                                                                                                                                                          | Frames |
| --- | --------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------ |
| Q8  | Platform Admin and direct asset grants  | Platform Admin stays on the existing Platform access page (Platform Users). Access assignments shows it as a read-only row.                                                            | 05     |
| Q9  | Included permissions of the job labels  | Only the Device permissions include Device Read. Job Manage includes Job Read.                                                                                                         | 02     |
| Q10 | Sign-in identity of the review accounts | A development seed command links `tech.lee` and `lead.diaz` to one or two test accounts that the owner controls, so he can sign in as a scoped person. Sign-in never matches by email. | none   |
| Q11 | Assignments for pending invitees        | Assignments go to existing platform users only. Invitees wait for the invitation workflow (G01).                                                                                       | 06     |
| M1  | Scope indicator                         | A scoped person sees the caption `Your access: <collection>` under the page title.                                                                                                     | 07, 11 |
| M2  | Excluded rows outside the read scope    | A preview shows only the count of devices that moved outside the read access of the person.                                                                                            | 08     |

M2 is a named build deviation from frame 08. The frame draws the serial numbers of those devices, and the build shows the count only.

## Accepted defaults

The hand-off stated three defaults. The owner accepted them without objection:

1. The Jobs subtitle stays "District activity" for a scoped viewer (frame 11).
2. The permission count of Platform Admin reads "All" (frames 01, 10, and 12).
3. A scoped person sees no domain and no customer ID in the menu (frames 07, 08, and 11). The built app behaves this way today.

The other defaults are baseline section 7 and the engineering defaults of the technical design, section 14.3. The owner can change each one.

## Slices

Each slice starts after the shared entity kit (OU6). A design addendum and its card plan come before the first build card.
Design section 11 maps each S1 need to a kit symbol and lists the S1 gaps ([S1 gaps](../research/shared-entity-kit-technical-design.md#11-gaps-for-the-s1-addendum)).

| Slice | Content                                                                                                                                    | Starts after                                   |
| ----- | ------------------------------------------------------------------------------------------------------------------------------------------ | ---------------------------------------------- |
| S1    | OrgUnit hierarchy, roles, collections, and assignments with their three Settings pages. Read scope for devices and users. The review seed. | The shared entity kit (OU6)                    |
| S2    | Write scope: preview exclusions, the OU picker, the move rule, import validation, and the per-item check at each batch claim.              | S1 and the fan-out runner (`fo` section 6.1)   |
| S3    | Job visibility and cancel by scope, with Job Read and Job Manage.                                                                          | S2 and the fan-out job reads (`fo` section 10) |

`fo` is the [job fan-out and fan-in design](../superpowers/specs/2026-11-29-job-fan-out-fan-in-design.md).

## Exclusions

- Delegated access administration, group access (G21), collection exclusions, and Google admin role assignments.
- The Schools page, its routes, and migrations 012 to 014 stay unchanged (OU5).
- Assignments for pending invitees wait for the invitation workflow of G01 (Q11).

## Completion

Each slice completes when the owner sees it work on admin-sdk-mock. The scenario cases are baseline section 8.

1. S1: as `tech.lee`, open Devices and see 455 devices and the three Smith OrgUnits in the OU filter (case 1). Rename `/Schools/Smith` in the mock and see the collection keep its entry (case 3). Refresh the Google OrgUnits in the collection editor (states 13 to 15). As `tech.lee`, see the in-scope Fleet Status counts (state 16) and the omitted line of an export (state 17). Live read-only checks L1 to L3 pass.
2. S2: the OU picker offers no Jones OrgUnit to `tech.lee` (case 2). A saved role change during a running job skips the later items with `permission-changed` (case 6).
3. S3: as `lead.diaz`, see the jobs of cases 4 and 5 on Jobs.

The owner signs off each slice. Passing tests approve no screen.

## Owner answers — 2026-12-08

The [S1 design](../research/ou-scoped-access-s1-technical-design.md#8-owner-questions) asked five questions. The owner answered in the main chat:

<!-- prettier-ignore -->
> 1) A 2) A 3) Need more info on this 4) A 5) A

The eng-lead then explained S1-Q3 with its two options. The owner answered in the main chat:

<!-- prettier-ignore -->
> A

Letter A is option 1 of each question.

| ID    | Question                                                                    | Chosen option                                                                      | States     |
| ----- | --------------------------------------------------------------------------- | ---------------------------------------------------------------------------------- | ---------- |
| S1-Q1 | Fleet Status for a scoped person                                            | The page opens with the in-scope counts and the M1 caption under the title.        | 16         |
| S1-Q2 | The full sync entry of the Refresh menu without whole-domain coverage       | The menu hides the entry for that person.                                          | none       |
| S1-Q3 | Asset rows of the Platform access and Invitations editors after the Q8 rule | Both editors list no device or user asset action. Platform Admin keeps its preset. | none       |
| S1-Q4 | The omitted count of an export (E12)                                        | The export confirmation shows the count in one drafted line.                       | 17         |
| S1-Q5 | The place of the manual hierarchy refresh control (E10)                     | An icon button beside the read time in the tree head, with a drafted name.         | 13, 14, 15 |

S1-Q2 and S1-Q3 hide or remove a control, so no frame draws them.

The eng-lead then handed off the added states 13 to 17 and two questions, V2-1 and V2-2. The owner answered in the main chat:

<!-- prettier-ignore -->
> Approve A all

The reply approves states 13 to 17 of the [version 2 mockup](../ui/designs/2026-12-08-ou-access-v2.html) and chooses option A of both questions.
Its [notes](../ui/designs/2026-12-08-ou-access-v2-notes.md) hold the approval and build rulings.

| ID   | Question                                                                                  | Chosen option                                                                                         | States |
| ---- | ----------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------- | ------ |
| V2-1 | The place of the omitted count line of an export                                          | The running export dialog shows the line after the export starts. The export receipt holds the count. | 17     |
| V2-2 | Fleet Status Refresh Devices and Refresh Users for a person without whole-domain coverage | Fleet Status hides both buttons, as S1-Q2 hides the full sync entry.                                  | 16     |

The approval accepts the stated defaults of the hand-off and the composition that the frames draw:

1. The tooltip of the refresh button covers the right pane header while it shows (state 13).
2. The OrgUnit tree stays usable during a refresh (state 14).
3. `Write rows` counts the exported devices, not the selection (state 17).
4. States 16 and 17 use the current navigation with Fleet Status.
5. In state 17, Building Technician holds Device Export. The review seed of card S1-P1 gives the same grant.

The new texts stayed drafted strings until the owner approved their wording on 2026-12-11 ([S1 sign-off](#s1-sign-off--2026-12-11)):

- `Refresh Google OrgUnits`
- `Reading the OrgUnits from Google failed. The last read stays in use.`
- `In your access`
- `N selected devices are outside your access and are left out of the export.`

The added states close these design gaps:

| Gap                                                          | States     |
| ------------------------------------------------------------ | ---------- |
| E10: the collection editor offers a manual hierarchy refresh | 13, 14, 15 |
| E8: a failed hierarchy read keeps the last hierarchy         | 15         |
| E12: the export answers the left-out count                   | 17         |
| S1 design section 3.6: Fleet Status under scope              | 16         |

## S1 build — 2026-12-10

Status: S1 is built. The owner signed off S1 on 2026-12-11 ([S1 sign-off](#s1-sign-off--2026-12-11)).
The [S1 design](../research/ou-scoped-access-s1-technical-design.md) holds the plan.
Its "Amended after the build" notes name each statement that the build changed.
PRs #382 to #385, #387 to #389, #391, #392, and #394 to #405 hold the S1 build.
Every `path:line` citation of this section names `165e9aba`.

### Completion item 1

| Part                                         | Evidence at `165e9aba`                                                                                                                                                                   | State                                                         |
| -------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------- |
| Case 1: 455 devices and three Smith OrgUnits | Walk step SA-01 (`frontend-e2e/walks/60-scoped-access.walk.ts:104`). The seed counts 455 devices (`deployment/operations/seed-access.mjs:129-131`, `docs/testing/client-review.md:133`). | Approved 2026-12-11 ([S1 sign-off](#s1-sign-off--2026-12-11)) |
| Case 3: the rename of `/Schools/Smith`       | Walk step OA-05 (`frontend-e2e/walks/70-ou-access-review.walk.ts:762`).                                                                                                                  | Approved 2026-12-11 ([S1 sign-off](#s1-sign-off--2026-12-11)) |
| States 13 to 15: refresh the OrgUnits        | Walk steps AC-04 (`frontend-e2e/walks/50-access.walk.ts:323`) and OA-05 (`frontend-e2e/walks/70-ou-access-review.walk.ts:762`).                                                          | Approved 2026-12-11 ([S1 sign-off](#s1-sign-off--2026-12-11)) |
| State 16: in-scope Fleet Status counts       | Walk step SA-02 (`frontend-e2e/walks/60-scoped-access.walk.ts:151`).                                                                                                                     | Approved 2026-12-11 ([S1 sign-off](#s1-sign-off--2026-12-11)) |
| State 17: the omitted line of an export      | Walk step OA-04 (`frontend-e2e/walks/70-ou-access-review.walk.ts:581`).                                                                                                                  | Approved 2026-12-11 ([S1 sign-off](#s1-sign-off--2026-12-11)) |
| Live read-only checks L1 to L3               | No live check has run                                                                                                                                                                    | Owed                                                          |

The owner approved the five completion cases on 2026-12-11. Owner, in the main chat: "Yes, as built with the items below."
The Evidence column keeps the build evidence, and the record claims no owner walk run.

The [timing record](../validation/ou-access-timing/README.md) states:

> All 51 gated operations pass the owner gate of 1,000 ms. The slowest p95 is 137.15 ms at access-roles as administrator.
> The scoped stream times one batch of 100 IDs at two session counts. The p95 is 7.05 ms at 20 sessions and 31.33 ms at 100 sessions.

### Owner review items — approved 2026-12-11

The owner signed off every item below on 2026-12-11. Owner, in the main chat: "Yes, as built with the items below."
The sign-off covers items 5 to 15 of the S1 review package. These six are the items this record listed as waiting. Each item stays as built.

1. A person without coverage `all` of an entity read sees no full sync control of that entity.
   This includes a root collection with Include descendants, which the server admits to a domain refresh (default 16).
   `wholeDomain` (`frontend/src/app/access-scope/asset-coverage.ts:22-25`) gates the four `fullSync` controls (`frontend/src/app/devices/devices.store.ts:276`, `frontend/src/app/users/users.store.ts:210`, `frontend/src/app/fleet-status/fleet-status.store.ts:85`, `:116`).
   State: approved 2026-12-11.
2. The scope caption joins the collection names with a comma (`joined`, `frontend/src/app/access-scope/scope-caption.ts:55`).
   No frame draws a caption with two names.
   State: approved 2026-12-11.
3. Only the export receipt holds the omitted count.
   A page reload loses the line of a running export.
   `omittedCount` (`frontend/src/app/devices/device-export-import.store.ts:191-199`, `:1221`, `:2608-2612`) reads the receipt (`libs/application-contracts/src/lib/device-export.ts:201`).
   State: approved 2026-12-11.
4. Update device, Send command, Change status, and Import stay disabled for a scoped person without a direct grant.
   No note box explains them. S2 changes the write gates.
   `actionNotes`, `authorized`, and `holdsActionPermission` (`frontend/src/app/devices/devices.ts:370-379`, `:381-420`, `:495-500`) read the grants, and S1 design `:183` keeps the write gates on grants.
   State: approved 2026-12-11.
5. The Reports dialog shows the same omitted line as the Export dialog.
   The Reports entry reads `actionNotes` (`frontend/src/app/devices/devices.ts:381-420`).
   The dialog shows the line (`frontend/src/app/devices/device-export-import-dialog.html:175-176`, `:241-242`).
   State: approved 2026-12-11.
6. The Roles saved note adds the session sentence of state 10.
   The text follows the approved state 10 text.
   `frontend/src/app/access/roles.html:67-70` holds the sentence, and the v1 notes `:532` holds the approved text.
   State: approved 2026-12-11.

The owner approved the drafted strings of the v1 notes, the v2 notes, and this record on 2026-12-11. Owner, in the main chat: "Drafted text is approved."

### Differences from the approved frames

1. State 17 counts two devices that moved to another school.
   They lie outside the read scope, so the receipt counts neither.
   `039` Section 16 (`deployment/postgres/migrations/039-ou-scoped-access.sql:1891-1896`) drops each selected device outside the three export scopes.
   The line shows only when the read scope exceeds the export scope (v2 notes `:151-155`, `:255`).
2. States 04 and 09 predate S1-Q5, and the build shows the refresh button in both.
   `REFRESH_ORG_UNITS_LABEL` (`frontend/src/app/access/collection-tree.html:14-15`) draws the button.
3. Frames 01 to 12 draw no Fleet Status entry, and the build shows it.
   The v2 approval covers states 16 and 17 only (default 4).

### Gaps

1. Closed 2026-12-11. A limited person sees "No users in your assigned organization units." or "No matching users in your assigned organization units."
   The Devices twin reads "No devices in your assigned organization units." or "No matching devices in your assigned organization units."
   The Google sentence stays for a whole-domain person.
   `frontend/src/app/users/users.html:336-357` holds both states, and `frontend/src/app/devices/devices.html:391-412` holds the Devices pair.
2. The live checks L1 to L3 have not run (S1 design section 6).
3. Job visibility keeps the interim rule until S3 (S1 design 3.1).
   The running job line of state 10 ships in S2 (EC14).

## S1 sign-off — 2026-12-11

The owner signed off S1 on 2026-12-11. Owner, in the main chat: "Yes, as built with the items below."
The sign-off covers items 5 to 15 of the S1 review package. Every item stays as built.

The owner answered the empty Users question with the text for a limited person. Owner, in the main chat:

<!-- prettier-ignore -->
> No  {users} | {matching users} in your assigned organization units.

The two alternatives fill `{users}` and `{matching users}`: "No users in your assigned organization units." and "No matching users in your assigned organization units."
The eng-lead applies the same pattern to Devices, because the owner text uses placeholders.

The owner confirmed the four limited headings. Owner, in the main chat: "That proposed copy reads well."
The confirmation covers the empty and no-match headings of Users and Devices for a limited person.

The owner accepted the slow admin saves. Owner, in the main chat: "That is just fine."
The three writes stay outside the 1,000 ms read gate: recompute-root 1204.06 ms, publish-rename 2101.54 ms, and role-save 250.19 ms (`docs/validation/ou-access-timing/README.md:8`).

The owner approved the drafted strings. Owner, in the main chat: "Drafted text is approved."

## S2 and S3 sign-off — 2026-12-24

The owner signed off S2 and S3 on 2026-12-24. The eng-lead asked four questions in the main chat, and the owner gave one answer to all. Two questions concern this workflow:

1. "Do you sign off OU access? One known problem would follow separately: the Jobs list, bell and Audit show cancelled and unknown results as failed."
2. "Should technicians be able to use Reconcile on their own jobs? I recommend yes."

Owner, in the main chat: "yes to all".

The answer to question 1 signs off S2 and S3. The count fix follows separately.
The answer to question 2 allows Reconcile on an own job without Job Read.
The requester needs only the write permission of the operation for Reconcile on an own job.
The answer covers no live Google call and no new live scope. The live checks L1 to L3 of S1 stay open.

PRs #511 to #519, #522 to #527, #529, #533, #537, #539, #542, and #543 hold the S2 and S3 build.
PR #510 holds the [S2 and S3 design](../research/ou-scoped-access-s2-s3-technical-design.md).

### Rehearsal of S2 and S3

One rehearsal on 2026-12-24 supports the sign-off. It ran at `1395344a` on admin-sdk-mock 0.6.0, in a fresh installation with 847 devices.
All 31 steps and all 8 text captures passed. The steps prove items 2 and 3 of [Completion](#completion).
The rehearsal found no hidden data in a page or an answer, and no write outside the access. No step called the real Google.

The rehearsal also found five faults that no step covers. Two later PRs corrected four of them:

- PR #543: `Deselect All` now also clears a selected device that is not on the loaded page.
- PR #543: the first step of Send command and Change status no longer gives a wrong count of active devices.
- PR #542: a job leaves the bell when a person deletes its only schedule before the first run.
- PR #542: Jobs and the bell name the organization units or the attribute categories that a refresh reads.

The fifth fault is the count of cancelled results under [Follow separately](#follow-separately).

The rehearsal did not check these points:

- The real Google
- A run of a schedule
- An OrgUnit that Google renames or removes
- A sent command, Disable, Re-enable, or Deprovision by a scoped person
- An export or a grid edit by a scoped person, and an import from Google Drive
- The dark theme, a narrow window, and a browser other than Chromium
- Speed, and an installation with more than 847 devices

### Accepted texts and defaults

The sign-off accepts these drafted texts as built:

| Text                                                                                               | Place                                                                          |
| -------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------ |
| `<serial> · A device outside your access already holds <tag>`                                      | Review of a device update, for a duplicate asset tag                           |
| `Your access changed after this preview was prepared. Prepare a new preview.`                      | Device and user previews, after an access change                               |
| `You cannot move devices to <OrgUnit>. Choose an organization unit in your access.`                | Update device, step Edit                                                       |
| `Your access changed after this check. Check the file again.`                                      | Import devices, after an access change                                         |
| `Job <ID> skips its 1 remaining device.`                                                           | Roles, after a save                                                            |
| `Job <ID> skips its <N> remaining users.` and `Job <ID> skips its 1 remaining user.`               | Roles, after a save                                                            |
| `The permission for this device changed before the request was sent.`                              | Job page, a skipped device                                                     |
| `Excluded`, as a term and as a tab                                                                 | Set attributes, Review                                                         |
| `1–2 rows · 2 excluded` and `0 rows · 1 excluded`                                                  | Set attributes, tab Excluded                                                   |
| `1 excluded`                                                                                       | User details, Review of the custom attributes                                  |
| `Excluded devices stay out of the job.`                                                            | Send command and Change status, first step                                     |
| `2 of 3 selected devices can take this action.` and `0 of 1 selected device can take this action.` | Send command and Change status, first step, when the access leaves out devices |

These four points stay as built:

- `I reviewed all 122 devices and their final values.` includes the devices that the review does not list.
- The Roles line `skips its 12 remaining devices` counts only the devices that the person can no longer change. More devices of the job can remain.
- A save in the Devices grid marks no cell when a device is outside the read access.
- The schedule note says "Manage jobs". The role label is "Job Manage".

The sign-off accepts these defaults. An SC number names a choice of [design section 4](../research/ou-scoped-access-s2-s3-technical-design.md#4-engineering-choices).

- A running job tests the access to each device again before each round of requests (SC1).
- The excluded count holds deleted devices and devices outside the access alike (SC5).
- An OrgUnit that a person sees and cannot change stays in the picker, disabled (SC7).
- A move adds its destination to the job. A lead sees the job only when the access also holds the destination (SC8).
- An import check, a full sync, and a change report show only to three groups (SC9):
  - the person who started the job
  - people with Job Read or Job Manage for the whole domain
  - people who read Audit
- A job shows to the same three groups after Google removes one of its OrgUnits.
- Only Roles names the running jobs that an access change affects (SC14).
- A scheduled run tests the OrgUnit of each device at that moment, not at the confirm (SC15).
- After a rename of an OrgUnit, its older jobs take the new name and keep their viewers (SC16).
- Each scheduled run adds the present OrgUnits of its devices to the job. A lead without access to one of them loses the job and its files (SC18).
- A person who manages attribute categories sees how many users in the whole domain hold a value. A delete reaches all of these users.
- A person with Job Manage for the whole domain can change the two system schedules.
- The Jobs subtitle reads `District activity` for a lead, also when the access holds one school.
- A person with a root collection sees no Sync schedules tab. That person changes a system schedule on its own page.
- After an access change, an open page can receive news about a hidden job for at most 25 seconds.
- An import gives a Device ID outside the access another reason than an unknown Device ID. The reason tells the person that the device exists.

### Follow separately

- Cancelled and unknown results count as failed on the Jobs list, in the bell, and in Audit.

### Known limits

- A person can hold Job Read over several OrgUnits and Device Read in only some of them. That person can download a device export of all of them, until Users S5 closes this limit.
- Reconcile does not exist for user changes.
