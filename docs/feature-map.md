# Feature map

Updated: 2026-12-31. The eng-lead updates this page at each owner sign-off and at each change of the active workflow.

This page shows status only. Workflow records define behavior. [current-work.md](current-work.md) names the active workflow.

## v0 scope

On 2026-12-16 the owner answered two questions in the main chat.

Question 1: "Master feature plan: should I keep a one-page feature map (every feature area, its status, its record, and what remains) that is updated at each sign-off?"
The owner chose the answer "Yes: docs/feature-map.md in the repo, linked from current-work.md".

Question 2 (multiple choice): "Which remaining areas count toward 'feature complete' (v0), beyond the Jobs redesign and Audit already queued? Pick all that apply; use Other for saved filters/layouts, search, notifications, etc."
The owner chose these three answers:

- "Users S4 account actions and S5 user export/import"
- "OU management (G20) and Groups/memberships (G21)"
- "Platform access: add people and invitations, OU access S2-S3 (scoped writes and jobs)"

He did not choose the fourth option, "Live write verification on a real enrolled Chromebook". He gave no Other answer.

The v0 areas are:

- the job execution redesign
- Audit records and entity history (G23)
- Users S4 account actions and Users S5 user export and import (G19)
- OU management (G20) and Groups and memberships (G21)
- Add a platform user and invitations (G01, G02), and OrgUnit-scoped access S2 and S3 (G03)

The other open gaps are outside v0 until the owner adds them.
Live write verification is not a v0 item, and risk DEVICE-01 stays open (`docs/superpowers/specs/2026-10-21-device-command-jobs-design.md:166`).

### v0 order

On 2026-12-17 the eng-lead asked: "what order should the six v0 areas follow after Audit?"
The owner chose answer A. Owner, in the main chat: "A".

