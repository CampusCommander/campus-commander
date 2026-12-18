# Job schedules and default time zone: approved mockup notes

## Approval and build rulings

- The owner approved this mockup on 2026-12-13, verbatim: "all recommended".
- That answer accepts the recommendations of questions 1 to 6 and 8 to 10 below.
- Question 7 holds this answer: the effective default zone is `America/New_York` (Eastern) until a platform administrator saves another zone. The schedule form then starts from the saved default or `America/New_York`.
- The two sync schedules exist from the first start: full device sync every day at 2:00 AM, full user sync every day at 3:00 AM. Their first zone is the effective default zone (`America/New_York` on a fresh installation).
- The repository stores each PNG of the Files table as `2026-12-13-job-schedule-<file name>`.
- The repository does not store `mockup.html`. Its embedded font data fails the forbidden-term scan.
- Build ruling 1: a schedule repeats one job, and each run is an execution of that job (owner rule 4).
- The Jobs page shows the job once. The schedule page lists its runs. The PNGs draw each run as its own job ID.
- Build ruling 2: Change status shows no schedule choice. Disable, Re-enable, and Deprovision do not repeat.
- Build ruling 3: user attribute updates repeat, but their start flow waits for an approved frame.
- Build ruling 4: weekly anchoring uses 7-day blocks from the start date. A time in the skipped spring hour runs one hour later (11a Ruling 2).

# Job schedules and default time zone: mockup

Date: 2026-12-13.
Status: revision 1, for owner approval.
It is not the built app.

## Source

Owner direction, verbatim:

> Jobs dont run on a specific day they run on like "every other friday", "First day of the month", "last day of the month", "every 2nd wednesday", "every 5th sunday".

> Correct. I added that as a case where that would happen. I assume we probably need to add a defalt timezone in the customer settings.

> A person who doent have platform admin, or Jobs/Audit permissions should only see their own jobs.

> We are building a doghouse. We dont need to choose the curtains.

The second quote answers the 5th Sunday case. A month without a 5th Sunday has no run.

Added scope: the scheduled sync (earlier item SS7, sync interval on Job settings).
A full device sync and a full user sync are schedules of the sync job type.
The SS7 record is not in the repository. The repository names SS1 to SS7 in `docs/research/shared-entity-kit-planning-baseline.md:244`.
The full sync job is `REF` in `docs/superpowers/specs/2026-11-29-job-fan-out-fan-in-design.md:587`. Its action label is "Refresh inventory" (`libs/application-contracts/src/lib/jobs.ts:94`).

Open gaps that this mockup addresses: G17 scheduling controls and timezone display, G25 settings for schedules, G26 timezone behavior (`docs/workflow-gaps.md:75`, `:83`, `:84`).

## Files

| File                                          | Content                                                                       |
| --------------------------------------------- | ----------------------------------------------------------------------------- |
| `mockup.html`                                 | Self-contained mockup. Fonts and icons are embedded.                          |
| `01-start-flow-schedule-light.png`, `-dark`   | Send command sheet, Confirm step, Repeat on a schedule chosen.                |
| `02-rule-kinds-light.png`, `-dark`            | The schedule form, one card per rule kind, with summary and next 3 runs.      |
| `03-jobs-tab-scheduled-run-light.png`         | Jobs page. Runs from schedules among ordinary jobs.                           |
| `04-schedules-tab-light.png`, `-dark`         | Jobs page, Schedules tab, platform admin view. Active, paused, ended rows.     |
| `05-schedules-tab-own-only-light.png`         | Schedules tab for a person without Jobs permission. Own schedules only.       |
| `06-schedule-page-light.png`                  | Schedule page with Pause, Edit, and Delete.                                   |
| `07-edit-schedule-light.png`                  | Edit schedule: the same form in a one-step sheet.                             |
| `08-delete-schedule-light.png`                | Delete confirmation dialog.                                                   |
| `09-default-time-zone-admin-light.png`, `-dark` | Customer settings, Default time zone card, search list open.                |
| `10-default-time-zone-read-only-light.png`    | Customer settings for a district administrator. Time zone is read-only text.  |
| `11-sync-schedules-job-settings-light.png`, `-dark` | Job settings, new Sync schedules tab.                                   |
| `12-sync-schedule-edit-light.png`, `-dark`    | Edit schedule for the full device sync. Same sheet, same form.                |
| `13-export-dialog-schedule-light.png`         | Export dialog with the same When to run block.                                |

