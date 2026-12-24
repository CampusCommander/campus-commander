# Users S4 account actions: approved mockup notes

## Approval and build rulings

- The owner approved the states 01 to 20 on 2026-12-23, verbatim: "I accept all recommendations".
- That answer accepts the numbered composition choices below.
- A person without User Password Reset sees no Reset password entry (state 17). A person who holds it sees a disabled entry with the reason for a protected user (state 16).
- The Account card of the user details shows the Google admin role. The mockup does not draw this line.
- For the account that Campus Commander uses to connect, each action of the details menu is disabled with the reason `Used for the Google connection`. The mockup does not draw this state.
- Unknown results get no tab of their own. All and Failed stay.
- A suspended user can get a password reset and stays suspended.
- Header exception: the PNGs show the header of the review build with example values. The build keeps the app header.
- A UI/UX spacing review of these screens runs now. Its rulings bind the screen cards.
- The repository stores each PNG of the mockup as `2026-12-23-user-account-actions-<file name>`. It does not store the HTML file or the build scripts.

# Users account actions mockup: notes

Proposal mockup of slice S4: Suspend, Reactivate, Move to OU, Sign out, Require password change, and Reset password.
Files: `user-account-actions-mockup.html`, `png/`, `render-report.json`, `build.py`, `render.cjs`, `check-strings.py`, `src/`, `work/`.
Every element is HTML and CSS. No state holds a screenshot. The app source is `origin/main` at `601f822a`.
The PNGs show the header of the review build with example values. The banner "Development review." is part of that build.

## States

| No | PNG | What it shows |
| --- | --- | --- |
| 01 | `png/01-bulk-menu.png` | Users grid as Lee Tran, 25 users selected, Bulk Actions open with six entries. No Reset password entry. |
| 02 | `png/02-details-actions.png` | Details of Amara Okafor, Actions open with Suspend, Move to OU, Sign out, Require password change, and Reset password. |
| 03 | `png/03-suspend-review.png` | Bulk Suspend, review: 25 = 20 proposed + 5 excluded, one administrator warning, one connection account, 2 users outside the access. |
| 04 | `png/04-suspend-confirm.png` | Bulk Suspend, confirm with the typed word SUSPEND. |
| 05 | `png/05-suspend-results.png` | Bulk Suspend, results: 18 succeeded, 1 failed, 1 unknown. The Failed tab sits beside All. |
| 06 | `png/06-move-picker.png` | Bulk Move to OU, destination tree. Staff is outside the access and is muted. |
| 07 | `png/07-move-review.png` | Bulk Move to OU, review with the current and the new organization unit. |
| 08 | `png/08-sign-out-confirm.png` | Bulk Sign out, confirm with the typed words SIGN OUT. |
| 09 | `png/09-require-change-review.png` | Bulk Require password change, review, with the difference from Reset password. |
| 10 | `png/10-suspend-one-confirm.png` | Suspend one user from the details, short confirm. |
| 11 | `png/11-details-suspended.png` | The details after it: status Suspended and the result line with the job link. |
| 12 | `png/12-reset-password.png` | Reset password, first step. |
| 13 | `png/13-reset-invalid.png` | Reset password, a typed password with 7 characters. |
| 14 | `png/14-reset-done.png` | Reset password, done: the password once, Copy password, the warning, Done. |
| 15 | `png/15-reset-unknown.png` | Reset password, no answer from Google. |
| 16 | `png/16-reset-refused.png` | Details of Aaron Whitfield, a delegated administrator. Reset password is disabled with its reason. |
| 17 | `png/17-actions-without-reset.png` | Details as Lee Tran, who has User Write and not User Password Reset. |
| 18 | `png/18-role-editor.png` | Role editor with User Password Reset under Google users. User Write is on and does not grant it. |
| 19 | `png/19-reset-done-dark-320.png` | State 14, dark theme, 320 x 800. |
| 20 | `png/20-suspend-review-dark.png` | State 03, dark theme, 1440 x 900. |

