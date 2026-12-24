# Users S5 export and import: approved mockup notes

## Approval and build rulings

- The owner approved the states 01 to 30 on 2026-12-24, verbatim: "yes to all". The question was: "Do you approve the export and import screens? That build can't start until you do."
- That answer accepts the numbered composition choices below.
- The eng-lead named two behaviors with the question. The answer accepts both:
  - "No export permission: Export and Reports appear greyed out with a reason, as they do for devices." No picture draws this behavior.
  - "Damaged ID numbers: if a spreadsheet strips the leading zeros from a value (004521 becomes 4521), that row is rejected. This only works when Google already has a value to compare with." Row 17 of state 14 shows this rejection.
- The text is "Import changes existing users only." User creation is intended later work, so no text says that an import never creates users.
- Header exception: the PNGs show the header of the review build with example values. The build keeps the app header.
- The repository stores each PNG of the mockup as `2026-12-24-user-export-import-<file name>`. It does not store the HTML file or the build scripts.

# Users export, reports, and import mockup: notes

Proposal mockup of slice S5: Export, Reports, and Import of Google users in dialogs.
Files: `user-export-import-mockup.html`, `png/`, `render-report.json`, `build.py`, `render.cjs`, `check-strings.py`, `run.sh`, `src/`, `work/`.
Every element is HTML and CSS. No state holds a screenshot. The app source equals `origin/main` at `a833ff8b`.
The PNGs show the header of the review build with example values. The banner "Development review." is part of that build.
The mockup draws no user creation. The text is "Import changes existing users only."

## States

| No | PNG | What it shows | Data |
| --- | --- | --- | --- |
| 01 | `png/01-bulk-menu.png` | Bulk Actions: the six S4 entries, a divider, then Export, Reports, Import | 50 users selected |
| 02 | `png/02-export-setup.png` | Export, setup. CSV only, with the personal data note | 50 users selected |
| 03 | `png/03-export-over-limit.png` | Export, over the limit. The export button is disabled | Select All of 62,480 users |
| 04 | `png/04-export-running.png` | Export, running, with the left-out line | EXP-001, 32 of 48 rows, 2 users left out |
| 05 | `png/05-export-ready.png` | Export, file ready. No expiry line | EXP-001, 48 rows, 21 columns |
| 06 | `png/06-export-help.png` | Help, Export topic: columns, editing rules, limit | As 02 |
| 07 | `png/07-reports-setup.png` | Reports, setup, with the visible attribute columns | 8 visible grid columns |
| 08 | `png/08-reports-ready.png` | Reports, file ready | EXP-002, 48 rows, 8 columns |
| 09 | `png/09-import-setup.png` | Import, setup. The header check passed | The edited file of EXP-001 with one added column |
| 10 | `png/10-import-header-check.png` | Import, failed header check | A file without the User ID column |
| 11 | `png/11-import-help.png` | Help, Import topic: modes, rules, status codes, attribute cells | As 09 |
| 12 | `png/12-validation-running.png` | Validation, running | IMP-001, 8 of 12 stale users read |
| 13 | `png/13-review-proposed.png` | Review, proposed changes. Row 6 holds a status change, a move, and two attribute changes | IMP-001, 14 changes on 10 users |
| 14 | `png/14-review-rejected.png` | Review, rejected rows | IMP-001, 8 rows. See the table of refusals |
| 15 | `png/15-review-warnings.png` | Review, warnings | IMP-001, one unknown column and one Google administrator |
| 16 | `png/16-confirm-suspend.png` | Execute, with the typed word SUSPEND | IMP-001 suspends 2 users |
| 17 | `png/17-confirm-no-suspend.png` | Execute, no typed word | IMP-002, 18 changes on 9 users, no Suspend |
| 18 | `png/18-results-running.png` | Results, running, one job | CHG-001, 4 of 10 users complete |
| 19 | `png/19-results-finished.png` | Results, finished | CHG-001, 11 succeeded, 2 failed, 1 unknown |
| 20 | `png/20-results-failed.png` | Results, Failed tab. It holds the Unknown change too | CHG-001, 3 changes |
| 21 | `png/21-plan-expired.png` | Plan expired | IMP-002, not executed in 1 hour |
| 22 | `png/22-plan-cancelled.png` | Plan cancelled | IMP-003, 2 changes |
| 23 | `png/23-no-changes.png` | No change | IMP-004, the unedited file of EXP-001 |
| 24 | `png/24-rejected-only.png` | Rejected rows only | IMP-005, 4 rejected rows |
| 25 | `png/25-validation-failed.png` | Validation failed | IMP-006, no Checksum column in Sync changes |
| 26 | `png/26-validation-stopped.png` | Validation stopped | IMP-007, stopped after 4 of 12 reads |
| 27 | `png/27-role-editor.png` | Role editor with User Export under Google users | The role Account Technician |
| 28 | `png/28-review-dark.png` | State 13, dark theme | As 13 |
| 29 | `png/29-results-dark.png` | State 19, dark theme | As 19 |
| 30 | `png/30-review-320.png` | State 13, 320 x 800 | As 13 |