The toolbar switches theme (Light, Dark, Both) and person (platform admin, or a person without Jobs permission).
URL parameters set the same options and one screen: `?theme=dark&viewer=own&screen=04`.
Screens are `01` to `11`, plus `10b`. PNG numbers differ from screen IDs. Each PNG title line shows its screen ID.
The mockup clock is Sunday, Dec 13, 2026. The next-run dates come from code, not from hand entry.

All data is fictional. People, organization, domain, serials, and IDs are invented.

## Decisions

### D1. Entry point: the last step before the job starts

The choice "Run now" or "Repeat on a schedule" sits in the step that creates the job.

- Side sheets: the Confirm step. Send command and Change status use Choose, Review, Confirm (`frontend/src/app/devices/device-action-sheet.ts:109-113`). Update devices uses Edit, Review, Confirm (`device-update-sheet.ts:146-150`).
- Export dialog: its one Configure step, after Format (`device-export-import-dialog.html:95-130`, actions `:1172-1186`).

Reasons:

1. Every start flow already ends at one step with one create button (`device-action-sheet.html:359-371`, `device-update-sheet.html:546-565`). One place serves every flow.
2. The schedule passes the same preview, acknowledgment, and confirmation as a single run (UI-07, WRITE-01).
3. The Review step shows the frozen targets. The Export dialog has no Review step. The Confirm step exists in each sheet flow.
4. Run now stays the default. The current flow does not change for a person who ignores the choice.

With a schedule chosen, the primary button reads "Create schedule". The Reboot acknowledgment stays (DEVICE-01).
The done step reads "Schedule created" and offers "View schedule". The mockup does not show this step.

### D2. One schedule form

One form serves every entry point: the start flows, Edit schedule, and the sync schedules.
Fields, in order: Repeats, the rule fields, Time, Time zone, Start date, End date (optional).
Below the fields: one summary line and the next 3 runs. A 5th-weekday rule adds the skip note.

| Repeats                | Rule fields                               | Summary example                                                  |
| ---------------------- | ----------------------------------------- | ---------------------------------------------------------------- |
| Every day              | None                                      | Every day at 2:00 AM Eastern Time, starting Dec 14, 2026         |
| Every week             | Repeat every N weeks, one or more weekdays | Every other Friday at 6:00 AM Eastern Time, starting Jan 8, 2027 |
| First day of the month | None                                      | On the first day of each month at 6:00 AM Eastern Time, ...      |
| Last day of the month  | None                                      | On the last day of each month at 8:00 PM Eastern Time, ...       |
| A weekday of the month | Which (First to Fifth, Last), Day         | Every 2nd Wednesday of the month at 6:00 AM Eastern Time, ...    |

Weekly anchor: a week starts on Sunday. The week of the start date is the first week. The rule runs in every Nth week after it.
"Every other Friday" is "Every week", Repeat every 2, Friday.
Skip note: "A month without a 5th Sunday has no run." It lists the skipped months up to the third listed run.

### D3. Time and time zone

- The time is a wall-clock time in the schedule time zone. 6:00 AM stays 6:00 AM in summer and in winter.
- A time that does not exist on the spring change day runs at the first valid minute after it. For example, 2:30 AM runs at 3:00 AM.
- A time that occurs twice on the fall change day runs once, at the first occurrence.
- The Time zone field starts with the organization default. The hint names the city and states "organization default" or "not the default".
- The field shows the generic zone name, for example "Eastern Time". The hint shows the city.

### D4. Where schedules are listed

A new Schedules tab on the Jobs page (`frontend/src/app/jobs/jobs.html:1-7`).
UI-11 permits tabs within one concern. The Users page has the same tab bar (`frontend/src/app/users/users.html:12-35`).
The tab holds a read-only grid in the Jobs grid shape (JOB-03, `jobs.html:85-187`): one row per schedule, eye icon, filter row, footer count.
Columns: Schedule, Repeats, Next run, Last run, Status, Created by.
Default sort: next run, soonest first. Paused and ended schedules come last.
Status values: Active, Paused, Ended. A paused row names who paused it or why.

