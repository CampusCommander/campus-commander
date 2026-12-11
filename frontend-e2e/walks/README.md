# Scripted review walks

The walk drives the running review mock stack with Playwright.
One command runs every step and writes a report.
A step is a Playwright test whose title starts with its ID, for example `FS-03`.

The walk sends no invented data.
Each expected count comes from the same step: an application read, the control API, or a page sum.

## Run a walk

1. Start the stack: `npm exec -- nx run api-e2e:client-review-mock`.
2. Export the four values of the start banner:

   | Variable               | Value                                  | Banner line                            |
   | ---------------------- | -------------------------------------- | -------------------------------------- |
   | `CC_REVIEW_URL`        | The HTTPS address of the app           | `Client review:`                       |
   | `CC_MOCK_CONTROL_PORT` | The port digits at the end of the line | `Mock control URL:`                    |
   | `CC_MOCK_KEY_FILE`     | The mock credential file               | `Mock service-account file to import:` |
   | `CC_MOCK_ADMIN_EMAIL`  | The delegated administrator            | `Delegated admin email:`               |
   | `CC_MOCK_GOOGLE_PORT`  | The published Google port of the mock  | `Mock Google port:`                    |
   | `CC_MOCK_CA_FILE`      | The CA certificate file of the mock    | `Mock CA file:`                        |
   | `CC_WALK_SHOTS`        | The report and screenshot folder       | none                                   |

   `CC_MOCK_GOOGLE_PORT` and `CC_MOCK_CA_FILE` are required by OA-02 and OA-05 only.
   Every other step reads neither value.

3. Run the walk: `npm exec -- nx run frontend-e2e:client-review-walk`.
4. Read `REPORT.md` in `CC_WALK_SHOTS`.

`CC_WALK_SHOTS` defaults to `dist/client-review-walk/<UTC start time>/`.

To run one step, add the ID: `npm exec -- nx run frontend-e2e:client-review-walk -- --grep FS-10`.

The runner exits 0 when every selected step passed.
It exits 1 for a failed or missing step, a no-match selection, or no result file.
It exits 2 when a check before the run failed.

The full walk needs a fresh stack.
FS-01 reads the empty first run.
FS-02 reads the device inventory before its first device refresh.
FS-09 creates each invitation once.
A `--grep` run takes a running stack.
FS-01 and FS-02 fail on a stack that already holds an inventory, with a message to restart the stack.

## The port guard

The mock control API answers `GET /domains` with the customer ID and the counts.
An empty `CC_MOCK_CONTROL_PORT` sends that call to the real Google.
The walk must never change real data.

Each mock helper therefore reads the port first and throws before the network call.
The walk builds the control address from the loopback host and that port only.

`CC_REVIEW_URL` must name `https` and a loopback host.
A Refresh against a real installation changes a real customer.

## The steps

| File                          | Steps                                                                                                                                                                                                                    |
| ----------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `10-fleet-status.walk.ts`     | FS-01 to FS-13: the overview, the trees, the count links, one Read permission each, the failure states, and the direct loads                                                                                             |
| `20-devices.walk.ts`          | DV-01 to DV-09: columns, filters, details, battery classes, the designed states, selection, paging, grouping, and the saved column layout                                                                                |
| `30-users.walk.ts`            | US-01 and US-02: the user grid, an attribute column, its filter, selection, refresh, details, and the saved column layout                                                                                                |
| `40-live-rows.walk.ts`        | LR-01 and LR-02: a removed device and a removed user leave their grid during a refresh                                                                                                                                   |
| `50-access.walk.ts`           | AC-01 to AC-05: the roles list and empty card, a role create-edit-delete, an assignment create and delete, an OrgUnit collection create-rename-delete, and a tree refresh                                                |
| `60-scoped-access.walk.ts`    | SA-01 to SA-04: the scoped Devices, Fleet Status, and Users pages, the caption, the counts, the unit options, the job entry, and Export                                                                                  |
| `70-ou-access-review.walk.ts` | OA-01 to OA-05: the seeded access pages, a missing collection entry, a role save while a person is signed in, a second assignment that reloads the open page, the export omitted line, and a Google rename of an OrgUnit |

SA-01 to SA-04 run on a fresh `api-e2e:client-review-ou-access` stack only.
Each step opens a new context and signs in as the scoped person of that stack.
They answer no route, and they change no data.