Each PNG is a viewport capture at deviceScaleFactor 1. The other PNGs are 1440 x 900 in the light theme.
The dashed pill in the header opens the state list. It is an annotation and the PNGs omit it.
Deep links `#01-bulk-menu` to `#20-suspend-review-dark` work. A wide window shows state 19 in a 320 x 800 frame.
The click paths use 15 more steps (`EXTRA` in `src/mockup.js`), with captures in `work/extra/`.

## Scenario

- The date is November 1. Lee Tran has User Write and User Bulk Actions for `/Students` and `/Staff/High School`. The other person is Review administrator.
- 25 users are selected: 23 that Lee Tran sees and 2 that left the access after the selection.
- Suspend: 20 proposed. Excluded: Adam Novak and Bianca Rossi (already suspended), Alan Brennan (connection account), and the 2 unseen users.
- Sign out and Require password change: 22 proposed, 3 excluded.
- Move to OU: 6 selected, 4 proposed, 2 already in the destination.
- The job prefix `UAC` is an example. The technical design sets the real prefix.
- The password `Example-0O-1lI-Only` is an example that shows 0 beside O and 1 beside l and I.
- The script stops on load when a count drifts.

## Composition choices

1. **Placement of the six actions.** One Actions button ends the row of Back to users and Next user. It uses the button and the menu of Bulk Actions. Six buttons do not fit that row, and a card is a new element.
2. **Suspend or Reactivate.** The menu holds one of the two, by the status of the user.
3. **Two password entries.** Each carries a support line in the details menu: "Keeps the password until the next sign-in" and "Replaces the password now". The bulk menu has only one password entry and needs no line.
4. **Order.** The menus follow the brief. Reset password comes last.
5. **Review tabs.** All, Proposed, and Excluded, with All first, so that one page shows each kind of row. The built Set attributes review starts at Proposed.
6. **Excluded rows.** The reason sits under the name, as the built "Excluded · Outside your access" line does. The new value reads "Not updated".
7. **Administrator warning.** A warning line sits under the counts, and the role sits under the name. The confirm step repeats the count.
8. **Unseen users.** One line gives their count. The Excluded pager uses the built form "rows · excluded".
9. **Confirm step.** Suspend and Sign out open a 480 px confirm step after the review. Move to OU and Require password change confirm on the review button, as Set attributes does.
10. **Red button.** Suspend uses the destructive button. Sign out, Require password change, and Reset password use the primary button.
11. **Results.** The review table gains an Outcome column. The job ID is a link in the subtitle.
12. **Destination picker.** The tree sits in the action dialog as its first step, not in a second dialog.
13. **One user.** The result shows in the same dialog. After Done, the Account card holds the built result line with the job link.
14. **Password result.** The password sits in a bordered box in Roboto Mono, 18 px, with Copy password beside it. At 320 px the button goes under the password.
15. **No job link on Reset password.** The dialog and the details show none. If the technical design uses a job, its link goes in the subtitle as in state 05.
16. **Typed password.** The field shows its characters, because the same dialog shows the password after the reset.
17. **State 16, disabled entry.** It follows GRID-01 and GRID-06: keep a supported entry visible, disable it, and give the reason in the entry.
18. **State 17, hidden entry.** It follows the built rule of the user details: a person without the permission sees no Edit button (`users/user-detail.ts:180`).
19. **Help.** The built info button opens one list of the six actions inside the dialog (`work/extra/x-help.png`).
20. **Row alignment.** The cells of a row share one middle line, and the page arrows sit in the middle of their buttons. See app defects 2 and 3.

## Departures

- **From the built results dialog:** the band with the job, the status, and the counts is gone. The subtitle and the counts line already hold the same facts, and the band pushed the pager out of view.
- **From GRID-06 and UI-05, in state 17:** the entry is hidden and not disabled with an explanation. Choice 18 gives the rule that it follows. Question 1 asks for the decision.
- **From the built disabled menu entry, in state 16:** only the label is muted. The reason keeps the secondary text color. See app defect 4.
- **From the brief:** none.