Each PNG is a viewport capture at deviceScaleFactor 1. States 01 to 29 are 1440 x 900.
The dashed pill in the header opens the state list. It is an annotation and the PNGs omit it.
Deep links `#01-bulk-menu` to `#30-review-320` work. A wide window shows state 30 in a 320 x 800 frame.
The click paths use more steps (`EXTRA` in `src/mockup.js`), with captures in `work/extra/`. Six of them show other states at 320 px.
A click on the phase list or on the job line ends a running step.

## Scenario

- The date is November 2. Lee Tran is a school technician. All users, emails, and files are invented.
- Export: 50 selected users = 48 exported + 2 outside the export access.
- Columns of the edit export: 7 fixed columns + 14 attribute columns = 21.
- IMP-001: 51 rows = 30 unchanged + 3 no change needed + 10 proposed + 8 rejected. The 51 rows are the 48 exported rows and 3 rows that a person added.
- IMP-001: 21 edited rows = 3 + 10 + 8.
- IMP-001: 14 changes = 8 attribute changes + 2 moves + 2 reactivations + 2 suspensions.
- CHG-001: 14 changes = 11 succeeded + 2 failed + 1 unknown. 10 users = 8 + 1 + 1.
- CHG-001 while it runs: 14 changes = 6 succeeded + 2 failed + 6 pending.
- IMP-002: 30 rows = 0 + 21 + 9 + 0. IMP-003: 12 = 9 + 1 + 2 + 0. IMP-004: 48 = 48 + 0 + 0 + 0. IMP-005: 6 = 2 + 0 + 0 + 4.
- The script stops on load when a row or change count drifts.

### Refusals and the fact that explains each one

| State | Row | Refusal | Fact |
| --- | --- | --- | --- |
| 14 | 11 | The connection account | The reason names the use of the account |
| 14 | 13 | Wrong type | The submitted value `eight` for a whole number |
| 14 | 17 | Damaged number, zeros lost | The reason shows the value that Google holds |
| 14 | 21 | Unknown organization unit | The submitted path |
| 14 | 38 | Outside the write access | The reason names the unit |
| 14 | 50 | Unknown User ID | The submitted ID only |
| 14 | 51 | Outside the read access | The same text as row 50, so the report does not reveal the user |
| 14 | 52 | No User ID | The submitted value reads Blank |
| 24 | 3 | A status word that is not in upper case | The reason lists the two codes |
| 24 | 4 | `[clear]` in Organization unit | The built device text |
| 24 | 5 | Damaged number, short form | The submitted value `2.0045E+13` |
| 24 | 7 | Wrong type | The submitted value `TRUE` |
| 13, 15 | 3 | Warning: Google administrator | The chip Delegated admin under the name |

## Composition choices

1. **One line for each changed value.** A file with many attribute columns adds no table column. The chip holds the attribute name.
2. **Grouped lines.** The lines of one user share the row number, the name, and the email. A border separates two users. The next page repeats the three cells.
3. **Order in a group.** Status first, then the move, then the attributes in file order.
4. **Primary email column.** The proposed changes show the email beside the name, because two users can share a name. The other tables have no space for it. At 320 px the email sits under the name in each table.
5. **Chip tones.** Suspend is a warning, Reactivate is a success, Move and attributes are neutral.
6. **Google administrator.** The role sits as a chip under the name, a warning line sits under the counts, and the confirm step repeats the count. S4 uses the same three places.
7. **Confirm step.** One list shows the kinds of change with their counts. The block for Suspend names the users. The button is red only when the plan suspends a user.
8. **One job in the results.** The band keeps the device layout with one row. It counts users, because one request holds all changes of one user. The counts line above it counts changes.
9. **One reason for each user in the results.** The reason sits under the first change of the user. Each change keeps its own result chip.
10. **Format as a plain item.** CSV is the only format, so no radio button exists.
11. **Personal data note.** It is the last line above the buttons in Export and in Reports.
12. **Left-out line.** It shows in the running and the ready step, as in the device dialog. The setup shows the selected count.
13. **Rejected rows without a user.** An unknown ID reads "Not found". A row without an ID reads "No User ID".
14. **Help.** The device help pane with its four topics. The Import topic holds the status codes and the forms of attribute cells.
15. **320 px.** The table scrolls sideways inside its own region. The counts wrap in pairs of sign and number, and the dialog body scrolls.
16. **Import without a selection.** Export and Reports are disabled without a selection and carry no note, as in Devices (`work/extra/x-menu-none.png`).

