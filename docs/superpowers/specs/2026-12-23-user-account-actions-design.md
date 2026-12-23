# Users S4: account actions and the single-user password reset

Technical design addendum · Campus Commander · 2026-12-23

Status: a design for review. It changes no code. The mockup of the screens waits for the owner.

Repository base: `601f822a2e596bc7a09f9ff76ae1703b5eb28e57`. Every `path:line` citation names this commit.

## Sources and names

- "The brief" is the S4 intake brief of 2026-12-23. It holds the owner's words and the defaults D1 to D12. A docs card writes it into `docs/workflows/user-management.md`. "The mockup" is the S4 screen proposal with the states 01 to 20.
- "The contract" is `docs/research/google-user-management-technical-design.md:308-320` and `docs/superpowers/specs/2026-11-16-user-management-design.md:310-317`.
- "The OU design" is `docs/research/ou-scoped-access-s2-s3-technical-design.md`. "The value job" is `userAttributeUpdate`, the closest built job.
- `M/NNN` is one migration in `deployment/postgres/migrations/`, and `M/051` is `051-user-value-jobs.sql`. `EDGE` is `deployment/bootstrap/application-edge.mjs`.
- `AC/` is `libs/application-contracts/src/lib/`. `GC/` is `libs/google-connection/src/lib/`. `WK/` is `worker/src/`. `FE/` is `frontend/src/app/`.
- `US/`, `DV/`, and `JB/` are the folders `users/`, `devices/`, and `jobs/` of `api/src/app/`.
- This design starts from the state after S3-F1 and S3-B6 of the OU design. Asset actions then have no district kind, and S4 migrations start at 087.

## Decisions at a glance

| No  | Decision                                                                                                   | Section |
| --- | ---------------------------------------------------------------------------------------------------------- | ------- |
| E1  | One job type holds the five account actions. A second job type holds the reset. Both use the prefix `UAC`. | 1       |
| E2  | One user and a selection share one preview and one confirm.                                                | 2       |
| E3  | The browser makes the new password. The API sends it to Google inside the same request. Nothing stores it. | 3       |
| E4  | A missing answer from Google is Unknown. Nothing turns Unknown into Done.                                  | 4       |
| E5  | The new permission is `users:reset-password`, with the label User Password Reset.                          | 5       |
| E6  | The reset reads the user from Google right before the send and refuses an administrator.                   | 6       |
| E7  | D7 alone is unsafe. The reset also refuses a person who signs in to Campus Commander.                      | 6       |
| E8  | The scope screen does not test the destination of a user move today. S4 corrects this before a move opens. | 8       |
| E9  | One new stamp on `cc.users` protects the written columns from an older Google read.                        | 9       |

## 1. Job types

| Field             | `userAccountAction`                                                             | `userPasswordReset`                         |
| ----------------- | ------------------------------------------------------------------------------- | ------------------------------------------- |
| Kind              | `user-account-action`                                                           | `user-password-reset`                       |
| Stored action     | `suspend`, `reactivate`, `move-org-unit`, `sign-out`, `require-password-change` | `reset-password`                            |
| Prefix, sequence  | `UAC`, `cc.job_number_uac`                                                      | The same prefix and sequence                |
| Start permission  | `users:write`                                                                   | `users:reset-password`                      |
| Cancel            | `jobs:manage`                                                                   | Refused with `nothing-to-stop`              |
| Audit entity type | `user`                                                                          | `user`                                      |
| Runner            | Kestra and the worker, workflow `job_execution`                                 | The API (section 3), workflow `api_request` |

- One type with an action follows `deviceStatus`, which holds three actions (`JB/jobs.ts:291-298`). Five types repeat each list of section 12 five times.
- The reset has its own type, because the type row holds the start permission (`M/051:21-24`). Its runner differs too. No Kestra flow has the name `api_request`.
- `UAC` is the real prefix. The mockup shows it as a placeholder, so no string changes. The present list has no `UAC` (`AC/job-identifiers.ts:13-15`).
- Migration 088 adds both types to `jobs_type_check`, `jobs_kind_check`, and `jobs_display_id_check`, as migration 075 did (`M/075:12-26`). It also adds one code, `account-protected`, to the closed failure list (`M/026:31-45`, `AC/jobs.ts:150-165`). Every other failure uses a present code.
- The five actions run the three steps of the value job: `updateApiData`, `verifyApiData`, and `updateEntityCache` (`WK/user-attribute-job-types.ts:935-942`).
- Card S4-W1 first moves the send, journal, and read-back code of the value job into one shared module. The value job keeps its behavior.
- Each type then supplies its request, its comparison, and its cache write. A copy of that code is the rejected alternative.

| Stored action             | Public job action         | Label                   |
| ------------------------- | ------------------------- | ----------------------- |
| `suspend`                 | `suspend-users`           | Suspend users           |
| `reactivate`              | `reactivate-users`        | Reactivate users        |
| `move-org-unit`           | `move-users`              | Move users              |
| `sign-out`                | `sign-out-users`          | Sign out users          |
| `require-password-change` | `require-password-change` | Require password change |
| `reset-password`          | `reset-password`          | Reset password          |

## 2. Contracts

| Route                                                 | Request or answer                                                                                     |
| ----------------------------------------------------- | ----------------------------------------------------------------------------------------------------- |
| `POST /api/users/account-previews`                    | A selection: `gridId`, `tabId`, `action`, `destination`. One user: `userId`, `action`, `destination`. |
| `GET /api/users/account-previews/:previewId`          | The counts, the digest, and the expiry                                                                |
| `GET /api/users/account-previews/:previewId/targets`  | The rows of the view `all`, `proposed`, or `excluded`, with a cursor                                  |
| `POST /api/users/account-previews/:previewId/confirm` | `digest` and `typedPhrase`. The answer holds the job ID and the display ID.                           |
| `GET /api/users/account-org-units`                    | The destination picker (section 8)                                                                    |
| `GET /api/users/:userId/account-actions`              | Each action that the person holds for this user, with `refusal`                                       |
| `GET /api/jobs/:displayId/account-rows`               | The result rows of the view `all` or `failed`, with a cursor                                          |
| `POST /api/users/password-resets`                     | `requestId`, `userId`, `password`, `changeAtNextSignIn`. The answer holds `outcome` and `reason`.     |
| `GET /api/users/password-resets/:requestId`           | The same answer, for the person who started the reset                                                 |