## Product questions

1. A person without User Password Reset: hide the entry, or show it disabled with a reason? Recommended: hide it, as the details hide Edit.
2. The details page does not show the Google admin role, so state 16 gives a reason that the page does not support. Recommended: show the role in the Account card for an administrator only.
3. The result Unknown has no tab. The built dialog has All and Failed only. Recommended: keep two tabs, and let Failed hold failed users only.
4. Reset password acts on a suspended user too. Recommended: permit it. The user stays suspended.
5. All actions are refused for the connection account. Recommended: disable the Actions entries of that user with the reason "Used for the Google connection". No state of the brief draws it.

## App defects found

1. `users/users.html:182` and `:247` use the menu class `users-toolbar-menu`. No style rule exists for it. `styles.scss:86-106` styles `devices-toolbar-menu` only. The mockup draws the Devices look.
2. The user name sits 2 to 4 px above the other cells of its row in the bulk review (`users/user-attribute-bulk-dialog.css:220-227` with `devices/device-import-dialog.css:376-381`).
3. The page arrows sit about 2 px above the middle of their buttons (`users/user-attribute-bulk-dialog.css:201-217`).
4. The reason of a disabled menu entry is dimmed with the entry to 38 % (`styles.scss:102-106` sets no exception).
5. At 320 px the header wraps to more than 64 px, but the scrim starts at 64 px, so it cuts the header controls (`devices/device-dialog.css:10-20`, `shell/shell.css:46-52`). State 19 shows it.
6. At 760 px and less the navigation icons lose their right edge: the 56 px column leaves 13 px for a 24 px icon (`shell/shell.css:25-31` and `:88-94`). State 19 shows it. The mockup uses the same CSS. No app screenshot confirms it.
7. The details show the raw Google value of the suspension reason, for example ADMIN (`users/user-detail.html:115-119`). State 11 shows it.

## Checks

- Shell calibration: the navigation, the header, the page title, and the tab row of state 01 equal a real app screenshot, with a pixel difference of 0.0.
- The grid is redrawn from the approved users mockup. Its rows carry other data than the screenshot, so no pixel comparison exists for them.
- `render-report.json`: 20 states, 0 problems, 0 blocked requests, 25 of 25 click and rule checks pass. No dialog body scrolls.
- Collision check on all 35 screens: no overlap, no icon and text pair closer than 4 px. The remaining hits are the grid columns behind the scroll edge, touch targets of icon buttons, and floating labels, which the check measures before Material scales them.
- Keyboard use, focus order, screen readers, and contrast ratios were not tested. The build cards need those checks.

## Strings

<!-- strings -->
Drafted strings: 66. A string that repeats with another number counts once.