## Differences from the device screens

1. The noun is user. The ID column is User ID.
2. No format choice, no Google Drive, no Google Sheet, and no schedule.
3. No expiry sentence for a finished file, because files stay.
4. The status has two columns: Current status and New status.
5. The typed word is SUSPEND. No reason code exists.
6. The confirm list shows four kinds of change. Execute creates one job, and the band of the results has one row.
7. The device table repeats the row number and the device on each line. This table groups the lines (choice 2).
8. The proposed changes have six columns with Primary email. The device table has five.
9. The page buttons follow the built Users review: 32 px with a border.
10. The app defects below are corrected.

## Departures from the brief

- State 21 uses IMP-002 and not IMP-001, because CHG-001 executed IMP-001.
- The set has 30 PNGs and not 24 to 28. The confirm step without a typed word and the Failed tab have their own states.

## Product questions

1. A person without User Export: show Export and Reports disabled with a reason, or hide them? Recommended: disabled with a reason, as in Devices. No state draws it.
2. A number that lost its leading zeros: reject the row, or warn? Recommended: reject. The check compares the cell with the value in Google, so a user without a value passes the check.
3. The setup button reads "Export 50 users" and the file holds 48. Recommended: keep it, as in Devices. The dialog states the 2 left-out users in the next step.
4. Row 38 of state 14 names the organization unit of a user whom the person can see and cannot change. Recommended: keep the name, because the person already sees that unit in the grid.

## App defects found, corrected in the mockup

1. `devices/device-import-dialog.css` (`.tone-info`) and `devices/device-export-import-dialog.css` (`.is-on`) use `--cc-accent` as a text or icon color.
2. `devices/device-import-dialog.css` has a color rule for `.check-line.ok` and none for `.check-line.bad`, so a refused header does not read in the error color.
3. At 599 px and less the report table of `devices/device-import-dialog.css` shrinks to 11 px text, breaks words at any letter, and hides the link of the record.
4. The empty message of a table is not centered, because the paragraph width limit of `styles.scss` applies inside the cell.

## Checks

- `render-report.json`: 30 states and 19 more steps, 0 problems, 0 blocked requests, 53 of 53 click and rule checks pass.
- The rule checks include: rows 50 and 51 look the same, no text says that an import never creates users, no text names an expiry of a file, no dialog text uses `--cc-accent`, and the download icon sits 4 px before its label.
- Collision check on all 49 screens (`work/collision-report.json`): no colliding elements. The hits that remain are layouts by design. `collisionKnownGroups` in `render-report.json` counts them: the activity badge on the bell, touch targets of icon buttons, the grid behind the dialog, floating labels before their scale, scroll regions, and values with an ellipsis and a title.
- Each PNG was opened and inspected.
- Not tested: keyboard use, focus order, screen readers, and contrast ratios. No pixel comparison with an app screenshot was made for this mockup.

## Strings

A drafted string is not in the app source at `a833ff8b`. The approved S4 mockup already holds some of them: Suspend, Reactivate, Move to OU, Require password change, Current status, New status, the two administrator lines, the data line of Suspend, and the User Password Reset line.

<!-- strings -->
Drafted strings: 70. A string that repeats with another number counts once.