### D5. Where schedules are managed

The schedule page, in the job page shape (JOB-04, `frontend/src/app/jobs/job-detail.html:10-35`).

- Toolbar: Back to schedules, Pause schedule (or Resume schedule), Edit schedule, Delete schedule.
- Pause and Resume need no confirmation. Both are reversible.
- Edit schedule opens a one-step sheet with the same form. It changes timing only. The devices and the action stay.
- Delete uses the outlined destructive button, then a dialog with the filled destructive button (UI-05). Past runs stay on the Jobs page.
- The page shows the next 3 runs, the frozen devices in a bounded table (WRITE-01), and the runs from this schedule.
- The grid has no row actions. This matches JOB-03 and JOB-04.

### D6. A run on the Jobs page

A run is an ordinary job row. Status, progress, and detail stay as built.
The Requested by cell names the schedule creator. A second line reads "Schedule SCH-004" with a link to the schedule page.
A sync run names "Campus Commander".
A schedule ID uses the new prefix `SCH`. A schedule is not a job, so `jobDisplayIdSchema` does not change (`libs/application-contracts/src/lib/job-identifiers.ts:12-14`).

### D7. Who sees which schedules

Schedules follow the jobs rule.
A holder of `jobs:read` at platform or district scope sees every schedule. Every other person sees the schedules that they created (`docs/research/ou-scoped-access-technical-design.md:75`).
The Jobs page already opens for a person with `devices:read` (`frontend/src/app/jobs/jobs.store.ts:29-38`).
For the own-only view, the page subtitle reads "Your activity · Jobs and schedules that you started". The built subtitle reads "District activity" for every person (`jobs.html:4-6`).

### D8. Default time zone in Customer settings

A new "Default time zone" card follows the Display name card (`frontend/src/app/customer-settings/customer-settings.html:44-158`).

- The card states the saved zone with its ID and offset.
- The field searches every IANA zone by zone name, city, or ID. Each option shows "Central Time — Chicago", the offset, and the ID.
- The card has its own Save button. The display name uses `customer:write`, which district administrators also hold (`libs/application-contracts/src/lib/authorization.ts:129-137`). The time zone needs platform administrator.
- A person without platform administrator sees the value as text with the note "Only platform administrators can change the default time zone." The text follows the Job settings read-only pattern (`frontend/src/app/job-settings/job-settings.html:54-60`).
- New schedules start with the default. Each schedule keeps its own zone.

### D9. Scheduled sync on Job settings

The Job settings page holds three cards today: All jobs, Device jobs, Google quota (`frontend/src/app/job-settings/job-settings.fields.ts:36-40`, `job-settings.html:50-104`).
The All jobs card holds Parallel batches only. The mockup does not put sync schedules in it.

- A new "Sync schedules" tab sits beside "Job limits". "Job limits" holds the three built cards unchanged.
- The tab lists two rows: Full device sync and Full user sync. Columns: Sync, Repeats, Next run, Last run, Status, Edit schedule.
- Edit schedule opens the same one-step sheet and the same form as D5. A sync schedule has no End date and no Delete.
- The eye icon opens the schedule page. Pause stays there.
- Both rows also appear on the Schedules tab of the Jobs page.
- Examples: full device sync every day at 2:00 AM Eastern Time, full user sync every day at 3:00 AM Eastern Time.
- The tab uses the full page width for its grid (UI-03 grid rule). The Job limits tab keeps the 720 px form width.

### D10. Out of scope

No schedule names, no run-now button on a schedule, no notifications, no calendar view.
No "every N days", no "every N months", no holiday skip.

## Owner questions

1. **Which jobs can repeat?**
   Recommended: device updates, Reboot, Export, user attribute updates, and the two syncs.
   Not imports, because the file stays the same. Not Wipe user data, Powerwash, Deprovision, Disable, or Re-enable.
2. **Does each run use the devices chosen when the schedule was made, or the devices that match the filter on the run day?**
   Recommended: the devices chosen when the schedule was made. The architecture states this rule (`docs/portfolio/03-architecture.md:197`).
   Each run checks the devices again and skips devices that are gone or out of reach.