**Preview**

- A selection uses the server-side key `gridId` and `tabId` (`AC/users.ts:270-273`). The browser sends no user list.
- A selection needs `users:write` and `users:bulk-actions`. One user needs `users:write`. The value preview has the same rule (`US/user-attribute-previews.ts:151-157`). One user takes the same routes, and its dialog shows no review table (D10).
- The preview freezes its rows in files for 15 minutes, as the value preview does (`M/051:5-8`, `US/user-attribute-previews.ts:47`). Each read of a stored preview needs its creator and the same scope revision (`US/users.service.ts:994-1006`, `:1043-1052`). Else it answers 404 or 409 `scope-changed`.
- The counts are `selected`, `proposed`, `excluded`, `outside`, and `googleAdministrators`. `selected` equals `proposed` plus `excluded`.
- An unseen user counts in `selected`, `excluded`, and `outside`. No row names this user (`US/users.service.ts:954-958`).
- A row holds the user ID, name, email, OU path, and `googleRole`. It also holds the current value, the new value, and the reason of an exclusion.
- `googleRole` is `super`, `delegated`, or null. It is a warning and excludes nobody. D7 asks for the warning in each action except Reactivate.

The first matching reason excludes a user:

| Reason                | Actions    | Source                                  |
| --------------------- | ---------- | --------------------------------------- |
| `outside-write-scope` | All five   | The rule of the OU design               |
| `connection-account`  | All five   | D7                                      |
| `already-suspended`   | Suspend    | D9. The `suspended` flag alone decides. |
| `already-active`      | Reactivate | D9. The `suspended` flag alone decides. |
| `already-in-org-unit` | Move to OU | D9                                      |

**Confirm and results**

- A selection needs the phrase `SUSPEND` or `SIGN OUT` (D8). The SQL function compares it, as for device actions (`DV/device-actions.ts:555-566`).
- `cc.begin_user_account_confirm` keeps the check order of the value confirm: creator, permission, scope revision, existing job, expiry, digest, connection (`M/082:122-203`). It drops the category check. It adds the phrase, the action list, and the destination test.
- A repeated confirm answers the first job, because the job ID comes from the preview ID (`M/082:155-162`).
- A value row names an attribute key (`AC/jobs.ts:768-785`). So account rows get their own schema: user, current value, new value, outcome, and failure text.

**One user on the details page**

- `account-actions` answers one entry for each action that the person holds for this user. The `suspended` flag selects Suspend or Reactivate. The screen shows no other entry. A user outside the access answers 404, as the details do (`US/users.service.ts:1777-1780`).
- `refusal` is null, `connection-account`, `google-administrator`, or `campus-commander-account`. A refusal shows a disabled entry with its reason.
- All six actions carry `connection-account` for the connection account. The client holds no protection rule of its own.

## 3. Reset password: the secret

### 3.1 The choice

| Way                                                           | Where the password rests                                             | Main weakness                                                                                 |
| ------------------------------------------------------------- | -------------------------------------------------------------------- | --------------------------------------------------------------------------------------------- |
| 1. The API sends the call inside the request. **Chosen.**     | Process memory only                                                  | The API gains one Google write and one recovery rule for a lost process.                      |
| 2. A job sends it, sealed for that job, and destroys it after | A table or a job file, the write-ahead log, and each database backup | The destroy step cannot reach a backup. The key that opens it lives in the same installation. |
| 3. The API passes it to the worker over HTTP                  | Memory of two processes                                              | The API calls no worker today. This adds a channel and a second process that sees it.         |

- Way 1 leaves no copy, so nothing needs destruction. Way 2 also needs a proof after each crash that the destroy step ran.
- Way 1 is an exception to two rules: workers make Google requests, and Kestra orchestrates every execution (`docs/portfolio/03-architecture.md:20`, `:64`).
- The rule that every customer change is a job stays (`:78`). The API writes the job, its execution, and its result.
- The reset route is the one consumer of this exception. Card S4-R2 records it in that document. A second use needs a new decision.
- The API already opens the connection credential for live Google calls (`DV/device-write-access-store.ts:144-192`, `api/src/app/auth/google-connection.service.ts:497-524`).

### 3.2 Who creates the password