| Drafted string | States |
| --- | --- |
| Suspend | 01, 13, 16, 18, 19, 28, 29, 30 |
| Reactivate | 01, 13, 16, 18, 19, 28, 29, 30 |
| Move to OU | 01, 16, 17 |
| Require password change | 01 |
| Export users | 02, 03, 04, 05, 06 |
| 50 selected users · Not submitted / 62,480 selected users · Not submitted | 02, 03, 06, 07 |
| The file holds personal data: names, email addresses, and attribute values. | 02, 03, 06, 07 |
| Export 50 users / Export 62,480 users | 02, 03, 06 |
| An edit export holds at most 50,000 users. This selection holds 62,480. Filter the grid to 50,000 users or fewer, then select them again. | 03 |
| 2 selected users are outside your access and are left out of the export. / 2 selected users are outside your access and are left out of the report. | 04, 05, 08 |
| Export writes one row per selected user. Edit the file, then import it. | 06 |
| User ID | 06, 14 |
| Identifies the user. Keep it. | 06 |
| Current status | 06 |
| New status | 06, 14, 24 |
| Blank. Editable with a status code | 06 |
| Editable. One column for each attribute | 06 |
| New status and Organization unit cannot be cleared. | 06 |
| A User ID starts with ID-. The prefix keeps every digit in a spreadsheet. | 06 |
| The Import topic lists the status codes and the forms of the attribute cells. | 06 |
| An edit export holds at most 50,000 users. | 06 |
| Import users | 09, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 20, 21, 22, 23, 24, 25, 26, 28, 29, 30 |
| Checks every row and resets the users to the file. Ignores the Checksum column. | 11 |
| Import changes existing users only. Each row needs the User ID of the export. | 11 |
| One invalid cell rejects the whole row. | 11 |
| A file without an attribute column keeps that attribute. | 11 |
| New status cell | 11 |
| Reactivates a suspended user | 11 |
| SUSPENDED | 11, 14 |
| Suspends an active user | 11 |
| Codes match in upper case. | 11 |
| Attribute cells | 11 |
| Form | 11 |
| 1 to 500 characters. Keep leading zeros. | 11 |
| Digits only | 11 |
| Yes or No | 11 |
| One value on each line of the cell | 11 |
| Refresh stale users | 12, 25, 26 |
| Proposed changes: 2 attribute changes on 2 users / Proposed changes: 8 attribute changes on 7 users · Move 2 users · Reactivate 2 users · Suspend 2 users / Proposed changes: 9 attribute changes on 9 users · Move 9 users | 13, 14, 15, 21, 22, 28, 30 |
| 1 proposed user is a Google administrator. Review this user before you continue. | 13, 14, 15, 28, 30 |
| Sync all rows checks every row, so no row counts as unchanged. Validation refreshed 4 stale users from Google before the comparison. Oldest observation Nov 1, 4:20 PM / Validation refreshed 1 stale user from Google before the comparison. Oldest observation Nov 1, 5:10 PM / Validation refreshed 12 stale users from Google before the comparison. Oldest observation Nov 1, 4:20 PM / Validation refreshed 2 stale users from Google before the comparison. Oldest observation Nov 1, 5:10 PM | 13, 14, 15, 21, 22, 24, 28, 30 |
| Used for the Google connection. An import cannot change its status or organization unit. | 14 |
| The cell lost its leading zeros. Google holds 004521. | 14 |
| Outside your access. You do not have User Write for /Staff/District Office. | 14 |
| Not found | 14 |
| No user with this ID in your access. | 14 |
| No User ID | 14 |
| Blank | 14 |
| This row has no User ID. Import changes existing users only. | 14 |
| This user is a Google administrator. Review the change before you execute. | 15 |
| Execute 14 changes on 10 users? / Execute 18 changes on 9 users? | 16, 17 |
| Execute creates one job. It sends all changes of one user together. | 16, 17 |
| 2 changes · 2 users / 8 changes · 7 users / 9 changes · 9 users | 16, 17 |
| Suspend 2 users: Aaron Whitfield, Aiden Murphy | 16 |
| Suspended users cannot sign in to Google, and new email does not reach them. Google does not delete their data. | 16 |
| 1 of these users is a Google administrator. | 16 |
| 4 of 10 users complete · 6 pending · 1 failed | 18 |
| 10 users: 8 succeeded · 1 failed · 1 unknown | 19, 20, 29 |
| No user needed a refresh. | 23 |
| New status accepts ACTIVE and SUSPENDED. Write the word in upper case. | 24 |
| The spreadsheet shortened this number. Write all its digits. | 24 |
| The 4 user reads that finished before the stop stay stored. | 26 |
| Reset password · Includes User Read | 27 |
| User Export | 27 |
| Export, Reports · Includes User Read | 27 |
| Reports writes the visible grid columns of the selected users, in grid order. | click path |
| A report holds at most 50,000 users. | click path |
| A report cannot be imported. | click path |
| Validation checks the file against the current users and writes a plan. Nothing reaches Google before Execute. | click path |
| A plan that suspends a user needs the typed word SUSPEND. | click path |

Reused strings: 247. Paths start at `frontend/src/app/`. `contracts:` is `libs/application-contracts/src/lib/`.

