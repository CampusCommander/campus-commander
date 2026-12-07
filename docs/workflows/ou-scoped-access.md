# OrgUnit-scoped resource access

Status: on 2026-11-30 the owner approved the screens and answered every question. Owner, in the main chat: "approve, all A for everything".
This record authorizes no build card. The shared entity kit merged on 2026-12-06, and the S1 design addendum comes next (OU6).

Source: the owner's direction of 2026-11-29 and his answers of 2026-11-30, quoted below.
Design: the approved [OrgUnit-scoped access mockup](../ui/designs/2026-11-30-ou-access.html), states 01 to 12, and its [notes](../ui/designs/2026-11-30-ou-access-notes.md). The screens outrank this record on composition.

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

| ID  | Question                                                  | Chosen option                                                                                                                                                            |
| --- | --------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| OU1 | Saved access changes and open sessions                    | The session continues. The next request uses the new access, and open pages reload their rows.                                                                           |
| OU2 | Running jobs after narrowed access                        | Each later batch skips the items outside the new scope with the reason `permission-changed`. The other items continue.                                                   |
| OU3 | Job visibility for scoped viewers                         | Each job whose target OrgUnits all lie inside the collection of that assignment. Each requester still sees the jobs of that requester. Full-asset holders see every job. |
| OU4 | Permissions that the code has and the owner has not named | Approve the labels as listed: Device Commands, Device Wipe, Device Status, Device Export, Job Read, and Job Manage.                                                      |
| OU5 | The built Schools page and the `school` scope kind        | Leave the Schools code unchanged and outside the new pages. A later decision removes it.                                                                                 |
| OU6 | Start of S1                                               | Start S1 after the shared entity kit K1, so the scope test is written once in the shared kit.                                                                            |
| OU7 | Test platform users for review                            | A development seed command creates sample platform users and assignments. No product screen changes.                                                                     |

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

1. S1: as `tech.lee`, open Devices and see 455 devices and the three Smith OrgUnits in the OU filter (case 1). Rename `/Schools/Smith` in the mock and see the collection keep its entry (case 3). Live read-only checks L1 to L3 pass.
2. S2: the OU picker offers no Jones OrgUnit to `tech.lee` (case 2). A saved role change during a running job skips the later items with `permission-changed` (case 6).
3. S3: as `lead.diaz`, see the jobs of cases 4 and 5 on Jobs.

The owner signs off each slice. Passing tests approve no screen.
