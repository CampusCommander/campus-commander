# Audit records and job history: approved mockup notes

## Approval and build rulings

- The owner approved this mockup on 2026-12-19, verbatim: "The mock ups are fine. Make sure the UI/UX agent does a review to make sure proper spacing of icons and text. No coliding elements."
- That answer accepts composition picks 1 to 19 below. The eng-lead accepted the picks of product questions 1 to 6 as defaults.
- UI/UX review of 2026-12-19: no colliding elements. Rulings R1 to R4 fixed the shared Jobs grid and filter styles (PR #491). Rulings R5 to R15 bind the spacing of these screens.
- Header exception: the PNGs show the header and navigation of the review build. They show its domain, a simulated customer ID, the activity dot, the proposal label, and the state switcher. The build keeps the app header.
- R1 and R2 fixed the two inherited defects below: the schedule line icon gap and the sort icon direction.
- The repository stores each PNG as `2026-12-19-audit-<file name>`. It does not store `audit-mockup.html` or the build scripts.
- Navigation: one flat item "Audit records", last in the list. The app has no Settings group (pick 1).

# Audit records and device job history: proposal mockup notes

Status: proposal for owner approval. This is not the built app.
Governing record: `docs/workflows/audit.md` (owner-confirmed on 2026-12-19), in the audit-record worktree.
Build source: main c9c3e696 (the review-2026-12-19 worktree). The record names two missing compositions. This mockup proposes both.

Owner design direction (verbatim, his labels win):

> The index gives us a way to show on the single entity view what jobs changed it. Those link to the single job view.  We also have a button to create a report show the change details for that entity.  If we ever need to see specifics like what values were changed those come from the files from the job saved to disk.
> So on the audit list we show a list of Jobs and platform actions. Filters allow for ( jobs or actions), jobs by entity type, jobs by entity ID, by date range,  by job owner, by action type.

## Files

- `audit-mockup.html` is one self-contained file. It holds the fonts, the backgrounds, and a state switcher in the header strip.
- `png/` holds one PNG for each state. The viewport is 1440 x 900 with deviceScaleFactor 1, light theme, and reduced motion.
- `render-report.json` holds the geometry, the overflow checks, the visible strings, the click test, and the request log.
- `build.py`, `render.cjs`, and `check-strings.py` rebuild and check the deliverables. `work/cal/` holds the calibration.

## States

| PNG | Capture | Content |
| --- | --- | --- |
| `png/01-audit-list.png` | full page, 1440 x 994 | Audit records, no filter. Jobs and platform actions, newest first. |
| `png/02-jobs-devices-date-range.png` | full page, 1440 x 994 | Filters: Jobs or actions Jobs, Entity type Device, Date range Dec 15 to Dec 19. |
| `png/03-entity-id.png` | full page, 1440 x 994 | Filter: Entity ID 5CDHZNHYAH. Five jobs. UPD-001 failed for that device. |
| `png/04-permission-actions.png` | full page, 1440 x 994 | Filters: Action type (three permission events) and Job owner Review administrator. |
| `png/05-no-results.png` | full page, 1440 x 994 | Filters that match no record. The Jobs grid empty pattern. |
| `png/06-device-history.png` | full page, 1440 x 1299 | Device 5CDHZNHYAH with the Job history section and Create report. |
| `png/07-device-no-history.png` | full page, 1440 x 998 | Device 5CDTF8NTNS. No job targeted it. Create report is disabled. |
| `png/08-report-job-started.png` | viewport, 1440 x 900 | After Create report: the receipt sheet of job RPT-001. |

States 01 to 07 are full-page captures. The Audit records page and the device page are taller than 900 px.
The new navigation item sits at y 876 to 924, below the viewport. A full page shows it.
State 08 is a viewport capture, because the receipt sheet is fixed to the viewport.
A full page of state 08 would stretch the sheet to the page height.

States without a drawing:

- A person without the Audit permission gets no Audit records navigation item and no Audit records page. The record states this. No state draws it.
- The user page gets the same Job history section and the same Create report button. The record keys the index on entity type plus entity ID. This mockup draws the device page only.

## Scenario

- Today is Dec 19, 2026. The people are Review administrator (signed in) and Lee Tran, the second person of the review build.
- The devices come from the 7,000-device inventory of the review build. 5CDHZNHYAH is an HP Chromebook 11 G5 EE, asset tag CB725621.
- UPD-001 is the record demonstration 2: Update device annotations on 3 devices, 2 succeeded and 1 failed. The failed device is 5CDHZNHYAH.
- CMD-002 is the record demonstration 5: a scheduled run of SCH-003. Its job owner is Lee Tran, the run subject. Lee Tran deleted SCH-003 at 9:52 AM. The run still shows Lee Tran and the schedule line.
- The Assignment changed row is the record demonstration 6: a role removal with who and when.
- CMD-001, REF-013, UAT-001, CHG-001, STS-001, and STS-002 reuse job IDs, counts, and times of the review build.
- The platform action rows, their detail lines, and the role name Device operator are mockup data.

## Open composition choices and picks

1. Navigation entry. Pick: one new item "Audit records" with the Material Symbols icon `policy`, last in the navigation after Access assignments. The app has no Settings group. Each settings page is a flat navigation item (Customer settings, Job settings, Roles, and others). The item is the only new navigation destination.
2. Page frame. Pick: the full-width Jobs page frame (title, subtitle, filter row, grid of 600 px with its footer). The centered Settings form width does not suit a grid (UI-03, UI-11). The page has no tabs.
3. Jobs or actions. Pick: a filter, as the owner wrote "Filters allow for ( jobs or actions)". Tabs were the alternative.
4. Grid columns. Pick: one grid for both record kinds with six columns: Record, What, Entity or target, Result, Who, When. The order follows the Jobs grid (Job, Status, Progress, Scope, Requested by, Created). When sorts newest first.
5. Record cell. Pick: a job row shows the eye link to the job page, the job ID, and the line "Job". A platform action row shows "Platform action" with no link, aligned with the job ID. A platform action has no detail page.
6. Result cell. Pick: two lines, "N succeeded" and "N failed", for every job. A zero count shows as "0 failed". The Jobs grid hides a zero count. A platform action row leaves Result empty. The row shows no status chip. The job page shows the status.
7. Entity or target cell. Pick: a job row shows the entity type ("Device" or "User") over the scope count. A platform action row shows the target over a detail line. The detail line comes from the event detail of the platform actions table.
8. Who cell. Pick: the job owner on a job row and the actor on a platform action row. A scheduled run adds the Jobs grid schedule line "Schedule SCH-003".
9. Filter controls. Pick: the Jobs grid chips, the Add a filter control, and Clear filters. The field labels are the owner labels: Jobs or actions, Entity type, Entity ID, Date range, Job owner, Action type. The Date range chip uses the Created chip format of the Jobs grid.
10. Filter scope. Pick: Entity type and Entity ID return jobs only. Action type returns platform actions only. State 04 therefore needs no Jobs or actions chip. That chip would also make the filter row wrap to three lines.
11. Entity outcome. Pick: while one Entity ID filter is applied, the grid adds a seventh column "Entity outcome". It shows the Succeeded or Failed chip of that entity for each job (state 03).
12. Empty list. Pick: the Jobs grid "no matches" message with record wording and the outlined Clear filters button (state 05).
13. Footer. Pick: the Jobs grid footer with the noun "records", the Updated time, the row range, and the page buttons. The page size stays 50.
14. History placement. Pick: a full-width section under the two device detail cards. The section reuses the Operation results section of the job page (heading row, grid region, footer) and the Job cell of the Jobs grid. The alternative was the right column under the battery card.
15. History columns. Pick: Job (eye link, job ID, job type), Requested by, Outcome (the outcome for this device), and When. Newest first. Each eye link opens the job page.
16. Report button. Pick: the outlined button "Create report" at the right of the Job history heading. It is disabled while the history holds no job.
17. Empty history. Pick: "No jobs yet" with a line that changes made outside Campus Commander are not listed (record default 2).
18. Report feedback. Pick: the receipt step of the bulk action sheet, the job-started pattern of the device page. The report is one step, so the sheet shows no stepper. A divider under the sheet head replaces the stepper divider. The sheet shows View job and Done. No download screen exists.
19. Time column label. Pick: "When" in the Audit records grid and in the Job history grid. "Created" does not fit a platform action.

## Product questions for the owner

1. Read-only jobs. Does the Audit records list show every job, including Refresh inventory, Export devices, and syncs? Pick: yes. The list reads the job table, and an export moves data out. The index keeps write jobs only (default 1). State 01 shows REF-013.
2. Job owner and actor. Does the Job owner filter also match the actor of a platform action? Pick: yes, one person filter for both, with the owner label "Job owner". The alternative label is "Person".
3. Action type detail. The platform actions table holds coarse events today (grants-changed, role-changed, assignment-changed). The owner examples are "role removed" and "grant added". Pick: keep the event types as Action type values and show the change in the detail line. The alternative is finer event types.
4. Report job type. The job ID pattern holds no report prefix today (UPD, REF, CMD, STS, EXP, IMP, CAT, UAT, CHG). Pick: a new job type for the change report with its own prefix (RPT in the mockup). The alternative reuses Export devices with the report purpose.
5. Audit permission. The record defines a new Audit action. The action list already holds `security-events:read` ("View security events"), which the school audit uses. Pick: the new Audit action, as the record states. Does `security-events:read` stay?
6. History visibility. Does the Job history section need the Audit permission? Pick: yes, because every Audit read needs it. A person without it sees the device page without the section.

## Issues found (not for the owner)

- No screenshot of the current device page exists in the given screenshot sets. The device page is drawn from `device-detail.html` and `device-detail.css` of main. The device calibration uses the real device page of 2026-10-16. Update device and Annotated user came later.
- The brief names the Jobs grid a LibreGrid grid. On main, the Jobs grid is a plain HTML table (`jobs/jobs.html`, `jobs/jobs.css`). The mockup copies that table.
- The brief names a Settings page shell with Settings navigation. Main has no Settings group and no settings sub navigation. UI-11 asks to nest all platform settings under Settings. That nesting is not built. The mockup adds one flat navigation item.
- Inherited defect: the schedule line icon touches the link text. In `jobs.css`, `.line` (display block) comes after `.schedule-line` (inline-flex with a gap) and wins. The real Jobs grid shows the same.
- Inherited defect: the sort icon of the Jobs grid points up on a descending sort. The mockup copies it.
- The app has no one-step bulk sheet. The divider under the sheet head is drafted.
- In state 01, the grid body scrolls. Its last row stops at the scroll edge, as in the real Jobs grid at 900 px.
- The platform actions table enumeration holds no schedule delete event and no job settings save event. Record default 7 adds them. The label "Schedule deleted" assumes that new event.
- Accepted exception: the PNGs show the header and navigation of the review build. They show the connected domain, a simulated customer ID, and the job activity dot of that build.
- Reference build defect: its text walker read each text node alone. This build joins the direct text of each element, so a string split by an icon stays whole.

## Calibration

Each case re-creates a real screenshot region with the mockup CSS (work/cal/cal-results.json). The mean difference is per pixel on a 0 to 255 scale.

| Case | Real screenshot | Mean |
| --- | --- | --- |
| hdr | Jobs header title, R3-final-jobs-grid | 0.000 |
| nav | active navigation item, R3-final-jobs-grid | 0.000 |
| jobs-top | Jobs title and subtitle, R3-final-jobs-grid | 0.000 |
| jobs-grid | Jobs filter row and seven grid rows, R3-final-jobs-grid | 0.000 |
| sched | Jobs grid rows with a schedule line, 11-jobs-tab-scheduled-run | 0.000 |
| nojobs | No jobs yet grid message, R5-person-o-jobs-tab | 0.000 |
| receipt | Reboot receipt sheet, R3-cmd-receipt | 0.000 |
| device | device details of 2026-10-16, step-8-details | 0.000 |

The header title and the active navigation item need a CSS background under their text. Text drawn over the background image renders darker.

## Reused literals

The proposal reuses these app literals with a related meaning:

- "Create report" is the action of the Reports dialog in `devices/device-export-messages.ts`. There it reports the visible grid columns. Here it starts the change report of one device.
- "No jobs yet" is the empty Jobs grid in `jobs/jobs.html`. Here it is the empty Job history.
- "Job" is the Jobs grid column header. Here it is the record kind line under a job ID, and the Job history column header.
- "Device" is the Entity type filter option in `jobs/job-fields.ts`. Here it is also the entity type line of a job row.
- "Outcome" is the operation results column of the job page. Here it is the outcome of one device for each job.
- "Result" is the import rows column of the import dialog. Here it holds the succeeded and failed counts of a job.

## App-sourced strings

- "0 rows" · jobs/jobs.ts
- "Add a filter" · jobs/job-filter.html
- "Annotated location" · devices/device-detail.html
- "Annotated user" · devices/device-detail.html
- "Back to devices" · devices/device-detail.html
- "Clear filters" · jobs/jobs.html
- "Close" · devices/device-action-sheet.html
- "Common causes: the ReportDevicePowerStatus device policy is off, or the device has no battery." · devices/device-detail.html
- "Create report" · devices/device-export-messages.ts
- "Device" · jobs/job-fields.ts
- "Disable devices" · libs/application-contracts/src/lib/jobs.ts
- "Done" · devices/device-action-sheet.html
- "Failed" · jobs/job-detail-fields.ts
- "Google has not reported battery data for this device." · devices/device-detail.html
- "Import changes" · libs/application-contracts/src/lib/jobs.ts
- "Job" · jobs/jobs.html
- "Next device" · devices/device-detail.html
- "Next page" · jobs/jobs.html
- "No battery report" · devices/device-detail.html
- "No jobs yet" · jobs/jobs.html
- "Not set" · devices/device-detail.html
- "Notes" · devices/device-detail.html
- "Outcome" · jobs/job-detail.html
- "Previous page" · jobs/jobs.html
- "Re-enable devices" · libs/application-contracts/src/lib/jobs.ts
- "Reboot devices" · libs/application-contracts/src/lib/jobs.ts
- "Refresh" · jobs/jobs.html
- "Refresh inventory" · libs/application-contracts/src/lib/jobs.ts
- "Requested by" · jobs/jobs.html
- "Result" · devices/device-export-import-dialog.html
- "Succeeded" · jobs/job-detail-fields.ts
- "Update device" · devices/device-detail.html
- "Update device annotations" · libs/application-contracts/src/lib/jobs.ts
- "View job" · devices/device-action-sheet.html
- "You can close this panel and follow progress in Jobs." · jobs/job-receipt-messages.ts
- "Your job is saved" · jobs/job-receipt-messages.ts
- "0 failed" · template, job-fields.ts
- "1 device" · template, job-fields.ts
- "1 failed" · template, job-fields.ts
- "1 succeeded" · template, job-fields.ts
- "19 succeeded" · template, job-fields.ts
- "2 succeeded" · template, job-fields.ts
- "20 devices" · template, job-fields.ts
- "20 succeeded" · template, job-fields.ts
- "3 devices" · template, job-fields.ts
- "3 succeeded" · template, job-fields.ts
- "5 devices" · template, job-fields.ts
- "5 jobs" · template, jobs.ts
- "5 succeeded" · template, job-fields.ts
- "Device details · /Chrome Devices/Keller High School/One to One" · template, device-detail.html
- "Entity type: Device" · template, job-fields.ts
- "HP Chromebook 11 G5 EE · CB616902" · template, device-detail.ts
- "HP Chromebook 11 G5 EE · CB725621" · template, device-detail.ts
- "Job RPT-001 · Accepted" · template, job-fields.ts, job-receipt-messages.ts
- "Last device contact: 2 h ago" · template, device-detail.html, device-fields.ts
- "Last device contact: 5 h ago" · template, device-detail.html, device-fields.ts
- "Open details for job CHG-001" · template, jobs.html
- "Open details for job CMD-001" · template, jobs.html
- "Open details for job CMD-002" · template, jobs.html
- "Open details for job REF-013" · template, jobs.html
- "Open details for job STS-001" · template, jobs.html
- "Open details for job STS-002" · template, jobs.html
- "Open details for job UPD-001" · template, jobs.html
- "Read from Google Dec 19, 3:10 AM" · template, device-detail.html
- "Remove filter Entity type: Device" · template, job-fields.ts, jobs.html
- "Rows 1–4 of 4" · template, jobs.ts
- "Rows 1–5 of 5" · template, jobs.ts
- "Rows 1–50 of 1,284" · template, jobs.ts
- "Rows 1–7 of 7" · template, jobs.ts
- "Schedule SCH-003" · template, jobs.html

## Mockup data

- "/Chrome Devices/Keller High School/One to One"
- "5CDHZNHYAH"
- "5CDTF8NTNS"
- "CHG-001"
- "CMD-001"
- "CMD-002"
- "Dec 18, 7:35 PM"
- "Dec 18, 7:37 PM"
- "Dec 18, 8:04 PM"
- "Dec 18, 8:10 PM"
- "Dec 19, 10:05 AM"
- "Dec 19, 10:31 AM"
- "Dec 19, 10:42 AM"
- "Dec 19, 3:20 AM"
- "Dec 19, 3:22 AM"
- "Dec 19, 9:40 AM"
- "Dec 19, 9:52 AM"
- "Dec 19, 9:58 AM"
- "Device operator"
- "Lee Tran"
- "REF-013"
- "Review administrator"
- "STS-001"
- "STS-002"
- "UPD-001"

## Drafted strings

"Audit records" is the owner label of UI-11. It is not in the app source, so it counts as drafted.

- "0 matching records · Updated Dec 19, 10:45 AM"
- "1,284 records · Updated Dec 19, 10:45 AM"
- "4 matching records · Updated Dec 19, 10:45 AM"
- "5 matching records · Updated Dec 19, 10:45 AM"
- "5CDHZNHYAH · 5 jobs. The report file is not ready yet."
- "7 matching records · Updated Dec 19, 10:45 AM"
- "Action type: Permissions changed, Role changed, Assignment changed"
- "Assignment changed"
- "Audit records"
- "Audit records, newest first"
- "Change or clear the filters to view records."
- "Date range: Dec 1, 12:00 AM – Dec 7, 11:59 PM"
- "Date range: Dec 15, 12:00 AM – Dec 19, 11:59 PM"
- "Entity ID: 5CDHZNHYAH"
- "Entity ID: 5CDTF8NTNS"
- "Entity or target"
- "Entity outcome"
- "Grant added: View job settings"
- "Grant removed: Manage schools"
- "Job history"
- "Job owner: Review administrator"
- "Jobs or actions: Jobs"
- "Jobs that targeted 5CDHZNHYAH, newest first"
- "Jobs that targeted 5CDTF8NTNS, newest first"
- "No records match these filters"
- "Permission removed: Device Wipe"
- "Permissions changed"
- "Platform action"
- "Platform-wide record · Jobs and platform actions"
- "Record"
- "Remove filter Action type: Permissions changed, Role changed, Assignment changed"
- "Remove filter Date range: Dec 1, 12:00 AM – Dec 7, 11:59 PM"
- "Remove filter Date range: Dec 15, 12:00 AM – Dec 19, 11:59 PM"
- "Remove filter Entity ID: 5CDHZNHYAH"
- "Remove filter Entity ID: 5CDTF8NTNS"
- "Remove filter Job owner: Review administrator"
- "Remove filter Jobs or actions: Jobs"
- "Report job created"
- "Role changed"
- "Role removed: Device operator"
- "Schedule deleted"
- "Sign-in"
- "This list shows Campus Commander jobs only. Other changes to this device are not listed."
- "What"
- "When"
- "Who"