| Drafted string | States |
| --- | --- |
| Suspend | 01, 02, 16, 17 |
| Reactivate | 01 |
| Move to OU | 01, 02, 06, 07, 16, 17 |
| Require password change | 01, 02, 09, 16, 17 |
| Actions | 02, 10, 11, 12, 13, 14, 15, 16, 17, 19 |
| Keeps the password until the next sign-in | 02, 16, 17 |
| Reset password | 02, 12, 13, 14, 15, 16, 19 |
| Replaces the password now | 02 |
| Suspend users | 03, 04, 05, 20 |
| 1 proposed user is a Google administrator. Review this user before you continue. | 03, 09, 20 |
| 2 selected users are outside your access and are left out of the job. The list does not show them. | 03, 09, 20 |
| Current status | 03, 05, 20 |
| New status | 03, 05, 20 |
| Excluded · Already suspended | 03, 20 |
| Excluded · Used for the Google connection | 03, 09, 20 |
| Suspend 20 users | 04 |
| Suspended users cannot sign in to Google, and new email does not reach them. Google does not delete their data. | 04 |
| Reactivate restores access. | 04, 10 |
| 1 of these users is a Google administrator. | 04, 08 |
| 3 excluded users stay out of the job. / 5 excluded users stay out of the job. | 04, 08 |
| SUSPEND | 04 |
| These users get the Google settings of /Students/High School. | 07 |
| Current organization unit | 07 |
| New organization unit | 07 |
| Excluded · Already in this organization unit | 07 |
| Move 4 users | 07 |
| Sign out users | 08 |
| Sign out 22 users | 08 |
| Google signs these users out in every browser and on every device. | 08 |
| Their password stays the same. They sign in again with it. | 08 |
| SIGN OUT | 08 |
| The present password works until the next sign-in. Then Google asks for a new password. Reset password is different. It replaces the password now, for one user. | 09 |
| Password now | 09 |
| At next sign-in | 09 |
| Stays the same | 09 |
| New password required | 09 |
| Require password change for 22 users | 09 |
| Suspend user | 10 |
| This user cannot sign in to Google, and new email does not reach the user. Google does not delete the data. | 10 |
| Status saved to Google · Job | 11 |
| The new password replaces the present password now. | 12, 13 |
| New password | 12, 13, 14, 19 |
| Create a password automatically | 12, 13 |
| Enter a password | 12, 13 |
| Ask for a new password at next sign-in | 12, 13 |
| Password | 13 |
| Enter 8 to 100 characters. | 13 |
| Google accepted the new password. | 14, 19 |
| Copy password | 14, 19 |
| Copy this password now. Campus Commander cannot show it again. | 14, 19 |
| Google asks for a new password at the next sign-in. | 14, 19 |
| The new password is not confirmed | 15 |
| Google did not answer. Campus Commander does not know if the present password still works. Reset the password again. | 15 |
| Reset again | 15 |
| Not available for Google administrators | 16 |
| User Password Reset | 18 |
| Reset password · Includes User Read | 18 |
| Amara Okafor is suspended. | click path |
| Password copied. | click path |
| Account actions | click path |
| Suspend blocks sign-in to Google. Google does not delete the data. | click path |
| Reactivate lets a suspended user sign in again. | click path |
| Move to OU changes the organization unit and the Google settings that come with it. | click path |
| Sign out ends every Google session. The password stays the same. | click path |
| Require password change keeps the present password until the next sign-in. Then Google asks for a new password. | click path |
| Reset password replaces the password now, for one user. | click path |

Reused strings: 131. Paths start at `frontend/src/app/`. `contracts:` is `libs/application-contracts/src/lib/`.