3. **Who can pause, resume, edit, and delete a schedule?**
   Recommended: the creator for the creator's own schedules. A platform administrator or a holder of Manage jobs for every schedule.
4. **What happens when the creator loses permission?**
   Recommended: the next run does not start. The schedule pauses itself and shows the reason. Row SCH-007 shows this state.
5. **What happens when a run time passes while the server is down, or while the last run of the same schedule still runs?**
   Recommended: skip that run. Do not catch up later. The next run follows the rule.
6. **Does a change to the default time zone move existing schedules?**
   Recommended: no. Each schedule keeps its own zone. Only new schedules start with the new default.
7. **What default time zone does a fresh installation use?**
   Recommended: the browser time zone of the person who finishes setup. A platform administrator changes it in Customer settings.
8. **Do the two sync schedules exist from the first start?**
   Recommended: yes. Installation creates both: every day at 2:00 AM and 3:00 AM in the default zone. They can pause, not delete.
9. **Is a tab on Job settings the right place for sync schedules?**
   Recommended: yes. A tab keeps the limits form short (UI-11). Alternative: a fourth card under the three built cards.
10. **Who shows as Requested by for a sync run?**
    Recommended: "Campus Commander", with the schedule link under it.

## Match to the built client

| Property             | Built source                                                                | Mockup                                                      |
| -------------------- | --------------------------------------------------------------------------- | ----------------------------------------------------------- |
| Shell                | `frontend/src/app/shell/shell.html:6-167`, `shell.css`                      | Nav 240 px, header 64 px, footer 40 px, active nav accent bar |
| Jobs nav and route   | `shell.html:60-69`, `frontend/src/app/app.routes.ts` jobs routes            | Unchanged                                                    |
| Jobs grid            | `jobs.html:39-187`, `jobs.css:94-180`                                       | Same table, header 48 px, eye icon 40 px, status chip        |
| Tabs                 | `users.html:12-35`, `users.css:29-45`                                       | 48 px tab, 24 px label padding, 1 px divider                 |
| Side sheet           | `frontend/src/app/devices/bulk-action-sheet.css`                            | 400 px, stepper 56 px, foot 72 px, 12.25 px foot labels      |
| Option cards         | `device-export-import-dialog.css:217-248`                                   | Checked card: accent border and `surface/selected`           |
| Export dialog        | `device-export-import-dialog.css:11-23`                                     | 480 px, 28 px corner                                         |
| Customer settings    | `customer-settings.html`, `customer-settings.css`                           | 720 px column, cards 24 px apart                             |
| Job settings         | `job-settings.html:1-11`, `job-settings.css`                                | Title row with help icon                                     |
| Job page toolbar     | `job-detail.html:10-35`                                                     | Back button left, actions right                              |
| Export expiry copy   | `frontend/src/app/devices/device-export-messages.ts:223`                    | "Each download expires 30 days after its export."            |

## Tokens used

No new tokens. All values come from `docs/ui/tokens.json`.

| Token                 | Light            | Dark             | Use                                                  |
| --------------------- | ---------------- | ---------------- | ---------------------------------------------------- |
| `surface/app`         | `#F8FAFC`        | `#121212`        | Page, grid header                                    |
| `surface/card`        | `#FFFFFF`        | `#1E1E1E`        | Cards, sheet, grid rows                              |
| `surface/hover`       | `#F1F5F9`        | `#2A2A2A`        | Hovered row, active list option                      |
| `surface/selected`    | `#1A73E8` at 8%  | `#1A73E8` at 14% | Checked option card, chosen weekday, summary box, active nav |
| `surface/scrim`       | `#000000` at 32% | `#000000` at 32% | Delete dialog, Export dialog backdrop                |
| `border/default`      | `#E2E8F0`        | `#3A3A3A`        | Separators, card borders, chips                      |
| `border/control`      | `#80868B`        | `#9AA0A6`        | Field outlines, weekday group, outlined buttons      |
| `accent/default`      | `#1A73E8`        | `#1A73E8`        | Filled buttons, focus border, tab indicator, stepper |
| `text/primary`        | `#202124`        | `#E8EAED`        | Body text                                            |
| `text/secondary`      | `#5F6368`        | `#9AA0A6`        | Labels, hints, second lines                          |
| `text/disabled`       | `#9AA0A6`        | `#9AA0A6`        | Disabled Save                                        |
| `text/on-accent`      | `#FFFFFF`        | `#FFFFFF`        | Filled button labels                                 |
| `text/link`           | `#1556B0`        | `#8AB4F8`        | Links, active tab label, eye icon, summary icon      |
| `status/info`         | `#1A73E8`        | `#1A73E8`        | Running dot, summary box edge                        |
| `status/success`      | `#188038`        | `#188038`        | Completed and Active dots                            |
| `status/success-text` | `#188038`        | `#81C995`        | Completed and Active labels                          |
| `status/warning`      | `#F9AB00`        | `#F9AB00`        | Completed with errors dot                            |
| `status/warning-text` | `#7A4E00`        | `#FDD663`        | Completed with errors label                          |
| `status/error`        | `#D93025`        | `#D93025`        | Filled Delete schedule                               |
| `status/error-text`   | `#B3261E`        | `#F28B82`        | Outlined Delete schedule                             |