OA-01 to OA-05 run on a fresh `api-e2e:client-review-ou-access` stack only, after the SA steps.
OA-02 and OA-05 change the mock hierarchy through `lib/mock-directory.ts`, and each step restores its rows and units in `finally`.
A failed restoration fails the step.

LR-01 and LR-02 bound the row removal and the count change to 10 seconds after the terminal sync observation.
The grid reads rows after the sync ends.
No approved workflow asks for a row read during the sync.

## Add a step

1. Add a test to the file of its screen. Give the title its ID first: `FS-14 the new screen`.
2. Import `test` from `./lib/walk-test`. It loads the stored administrator state and signs in again when that session ended.
3. Set the preconditions with `prepareStep`. It clears the fault rules and checks the empty fault list. It restores the saved Job settings after a change.
4. A step that reads the first run or the unread inventory states that precondition. It fails with a message to restart the stack.
5. Use the helpers of `walks/lib/`. Use a role or a label first. Use a class selector only where no role exists, such as `.ag-row` or `[col-id]`.
6. Take one or more screenshots with `shot(page, 'FS-14', 'name')`. Each name starts with the step ID.
7. Restore what the step changed in `finally`. Run each restoration even when another one fails, assert the empty fault list, and propagate a restoration failure.
8. Read each count at run time. Read each date from the browser in the zone of the config.
9. Wait on a web-first assertion or on `expect.poll` of an application read. Never wait a fixed time.

## Honest results

The owner direction of 2026-12-07 applies. Automated checks carry the depth. A browser walk answers the state of a screen.

- The walk runs each step once. The runner refuses a retry count.
- A step holds no `test.skip`, no `test.fixme`, and no `test.only`.
- The report reads PASS only when every selected step passed. A skipped, interrupted, or missing step reads NOT RUN, and the summary reads FAIL.
- A step that fails against a build is a finding. The walk does not weaken an assertion to pass.
- One page of the app belongs to one browser context. The edge serves HTTP/1.1, and a second tab stops its live updates.

## The helpers

| Module                | Contents                                                                                                                                                                 |
| --------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `env.ts`              | The five variables, the URL guard, the port guard, and the screenshot folder                                                                                             |
| `session.ts`          | Sign-in as the review administrator, the Google connect, the stored state, and the app reads                                                                             |
| `walk-test.ts`        | The Playwright test that loads the stored administrator state                                                                                                            |
| `preconditions.ts`    | The first-run check, the inventory check, and the clean fault and settings state                                                                                         |
| `mock-control.ts`     | The fault rules, the entity removal and restore, the domain counts, and the one `fetch` call site                                                                        |
| `mock-directory.ts`   | The guarded OrgUnit insert, rename, and delete of the mock, with the token, the CA, and the index flush                                                                  |
| `review-person.ts`    | The names of the seeded review people, and the sign-in of one person in a new context                                                                                    |
| `sync.ts`             | Refresh Devices and Refresh Users, and a bounded wait for the finished sync                                                                                              |
| `sync-observation.ts` | The verdict on one sync observation against the mark before the click                                                                                                    |
| `queries.ts`          | The application query counts of the devices and the users                                                                                                                |
| `grid.ts`             | The columns side bar and its move and resize helpers, the saved layout entry, the column menu, the filter editors, the chips, the selection, the paging, and the details |
| `order.ts`            | The displayed column order, from the column index or the left edge                                                                                                       |
| `fleet-status.ts`     | The sections, their rows, the count links, the sync lines, the banners, and the trees                                                                                    |
| `job-settings.ts`     | Read the settings, restore the saved defaults, set the Quota wait limit, and restore the value                                                                           |
| `people.ts`           | An invitation without a permission, accepted in a second context, and one read assignment                                                                                |
| `shots.ts`            | The screenshots of a step, named `<step id>-<name>.png`                                                                                                                  |
| `scope-subtree.ts`    | The organization-unit subtree of one path, and the chip name that the Devices grid renders for it                                                                        |
| `keys.ts`             | Tab movement, and the control that takes focus                                                                                                                           |

## Unit tests

`npm exec -- nx run frontend-e2e:test` runs the tests of the port guard, the URL guard, the
argument check, the report, the sync observation, the displayed column order, the
organization-unit subtree, and the guarded OrgUnit writes of the mock.
The tests reach no stack.
A stubbed `fetch` records the calls of each guard case.