| Reused string | Source | States |
| --- | --- | --- |
| Campus Commander | `shell/shell.html` | most |
| Devices | `access/role-editor.ts` | most |
| Users | `users/user-attribute-bulk-messages.ts` | most |
| Jobs | `access/role-editor.ts` | most |
| Your account | `shell/shell.html` | most |
| Development review. Google sign-in and Workspace data are simulated. Use the sample service-account file. Do not upload real credentials. | `shell/shell.html (template)` | most |
| Google Workspace accounts | `users/users.html` | most |
| Your access: School accounts, Staff directory | `access-scope/scope-caption.ts (template)` | most |
| Custom attributes | `users/user-attribute-messages.ts` | most |
| Add a filter | `users/user-filter.html` | most |
| Clear filters | `users/users.html` | most |
| Refresh | `users/user-attribute-messages.ts` | most |
| Set attributes | `users/user-attribute-bulk-messages.ts` | 01, 16, 17 |
| Sign out | `shell/shell.html` | 01 |
| Export | `devices/device-export-messages.ts` | 01, 06, 11 |
| Reports | `devices/device-export-messages.ts` | 01, 06, 11 |
| Import | `devices/device-export-messages.ts` | 01, 06, 11 |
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
| Directory observed Nov 1, 6:05 AM | `users/user-status-panel.ts (template)` | most |
| Version development · Build client-review | `shell/shell.html (template)` | most |
| Format | `devices/device-export-messages.ts` | 02, 03, 06, 07 |
| CSV file | `devices/device-export-messages.ts` | 02, 03, 05, 06, 07, 08 |
| Cancel | `users/user-attribute-bulk-messages.ts` | most |
| 62,480 matching users · 62,480 in your access | `users/user-status-panel.ts (template)` | 03 |
| Job EXP-001 · Running | `devices/device-export-import-dialog.html (template)` | 04 |
| Write rows | `devices/device-export-messages.ts` | 04 |
| 32 of 48 | `devices/device-export-import-dialog.html (template)` | 04 |
| Prepare download | `devices/device-export-messages.ts` | 04 |
| Closing this dialog keeps the export running. | `devices/device-export-messages.ts` | 04 |
| Close | `users/user-attribute-bulk-dialog.html` | 04, 12, 25, 26 |
| Job EXP-001 · Completed | `devices/device-export-import-dialog.html (template)` | 05 |
| Ready | `jobs/job-detail.html` | 05, 08 |
| 11.4 KB | `devices/device-export-messages.ts (template)` | 05 |
| 48 rows | `devices/device-import-messages.ts (template)` | 05, 08 |
| 21 columns | `devices/device-import-messages.ts (template)` | 05 |
| Done | `users/user-attribute-bulk-messages.ts` | most |
| Download CSV | `jobs/job-detail.ts` | 05, 08 |
| Export and import help | `devices/device-export-import-dialog.html` | 06, 11 |
| Review | `users/user-attribute-bulk-messages.ts` | 06, 11 |
| Column | `devices/device-export-help.html` | 06 |
| Use | `platform-access/scoped-grants.html` | 06 |
| Read-only | `devices/device-export-messages.ts` | 06 |
| Editable | `devices/device-export-messages.ts` | 06 |
| Checksum | `contracts: device-edit-template.ts` | 06 |
| Marks the rows that you edit. Keep it. | `devices/device-export-messages.ts` | 06 |
| Editing rules | `devices/device-export-messages.ts` | 06 |
| A blank cell keeps the current value. | `devices/device-export-messages.ts` | 06, 11 |
| [clear] empties a custom attribute. | `devices/device-export-messages.ts (template)` | 06, 11 |
| Limits | `devices/device-export-messages.ts` | 06 |
| Create a report | `devices/device-export-messages.ts` | 07, 08 |
| Visible grid columns | `devices/device-export-messages.ts` | 07 |
| Create report | `audit/entity-job-history.html` | 07 |
| Job EXP-002 · Completed | `devices/device-export-import-dialog.html (template)` | 08 |
| 5.9 KB | `devices/device-export-messages.ts (template)` | 08 |
| 8 columns | `devices/device-import-messages.ts (template)` | 08 |
| CSV file · Not submitted | `devices/device-import-messages.ts` | 09, 10, 11 |
| Import mode | `devices/device-import-messages.ts` | 09, 10, 11 |
| Sync changes | `contracts: device-edit-template.ts` | most |
| Sync all rows | `contracts: device-edit-template.ts` | 09, 10, 11, 17, 21 |
| Source | `devices/device-import-messages.ts` | 09, 10, 11 |
| Drop a CSV file here | `devices/device-import-messages.ts` | 09, 10, 11 |
| Choose CSV file | `devices/device-import-messages.ts` | 09, 10, 11 |
| 12.2 KB | `devices/device-export-messages.ts (template)` | 09, 11, 12, 26 |
| 22 columns | `devices/device-import-messages.ts (template)` | 09, 11 |
| Header check passed. | `devices/device-import-messages.ts` | 09, 11 |
| Start validation | `devices/device-export-import-dialog.ts` | 09, 10, 11 |
| 11.9 KB | `devices/device-export-messages.ts (template)` | 10 |
| 20 columns | `devices/device-import-messages.ts (template)` | 10 |
| The file is missing the User ID column. | `contracts: device-edit-template.ts (template)` | 10 |
| Import modes | `devices/device-import-messages.ts` | 11 |
| Checks the rows that changed since the export. Needs the Checksum column. | `devices/device-import-messages.ts` | 11 |
| Rules | `devices/device-import-messages.ts` | 11 |
| A file holds at most 50,000 rows. | `devices/device-import-messages.ts` | 11 |
| Status codes | `devices/device-import-messages.ts` | 11 |
| Effect | `users/user-category-messages.ts` | 11 |
| ACTIVE | `devices/device-action-messages.ts` | 11 |
| Info type | `users/user-attribute-messages.ts` | 11 |
| Text | `users/user-attribute-messages.ts` | 11 |
| Whole number | `users/user-attribute-messages.ts` | 11 |
| Yes or no | `users/user-attribute-messages.ts` | 11 |
| Date | `users/user-attribute-messages.ts` | 11 |
| YYYY-MM-DD | `jobs/schedule-text.ts` | 11 |
| Multiple values | `users/user-attribute-bulk-messages.ts` | 11 |
| Job IMP-001 · Running | `devices/device-export-import-dialog.html (template)` | 12 |
| · | `users/user-attribute-bulk-dialog.html` | most |
| Upload | `jobs/job-fields.ts` | 12, 25, 26 |
| Header check | `jobs/job-fields.ts` | 12, 25, 26 |
| Passed | `devices/device-import-messages.ts` | 12, 26 |
| 8 of 12 | `devices/device-export-import-dialog.html (template)` | 12 |
| Compare | `jobs/job-fields.ts` | 12, 25, 26 |
| Report | `jobs/job-fields.ts` | 12, 25, 26 |
| Rows read | `devices/device-import-messages.ts` | 12, 26 |
| Edited rows | `devices/device-import-messages.ts` | 12, 26 |
| Closing this dialog keeps the validation running. | `devices/device-import-messages.ts` | 12 |
| Stop validation | `devices/device-import-messages.ts` | 12 |
| Job IMP-001 · Completed | `devices/device-export-import-dialog.html (template)` | most |
| Rows | `jobs/job-fields.ts` | most |
| = | `users/user-attribute-bulk-dialog.html` | most |
| Unchanged | `devices/device-import-messages.ts` | most |
| + | `users/user-attribute-bulk-dialog.html` | most |
| No change needed | `users/user-attribute-edit-messages.ts` | most |
| Proposed | `users/user-attribute-edit-messages.ts` | most |
| Rejected | `devices/device-import-messages.ts` | most |
| Proposed changes | `devices/device-import-messages.ts` | most |
| Rejected rows | `devices/device-import-messages.ts` | most |
| Warnings | `devices/device-import-messages.ts` | most |
| Download rejected rows | `devices/device-import-messages.ts` | 13, 14, 15, 24, 28, 30 |
| Row | `devices/device-export-import-dialog.html` | most |
| User | `users/user-attribute-bulk-messages.ts` | most |
| Change | `users/user-category-messages.ts` | most |
| Current value | `users/user-attribute-edit-messages.ts` | most |
| New value | `users/user-attribute-edit-messages.ts` | most |
| No | `users/user-attribute-edit-messages.ts` | 13, 18, 19, 28, 29, 30 |
| Yes | `users/user-attribute-edit-messages.ts` | 13, 18, 19, 28, 29, 30 |
| Delegated admin | `users/user-fields.ts` | 13, 15, 28, 30 |
| Move | `users/user-grid.ts` | most |
| Clear value | `users/user-attribute-bulk-messages.ts` | 13, 18, 19, 20, 28, 29, 30 |
| Rows 1–10 of 14 proposed changes | `devices/device-import-messages.ts (template)` | 13, 28, 30 |
| Open | `devices/device-import-messages.ts` | 13, 14, 15, 16, 17, 28, 30 |
| Expires Nov 2, 3:41 PM | `devices/device-import-messages.ts (template)` | 13, 14, 15, 16, 28, 30 |
| Cancel import | `devices/device-import-messages.ts` | 13, 14, 15, 28, 30 |
| Execute 14 changes | `devices/device-import-messages.ts (template)` | 13, 14, 15, 16, 28, 30 |
| Cell | `devices/device-export-import-dialog.html` | 14, 24 |
| Submitted value | `devices/device-export-import-dialog.html` | 14, 24 |
| Reason | `devices/device-export-import-dialog.html` | 14, 24 |
| Grade level holds a whole number. | `users/user-attribute-value-rules.ts (template)` | 14 |
| No organization unit has the path /Students/Hgh School. | `contracts: device-import.ts (template)` | 14 |
| Rows 1–8 of 8 rejected rows | `devices/device-import-messages.ts (template)` | 14 |
| Warning | `devices/device-export-import-dialog.html` | 15 |
| Header row | `devices/device-export-import-dialog.html` | 15 |
| The column "Notes" is unknown. It stays out of every write. | `contracts: device-edit-template.ts (template)` | 15 |
| Rows 1–2 of 2 warnings | `devices/device-import-messages.ts (template)` | 15 |
| The 8 rejected rows stay out. Nothing in them runs. | `devices/device-import-messages.ts (template)` | 16 |
| Type SUSPEND to confirm | `devices/device-action-messages.ts (template)` | 16 |
| Back to review | `devices/device-export-import-dialog.ts` | 16, 17 |
| Job IMP-002 · Completed | `devices/device-export-import-dialog.html (template)` | 17, 21 |
| Expires Nov 2, 4:02 PM | `devices/device-import-messages.ts (template)` | 17 |
| Execute 18 changes | `devices/device-import-messages.ts (template)` | 17, 21 |
| changes | `users/user-attribute-bulk-dialog.ts` | 18, 19, 20, 29 |
| Succeeded | `users/user-attribute-bulk-messages.ts` | 18, 19, 20, 29 |
| Failed | `users/user-attribute-bulk-messages.ts` | 18, 19, 20, 25, 29 |
| Pending | `jobs/job-detail-fields.ts` | 18 |
| Updated live | `jobs/job-activity.html` | 18 |
| Import changes | `contracts: jobs.ts` | 18, 19, 20, 29 |
| Running | `users/user-category-messages.ts` | 18 |
| All changes | `users/user-category-messages.ts` | 18, 19, 20, 29 |
| Result | `audit/audit-records.html` | 18, 19, 20, 29 |
| Google denied this change for the user. | `contracts: users.ts` | 18, 19, 20, 29 |
| Rows 1–10 of 14 changes | `devices/device-import-results.ts (template)` | 18, 19, 29 |
| Executed | `devices/device-export-import-dialog.html` | 18, 19, 20, 29 |
| Executed by Lee Tran · Nov 2, 2:46 PM | `devices/device-import-results.ts (template)` | 18, 19, 20, 29 |
| Unknown | `users/user-category-messages.ts` | 19, 20, 29 |
| Finished Nov 2, 2:47 PM | `users/user-attribute-bulk-messages.ts (template)` | 19, 20, 29 |
| Needs review | `users/user-category-messages.ts` | 19, 20, 29 |
| The network failed before Google answered. | `contracts: users.ts` | 19, 20, 29 |
| Rows 1–3 of 3 changes | `devices/device-import-results.ts (template)` | 20 |
| Not set | `users/user-attribute-edit-messages.ts` | 21 |
| Rows 1–10 of 18 proposed changes | `devices/device-import-messages.ts (template)` | 21 |
| Expired | `jobs/job-detail-fields.ts` | 21 |
| The plan expired Nov 2, 4:02 PM. Nothing ran. | `devices/device-import-messages.ts (template)` | 21 |
| Validate again | `devices/device-import-messages.ts` | 21 |
| Job IMP-003 · Completed | `devices/device-export-import-dialog.html (template)` | 22 |
| Rows 1–2 of 2 proposed changes | `devices/device-import-messages.ts (template)` | 22 |
| Cancelled | `users/user-category-messages.ts` | 22 |
| Cancelled by Lee Tran · Nov 2, 4:15 PM. Nothing ran. | `devices/device-import-messages.ts (template)` | 22 |
| Import again | `devices/device-import-messages.ts` | 22, 24, 25, 26 |
| Job IMP-004 · Completed | `devices/device-export-import-dialog.html (template)` | 23 |
| No row needs an update. | `devices/device-import-messages.ts` | 23 |
| 0 proposed changes | `devices/device-import-messages.ts` | 23 |
| No changes | `devices/device-import-messages.ts` | 23, 24 |
| Every row matches its export checksum. No update is needed. | `devices/device-import-messages.ts` | 23 |
| Execute | `devices/device-import-messages.ts` | 23, 24 |
| Job IMP-005 · Completed | `devices/device-export-import-dialog.html (template)` | 24 |
| [clear] | `contracts: device-edit-template.ts` | 24 |
| Organization unit cannot be cleared. Write a unit path, or leave the cell blank to keep the current unit. | `contracts: device-edit-template.ts` | 24 |
| Charger issued holds Yes or No. | `users/user-attribute-value-rules.ts (template)` | 24 |
| Rows 1–4 of 4 rejected rows | `devices/device-import-messages.ts (template)` | 24 |
| Nothing can run. 4 rows are rejected. Correct the rows in the file, then import it again. | `devices/device-import-messages.ts (template)` | 24 |
| Job IMP-006 · Failed | `devices/device-export-import-dialog.html (template)` | 25 |
| 3.1 KB | `devices/device-export-messages.ts (template)` | 25 |
| The file is missing the Checksum column. | `contracts: device-edit-template.ts (template)` | 25 |
| Sync changes needs the Checksum column. Sync all rows ignores it. | `contracts: device-edit-template.ts` | 25 |
| Validation stopped before any row check. No report and no plan exist. Nothing reached Google. | `devices/device-import-messages.ts` | 25 |
| No report | `jobs/job-fields.ts` | 25, 26 |
| Job IMP-007 · Cancelled | `devices/device-export-import-dialog.html (template)` | 26 |
| 4 of 12 | `devices/device-export-import-dialog.html (template)` | 26 |
| Validation stopped. No report and no plan exist. Nothing reached Google. | `devices/device-import-messages.ts` | 26 |
| Cancellation requested by Lee Tran · Nov 2, 4:35 PM | `devices/device-export-import-dialog.ts (template)` | 26 |
| Google connection | `shell/shell.html` | 27 |
| Customer settings | `shell/shell.html` | 27 |
| Job settings | `shell/shell.html` | 27 |
| Diagnostics | `shell/shell.html` | 27 |
| Schools | `platform-access/scoped-grants.html` | 27 |
| Platform access | `platform-access/platform-access.html` | 27 |
| Platform invitations | `shell/shell.html` | 27 |
| Roles | `access/access-messages.ts` | 27 |
| OrgUnit collections | `access/access-messages.ts` | 27 |
| Access assignments | `access/access-messages.ts` | 27 |
| Audit records | `shell/shell.html` | 27 |
| Settings | `access/access-messages.ts` | 27 |
| Services ready | `shell/shell.html` | 27 |
| Google results are out of date | `google-connection/health.store.ts` | 27 |
| Edit role | `access/access-messages.ts` | 27 |
| Role name | `access/access-messages.ts` | 27 |
| Permissions | `access/access-messages.ts` | 27 |
| 0 of 8 | `access/role-editor.html (template)` | 27 |
| Includes Device Read | `access/role-editor.ts (template)` | 27 |
| Device Bulk Actions | `contracts: access.ts` | 27 |
| Reboot · Includes Device Read | `access/role-editor.ts (template)` | 27 |
| Wipe user data, Powerwash · Includes Device Read | `access/role-editor.ts (template)` | 27 |
| Disable, Re-enable · Includes Device Read | `access/role-editor.ts (template)` | 27 |
| Export, Reports · Includes Device Read | `access/role-editor.ts (template)` | 27 |
| Google users | `access/role-editor.ts` | 27 |
| 4 of 6 | `access/role-editor.html (template)` | 27 |
| Included | `access/access-messages.ts` | 27 |
| Includes User Read | `access/role-editor.ts (template)` | 27 |
| User Password Reset | `contracts: access.ts` | 27 |
| User Bulk Actions | `contracts: access.ts` | 27 |
| User Schema Manage | `contracts: access.ts` | 27 |
| Applies to the whole domain | `access/access-messages.ts` | 27 |
| 0 of 2 | `access/role-editor.html (template)` | 27 |
| Cancel · Includes Job Read | `access/role-editor.ts (template)` | 27 |
| Delete role | `access/access-messages.ts` | 27 |
| 1 access assignment uses this role | `access/access-messages.ts` | 27 |
| Save role | `access/access-messages.ts` | 27 |
| Job EXP-002 · Running | `devices/device-export-import-dialog.html (template)` | click path |
| Rows 11–14 of 14 proposed changes | `devices/device-import-messages.ts (template)` | click path |
| Rows 11–18 of 18 proposed changes | `devices/device-import-messages.ts (template)` | click path |
| Rows 11–14 of 14 changes | `devices/device-import-results.ts (template)` | click path |
| Rows 1–2 of 2 changes | `devices/device-import-results.ts (template)` | click path |
| Plan | `devices/device-import-messages.ts` | click path |
| A validated plan expires 1 hour after validation. Validate the file again after that. | `devices/device-import-messages.ts` | click path |
| Cancel import cancels the plan. Closing the dialog keeps the plan open until it expires. | `devices/device-import-messages.ts` | click path |
| Execute runs the valid rows only. Rejected rows never run. | `devices/device-import-messages.ts` | click path |
| Rejected rows and warnings | `devices/device-import-messages.ts` | click path |
| Download rejected rows gives the rejected rows with their reasons. Correct them in the file, then import it again. | `devices/device-import-messages.ts` | click path |
| A warning does not block Execute. | `devices/device-import-messages.ts` | click path |

The other visible strings are 156 scenario values and 20 labels of the built grid package.
<!-- /strings -->
