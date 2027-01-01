# Google users and custom attributes

Status: slice S1 signed off on 2026-11-18, slice S2 signed off on 2026-11-24, slice S3 signed off on 2026-11-28, and slice S4 signed off on 2026-12-30 ([S4 sign-off](#s4-sign-off--2026-12-30)). The live read-only check stays open. On 2026-12-24 the owner approved the S5 screens, and the S5 build started ([S5](#slice-s5-export-and-import)). Part 1 of S5, Export and Reports, signed off on 2026-12-31 ([sign-off](#s5-export-and-reports-sign-off--2026-12-31)). Part 2, Import, is in build.
On 2026-11-16 the owner answered questions U1 to U7 and approved the screens. The [design addendum](../superpowers/specs/2026-11-16-user-management-design.md) holds the card plan.

On 2026-11-01 the owner started this workflow, development order step 6 (gap G19). Owner, in the main chat:

> I want you to start the plan to add user entity managment to the app. This should have the look and feel of the device managment to keep a consistant UI/UX. One big diffrence is that users have custom schema. We will need a unique UI/UX to manage this, both in creating the schema and assigning it. Create both Technical Design Docs as Views in Figma.

On 2026-11-16 the owner answered the seven questions under [Owner decisions](#owner-decisions). Owner, in the main chat: "All recommended".

Later on 2026-11-16 the eng-lead asked for three answers. The owner replied in the main chat:

1. The eng-lead asked him to approve the screens of both Figma pages, with four named defaults. Owner: "1) Approved".
2. The eng-lead asked him to add the two user read scopes to the delegation. Owner: "2) Scopes Added".
3. The eng-lead asked for his yes to publish admin-sdk-mock 0.4.0. Owner: "3) Yes to 0.4.0".

Later on 2026-11-16 the owner answered three more questions of the design addendum. Owner, in the main chat:

- The eng-lead asked him to add the two user write scopes `admin.directory.user` and `admin.directory.userschema` beside the two read scopes. Owner: "2) Added all four".
- OQ1: the eng-lead asked for his yes to live checks L2 and L3 on a test user that he names. Owner: "3) yes", with the address of a test user of his domain.
- OQ2: the eng-lead asked whether User Read also opens Jobs. Owner: "4) yes later". Jobs opens for User Read later, with gap G03.

On 2026-11-18 the owner answered the two questions of the number range states. Owner, in the main chat: "R1) No" and "R2) yes".
R1 keeps the review row `No user values change` without a count of users outside a new range. R2 lets a range hold one bound.
He then approved states 13 to 15. Owner: "approve".

On 2026-11-18 the owner signed off slice S1, Browse users. The sign-off package README asked: "Reply `sign off` to accept slice S1 as built." Owner, in the main chat: "sign off".

On 2026-11-24 the owner signed off slice S2, Custom attributes. The sign-off package README asked: "Reply `sign off` to accept slice S2 as built." Owner, in the main chat: "S2 Sign off". In the same message he started slice S3: "S3 go".

On 2026-11-28 the owner signed off slice S3, Attribute values. The sign-off package README asked: "Reply `sign off` to accept slice S3 as built, or name the item numbers to change." Owner, in the main chat: "1) sign off".
On the same day he approved the drafted strings W1 to W7 of S3 items 7 to 9: "5 approve". PR #276 merged them.

Source: owner direction of 2026-11-01 and 2026-11-16, quoted above.

Design: Figma [page 11, User Management](https://www.figma.com/design/lqZx6qpWevsN3AAfWkworl/Campus-Commander?node-id=291-2) and [page 12, Custom Attributes](https://www.figma.com/design/lqZx6qpWevsN3AAfWkworl/Campus-Commander?node-id=291-3), with the frame table under [Design](#design).
The approved mockups [user management](../ui/designs/2026-11-16-user-management.html), [custom attributes](../ui/designs/2026-11-16-custom-attributes.html), and [number range](../ui/designs/2026-11-18-custom-attributes-ranges.html) and their notes set the screens. They outrank this record on composition.

Technical design: [Google user management](../research/google-user-management-technical-design.md) (document A) and [custom user attributes](../research/custom-user-attributes-technical-design.md) (document B). Both stay proposed.
The [planning baseline](../research/user-management-planning-baseline.md) holds the vocabulary, the slices, and the defaults that both documents cite.

Replaces: the September Users frames of Figma page 10 as the design source of gap G19.

## User and outcome

An administrator manages Google Workspace user accounts in the look of the built Devices pages.
The administrator browses and filters users, opens one user, and sets custom attribute values.
A person with User Schema Manage creates and changes the custom attribute categories. Google calls a category a schema.
These are Google accounts, not platform access.

## Interaction

- Users sits directly below Devices in the navigation. The page has two tabs: Users and Custom attributes.
- The Users tab copies the Devices grid: typed filters, columns, selection, paging, and Refresh. Attribute columns start hidden under their category.
- The eye icon opens the user details: the Account, Organization, and Custom attributes cards.
- Values change on one user, in the grid, or on selected users through Bulk Actions, Set attributes.
- The Custom attributes tab lists the categories with the limit counts. Create, edit, and delete use one dialog: editor, review, job, and result.
- Every Google write shows a review, runs as a job, and reports its result in the same dialog.

## Permissions and failures

- User Read shows both tabs. The Custom attributes tab shows read only (U4).
- User Read applies to the whole domain until OrgUnit collections exist (U6).
- User Schema Manage adds category create, edit, and delete. Values need User Write (`docs/workflows/platform-access.md:712-714`).
- User Write and User Bulk Actions each include User Read (`docs/workflows/platform-access.md:696`).
- Document A section 11 defines the page states. Document B section 13 defines the failures of category and value jobs.

## Owner decisions

On 2026-11-16 the owner answered "All recommended". Each question takes option 1.

| ID  | Question                                                                                               | Chosen option                                                                                                                                                       |
| --- | ------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| U1  | What does "assigning" a schema mean?                                                                   | Set attribute values on users: on one user, in the grid, on selected users, and later in the import file. Every category exists for the whole domain, as in Google. |
| U2  | Where do categories get managed?                                                                       | A "Custom attributes" tab on the Users page, beside a "Users" tab.                                                                                                  |
| U3  | Which slice builds first?                                                                              | S1 Browse users, then S2 Manage categories, then S3 Set attribute values.                                                                                           |
| U4  | Who can see category definitions (the recorded open item)?                                             | Every person with User Read sees the Custom attributes tab read only. User Schema Manage adds create, edit, and delete.                                             |
| U5  | Can Bulk "Set attributes" write one value to an identifier attribute such as Student ID on many users? | Yes. Bulk offers every attribute, and the review lists every user. Identifier values go in one user at a time or through the later import.                          |
| U6  | Does S1 ship User Read for the whole domain before OrgUnit collections exist?                          | Yes. S1 checks User Read for the whole domain, as Device Read does today (`docs/workflows/device-browsing.md:61`). The query takes an OrgUnit scope from the start. |
| U7  | When an attribute or a category goes away, does Campus Commander clear the values on users first?      | No. Campus Commander sends only the category change. Check L3 proves what Google does with the values before the build.                                             |

U4 answers the definition read of the open item at `docs/workflows/platform-access.md:701` for the Custom attributes tab.

On 2026-11-25 the owner set the request limit of an in-grid value save and the selection rule of slice S3. The question was: "Cap the preview request at a practical size. I recommend 32 MB, which is many times more than any realistic grid edit." Owner, in the main chat: "For in grid changes make it 64mb. Rememver to use server side selection an much as possible to minimize how much data is held in client memory."

The S3 cards apply the two answers in this way:

- A value preview request takes at most 64 MiB (67,108,864 bytes). A larger request answers "The request exceeds the size limit." The person then splits the change into smaller saves.
- Bulk Actions, Set attributes, sends the server-side selection key of the Users grid, never a list of users. The review reads its rows from the server one page at a time.
- The in-grid editors and the details card keep only the edits of the open save and the rows on screen in the browser.

On 2026-11-25 the owner answered two composition questions of slice S3 in the main chat. No approved screen draws either composition.

The first question was: "Should value jobs (UAT-) on the Jobs page follow the same rule you approved for category jobs? Title: "Set attributes", the action name in the approved results screen (state 10). Scope: the number of users, for example "18 users". Operation table: the Set attributes results table — User, Primary email, Current value, New value, Outcome — with the All and Failed views." Owner: "1 yes".

The second question was: "When someone saves two or more in-grid changes, should the Set attributes dialog open at its Review step (approved state 09), then Confirm, then results (state 10)? This is how the Devices grid already works. A single change still saves at once." Owner: "yes".

The S3 cards apply the two answers in this way:

- The Jobs list and the job page name a value job `Set attributes` and count its users. The job page shows the results table of UM state 10, with the views All and Failed.
- Save changes in the Users grid with two or more pending changes opens the Set attributes dialog at Review. Confirm starts the job, and the dialog then shows its results. One pending change saves at once.

## Defaults

The screen approval accepted four named defaults:

1. To confirm a removed attribute or a deleted category, the person types its name. Device actions type the action word, for example POWERWASH.
2. The category list drops the "Last changed" column of frame 01. Google records no change time for a category.
3. The design adds an optional range for number attributes, for example Grade level 0 to 12. States 13 to 15 of the [number range mockup](../ui/designs/2026-11-18-custom-attributes-ranges.html) draw it.
4. The Name column stays pinned at the left of the Users grid.

The other defaults are baseline section 7, document A section 15.4, and the engineering defaults of document B section 15.
They are engineering choices. The owner can change each one.

## Slice S4: account actions

The eng-lead listed five account actions: Suspend, Reactivate, Move to OU, Sign out, and Require password change.
He asked when to start the design and mockups. Option A was: "now, while the last OU access cards finish. It's design work only, so it won't hold them up."

On 2026-12-23 the owner answered. Owner, in the main chat:

> A, go ahead and start the design and mockups now. Though I would like to add password reset now. For now we will just add that as a single user action. Do not plan on a bulk action for that yet.

On 2026-12-23 the owner approved the S4 screens, states 01 to 20. Owner, in the main chat: "I accept all recommendations". The [notes](../ui/designs/2026-12-23-user-account-actions-notes.md) hold the states and the build rulings. The [technical design](../superpowers/specs/2026-12-23-user-account-actions-design.md) holds the contracts and the card plan.

### Owner answers, 2026-12-23

On 2026-12-23 the eng-lead asked the owner five questions about S4, each with a recommendation. The owner accepted each recommendation.

1. Question: "Do you approve the screens?" Answer: yes, states 01 to 20.
2. Question: "What does a person without the password reset permission see?" Answer: A, no Reset password entry.
3. Question: "Can the eng-lead publish an update to the mock Google service?" Answer: yes. It adds sign-out, the Google admin roles, and the extra alias addresses.
4. S4-Q1: "Who can reset the password of a person who signs in to Campus Commander?" Answer: A, only a full platform administrator.
5. S4-Q2: "Does Campus Commander check Google for admin roles right before each password reset?" Answer: A, yes. The reset stops when the check fails.

Two items stay open, each with its own later yes:

- The new scopes in the live Google delegation.
- Each live write.

What it decides:

- Design and mockups of S4 start now, beside the last OU access cards.
- Password reset joins S4. It replaces the exclusion "password handoff" for this one action.
- Password reset acts on one user. No bulk entry, no import column, no schedule, and no plan for one.

| Action                  | One user | Many users | Google call     |
| ----------------------- | -------- | ---------- | --------------- |
| Suspend                 | Yes      | Yes        | `users.patch`   |
| Reactivate              | Yes      | Yes        | `users.patch`   |
| Move to OU              | Yes      | Yes        | `users.patch`   |
| Sign out                | Yes      | Yes        | `users.signOut` |
| Require password change | Yes      | Yes        | `users.patch`   |
| Reset password          | Yes      | **No**     | `users.patch`   |

Require password change keeps the present password and asks for a new one at the next sign-in.
Reset password replaces the password now. The screens must keep the two apart in plain words.

### S4 engineering defaults

Each item is an engineering default. The owner can change each one.

D1. Reset password has its own permission, User Password Reset. User Write does not grant it. Only the all-actions roles hold it at first. It includes User Read and follows OU scope. A person without User Password Reset sees no Reset password entry (answer 2, state 17).
D2. The new password is created automatically or typed. The automatic choice is on at first. Google accepts 8 to 100 characters.
D3. "Ask for a new password at next sign-in" is on at first. The person can turn it off.
D4. The password shows once with a Copy button and a warning. Closing the dialog removes it. A lost password needs a new reset.
D5. No password is stored or recorded. No readable password reaches a table, job, workflow state, Redis, log, error report, Audit record, URL, or browser storage. The Audit record names the person, the user, the time, and the result.
D6. When Google does not answer, the dialog says that the result is unknown and offers a new reset. It never claims success.
D7. Reset password is refused for a Google super administrator and a delegated administrator. Suspend, Sign out, Move to OU, and Require password change warn for them. All six actions are refused for the account that Campus Commander uses to connect. Only a full platform administrator can reset the password of a person who signs in to Campus Commander (S4-Q1, answer 4). Campus Commander checks Google for admin roles right before each password reset, and the reset stops when the check fails (S4-Q2, answer 5).
D8. Bulk Suspend and bulk Sign out ask for the action word, as Powerwash does. The other actions use the confirm step without a typed word.
D9. A user who already has the state is excluded with the reason: an active user in Reactivate, a suspended user in Suspend, a user already in the destination OU. Sign out and Require password change apply to every eligible user.
D10. From the user details, an action opens one small confirm dialog without a review table. The result shows in the same dialog.
D11. No undo. Reactivate reverses Suspend. A move back is a new move.
D12. After a write, Campus Commander reads the user back. The grid and the details show the new state.

### S4 exclusions

User deletion, archive and unarchive, bulk password reset, sending a password by email or text, printing passwords, licenses, aliases, group membership, admin roles, Classroom, and Users export and import (S5). User creation is intended later work ([Later: create Google users](#later-create-google-users)).

### S4 completion steps

Completion runs on admin-sdk-mock:

1. Suspend several users with one exclusion, and see each result. Reactivate one of them from its details.
2. Move users to another OU. A limited person cannot pick an OU outside their access.
3. Sign out users, and require a password change.
4. Reset the password of one user. See it once, copy it, and close. It is found nowhere afterwards: not in the job, the Audit record, the database, or the logs.
5. A person without User Password Reset cannot reset, on the screen or through the API. A Google administrator is refused.
6. The Audit page shows each action with the person, the user, and the result.

### S4 sign-off — 2026-12-30

On 2026-12-30 the owner signed off Users S4 account actions. The eng-lead offered three numbered choices in the main chat, after the rehearsal. The choices are eng-lead wording:

1. "Accept as built, including the wording (my recommendation)." Owner, in the main chat: "1". This is the whole owner text.
2. "Change something first: tell me which item or string."
3. "Try it first: I'll tell you when the stack is free, because the Export rehearsal is using Docker now."

The answer chose choice 1.

The same message named four behaviors, and the answer accepts them:

- An open Users list keeps moved users, and its old count, until the next refresh or filter change. Devices works the same way.
- Sign out and Require password change do not exclude archived users.
- A result can read Unknown. Google can show a change late, so Campus Commander reads a Suspend, a Reactivate, or a Move again for up to 90 seconds before it reports success.
- These screens had no approved picture: the account job page, the Reactivate and Sign out reviews and results, the one-user dialogs of Move, Sign out, and Require password change, the error steps, the Failed reset, and the role editor on a narrow screen.

The answer accepts 103 drafted strings beside the 66 strings that the owner approved with the screens on 2026-12-23.

Earlier on 2026-12-30 the owner chose the answer "Drop the shared test environment. Rehearse both on the stock mock stack, then sign-offs, then Import." This is eng-lead wording.

Evidence:

- Build PRs: #534, #536, #541, #544, #545, #546, #550, #554, #555, #559, #563, #567, #576, #585, #588, #590, #592, #593, #598, #604, #607, and #608. PR #530 holds the design.
- Live checks on the test user of the owner: PRs #565 and #571. The [credential record](../portfolio/phase-3-google-credentials.md) holds the results. No sign-out job ran against Google.
- QA rehearsal `t_a2e5b3e0` ran at `6c3e0687` on admin-sdk-mock 0.7.0, tier `small`. It walked the six [completion steps](#s4-completion-steps) and established no product failure.

Not verified:

- No live check covers a Google administrator role that a person holds through a group. The mock test refuses the reset. Prove this case before live password resets.
- The rehearsal did not observe an Unknown reset, and it did not send direct API requests as a person without the permission. Automated tests cover both areas.
- The rehearsal did not search Jobs and Audit for the literal password. The earlier search of 17 sources in PR #590 found none.
- The rehearsal did not read the details page of the two users that stayed suspended. The grid, the API, and the job rows showed the status.
- The rehearsal used Chromium only.

## Slice S5: export and import

S5 adds Export, Reports, and Import to Bulk Actions in the Users grid. The first version uses CSV files.
An import changes existing users only. S5 reuses the [device export and import flow](batch-update-export-import.md).

On 2026-12-24 the owner approved the S5 screens, states 01 to 30 ([answers](#owner-answers-2026-12-24)). The [notes](../ui/designs/2026-12-24-user-export-import-notes.md) hold the states and the build rulings. The [technical design](../superpowers/specs/2026-12-24-user-export-import-design.md) holds the contracts and the card plan.

### Owner answers, 2026-12-24

The eng-lead asked the owner four questions about S5 and recommended answer A in each. On 2026-12-24 the owner answered. Owner, in the main chat:

> A for all, BUT we WILL want to create new users, one at a time, or by import in the future. That is intended work.

The owner chose answer A in all four:

1. Question: "Should an import be able to create new Google users?" Answer A: "No, it only changes existing users."
2. Question: "What can an import change?" Answer A: "Status (active or suspended), OU, and custom attributes."
3. Question: "How should the file change someone's status?" Answer A: "Two columns: "Current status" for reference, and a blank "New status" that you fill in only to change it."
4. Question: "Should Google Sheets and Drive be in the first version?" Answer A: "No. Start with CSV files and add Drive later."

Answer 1 applies to S5 only. User creation is intended later work ([Later: create Google users](#later-create-google-users)).

Later on 2026-12-24 the eng-lead asked four other questions in the main chat. The owner gave one answer to all. Two questions concern S5:

- "Do you approve the export and import screens? That build can't start until you do."
- "Can a test open Excel and LibreOffice in the background on your PC, using only made-up files? I recommend yes."

Owner, in the main chat: "yes to all".

The answer approves the states 01 to 30 and two behaviors that the eng-lead named with the question ([notes](../ui/designs/2026-12-24-user-export-import-notes.md#approval-and-build-rulings)):

- A person without User Export sees Export and Reports disabled with a reason, as on Devices.
- An import rejects a row when a value lost its leading zeros. The check works only when Google already holds a value to compare with.

The answer also allows a test with made-up files only. The test opens Excel and LibreOffice in the background on the owner's PC.
The answer covers no live Google call and no new live scope.

### S5 scope

The proposed scope of 2026-12-24 has two parts.

Part 1, Export and Reports, comes first. It writes nothing to Google.

- Export writes one row for each selected user, with the columns of the table below.
- Reports writes the visible grid columns, in grid order. Import does not accept a report.
- The dialog shows the progress and then Download CSV.

| Export column                        | Use                                                                              |
| ------------------------------------ | -------------------------------------------------------------------------------- |
| User ID                              | The key of the row, written as `ID-` and each user ID that the database accepts. |
| Name, Primary email, Current status  | Read only. They help a person find a row.                                        |
| New status                           | Editable. Blank in the export.                                                   |
| Organization unit                    | Editable                                                                         |
| One column for each custom attribute | Editable                                                                         |
| Checksum                             | Marks the edited rows                                                            |

Part 2, Import, comes second. It needs no selection in the grid.

1. The person picks the mode, Sync changes or Sync all rows, and the CSV file.
2. The validation job tests the read access of each row first. It then refreshes the stale users inside that access from Google. It compares each filled cell with the fresh value.
3. The dialog shows the proposed changes, the rejected rows with reasons, and the warnings.
4. The person executes or cancels. The plan ends 1 hour after validation.
5. One job, Import changes, writes the valid rows. The dialog shows each result.

Import sends one request to Google for each changed user. The request holds only the changed fields: `suspended`, `orgUnitPath`, and `customSchemas`.

### S5 access rules

The read, write, and export OUs are the OUs where the person holds User Read, User Write, and User Export.

| Subject                                                                | Export and Reports                                        | Import                                                                                                                                           |
| ---------------------------------------------------------------------- | --------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------ |
| Permissions                                                            | User Read, User Bulk Actions, and User Export             | User Read, User Write, and User Bulk Actions                                                                                                     |
| User outside the read OUs                                              | The file never holds the user.                            | Validation rejects the row with the text for an unknown ID. The report does not reveal that the user exists.                                     |
| Selected user outside the export OUs                                   | The file leaves the user out. The dialog shows the count. | Not relevant                                                                                                                                     |
| User outside the write OUs                                             | Not relevant                                              | Validation rejects the row.                                                                                                                      |
| Move to another OU                                                     | Not relevant                                              | The person needs User Write in the current OU and in the destination OU ([move rule](platform-access.md#google-user-orgunit-moves--2026-10-05)). |
| Connection account (the account that Campus Commander uses to connect) | In the file                                               | A status or OU change rejects the row, as in S4.                                                                                                 |
| Google administrator                                                   | In the file                                               | The row gets a warning, as in S4.                                                                                                                |
| User who signs in to Campus Commander                                  | In the file                                               | No special rule, as in S4                                                                                                                        |

Validation, Execute, and each send to Google test the access again. When a person loses access to a user before the send, the job skips that user with the reason `permission-changed`.
A row without a User ID gets its own rejection reason, apart from an unknown ID.

### S5 engineering defaults

Each item is an engineering default. The owner can change each one.

1. Export ships and gets its sign-off before import.
2. Reports ships with Export.
3. User Export is a new permission. User Write does not grant it. Only the all-actions roles hold it at first.
4. One import makes one validation job (`IMP`) and one change job (`CHG`).
5. A status or OU change needs no permission of its own. User Write covers it, as in S4.
6. New status takes `ACTIVE` and `SUSPENDED`, in upper case. An archived user rejects both.
7. A plan that suspends a user needs the typed word SUSPEND, as in S4.
8. A Google administrator gives a warning. The connection account rejects a status or OU change.
9. A blank cell keeps the value. `[clear]` empties an attribute. `[clear]` in Organization unit or New status rejects the row.
10. One invalid cell rejects the whole row.
11. A list attribute holds one value on each line of its cell. An exported value with a line break inside is read only in that file. A cell above 16,384 characters or above 32,768 bytes is read only too. A stored `[clear]` or `[read only]` is read only as well. An edit cell with two or more lines where one line has more than 16,367 units is read only. A report cell above 32,758 units, with its guard, is read only. No line of a row of either user file has more than 65,534 UTF-8 bytes or 32,758 UTF-16 units, with its quotes, separators, and guards. While a line is longer, the longest attribute cell of the row leaves as `[read only]`. When a cell with line ends leaves, the lines around it join, so the rule runs again. A value that ends with `;` leaves as `[read only]` in both files. A row of either file holds at most 2,097,152 UTF-16 units in its cells, without quotes and commas, and at most 16,384 columns.
12. Yes or no attributes use `Yes` and `No`. Dates use `YYYY-MM-DD`.
13. Export writes every attribute column, including hidden ones. A file without an attribute column leaves that attribute as it is. A safe edit header holds the attribute label and its fixed key. A safe report header holds the grid label, with a no-break space in place of each space. A label with a tab, `;`, `:`, `|`, `\`, `/`, a line end, or a dropped character leaves as its key alone, for example `[Family.Contact]`. A report label that starts with `=`, `+`, `-`, `@`, `#`, or `sep=` leaves as its key alone. No header takes a guard. While the header line is longer than 65,534 UTF-8 bytes or 32,758 UTF-16 units, its longest label leaves as its key alone. The edit file keeps plain spaces in its headers, because the import reads them.
14. A user is stale 24 hours after the last Google read, as in the built Users grid. Export and import each hold at most 50,000 rows.
15. S5 adds no schedule and no removal step. All files stay, under the owner's [rule of 2026-12-11 for every job](../research/job-execution-technical-design.md#22-same-pattern-rule-2026-12-11).
16. The person who started a job downloads its file with User Read. Each other person needs access to the job and User Read for each target OU of the job. This also holds for a person with Audit.

### S5 Export and Reports sign-off — 2026-12-31

On 2026-12-31 the owner signed off part 1 of Users S5, Export and Reports.
The eng-lead asked in the main chat, after the rehearsal: "Do you accept Export and Reports?"
The three numbered choices are eng-lead wording:

1. "Accept (my recommendation): I record it and start Import."
   Owner, in the main chat: "1 accept, go ahead and start Import". This is the whole owner text.
2. "Change something: tell me what."
3. "Try it first: I'll set up a test copy for you."

The answer chose choice 1.

The same message named three items, and the answer accepts them:

- The button counts each selected user ("Export 3 users"), also when the file holds fewer. The next step says how many were left out.
- A value that ends with `;` or is extremely long shows as `[read only]`. Such a value can break the file in Excel.
- The answer accepts 27 strings that are not in the approved pictures. The owner approved the pictures on 2026-12-24.

The message also said that nothing deletes the uploaded import files yet, up to 1 GB each.
It named this as a later Import matter.
The owner gave no separate answer on it.
The deletion of uploaded import files stays open for the Import sign-off.

Evidence:

- Build PRs: #549, #551, #552, #553, #562, #564, #566, #575, #583, #584, #589, #596, #609, and #611.
- QA rehearsal `t_139af2c8` ran at `6c3e0687` plus its own test files, on admin-sdk-mock 0.7.0, tier `small`. One complete run passed on 2026-12-31. A person with access to two OUs selected three users. One of them was outside the export access. Export and Reports each gave a CSV file with the two right users. The rows, columns, and values were correct. The job page gave the same files. A search of the logs and 16 job tables found no personal value of the marked users.

Not verified:

- Security did not approve the rehearsal script and found no leak in the app. The script can miss some faults, also in the log search and in the file check. It is not on `main`.
- PR #611 changed the CSV reader and the cell check after the base of the rehearsal. The automated export test on the mock stack passed on the later code. The browser steps did not run again.
- Export against live Google data.
- The screen for more than 50,000 users, and the browser zoom of 200%. A smaller window stood in for the zoom.
- The rehearsal did not open the files in Excel or Google Sheets, and it used Chromium only.

## Later: create Google users

User creation is intended work in two forms: one user at a time, and by import.
The owner named it on 2026-12-24 in his [S5 answer](#owner-answers-2026-12-24). It is not started. S5 builds no part of it.

The creation workflow needs these open answers:

- The password rule
- The hand-over of the password
- The license rule
- The default organization unit

## Design

| Figma node | Name                          | Use                                                                 |
| ---------- | ----------------------------- | ------------------------------------------------------------------- |
| `291:2`    | 11 — User Management          | Start frame and frames 01 to 13 of the users mockup, in that order. |
| `291:3`    | 12 — Custom Attributes        | Start frame and frames 01 to 15 of the custom attributes mockups.   |
| `240:2`    | 10 — Users (September frames) | Content reference only. It predates the built shell.                |

Each Figma frame name carries the state number of its stored PNG.
States 13 to 15 close the design gap of default 3, the number range inputs. The owner approved them on 2026-11-18.
The notes of [S4](../ui/designs/2026-12-23-user-account-actions-notes.md) and [S5](../ui/designs/2026-12-24-user-export-import-notes.md) hold the screens of these two slices.

## Exclusions and later slices

- Later slice: S5 export and import, with its design addendum and screens (baseline section 6).
- Later work: user creation, one user at a time and by import ([Later: create Google users](#later-create-google-users)).
- Excluded: user deletion, bulk password reset, sending or printing a password, licenses, alias editing, group membership (G21), admin roles, Classroom, and platform access.

## Preconditions and live checks

- admin-sdk-mock 0.4.0 adds the schemas resource and custom schema values. The owner approved its release on 2026-11-16.
- Live reads use `admin.directory.user.readonly` and `admin.directory.userschema.readonly`. The owner reported both scopes added on 2026-11-16.
- Live writes use `admin.directory.user` and `admin.directory.userschema`. The owner reported all four scopes added on 2026-11-16: "2) Added all four". A token exchange issued a token for each scope.
- Each live category write and each live user write needs a separate yes from the owner (`AGENTS.md`).

## Completion

Each slice completes when the owner sees it work on admin-sdk-mock and its live read-only check passes.

1. S1: browse users, filter on an attribute, select users, refresh, and open the details of one user. The owner signed off S1 on 2026-11-18.
2. S2: create, edit, and delete a category, and see each result in the dialog. The owner signed off S2 on 2026-11-24.
3. S3: set values on one user, in the grid, and through Bulk Actions, Set attributes, and see each outcome. The owner signed off S3 on 2026-11-28.
4. S4: the six [S4 completion steps](#s4-completion-steps) pass on admin-sdk-mock. The owner signed off S4 on 2026-12-30.
5. Live read-only check: `users.list` and `schemas.list` on the owner's domain.

The owner signs off each slice. Passing tests approve no screen.