Audit (G23) and OrgUnit-scoped access S2 and S3 (G03) came first. The owner signed off both ([Audit](workflows/audit.md#owner-sign-off--2026-12-21), [OrgUnit-scoped access](workflows/ou-scoped-access.md#s2-and-s3-sign-off--2026-12-24)). Users S4 account actions (G19) came next, and the owner signed it off on 2026-12-30 ([S4 sign-off](workflows/user-management.md#s4-sign-off--2026-12-30)). Answer A sets this order for the remaining v0 areas:

1. Users S5 user export and import (G19). This is the active workflow. Export and Reports [signed off 2026-12-31](workflows/user-management.md#s5-export-and-reports-sign-off--2026-12-31). Import is in build. Users S4 and S5 reuse the built device patterns.
2. OU management: create, rename, move, delete (G20).
3. Groups and memberships (G21). Its specification is partial.
4. Add a platform user and invitations (G01, G02). It needs a resolved workflow first: the built invitation workflow is disputed.

## Status

The v0 column marks the open areas in the v0 scope of 2026-12-16.

| Area                                                                                                     | Status                | v0  | Record                                                                                             | Remaining                                                                                                                                                                 |
| -------------------------------------------------------------------------------------------------------- | --------------------- | --- | -------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Device browsing: grid, filters, details, battery (G11, G13)                                              | Signed off 2026-10-16 | No  | [device-browsing.md](workflows/device-browsing.md)                                                 | None.                                                                                                                                                                     |
| Device update (Annotated location) and the Jobs UI (G14, G17)                                            | Signed off 2026-10-20 | No  | [update-device-annotated-location.md](workflows/update-device-annotated-location.md)               | None.                                                                                                                                                                     |
| Update device fields: Annotated location, Annotated user, Notes, Organization unit (G14)                 | Signed off 2026-10-22 | No  | [update-device-fields.md](workflows/update-device-fields.md)                                       | None.                                                                                                                                                                     |
| Device commands: Reboot, Disable, Re-enable (G15)                                                        | Signed off 2026-10-22 | No  | [device-commands.md](workflows/device-commands.md)                                                 | None.                                                                                                                                                                     |
| Wipe user data, Powerwash, Deprovision (G15)                                                             | Signed off 2026-10-23 | No  | [wipe-powerwash-deprovision.md](workflows/wipe-powerwash-deprovision.md)                           | None.                                                                                                                                                                     |
| In-grid editing and the single-device update (G14)                                                       | Signed off 2026-10-24 | No  | [in-grid-editing.md](workflows/in-grid-editing.md)                                                 | None.                                                                                                                                                                     |
| Cancel pending work on any job (G17)                                                                     | Signed off 2026-10-28 | No  | [batch-update-export-import.md](workflows/batch-update-export-import.md)                           | None.                                                                                                                                                                     |
| CSV export and import (G16)                                                                              | Signed off 2026-10-30 | No  | [batch-update-export-import.md](workflows/batch-update-export-import.md)                           | None.                                                                                                                                                                     |
| Users S1 Browse users (G19)                                                                              | Signed off 2026-11-18 | No  | [user-management.md](workflows/user-management.md)                                                 | None.                                                                                                                                                                     |
| Users S2 Custom attributes (G19)                                                                         | Signed off 2026-11-24 | No  | [user-management.md](workflows/user-management.md)                                                 | None.                                                                                                                                                                     |
| Users S3 Attribute values (G19)                                                                          | Signed off 2026-11-28 | No  | [user-management.md](workflows/user-management.md)                                                 | Live read-only check stays open.                                                                                                                                          |
| Fleet Status FS1 to FS3 and version 3 (G22)                                                              | Signed off 2026-12-06 | No  | [fleet-status.md](workflows/fleet-status.md)                                                       | FS4 Memberships waits for Groups and memberships (G21). Live checks L1 to L3 wait for a ChromeOS device.                                                                  |
| Job fan-out first slice and the single import job (G16, G17)                                             | Signed off 2026-12-04 | No  | [job-fan-out-fan-in-direction.md](research/job-fan-out-fan-in-direction.md)                        | None.                                                                                                                                                                     |
| OrgUnit-scoped access S1 (G03)                                                                           | Signed off 2026-12-11 | No  | [ou-scoped-access.md](workflows/ou-scoped-access.md)                                               | Live checks L1 to L3 are owed.                                                                                                                                            |
| Shared entity kit                                                                                        | Signed off 2026-12-19 | No  | [shared-entity-kit-technical-design.md](research/shared-entity-kit-technical-design.md)            | None.                                                                                                                                                                     |
| Google Drive export and import slice (G16)                                                               | Signed off 2026-12-19 | No  | [batch-update-export-import.md](workflows/batch-update-export-import.md)                           | Built in PRs #189 to #200 and #203 to #207. The live Picker import and a live Google Sheet export wait for a later owner session.                                         |
| Job execution redesign (G17)                                                                             | Signed off 2026-12-19 | No  | [job-execution-technical-design.md](research/job-execution-technical-design.md#14-delivery-slices) | Follow-ups FU-1 to FU-5 sit in the backlog. Defaults D-2 and D-3 name the known items ([sign-off](current-work.md#jobs-drive-slice-and-entity-kit-sign-off--2026-12-19)). |
| Audit records and entity history (G23)                                                                   | Signed off 2026-12-21 | No  | [audit.md](workflows/audit.md#owner-sign-off--2026-12-21)                                          | The Audit page has no browser page cache. Card `t_3b55b5b4` is parked to move the Jobs list to the AG Grid server-side row model.                                         |
| Users S4 account actions (G19)                                                                           | Signed off 2026-12-30 | No  | [user-management.md](workflows/user-management.md#s4-sign-off--2026-12-30)                         | Open live check: a Google administrator role that a person holds through a group. The mock test refuses the reset. Prove this case before live password resets.           |
| Users S5 user export and import (G19)                                                                    | In build              | Yes | [user-management.md](workflows/user-management.md)                                                 | Import is in build. Export and Reports [signed off 2026-12-31](workflows/user-management.md#s5-export-and-reports-sign-off--2026-12-31).                                  |
| Create Google users: one at a time and by import (G19)                                                   | Not started           | No  | [user-management.md](workflows/user-management.md#later-create-google-users)                       | The owner named it intended work on 2026-12-24. Its place in the order is not set.                                                                                        |
| OU management: create, rename, move, delete (G20)                                                        | Not started           | Yes | [workflow-gaps.md](workflow-gaps.md)                                                               | Design create, rename, move, delete, destination selection, and counts.                                                                                                   |
| Groups and memberships (G21)                                                                             | Not started           | Yes | [workflow-gaps.md](workflow-gaps.md)                                                               | Partial specification. Also gates the Fleet Status FS4 memberships slice.                                                                                                 |
| OrgUnit-scoped access S2 and S3 (G03)                                                                    | Signed off 2026-12-24 | No  | [ou-scoped-access.md](workflows/ou-scoped-access.md#s2-and-s3-sign-off--2026-12-24)                | Cancelled and unknown results count as failed on the Jobs list, in the bell, and in Audit. Reconcile on an own job without Job Read is not built yet.                     |
| Add a platform user and invitations (G01, G02)                                                           | Not started           | Yes | [platform-access.md](workflows/platform-access.md)                                                 | Implementation is not authorized. School creation and the built invitation workflow are disputed.                                                                         |
| Saved filters and saved column layouts (G12)                                                             | Not started           | No  | [workflow-gaps.md](workflow-gaps.md)                                                               | Define the lifecycle and persistence. The owner requested column layouts on 2026-12-06.                                                                                   |
| Notifications inbox (G18)                                                                                | Not started           | No  | [workflow-gaps.md](workflow-gaps.md)                                                               | The activity area is built. Decide the inbox, unread state, and retention.                                                                                                |
| Refresh controls, localization and responsive layouts, help and onboarding, approval policy (G24 to G27) | Not started           | No  | [workflow-gaps.md](workflow-gaps.md)                                                               | Named only.                                                                                                                                                               |
| Deployment, backup, restore, upgrade (development order step 8)                                          | Deferred              | No  | [current-work.md](current-work.md#development-order-after-the-reset)                               | Deferred until an actual deployment or release requires it.                                                                                                               |
| Smart sync (G29)                                                                                         | After v0              | No  | [workflow-gaps.md](workflow-gaps.md)                                                               | Define the rules and the rule editor after v0.                                                                                                                            |
