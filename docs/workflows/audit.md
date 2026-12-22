# Audit records and entity history

Status: owner-confirmed on 2026-12-19. The owner chose the answer "Confirm the record as written (defaults included)". Built and signed off on 2026-12-21 ([sign-off](#owner-sign-off--2026-12-21)).
Source: owner direction of 2026-12-10, 2026-12-11, and 2026-12-19, quoted below.
Design: [Audit mockup and notes](../ui/designs/2026-12-19-audit-notes.md), approved by the owner on 2026-12-19.
Replaces: none.

## User and outcome

A person with the Audit permission reads the record of entity changes and platform actions.
The record shows what changed, who changed it, and when.
The Audit list shows jobs and platform actions.
The history section of each single entity view shows the jobs that changed that entity.

## Interaction

The Audit list sits under Settings, as UI-11 states.
It shows a list of jobs and platform actions together.
The filters are jobs or actions, entity type, entity ID, date range, job owner, and action type.

The record draws on three sources.
The job table holds each job, its type, its requester, its time, and its results.
The entity-to-job index holds one row for each entity that a job targeted, with the job and the outcome.
The platform actions table exists as `cc.security_events` (`deployment/postgres/migrations/002-application-auth.sql:15-28`).
The event names live in that table (`deployment/postgres/migrations/046-job-schedules.sql:28-41`).

The single entity view holds a history section.
The history section lists the jobs that changed the entity.
Each job links to the job page.
A report button starts a report job that shows the change details for that entity.

Change details come from the job files on disk.
The job file store writes each file once and holds no delete call (`libs/job-files/README.md:27-40`).
Job files do not expire (`deployment/storage/README.md:31`).
Postgres keeps the job metadata and the index (`deployment/postgres/migrations/040-job-executions.sql:47-77`).

## Permissions and failures

Every Audit read needs the Audit permission.
The Audit permission is a new platform-wide read action (default).
Only the all-actions role holds it by default, so nobody gains new authority.
The action list holds no Audit action today (`libs/application-contracts/src/lib/authorization.ts:3-30`).
Audit reads ignore OrgUnit coverage, because the owner called it a platform-wide read.
A person without the Audit permission gets no Audit entry and a refusal from the Audit read routes.

Platform actions record who did what and when.
The platform actions table holds sign-in and sign-out events today (`api/src/app/auth/auth.service.ts:249`, `api/src/app/auth/auth.service.ts:496`, `api/src/app/database/database.service.ts:127`).

A failed job item sits in the index and in the entity history with its outcome.
A schedule delete keeps the run subject on the run.

## Owner direction

His Audit statement of 2026-12-10:

<!-- prettier-ignore -->
> The audit is a record of any changes made to an entity. What changed, who changed it, when it was changed. This will also record platform changes. Who logged in/out. Who gave permissions to whom. Who made any platform changes.  As you can see without a strong system archetecture this data can absolutly blow up. We will need to make a robust design and avoid fast naive implementations.  Most likle for entity changes. We will need an index of entities to jobs.  Since we never delete the results of the jobs(they are stored as flat files) if we need to recover the history of a device we can rebuild it from the job files.  No need to duplicate data.  The index stays in postgress so we can present a list of jobs that changes the device along with any data we keep on the job in postgress. Then for details we get that from the job file.  This is just off the cuff thinking. When it is time to do this work we can have a planning session to assess our options. That time isnt untill the current inflight work is done.

His Audit permission of 2026-12-10:

<!-- prettier-ignore -->
> we explained what audit means. Someone with audit access can see job results and security events. think of it as a platform wide read-access

His job rule of 2026-12-11 (binding):

<!-- prettier-ignore -->
> All jobs not matter the type HAS to follow the same job execution pattern.  All data is passed via files. All files are kept. Only job metadata and their execution state/status is kept in prostgress.

His design proposal of 2026-12-19, in the planning session:

<!-- prettier-ignore -->
> Check my idea.  In reality when it comes to entity changes the job table is the durable record.  We need to have a quick lookup to know what device was changed by what job. That index is just a DeviceId to JobId lookup table.  Plus we need to record platform actions.
> So three tables: The Job Table, The DeviceToJob Index, and platform actions table.  We use these three to build the audit table.
> The jobs table should have a record of who, job type, when, and results(x success, x failure, etc) The index gives us a way to show on the single entity view what jobs changed it. Those link to the single job view.  We also have a button to create a report show the change details for that entity.  If we ever need to see specifics like what values were changed those come from the files from the job saved to disk.
>
> So on the audit list we show a list of Jobs and platform actions. Filters allow for ( jobs or actions), jobs by entity type, jobs by entity ID, by date range,  by job owner, by action type.

His answer to the eng-lead check of 2026-12-19:

<!-- prettier-ignore -->
> Go, and the suggestions are correct.  plus adding the entity type to the lookup is ok.  On the note of the disapearing "WHO" I initially spected out that all delete need to be a soft delete. No hard deletes from the tables. This allows us to always have the data of what action happened and when.
>
> We will add an archive action for jobs(their files) and entity index to do in the future. So we retain the last 2 years of data hot then if they go past that we lets them know they will have to wait while an async process rebulld the audit history form the archive. Possibly even soft deletes are removed from the main table and moved to an archive table.

The owner answered "the suggestions are correct" to these three suggestions:

1. The index keys on entity type plus entity ID, so users fit now and other entity types fit later.
2. The index holds every entity that a job targeted, with its outcome. Failed items are included.
3. Each scheduled run records who started it, so a schedule delete keeps the "who".

No hard delete removes a record row.
Source: the owner answer of 2026-12-19.

## Implementation defaults

These are engineering choices for owner review.
The owner can change each default.

Rulings from the research of 2026-12-19:

1. Index content — default: every entity that a Campus Commander job targeted, with its outcome.
   The brief records this ruling as settled by the owner.
2. Sync-observed outside changes — default: deferred.
   Syncs read Google and change nothing, so they write no index rows in v0.
   A change made in the Google Admin console does not show in v0 history.
3. Audit permission — default: a new platform-wide read action.
   Only the all-actions role holds it by default, so nobody gains new authority.
4. Outside change actor (Google admin audit logs) — default: deferred.
   It needs a new Google scope.
5. Where Audit lives — default: the Audit list under Settings (UI-11).
   The history section sits on each single entity view.
   The brief records this ruling as settled by the owner.

Additional defaults:

1. Default: index rows come from write jobs.
   Write jobs: device update, status, command, wipe, powerwash, deprovision, import apply, user writes, user attribute, and user category jobs.
   Export, refresh, and sync jobs read only and write no index rows.
2. Default: soft delete covers record rows.
   Those rows are people, grants, roles, assignments, collections, jobs, executions, schedules, settings, entities, and credential records.
   A soft delete stamps who and when.
   Short-lived operational rows are exempt: leases, claims, locks, caches, detail loads, access tokens, and health check results.
3. Default: a soft-deleted credential record keeps who and when.
   It destroys its secret material.
   Credential protection stays in place.
4. Default: index rows and platform action rows are append-only.
   Writes go through definer functions only.
5. Default: the change-details report is a job.
   It writes its report to a file and shows on the Jobs page, like every other job (job rule).
6. Default: the action type filter uses the platform action event types.
   Job owner is the person who requested the job, or the run subject of a scheduled run.
7. Default: schedule changes, the job settings save, and job cancel get an event.
   The job settings save writes no event today (`deployment/postgres/migrations/035-job-settings.sql:72-101`).
   Job cancel writes no event today (`deployment/postgres/migrations/046-export-jobs.sql:234-280`).
   A schedule delete removes its row (`deployment/postgres/migrations/050-job-schedule-runs.sql:367`).
8. Default: every row and file stays.
   The two-year hot window and the archive are future work.

## Design

The owner approved the Audit mockup on 2026-12-19 (`docs/ui/designs/2026-12-19-audit-notes.md`).
The approved PNGs are stored beside the notes as `docs/ui/designs/2026-12-19-audit-01-audit-list.png` to `docs/ui/designs/2026-12-19-audit-08-report-job-started.png`.
The Audit records screen is a flat navigation item named "Audit records", last in the navigation list.
The app has no Settings group, so UI-11 places the item flat.

UI-11 places the Audit list under Settings (`docs/ui/rules.md:154-168`).
Gap G23 holds the open questions (`docs/workflow-gaps.md:81`).
No Figma frame exists for Audit.

The job page exists as the link target.
The owner sign-off of 2026-12-19 covers it ([sign-off entry](../current-work.md#jobs-drive-slice-and-entity-kit-sign-off--2026-12-19)).

## Exclusions and open decisions

- The archive of job files and index rows, the two-year hot window, and the async rebuild from the archive.
  Archive tables for soft-deleted rows stay out too.
  The owner named them as future work.
- Changes made outside Campus Commander, and the import of Google admin audit logs.
- Restore (undelete) of soft-deleted rows. Nobody asked for it.
- Tamper evidence (hash chain, external checkpoints).
- Any screen before its mockup approval.

Open decisions:

- Each missing composition needs an approved mockup.
- The owner can change each default in this record.

## Risks

1. Index growth. Index rows come from write jobs only, so the volume stays bounded (default).
2. Soft delete conversion of existing hard deletes. Unique keys need a new form. Each read that must skip deleted rows needs its filter.
3. Volume of platform actions from sign-ins. Each sign-in and sign-out adds a platform action row.

## Completion

Demonstration on the mock:

1. A person without the Audit permission gets no Audit entry and a refusal from the Audit read routes.
2. The administrator runs Update devices on 3 devices, with 1 failure. The Audit list shows the job with 2 succeeded and 1 failed. The entity ID filter finds it for each of the 3 devices.
3. The device page history section lists that job, and its link opens the job page.
4. The report button starts a report job. Its file shows the changed values for that device.
5. A scheduled run shows its run subject as job owner. The schedule is deleted, and the run still shows that person.
6. A role removal appears as a platform action with who and when. The role row stays, soft deleted.
7. The filters jobs or actions, entity type, date range, job owner, and action type each narrow the list.

## Owner sign-off — 2026-12-21

The eng-lead asked three sign-off questions on 2026-12-21. The question and option text is eng-lead wording.

- "Sign off Audit?" The owner chose answer "B: hold sign-off until the cancel fix merges and the speed check passes."
- "Accept three gaps for v0: no serial number lookup in Audit, a scheduled run keeps its link to a deleted schedule, and the 41 drafted event labels." The owner chose answer "A: accept them as they are."
- "Keep the plain Audit table or convert it to the AG Grid server-side row model?" The owner chose answer "A: keep the plain table."

The owner's replies, verbatim:

<!-- prettier-ignore -->
> 1)B Lets make sure the paging while data is filtered is performant. If we are having issues we will need to swap to AG-Grid SSRM.
> 2)A This is OK. To find the history of a specific entity you look at that entity yourself. You woould use the proper device/user/orgunit/group etc to find the specific device you want to look at. The Audit table answers questions like "What devices where changed last friday", or "Who updated the users last July"
> As long and it handles paging while there are  filter applied  quickly than this is ok.
> Make a card to swap jobs to ag-grid.

Both hold conditions are met. PR #506 merged the cancel fix. PR #507 merged the speed check scripts under `deployment/postgres/perf/audit/`.
At two years of high volume, about 158,000 Audit records over about 1,040,000 index rows, every filtered page read had p95 under 300 ms in the database, and every API page read was under 500 ms.

The Audit build is PRs #484 to #505, the Audit edge routes (#503), and the built UI/UX review fixes (#505).
The qa rehearsal passed steps Q1 to Q12.

These known items stay recorded:

- The screen reader item is NOT VERIFIED. The accessibility tree is attached.
- The soft-delete class of a job without an execution was proved in SQL only. Its client path is NOT VERIFIED.

These follow-ups stay open:

- Card `t_3b55b5b4` is parked. It moves the Jobs list to the AG Grid server-side row model. The owner: "Make a card to swap jobs to ag-grid."
- The Audit page has no browser page cache.