- The browser creates it with `crypto.getRandomValues`, or the person types it (D2). Both take the same path.
- The password travels one way, in one request body. No answer holds it.
- A lost answer does not lose the password. The dialog still holds it and reads the outcome by the request ID.
- A created password has 16 characters: letters and digits without `0`, `O`, `1`, `l`, and `I`. That gives about 93 bits.
- Google documents 8 to 100 ASCII characters ([users reference](https://developers.google.com/workspace/admin/directory/reference/rest/v1/users)). The schema takes printable ASCII only. The dialog needs one more message for another character.

### 3.3 The flow

1. The dialog holds one password and one request ID. A changed password always takes a new request ID.
2. The dialog sends `POST /api/users/password-resets`. The edge keeps its 4 KiB body limit for this route (`EDGE:346`).
3. `cc.begin_user_password_reset` checks the permission, the cached OU path, and the protection of section 6. It creates the job through `cc.create_job` (`M/081:53-132`), its execution, and one row of `cc.user_password_resets`. It answers the sealed connection credential, as `cc.device_write_credential` does (`M/080:67-90`). Then it commits.
4. The API gets one `user-changes` token and reads the user from Google. It also reads the Google admin roles (S4-Q2). A failed read ends the reset as Failed.
5. `cc.admit_user_password_send` repeats every check with the live path, flags, and roles. It compares the permission version and the connection generation. It stamps `send_started_at` and commits.
6. The API checks the clock. It sends nothing when step 5 is older than 5 seconds. Else it sends one `users.patch` part with `password` and `changePasswordAtNextLogin`.
7. `cc.settle_user_password_reset` writes the outcome, the entity index row, and the final job status.
8. The answer holds the outcome. It holds no job ID, because the dialog shows no job link.

- Steps 4 and 5 share 15 seconds, and step 6 has 10 seconds. The edge waits 45 seconds (`EDGE:225`). No transaction is open during a Google call (`docs/reviews/2026-09-04-technical-change-instructions.md:305`).
- The API never repeats the part. The batch client repeats a `PATCH` up to 10 times after a transient fault. After a quota answer, it repeats up to 25 times (`GC/batch.ts:99-110`, `:946-959`). So the reset sets both limits to 0. It sets no quota time limit, because that limit replaces the count. The HTTP client below never retries (`GC/provider.ts:366-367`).
- `cc.user_password_resets` holds the job, the user, `change_at_next_sign_in`, three times, the outcome, and the reason. No column holds a password, its length, or its hash. A hash of a short password is also a secret.
- A partial unique index admits one open reset for each user. A second one answers 409 `reset-running`. Each reset function takes the access lock first, then the connection row, then the job row (`M/082:122-124`, `:182-183`).
- The execution starts as `running` with the step `updateApiData`. Its orchestration ID is `api:` and the job ID, because the column needs a unique value (`M/040:53-54`).

### 3.4 Each place that the password can touch

| Place                    | Holds it                      | How D5 holds                                                                                                                                                                                                                                                                                                                                  |
| ------------------------ | ----------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Browser                  | Yes, in the dialog component  | No store, route, or browser storage holds it. The built confirmation stores save each request in `sessionStorage` (`FE/users/user-attribute-confirmation.ts:376`), so the dialog uses none of them. Close drops the value.                                                                                                                    |
| Browser field            | Yes, while the dialog is open | The typed field is a text field with `autocomplete="off"` and `spellcheck="false"`. A browser extension stays outside this control.                                                                                                                                                                                                           |
| Edge                     | Yes, in the body buffer       | The file writes no log line. The service account key of the Google setup already takes this path (`EDGE:341-345`).                                                                                                                                                                                                                            |
| URL                      | No                            | The password is a body field. The two URLs hold the route and the request ID.                                                                                                                                                                                                                                                                 |
| API request              | Yes, until the answer         | The value stays in the request body, because the log filter removes each body value from a line (`api/src/app/error-log.ts:335-348`). The code never calls `protectSecretValue`, which keeps a value for the life of the process (`:54-56`, `:368-372`). The repository configures no crash dump, heap snapshot, or inspector.                |
| API body check           | Yes, during the parse         | A schema error answers 400 with a fixed text and writes no log line (`api/src/app/security.ts:172-184`, `:222-226`). **A body that is not JSON is a gap today.** The parser message quotes the body, and the answer returns it (`api/src/app/request-body.ts:56-57`, `api/src/app/security.ts:164-171`). S4-R2 gives this route a fixed text. |
| Google client and errors | Yes, in one batch part        | A transport error of the client library holds the whole request, and so does each batch event (`GC/batch.ts:534-542`). The sender registers no event callback, catches each error, and returns a code alone. It drops the error body of Google. No error gets a `cause`.                                                                      |
| PostgreSQL               | No                            | No SQL function has a password argument.                                                                                                                                                                                                                                                                                                      |
| Job files                | No                            | The reset writes no preview, no `jobConfig.json`, and no result file.                                                                                                                                                                                                                                                                         |
| Redis                    | No                            | The job event names the job alone.                                                                                                                                                                                                                                                                                                            |
| Kestra, workflow state   | No                            | The reset starts no Kestra execution. The worker refuses its orchestration ID, because the schema admits no colon (`WK/dispatch.ts:187`).                                                                                                                                                                                                     |
| Worker                   | No                            | The worker registers no type `userPasswordReset`.                                                                                                                                                                                                                                                                                             |
| Logs and traces          | No                            | A server error line holds the path, the status, and filtered fields (`api/src/app/security.ts:227-233`). The repository holds no tracing library.                                                                                                                                                                                             |
| Audit                    | No                            | The index row holds IDs, the outcome, and the time (`M/069:10-25`).                                                                                                                                                                                                                                                                           |
| Google                   | Yes                           | The call uses TLS. Google never returns a password.                                                                                                                                                                                                                                                                                           |

The Copy button puts the password on the clipboard of the person. D4 accepts this.

### 3.5 Retry, crash, and repeat

| Event                                            | Result                                                                                                                                                                               |
| ------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| The same request ID arrives again                | The API sends nothing. It answers the stored outcome, or `running`. Another user ID answers 409 `request-changed`. The job ID is a name-based UUID of the person and the request ID. |
| The browser repeats a request after a 409 reload | The client sends the same bytes once more (`FE/auth.store.ts:204-216`). The same request ID makes this safe.                                                                         |
| The API stops before `send_started_at`           | Failed with `interrupted`. Nothing left the API.                                                                                                                                     |
| The API stops after `send_started_at`            | Unknown                                                                                                                                                                              |
| PostgreSQL fails after the answer of Google      | Unknown. The review rule demands durable evidence (`docs/reviews/2026-09-04-technical-change-instructions.md:305`).                                                                  |
| The answer to the browser is lost                | The dialog reads the outcome for at most 45 seconds. On `done` it shows the password that it holds. Else it shows Unknown.                                                           |
| The tab closes                                   | The password is gone. The Jobs list shows the outcome. The person resets again.                                                                                                      |

- The job timer of the API runs each 5 seconds (`JB/job-service.ts:10`, `JB/job-service.process.ts:23-29`). It also calls `cc.settle_lost_password_resets`, which settles each open row whose last time stamp is older than 40 seconds.
- A new reset for the same user settles such a row first. So a person who saw Unknown never waits for the timer. A settled row refuses a late step 5 and ignores a late step 7. The clock check of step 6 stops a paused process before it sends over a later reset. Only a pause between that check and the send escapes it.

## 4. Reset password: the result

| Outcome | When                                                                                                                                                                            | Job status     |
| ------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------- |
| Done    | Google answered the part with 2xx and the same user ID.                                                                                                                         | `completed`    |
| Failed  | A check refused before the send. Or the batch client classes the answer as `rejected`, `auth`, `not-found`, or `quota` (`GC/batch.ts:435-454`). The old password stays.         | `failed`       |
| Unknown | The client classes the answer as `transient`: no answer, a timeout, or a server fault. An unreadable answer, a process lost after step 5, and a failed settle are also Unknown. | `needs-review` |

- A read-back cannot prove the password, because Google never returns one. The job makes no read-back for the reset.
- A read-back can show `changePasswordAtNextLogin`. A changed flag is a sign and no proof, because another administrator can set it. So Unknown stays Unknown (D6).
- A suspended user can get a reset and stays suspended. The request body holds no `suspended` field.

## 5. Permission

| Field          | Value                                                                                                                                                              |
| -------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Action, label  | `users:reset-password`, User Password Reset                                                                                                                        |
| Scope kinds    | `platform`. An access assignment gives it an OU scope, as for each asset action.                                                                                   |
| Includes       | `users:read`                                                                                                                                                       |
| Built-in roles | Asset Super Admin covers each asset action by rule (`M/070:103-106`). The first platform administrator gets each catalog row (`M/027:7-8`). No other role gets it. |
| Role editor    | The group Google users, after User Write, as in state 18                                                                                                           |
| OU test        | A scoped person needs a scope path row for this action. Step 3 tests the cached path, and step 5 tests the live path of Google.                                    |

Why no other permission resets a password:

1. The reset functions ask `cc.asset_coverage` for `users:reset-password` and for no other action.
2. That function admits an Asset Super Admin, or a platform grant or a scope path of the same action (`M/070:103-121`). S3-B6 removes its district branch.
3. No permission includes `users:reset-password`. User Write and User Bulk Actions include User Read only (`AC/access.ts:45-46`).
4. `audit:read` is not an asset action (`AC/access.ts:10-25`). It opens the record and no write.
5. The preview routes accept the five other actions. The reset route accepts one `userId`. So no route resets a selection.

`cc.full_platform_administrator` needs a platform grant of each catalog row (`M/005:25-32`). So a development database from before migration 087 needs a fresh installation.

## 6. Protected accounts

`cc.user_protection` answers three facts for a list of users. The preview, `account-actions`, and both reset checks call it.

| Fact                     | How the server knows it                                                                                                                          | Five actions                   | Reset                                                                           |
| ------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------ | ------------------------------------------------------------------------------- |
| Connection account       | The `delegated_subject` of the active credential equals the primary email or a cached alias (`M/007:92`, `M/019:49`).                            | Refused                        | Refused                                                                         |
| Google administrator     | The cached flags `is_admin` and `is_delegated_admin` (`M/019:44-46`)                                                                             | Warning, except for Reactivate | Refused, with the live flags and roles at the send                              |
| Campus Commander account | An enabled principal has the issuer of Google and the user ID as its sign-in subject (`M/002:1-13`, `api/src/app/auth/auth.service.ts:210-231`). | No change                      | Refused, except when `cc.full_platform_administrator` accepts the acting person |

- For the five actions, the answer of the preview stays true until the send. The confirm and each worker round refuse a changed connection generation (`M/082:198-201`, `M/044:85-88`).
- The cache holds no address of an alias domain. The live read of a reset also reads `nonEditableAliases`. For the five actions, such an address of the connection account stays unseen.

**D7 is unsafe on its own, for two reasons.**

1. Campus Commander signs people in through their Google account. A limited person resets the password of a Campus Commander administrator, signs in as that person, and gains every permission. Fact 3 closes this path. S4-Q1 asks for the exact rule.
2. Google also gives an admin role to a group ([manage roles](https://developers.google.com/workspace/admin/directory/v1/guides/manage-roles)). The users reference does not say that `isDelegatedAdmin` covers such a role. The role read of S4-Q2 closes this path.

Fact 3 rests on one hypothesis: the Directory user ID equals the sign-in subject of Google. The live read-only check of S4-V2 proves it before the reset opens on a live domain. With another sign-in provider (`deployment/installer/application-setup.mjs:64-72`), no subject matches. A new Google password then opens no Campus Commander session by itself.

**Paths to the sign-in of a Google administrator**

| Path                                               | Result                                                                                                                                                                |
| -------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| The cached flag is old                             | Step 4 reads the live flags and roles. Step 5 refuses.                                                                                                                |
| The role read fails, or its scope is missing       | The reset ends as Failed before the send.                                                                                                                             |
| Move the user to another OU, then reset            | The flags and roles do not depend on the OU, so an administrator stays refused.                                                                                       |
| A selection, a schedule, or an import              | No such route exists (sections 5 and 11).                                                                                                                             |
| Another S4 action on an administrator              | Each request holds one fixed field and no credential. Require password change keeps the present password.                                                             |
| Google promotes the user between step 4 and step 6 | This window stays open. It lasts one SQL call and one send, and only a Google super administrator can promote. No source shows a conditional write for `users.patch`. |
| Google promotes the user later                     | A person who turned D3 off still knows the password. D3 is on at first, and the Audit record names the person.                                                        |

- A move has one more effect for a user without an admin role. A person with User Write in two OUs can move the user into the OU of their User Password Reset. The move rule of the owner permits this move (`docs/workflows/platform-access.md:759-761`). Rights outside Google Workspace, for example in Google Cloud, stay unseen.

## 7. Sign out

- The capability `user-sign-out` has the label User sign-out, the method `users.signOut`, and the scope `admin.directory.user.security`. It follows `user-changes` in the registry and in the setup list (`AC/google-capabilities.ts:143-155`, `:159-171`).
- Option 1 of S4-Q2 adds the capability `user-role-read` with the label User admin roles. Its method is `roleAssignments.list`, and its scope is `admin.directory.rolemanagement.readonly`. Its read joins the request list of the client (`GC/provider.ts:266-272`).
- The connection page row, the scope list, and the delegation link read that registry. The install guide gets one row for each scope (`docs/install/try-campus-commander.md:334`).
- The capability names in migrations 010 and 011 change in place, as for `user-changes` (`M/010:11`, `:35`, `:59`, `M/011:309`).
- The health check gets a token and stops. It never signs a user out. `user-changes` has the same rule (`GC/provider.ts:614-617`).
- A missing scope refuses the token, so no request leaves. Each user reads Failed with `delegation-not-authorized` (`WK/user-attribute-job-types.ts:67-76`).
- The request is one batch part: `POST /admin/directory/v1/users/{id}/signOut` without a body. The part list gains this shape (`GC/provider.ts:329-335`).
- A 2xx answer is Succeeded. A missing answer is Unknown. This design knows no Google read of the session state, so no read-back runs.
- The job never repeats a request that left without an answer (`WK/user-attribute-job-types.ts:302-318`). A second sign-out also ends the sessions that the user started after the first.

**The mock release.** admin-sdk-mock 0.6.0 has no route for these calls. The release needs this behavior:

1. `POST /admin/directory/v1/users/{userKey}/signOut` works as a direct call and as a batch part.
2. `userKey` is the user ID, the primary email, or an alias. An unknown key answers 404.
3. The route accepts the scope `admin.directory.user.security` alone. A token with `admin.directory.user` answers 403.
4. The request body is empty. The answer is 204 without a body. The status is a hypothesis until the live check.
5. No field of the user changes. The control API answers the time and the number of sign-outs for each user.
6. The status and hang faults apply to the direct call and to the batch part.
7. `GET /admin/directory/v1/customer/{customer}/roleassignments` takes `userKey` and `includeIndirectRoleAssignments`. It accepts the scope `admin.directory.rolemanagement.readonly`. The seed holds one user whose role comes from a group and whose two flags are false (S4-Q2, option 1).

## 8. Move to OU

**A gap for users.** The scope screen tests a destination for `devices:write` only, also for a user (`M/083:670-683`). A person without Device Write gets no destination test. A person with Device Write in every OU passes any destination. No built job moves a user, so nobody can use this gap today. Migration 088 makes the test follow the entity: `users:write` for a user, and `devices:write` for a device.

| Point   | Current OU                                                            | Destination OU                                                            |
| ------- | --------------------------------------------------------------------- | ------------------------------------------------------------------------- |
| Preview | The cached path needs `users:write`. Else `outside-write-scope`.      | A path outside `users:write` answers 400 `destination-outside-scope`.     |
| Confirm | A changed scope revision answers 409 `scope-changed`.                 | The function tests the path again and needs a live row in `cc.org_units`. |
| Claim   | The screen tests the recorded path and the present path.              | The screen tests the destination of each item.                            |
| Send    | The same screen runs before each round (`WK/job-steps.ts:1408-1423`). | The same                                                                  |

- The picker reuses the device tree read. Its scope function takes the read and write action as arguments, in place of the fixed device actions (`DV/device-org-unit-tree.ts:90-116`).
- The answer keeps the device schema with `writable` (`AC/device-org-unit-tree.ts:25-28`). A unit without User Write stays visible and disabled.
- The job target paths hold the recorded path of each user and the destination. `jobTargetPaths` already takes move destinations (`JB/job-target-paths.ts:23-50`). So a scoped person sees a move job only with coverage of both OUs (`M/084:88-113`).

## 9. Read-back and freshness

| Action                  | Compared field              | A read-back that differs                                                                       |
| ----------------------- | --------------------------- | ---------------------------------------------------------------------------------------------- |
| Suspend, Reactivate     | `suspended`                 | Failed with `value-differs`, as for the value job (`WK/user-attribute-job-types.ts:1373-1403`) |
| Move to OU              | `orgUnitPath`               | Failed with `value-differs`                                                                    |
| Require password change | `changePasswordAtNextLogin` | Unknown. A user who already chose a new password no longer carries the flag.                   |
| Sign out                | None                        | No read-back runs                                                                              |

- Google answers `users.patch` with the stored user. The job compares that answer, and a match satisfies D12. Only a missing or different answer gets a read-back, as in the value job (`WK/user-attribute-job-types.ts:553-566`).
- The cache step writes `suspended`, `suspension_reason`, `org_unit_path`, and the new stamp `account_changed_at`. It writes no other column.
- The contract named the read-back upsert for this step (`docs/superpowers/specs/2026-11-16-user-management-design.md:315`). This design replaces it. An answer without `customSchemas` clears the stored attribute values there (`M/026:561`, `:571-574`).
- `cc.upsert_users` keeps the three columns when its observation is older than the stamp. The attribute values already have this rule (`M/026:529-531`). Without it, a full sync that read the user before the write restores the old status.
- One stamp serves the three columns, because one Google answer carries all three. The contract named one stamp for each field (`docs/research/google-user-management-technical-design.md:177`).
- `changePasswordAtNextLogin` gets no column, no grid field, and no details line. It ends at the next sign-in, and no screen of the mockup shows it. The read-back of Require password change requests it alone.
- The cache step raises the user query generation and publishes one user event (`WK/user-attribute-job-types.ts:878-905`). The grid and the details then show the new state. Require password change, Sign out, and Reset password change no cached column.

## 10. Audit and Jobs

| View                            | Five actions                                                         | Reset password                                      |
| ------------------------------- | -------------------------------------------------------------------- | --------------------------------------------------- |
| Audit page                      | The label of section 1, the person, the time, the counts, the status | The same, for one user                              |
| History of one user             | One row for each job, with the outcome                               | The same                                            |
| Jobs list and its action filter | The label and the counts                                             | The same                                            |
| Job page                        | One row for each user: current value, new value, outcome             | One row: the user and the outcome. It has no value. |
| Change report                   | Before and after for status and OU. Else `notApplicable`.            | `password` with `notApplicable` on both sides       |

- The entity index knows `succeeded` and `failed` only (`M/069:18`). An Unknown user gets a `failed` index row, and the job status `needs-review` marks the difference. The job page shows Unknown.
- The change report reads a closed list of job types (`AC/audit-reports.ts:18-27`). An unlisted type breaks the report of that user. So S4-B2 adds both types before the first job exists.
- The job page row of a reset comes from `cc.user_password_resets`. S4-R2 adds the type to the first check of the targets route, which answers 409 (`JB/jobs.ts:1743-1744`). Without this, the missing job file answers 503.
- `cc.jobs.target_org_unit_paths` of a reset holds the one path of the user. So the S3 visibility rule applies unchanged. A refusal in step 3 writes no job. A refusal in step 5 ends the job as Failed, so the record shows the attempt.

## 11. Schedules and imports

S4 adds no schedule and no import. Each list below names the types that it admits, so it refuses the new types today. S4 tests each one.

- `assertScheduleAdmitted` answers 409 `job-type-unschedulable` (`JB/job-schedule-confirm.ts:202-216`).
- `cc.create_job_schedule` raises `job-type-unschedulable` (`M/084:168-175`).
- The preview routes of section 2 answer 400 for an edit list and for the action `reset-password`.

S5 plans the Users import. Its template gets no column for Reset password, and no column for Sign out.

## 12. Live inventory

The commands ran at the base with `git grep -n -I`. "Live" counts `api/src`, `worker/src`, `libs`, `frontend/src`, `deployment/bootstrap`, and the migrations, without test, spec, and fixture files.

| Search                        | All | Live |
| ----------------------------- | --- | ---- |
| `-w -e userAttributeUpdate`   | 107 | 37   |
| `-F -e user-attribute-update` | 84  | 44   |
| `-w -e UAT`                   | 334 | 22   |
| `-F -e set-attributes`        | 50  | 8    |
| `-F -e users:bulk-actions`    | 114 | 36   |
| `-F -e user-changes`          | 31  | 12   |

| Place                                                                                                                                            | Change                                                                                   | Card                |
| ------------------------------------------------------------------------------------------------------------------------------------------------ | ---------------------------------------------------------------------------------------- | ------------------- |
| `AC/authorization.ts:3-32`, `:44-75`, `AC/access.ts:10-49`, `:79-94`                                                                             | The new permission                                                                       | S4-B1               |
| `cc.application_actions`, `cc.asset_actions`, the order in `cc.access_role_answer` (`M/039:905-916`)                                             | The new permission                                                                       | S4-B1               |
| `AC/jobs.ts:83-123`, `:150-165`, `AC/job-identifiers.ts:13-15`, `M/026:31-45`                                                                    | Six job actions, six labels, the failure code, the prefix                                | S4-B2               |
| `JB/jobs.ts:243-263`, `:291-298`, `:341-360`                                                                                                     | Kinds, stored actions, and two branches. An unknown kind reads as a device update today. | S4-B2               |
| `AC/audit-reports.ts:18-27`, `WK/change-report-job-types.ts:67-73`, `:262-278`                                                                   | Both types in the change report                                                          | S4-B2               |
| `WK/google-connection.ts:214-225`, `US/user-write-workflows.ts:6-9`                                                                              | The registration of `userAccountAction`                                                  | S4-W2, S4-B4        |
| `JB/jobs.ts:2346-2373`, `JB/user-write-job-reads.ts:200-270`                                                                                     | The account rows                                                                         | S4-B3               |
| `api/src/app/entity-kit/entity-held.ts:29-33`                                                                                                    | `userAccountAction` holds its grid rows                                                  | S4-B3               |
| `api/src/app/access/running-job-counts.ts:28-35`, `:63-93`, `:167-178`                                                                           | `userAccountAction` with its destination                                                 | S4-B3               |
| `EDGE:105-108`, `EDGE:123`, `EDGE:153-155`                                                                                                       | The routes of section 2 and the prefix                                                   | S4-B3, S4-B4, S4-R2 |
| `AC/google-capabilities.ts:143-171`, `GC/provider.ts:318-338`, `:614-617`, `M/010:11`, `M/011:309`                                               | The capabilities                                                                         | S4-G1               |
| `cc.request_job_execution_cancel` (`M/084:436-443`)                                                                                              | `nothing-to-stop` for a reset                                                            | S4-R1               |
| `JB/jobs.ts:1743-1744`                                                                                                                           | The targets route refuses a reset                                                        | S4-R2               |
| `FE/jobs/job-fields.ts:79-95`, `FE/jobs/job-detail-fields.ts:370-380`, `FE/jobs/job-detail.store.ts:66-76`, `FE/jobs/job-result-fields.ts:30-34` | The filter, the row table, and the prefix                                                | S4-F5               |
| `FE/access/role-editor.ts:86-91`, `FE/access/access-messages.ts:75-81`                                                                           | The place and the text of the permission                                                 | S4-F4               |

The reset stays out of the held rows and the running counts. Both read `jobConfig.json`, and a reset lasts less than 40 seconds.

## 13. Failure and race cases

| Case                                                    | Result                                                                                                                             |
| ------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------- |
| The scope changes after the preview                     | The confirm answers 409 `scope-changed`.                                                                                           |
| The scope changes after the confirm                     | The screen skips each lost user before its round.                                                                                  |
| The permission or scope changes during a reset          | Step 5 refuses. Nothing left. Failed with `permission-changed`.                                                                    |
| The user becomes an administrator before the send       | Step 5 refuses. Failed with `account-protected`.                                                                                   |
| The user becomes an administrator after another preview | The action runs, because D7 asks for a warning only.                                                                               |
| Another administrator suspends the user first           | Suspend sets the same state. Google answers success.                                                                               |
| Google removed the user                                 | 404 gives Failed with `not-found`. For a scoped person, the screen skips a user that the cache marks as removed (`M/083:684-687`). |
| Suspend and Reactivate run at the same time             | Both send. Google keeps the last write. The stamp keeps the newest observation.                                                    |
| Suspend and Move run at the same time                   | Each request holds one field, so neither changes the other.                                                                        |
| Two resets for one user                                 | The second answers 409 `reset-running`.                                                                                            |
| Reset and Require password change run at the same time  | Google keeps the last value of the flag. Each job shows its own outcome.                                                           |
| The connection changes                                  | A job stops with `connection-changed` (`M/044:85-88`). Step 5 refuses a reset.                                                     |

No job blocks another job (owner, 2026-11-29, `docs/workflow-gaps.md:75`). The held rows show the running work in the grid.

## 14. Tests

| Decision     | Target                                                                  | Proof                                                                                                                                                                     |
| ------------ | ----------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 1, 11 Types  | `deployment:postgres-integration`                                       | Both type rows exist. Both types refuse a schedule. The reset refuses a cancel.                                                                                           |
| 2 Contracts  | `application-contracts:test`, `api:test`                                | Each exclusion reason, the reason order, and the counts with unseen users. A stored read by another person and after a scope change. The phrase and the repeated confirm. |
| 3 Secret     | `api:test`, `google-connection:test`, `frontend:test`                   | One send for each reset, also after a transient and a quota answer. Each thrown error, its text, its log line, and each 400 answer hold no password.                      |
| 4 Result     | `api:test`                                                              | Each class of the batch client, an unreadable answer, a lost process, and a failed settle give the outcomes of section 4.                                                 |
| 5 Permission | `deployment:postgres-integration`                                       | A person with User Write, User Bulk Actions, and Audit fails at step 3 and at step 5. A scoped person fails outside the OU, also when only the live path differs.         |
| 6 Protection | `deployment:postgres-integration`, `api-e2e:admin-sdk-mock-integration` | The reset refuses an old cached flag, a role through a group, and a failed role read. It also refuses the connection account by alias and a Campus Commander account.     |
| 7 Sign out   | `google-connection:test`, `api-e2e:admin-sdk-mock-integration`          | One call for each user. A hang fault gives Unknown and no second call. A missing scope sends nothing.                                                                     |
| 8 Move       | `deployment:postgres-integration`                                       | The screen refuses a destination without `users:write`, for a person without Device Write and for a person with Device Write in every OU.                                 |
| 9 Freshness  | `deployment:postgres-integration`                                       | An older sync page keeps the new status and OU, and an account write keeps the attribute values.                                                                          |
| 10 Audit     | `worker:test`, `api:test`                                               | A change report of a user with all six actions completes. The job page of a reset opens without a job file.                                                               |

**The password search** runs in `api-e2e:admin-sdk-mock-integration` with one known password for each case.

- Three cases end with an outcome: Done, a Google refusal, and Unknown after a hang fault. Three more cases are an invalid body, a repeated request, and an API restart after the send. One invalid body is not JSON. The hang lasts longer than the 10 seconds of the send, after the time scale of the mock.
- It searches a full data dump of the application database and of the Kestra database. The dumps hold the job rows, the Audit rows, and the workflow state.
- It searches every Redis key and the job storage folder. It also searches the captured logs of the edge, API, worker, Kestra, PostgreSQL, and Redis.
- It searches for the plain, JSON, URL, and base64 forms, and it finds nothing. A planted marker in each place proves that the search reads that place.

## 15. Owner questions

The plan is written for option 1 of each question. The named cards wait for the answer (`docs/README.md:103`). Both questions fit into the review of the mockup.

| No    | Question                                                                               | Options                                                                                                                                                                                                        | Why now                                                                                                  | Cards                      |
| ----- | -------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------- | -------------------------- |
| S4-Q1 | Who can reset the password of a person who signs in to Campus Commander?               | 1. Only a full platform administrator (recommended). 2. Each person with User Password Reset for the OU of that user.                                                                                          | With option 2, a limited person can sign in as a Campus Commander administrator. A takeover has no undo. | S4-B1, S4-R1               |
| S4-Q2 | Does Campus Commander read the Google admin roles of the user right before each reset? | 1. Yes (recommended). This adds the read-only scope `admin.directory.rolemanagement.readonly` to the Google delegation. 2. No. The two flags alone decide, and a role that comes from a group can pass unseen. | The scope changes the Google delegation and the mock release. Sign out already needs both changes.       | S4-M1, S4-R1, S4-G1, S4-R2 |

The plan also waits for four approvals. They cover the mockup, the mock release, the new scopes in the delegation, and each live write.

## 16. Card plan

- No card starts before the owner approves the mockup (the brief, section 1). S3-F1 and S3-B6 merge first.
- The main branch works after each merge. S4-B4 opens four actions, S4-G1 opens Sign out, and S4-R2 opens the reset. The SQL checks and the per-item checks merge before each opening.
- Security reviews each card that starts with "Security". Chain 1 is `deployment/postgres/index.mjs` with its migrations. One card at a time holds it.
- With option 2 of S4-Q2, S4-R2 needs S4-R1 and S4-B4 only.

| Order | Card  | Profile  | Content and file set                                                                                                                                                                                                                                                                                                                                                                                                                                                                             | After               | Size | Acceptance                                                                                                                                                                                          |
| ----- | ----- | -------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------- | ---- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 1     | S4-M1 | backend  | **Mock release.** The two routes of section 7, in the mock repository.                                                                                                                                                                                                                                                                                                                                                                                                                           | None                | 300  | The seven points of section 7 each have a test in the mock repository.                                                                                                                              |
| 1     | S4-B1 | backend  | Security. **Permission and protection.** Migration 087, `cc.user_protection`, `cc.access_role_answer`. Chain 1. `AC/authorization.ts`, `AC/access.ts`, and two specs that pin the action order: `FE/access/role-editor.spec.ts`, `FE/access/roles.spec.ts`.                                                                                                                                                                                                                                      | None                | 270  | A role with User Password Reset gives User Read and no User Write. `cc.user_protection` names the connection account by email and by alias, an administrator, and a Campus Commander account.       |
| 1     | S4-W1 | backend  | **Shared worker steps.** A new module in the worker takes the send, journal, and read-back code of `WK/user-attribute-job-types.ts`.                                                                                                                                                                                                                                                                                                                                                             | None                | 120  | `worker:test` passes, and no test file changes.                                                                                                                                                     |
| 2     | S4-B2 | backend  | Security. **Job schema and contracts.** Migration 088: both types and the failure code in the closed lists, the type row, `account_changed_at`, `cc.upsert_users`, `cc.screen_job_batch_scope`, the cache function, and the two confirm functions. Chain 1. `AC/users.ts`, `AC/jobs.ts`, `AC/job-identifiers.ts`, `AC/audit-reports.ts`, `JB/jobs.ts`, `WK/change-report-job-types.ts`, `deployment/postgres/entity-job-index.integration.mjs`.                                                  | S4-B1               | 490  | The tests of rows 1, 8, 9, and 10 of section 14 pass for the account type. A device move keeps its present answers.                                                                                 |
| 3     | S4-W2 | backend  | Security. **The worker type for four actions.** A new job type module and its item actions with the destination. `WK/google-connection.ts`, `GC/users.ts`.                                                                                                                                                                                                                                                                                                                                       | S4-B2, S4-W1        | 400  | A job with each of the four actions ends with the right outcome against the batch double. A user outside the scope reads Skipped, and no request names this user.                                   |
| 3     | S4-R1 | backend  | Security. **Reset schema.** Migration 089: the type row, `cc.user_password_resets`, its begin, admit, settle, lost, and read functions, and `cc.request_job_execution_cancel`. Chain 1. `deployment/postgres/entity-job-index.integration.mjs`.                                                                                                                                                                                                                                                  | S4-B2               | 430  | The tests of rows 5 and 6 pass in SQL. A lost reset settles as Failed before the send and as Unknown after it. No function has a password argument.                                                 |
| 4     | S4-B3 | backend  | Security. **Job reads.** The account rows, held rows, and running counts. `JB/jobs.ts`, `JB/jobs.controller.ts`, `JB/user-write-job-reads.ts`, `api/src/app/entity-kit/entity-held.ts`, `api/src/app/access/running-job-counts.ts`, `deployment/bootstrap/application-edge.mjs`.                                                                                                                                                                                                                 | S4-W2               | 350  | The rows of a mixed job show Succeeded, Failed, Unknown, and Skipped. The Failed view holds failed users only.                                                                                      |
| 5     | S4-B4 | backend  | Security. **Preview, confirm, picker, and action list.** A new account preview module. `US/users.controller.ts`, `US/users.service.ts`, `US/user-write-workflows.ts`, `DV/device-org-unit-tree.ts`, `deployment/bootstrap/application-edge.mjs`.                                                                                                                                                                                                                                                 | S4-B3               | 500  | The tests of row 2 pass through the edge. A scoped person gets 400 for a destination outside the access. The details answer of the connection account refuses all six actions.                      |
| 5     | S4-F5 | frontend | **The Jobs pages.** The action filter and the account rows. `FE/jobs/job-fields.ts`, `FE/jobs/job-detail-fields.ts`, `FE/jobs/job-detail.store.ts`, `FE/jobs/job-result-fields.ts`, `FE/jobs/job-detail.html`.                                                                                                                                                                                                                                                                                   | S4-B3               | 220  | A `UAC` job opens its rows from the Jobs list and from the Audit page. A row without a value shows the user and the outcome.                                                                        |
| 6     | S4-G1 | backend  | Security. **Sign out and the role read.** Two capabilities, the lists of migrations 010 and 011, the worker branch, and the open action. Commit `0f976ca4` added one capability in 20 files. Chain 1. `AC/google-capabilities.ts`, `GC/provider.ts`, `GC/users.ts`, `package.json`, `docs/install/try-campus-commander.md`, `api-e2e/google-health.mjs`, `api-e2e/google-connection-preload.cjs`, `deployment/postgres/google-health.integration.mjs`, `api-e2e/admin-sdk-mock-integration.mjs`. | S4-M1, S4-R1, S4-B4 | 480  | The connection page lists both scopes. The tests of row 7 pass.                                                                                                                                     |
| 7     | S4-R2 | backend  | Security. **The reset route.** A new reset module with the sender, the timer, the fixed 400 text, the one-row read, and the architecture exception. `US/users.controller.ts`, `GC/users.ts`, `JB/jobs.ts`, `JB/job-service.ts`, `JB/job-service.process.ts`, `api/src/app/request-body.ts`, `deployment/bootstrap/application-edge.mjs`, `docs/portfolio/03-architecture.md`, `api-e2e/admin-sdk-mock-integration.mjs`.                                                                          | S4-G1               | 460  | The tests of rows 3 and 4 pass. A person with User Write alone gets 403. The mock receives one `PATCH` for one reset. A body that is not JSON answers a fixed text.                                 |
| 7     | S4-F1 | frontend | **Bulk dialogs** for Suspend, Reactivate, Sign out, and Require password change. A new dialog, `FE/users/users.html`, `FE/users/users.ts`.                                                                                                                                                                                                                                                                                                                                                       | S4-G1, S4-F5        | 480  | States 01, 03 to 05, 08, and 09 of the mockup work on the mock. Confirm stays disabled until the phrase matches.                                                                                    |
| 8     | S4-R3 | qa       | Security. **The password search** of section 14. A new end-to-end module and `api-e2e/admin-sdk-mock-integration.mjs`.                                                                                                                                                                                                                                                                                                                                                                           | S4-R2               | 260  | The search finds each marker and no password, in all six cases.                                                                                                                                     |
| 8     | S4-F2 | frontend | **Bulk Move to OU** with the destination step. The dialog of S4-F1, `FE/users/users.html`, `FE/devices/device-org-unit-picker.ts`.                                                                                                                                                                                                                                                                                                                                                               | S4-F1               | 240  | States 06 and 07 work. A unit without User Write is disabled.                                                                                                                                       |
| 9     | S4-F3 | frontend | **User details.** The Actions menu, the short dialogs, the result line, and the Google admin role in the Account card. `FE/users/user-detail.html`, `FE/users/user-detail.ts`.                                                                                                                                                                                                                                                                                                                   | S4-F2               | 420  | States 02, 10, 11, and 17 work. The connection account shows each entry disabled with its reason. An administrator shows the role.                                                                  |
| 10    | S4-F4 | frontend | Security. **The reset dialog and the role editor row.** A new dialog, `FE/users/user-detail.html`, `FE/users/user-detail.ts`, `FE/access/role-editor.ts`, `FE/access/access-messages.ts`.                                                                                                                                                                                                                                                                                                        | S4-F3, S4-R3        | 450  | States 12 to 16, 18, and 19 work. After Close, the page, `sessionStorage`, and `localStorage` hold no password. The dialog shows no job link. A changed password sends a new request ID.            |
| 11    | S4-V1 | qa       | **One spacing review** of the built screens, light and dark theme, 1440 and 320 pixels.                                                                                                                                                                                                                                                                                                                                                                                                          | S4-F4               | 0    | The review lists each finding with its state. No icon, text, or control collides.                                                                                                                   |
| 12    | S4-V2 | qa       | Security. **One rehearsal** of the completion steps of the brief on admin-sdk-mock, and the list of live checks.                                                                                                                                                                                                                                                                                                                                                                                 | S4-V1               | 120  | The six completion steps of the brief pass. The live list holds the subject check of section 6, the two tokens, and the status of a sign-out. Each live write waits for its own yes from the owner. |

**Files that two cards share.** The After column orders each pair.

- Chain 1: S4-B1, S4-B2, S4-R1, S4-G1. The edge file: S4-B3, S4-B4, S4-R2. The type row test: S4-B2, S4-R1.
- `JB/jobs.ts`: S4-B2, S4-B3, S4-R2. `US/users.controller.ts`: S4-B4, S4-R2. `GC/users.ts`: S4-W2, S4-G1, S4-R2. The mock integration test: S4-G1, S4-R2, S4-R3.
- `FE/users/users.html`: S4-F1, S4-F2. `FE/users/user-detail.html`: S4-F3, S4-F4. The new worker type and the new preview module: S4-G1 after S4-W2 and S4-B4.