| Reused string | Source | States |
| --- | --- | --- |
| Campus Commander | `shell/shell.html` | most |
| Devices | `access/role-editor.ts` | most |
| Users | `users/user-attribute-bulk-messages.ts` | most |
| Fleet Status | `shell/shell.html` | most |
| Jobs | `access/role-editor.ts` | most |
| Your account | `shell/shell.html` | most |
| Development review. Google sign-in and Workspace data are simulated. Use the sample service-account file. Do not upload real credentials. | `shell/shell.html (template)` | most |
| Google Workspace accounts | `users/users.html` | most |
| Your access: School accounts, Staff directory | `access-scope/scope-caption.ts (template)` | most |
| Custom attributes | `users/user-attribute-messages.ts` | most |
| Add a filter | `users/user-filter.html` | most |
| Clear filters | `users/users.html` | most |
| Refresh | `users/user-attribute-messages.ts` | most |
| Bulk Actions | `users/user-attribute-bulk-messages.ts` | most |
| Set attributes | `users/user-attribute-bulk-messages.ts` | 01 |
| Sign out | `shell/shell.html` In the app this literal ends the session of the person (user menu). | 01, 02, 16, 17 |
| Name | `users/user-fields.ts` | most |
| Primary email | `users/user-attribute-bulk-messages.ts` | most |
| Organization unit | `users/user-detail.html` | most |
| Status | `users/user-attribute-edit-messages.ts` | most |
| Last sign-in | `users/user-detail.html` | most |
| 2-step verification | `users/user-detail.html` | most |
| Active | `users/user-fields.ts` | most |
| Enrolled | `users/user-fields.ts` | most |
| Not enrolled | `users/user-fields.ts` | most |
| Suspended | `users/user-fields.ts` | most |
| 2,390 matching users · 2,390 in your access | `users/user-status-panel.ts (template)` | most |
| Directory observed Nov 1, 9:12 AM | `users/user-status-panel.ts (template)` | most |
| Version development · Build client-review | `shell/shell.html (template)` | most |
| Google connection | `shell/shell.html` | most |
| Customer settings | `shell/shell.html` | most |
| Job settings | `shell/shell.html` | most |
| Diagnostics | `shell/shell.html` | most |
| Schools | `platform-access/scoped-grants.html` | most |
| Platform access | `platform-access/platform-access.html` | most |
| Platform invitations | `shell/shell.html` | most |
| Roles | `access/access-messages.ts` | most |
| OrgUnit collections | `access/access-messages.ts` | most |
| Access assignments | `access/access-messages.ts` | most |
| Audit records | `shell/shell.html` | most |
| User details · /Students/High School | `users/user-detail.html (template)` | most |
| Back to users | `users/user-detail.html` | most |
| Next user | `users/user-detail.html` | most |
| Account | `users/user-detail.html` | most |
| Created | `users/user-detail.html` | most |
| Organization | `users/user-detail.html` | most |
| Department | `users/user-detail.html` | most |
| Not set | `users/user-attribute-edit-messages.ts` | most |
| Title | `users/user-detail.html` | most |
| Edit | `users/user-attribute-edit-messages.ts` | most |
| No values set | `users/user-attribute-sections.ts` | most |
| Yes | `users/user-attribute-edit-messages.ts` | most |
| Services ready | `shell/shell.html (template)` | most |
| Google results are out of date | `google-connection/health.store.ts` | most |
| 25 selected users | `users/user-attribute-bulk-messages.ts (template)` | 03, 04, 08, 09, 20 |
| = | `users/user-attribute-bulk-dialog.html` | 03, 05, 07, 09, 20 |
| Proposed | `users/user-attribute-edit-messages.ts` | 03, 07, 09, 20 |
| + | `users/user-attribute-bulk-dialog.html` | 03, 05, 07, 09, 20 |
| Excluded | `users/user-attribute-edit-messages.ts` | 03, 07, 09, 20 |
| All | `users/user-attribute-bulk-dialog.ts` | 03, 05, 07, 09, 20 |
| User | `users/user-attribute-bulk-messages.ts` | 03, 05, 07, 09, 20 |
| Delegated admin | `users/user-fields.ts` | 03, 09, 20 |
| Not updated | `users/user-attribute-edit-messages.ts` | 03, 07, 09, 20 |
| 1–10 of 23 users | `users/user-attribute-bulk-dialog.ts (template)` | 03, 09, 20 |
| Cancel | `users/user-attribute-bulk-messages.ts` | most |
| Continue to confirmation | `devices/device-action-sheet.html` | 03, 20 |
| Type SUSPEND to confirm | `users/user-category-messages.ts (template)` | 04 |
| Back | `users/user-attribute-bulk-messages.ts` | 04, 07, 08 |
| Job UAC-001 · Needs review | `users/user-attribute-bulk-dialog.html (template)` | 05 |
| changes | `users/user-attribute-bulk-dialog.ts` | 05 |
| Succeeded | `users/user-attribute-bulk-messages.ts` | 05 |
| Failed | `users/user-attribute-bulk-messages.ts` | 05 |
| Unknown | `users/user-category-messages.ts` | 05 |
| Finished Nov 1, 9:41 AM | `users/user-attribute-bulk-messages.ts (template)` | 05 |
| Outcome | `users/user-attribute-bulk-messages.ts` | 05 |
| Google denied this change for the user. | `contracts: users.ts` | 05 |
| The network failed before Google answered. | `contracts: users.ts` | 05 |
| 1–10 of 20 changes | `users/user-attribute-bulk-dialog.ts (template)` | 05 |
| Executed by Lee Tran · Nov 1, 9:41 AM | `users/user-attribute-bulk-messages.ts (template)` | 05 |
| Done | `users/user-attribute-bulk-messages.ts` | 05, 14, 19 |
| 6 selected users | `users/user-attribute-bulk-messages.ts (template)` | 06 |
| Find an organization unit | `users/user-filter.html` | 06 |
| Selected: /Students/High School | `devices/device-org-unit-picker.html (template)` | 06 |
| Review | `users/user-attribute-bulk-messages.ts` | 06 |
| 6 selected users · /Students/High School | `users/user-attribute-bulk-messages.ts (template)` | 07 |
| 1–6 of 6 users | `users/user-attribute-bulk-dialog.ts (template)` | 07 |
| Type SIGN OUT to confirm | `users/user-category-messages.ts (template)` | 08 |
| Suspension reason | `users/user-detail.html` | 11 |
| Close | `users/user-attribute-bulk-dialog.html` | 15 |
| User details · /Staff/High School | `users/user-detail.html (template)` | 16 |
| Settings | `access/access-messages.ts` | 18 |
| Edit role | `access/access-messages.ts` | 18 |
| Role name | `access/access-messages.ts` | 18 |
| Permissions | `access/access-messages.ts` | 18 |
| 0 of 8 | `access/role-editor.html (template)` | 18 |
| Device Read | `contracts: access.ts` | 18 |
| Device Write | `contracts: access.ts` | 18 |
| Includes Device Read | `access/role-editor.ts (template)` | 18 |
| Device Bulk Actions | `contracts: access.ts` | 18 |
| Device Commands | `contracts: access.ts` | 18 |
| Reboot · Includes Device Read | `access/role-editor.ts (template)` | 18 |
| Device Wipe | `contracts: access.ts` | 18 |
| Wipe user data, Powerwash · Includes Device Read | `access/role-editor.ts (template)` | 18 |
| Device Status | `contracts: access.ts` | 18 |
| Disable, Re-enable · Includes Device Read | `access/role-editor.ts (template)` | 18 |
| Device Deprovision | `contracts: access.ts` | 18 |
| Device Export | `contracts: access.ts` | 18 |
| Export, Reports · Includes Device Read | `access/role-editor.ts (template)` | 18 |
| Google users | `access/role-editor.ts` | 18 |
| 3 of 5 | `access/role-editor.html (template)` | 18 |
| User Read | `contracts: access.ts` | 18 |
| Included | `access/access-messages.ts` | 18 |
| User Write | `contracts: access.ts` | 18 |
| Includes User Read | `access/role-editor.ts (template)` | 18 |
| User Bulk Actions | `contracts: access.ts` | 18 |
| User Schema Manage | `contracts: access.ts` | 18 |
| Applies to the whole domain | `access/access-messages.ts` | 18 |
| 0 of 2 | `access/role-editor.html (template)` | 18 |
| Job Read | `contracts: access.ts` | 18 |
| Job Manage | `contracts: access.ts` | 18 |
| Cancel · Includes Job Read | `access/role-editor.ts (template)` | 18 |
| Delete role | `access/access-messages.ts` | 18 |
| 1 access assignment uses this role | `access/access-messages.ts` | 18 |
| Save role | `access/access-messages.ts` | 18 |
| 1–10 of 20 proposed changes | `users/user-attribute-bulk-dialog.ts (template)` | click path |
| 1–3 rows · 5 excluded | `users/user-attribute-bulk-dialog.ts (template)` | click path |
| Job UAC-001 · Running | `users/user-attribute-bulk-dialog.html (template)` | click path |
| Saving to Google… | `users/user-attribute-edit-messages.ts` | click path |
| 1–1 of 1 change | `users/user-attribute-bulk-dialog.ts (template)` | click path |
| Job UAC-002 · Running | `users/user-attribute-bulk-dialog.html (template)` | click path |
| Job UAC-002 · Completed | `users/user-attribute-bulk-dialog.html (template)` | click path |

The other visible strings are 85 scenario values and 14 labels of the built grid package.
<!-- /strings -->