Spacing: `space/xs` 4, `space/sm` 8, `space/md` 12, `space/lg` 16, `space/xl` 24. Layout: nav 240, header 64, footer 40, page padding 24, card padding 16, content width 720. Radius: control 4, chip 999.
Type: display 24/32 bold, title 16/24 medium, body 14/20, caption 12/16, code Roboto Mono 12/16.

## Rule IDs applied

| Rule        | Application                                                                                               |
| ----------- | --------------------------------------------------------------------------------------------------------- |
| UI-01       | One task per page. No new navigation destination. The Schedules tab and the schedule page sit under Jobs. |
| UI-02       | Shared shell unchanged.                                                                                   |
| UI-03       | Settings forms keep 720 px. Grids expand. The sheet keeps its 400 px width.                               |
| UI-04       | Tokens only. Material Symbols only. Tabular numerals in run dates.                                        |
| UI-05       | Verb-and-object buttons: Create schedule, Pause schedule, Delete schedule. Outlined, then filled destructive. Permission note beside the read-only zone. |
| UI-06       | Exact next-run dates from the rule. Last run links to its job. Paused rows state the cause.                |
| UI-07       | A schedule passes preview, acknowledgment, and confirmation. Each run checks targets and permission again. |
| UI-09       | Labels on every field. Weekday buttons carry `aria-pressed` and a check mark, not color alone.            |
| UI-10       | Light and dark rendering inspected.                                                                       |
| UI-11       | Tabs within one concern: Jobs and Schedules, Job limits and Sync schedules.                               |
| GRID-01, GRID-04 | Schedules grid reuses the filter row and Refresh.                                                    |
| GRID-03     | Eye icon opens the schedule page.                                                                         |
| JOB-01      | A run keeps the job status labels.                                                                        |
| JOB-03      | Schedules grid is read-only, like the Jobs grid.                                                          |
| JOB-04      | Schedule page holds the actions, like the job page.                                                       |
| WRITE-01    | Frozen devices stay inspectable on the schedule page through a bounded table.                             |
| DEVICE-01   | The Reboot acknowledgment stays on a scheduled Reboot.                                                    |
| FORM-01     | Default time zone card in the centered settings form.                                                     |
| Bulk action sheet | Multi-step sheets keep the stepper. Edit schedule has one step and no stepper.                      |

## Validation

- Light and dark: every PNG inspected at 1×. Dark versions of screens 01, 02, 04, 08, 10, and 10b inspected.
- Next-run dates checked against the calendar: 5th Sunday gives Jan 31, May 30, and Aug 29, 2027. 2nd Wednesday gives Jan 13, Feb 10, and Mar 10, 2027. Every other Friday from Jan 8 gives Jan 8, Jan 22, and Feb 5, 2027.
- SCH-004 runs on Nov 27 and Dec 11, 2026. These dates match the jobs CMD-109 and CMD-118.
- Keyboard, focus, screen reader, contrast measurement, and zoom: not run.
- Loading, empty, error, stale, and offline states of the Schedules tab: not shown. The empty state proposal is "No schedules yet. Choose Repeat on a schedule when you start a job." The other states follow the built Jobs states (`jobs.html:9-37`).
