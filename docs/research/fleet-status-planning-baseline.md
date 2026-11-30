# Fleet Status: planning baseline

The eng-lead wrote this baseline on 2026-11-30 for workflow gap G22 and evaluation finding AR-17.
It fixes the scope, the vocabulary, the proposed defaults, and the open owner questions.
On 2026-11-30 the owner answered section 9 and approved the screens (Owner answers, below).
The [technical design](fleet-status-technical-design.md), the [workflow record](../workflows/fleet-status.md), and the [mockup notes](../ui/designs/2026-11-30-fleet-status-notes.md) follow from this file.
A record or a mockup that departs from this file names the departure as an open point.

Repository base: `origin/main` at `cabbfba698108c3de87372e34137f9b5443aaf27`.
Every `path:line` below cites that commit unless the line names another location.
The working copy cited `a3038d3`. The stored copy re-points each moved line to `cabbfba`.

## 1. Owner direction

### 1.1 Words (verbatim)

The planning brief asked: "Fleet Status (the main assess-status screen): start its record and mockup next? yes / no".
The owner answered:

> 4. yes

The owner states the product goal in the planning brief as follows:

> compared to the Google Admin Console, vastly increase the admin's ability to make quick spot and bulk actions on Google assets (ChromeOS devices, users, OUs, groups) and to quickly assess the status of those assets.

### 1.2 Reading (sent to the owner for correction)

- Fleet Status is the "quickly assess the status" half of the product goal.
- The owner authorizes the record and the mockup. He does not authorize a build.
- Fleet Status answers the four inventory report topics of the brief with counts, definitions, observation age, and missing data.
- Each count opens the matching devices or users in the existing grid, where the bulk actions already work.
- Fleet Status reads data that Campus Commander already holds. The scheduled sync keeps that data fresh.

## 2. Binding decisions already recorded

| #   | Decision or rule                                                                                                                         | Source (`path:line`)                                                  |
| --- | ---------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------- |
| B1  | Development order step 7: "Define Fleet Status and reports before implementing them."                                                    | `docs/current-work.md`, Development order after the reset, step 7     |
| B2  | G22 status "scope named, composition incomplete". Missing: calculations, filters, date ranges, coverage, drill-through, export, layouts. | `docs/workflow-gaps.md:80`                                            |
| B3  | "Phase 10 delivers Fleet Status and the Report Dashboard."                                                                               | `docs/portfolio/01-product-brief.md:73`                               |
| B4  | The four topics: "support dates, stale device contact, suspended-user memberships, and inventory by OU."                                 | `docs/portfolio/01-product-brief.md:84`                               |
| B5  | "Reports show definitions, filters, observation age, missing data, and authorized drill-through entities."                               | `docs/portfolio/01-product-brief.md:85`                               |
| B6  | Reports show "district thresholds" and "missing-data count". Missing battery samples never show as healthy.                              | `docs/portfolio/04-ux-ui-spec.md:328-329`                             |
| B7  | Battery history and summaries wait for telemetry licensing, coverage, and storage qualification.                                         | `docs/portfolio/01-product-brief.md:81`                               |
| B8  | Chrome fleet reports are a separate capability. Generated dashboards and the widget gallery are later specifications.                    | `docs/portfolio/01-product-brief.md:95-96`                            |
| B9  | The dashboard uses local inventory by default. New Google reporting sources need separate capability proof.                              | `docs/portfolio/06-work-breakdown.md:248`                             |
| B10 | Phase 10 acceptance: definitions, age, missing data, and matching entities.                                                              | `docs/portfolio/06-work-breakdown.md:474`                             |
| B11 | "The owner-defined entity order and Phase 10 dashboard placement remain binding."                                                        | `docs/portfolio/05-decisions-and-open-questions.md:77`                |
| B12 | G13: battery comes from the Chrome Management telemetry API. Google's classification applies. No district thresholds.                    | `docs/workflow-gaps.md:71`, `docs/workflows/device-browsing.md:75`    |
| B13 | Battery classes: Normal above 80%, Replace soon 75% to 80%, Replace now below 75% of design capacity.                                    | `docs/workflows/device-browsing.md:77-81`                             |
| B14 | The per-device battery coverage frame `105:146` is excluded from device browsing.                                                        | `docs/workflows/device-browsing.md:206`                               |
| B15 | A device is stale 24 hours after its last read. A query refreshes every stale device it matched.                                         | `docs/workflows/device-browsing.md:53`                                |
| B16 | Entity cache D4: a read dispatches every stale ID in the result set, not only the page.                                                  | `docs/superpowers/specs/2026-10-06-entity-cache-decisions.md:53-56`   |
| B17 | Entity cache D8: the threshold is a code constant evaluated at read time. No background sweeper.                                         | `docs/superpowers/specs/2026-10-06-entity-cache-decisions.md:86-89`   |
| B18 | Entity cache D15: a failed sync keeps every row. Nothing is hard-deleted. Freshness only advances.                                       | `docs/superpowers/specs/2026-10-06-entity-cache-decisions.md:142-144` |
| B19 | The owner named the device report export "Reports": "Call one export and the other reports."                                             | `docs/workflows/batch-update-export-import.md:264`                    |
| B20 | Navigation and the landing page are undecided (G05).                                                                                     | `docs/workflow-gaps.md:58`                                            |
| B21 | Agents never invent defaults for navigation destinations.                                                                                | `docs/README.md:103`                                                  |
| B22 | Prefer horizontal tabs. Minimize scrolling below the initial viewport.                                                                   | `docs/ui/rules.md:182`, `docs/ui/rules.md:186`                        |
| B23 | Distinguish cached observation time, device contact time, telemetry time, and confirmed write time.                                      | `docs/ui/rules.md:85`                                                 |
| B24 | G21 groups and memberships: partial specification. G25 asks to distinguish record contact time from sync time.                           | `docs/workflow-gaps.md:79`, `docs/workflow-gaps.md:83`                |

The archived original spec names an "NL-driven reporting/status dashboard" with custom widgets (`docs/archive/specs/2026-07-07-core-entity-management-design.md:11`).
B8 defers that idea. This baseline excludes it.

No recorded Figma frame shows Fleet Status or a report page.
The design map lists none (`docs/portfolio/prototype-map.md:12-24`).
The Figma page list on 2026-11-30 shows pages 00 to 07, 09, 10, 11, and 12. It contains no Fleet Status page.

The design map still lists page 08 (`57:2`). The current file does not contain it.
Frame `105:146` shows one device's battery sample coverage. It is not a fleet view.

## 3. Verified API facts

Sources: the Directory API discovery document, revision 20261117, and the Chrome Management API discovery document, revision 20261120.
The eng-lead fetched both public files on 2026-11-30.
All scopes use the `https://www.googleapis.com/auth/` prefix.

| Topic                   | Fact                                                                                                                               | Discovery name                                                   |
| ----------------------- | ---------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------- |
| Support date            | `autoUpdateThrough`: "The timestamp after which the device will stop receiving Chrome updates or support."                         | `ChromeOsDevice.autoUpdateThrough`                               |
| Support date            | `autoUpdateExpiration` (int64) says "Please use autoUpdateThrough instead."                                                        | `ChromeOsDevice.autoUpdateExpiration`                            |
| Support date            | `supportEndDate` and `willAutoRenew` exist. `extendedSupportEligible`, `extendedSupportStart`, and `extendedSupportEnabled` exist. | `ChromeOsDevice`                                                 |
| Contact                 | `lastSync`: last synchronization "with the policy settings". Campus Commander stores it as `last_contact`.                         | `ChromeOsDevice.lastSync`                                        |
| Compliance              | `osVersionCompliance`: `compliant`, `pending`, `notCompliant`, `complianceUnspecified`.                                            | `ChromeOsDevice.osVersionCompliance`                             |
| Device read             | `chromeosdevices.list` and `.get` accept `admin.directory.device.chromeos.readonly`. List `maxResults` is at most 300.             | `chromeosdevices.list`                                           |
| Device count            | `countChromeOsDevices` returns one `count` for an OU and a query filter.                                                           | `customer.devices.chromeos.countChromeOsDevices`                 |
| Users                   | `suspended`, `suspensionReason`, `archived`, `lastLoginTime`, `orgUnitPath`. Read scope `admin.directory.user.readonly`.           | `User`, `users.list`                                             |
| Memberships             | `groups.list` with `userKey` lists the groups of one user. Read scope `admin.directory.group.readonly`.                            | `groups.list`                                                    |
| Memberships             | `members.list` accepts `admin.directory.group.member.readonly` or `admin.directory.group.readonly`.                                | `members.list`                                                   |
| Battery                 | `customers.telemetry.devices.list`, `pageSize` at most 1000. Scope `chrome.management.telemetry.readonly`.                         | `customers.telemetry.devices.list`                               |
| Google AUE report       | Counts by model and month. Fields `aueYear`, `aueMonth`, `model`, `count`, `expired`. Scope `chrome.management.reports.readonly`.  | `customers.reports.countChromeDevicesReachingAutoExpirationDate` |
| Google attention report | `noRecentPolicySyncCount`: "have not synced policies in the past 28 days". Scope `chrome.management.reports.readonly`.             | `customers.reports.countChromeDevicesThatNeedAttention`          |

The two Google report methods return counts only. They name no device, so they give no drill-through.

## 4. Platform facts

### 4.1 Delegation scopes

The setup list `GOOGLE_SETUP_SCOPES` comes from eleven capability IDs (`libs/application-contracts/src/lib/google-capabilities.ts:160-172`).
They cover customer, domain, OrgUnit, ChromeOS device read and write, and telemetry.
They also cover `drive.file`, user read and write, and user schema read and write.
The credential record lists the read capabilities (`docs/portfolio/phase-3-google-credentials.md:63-67`).
The user record records the user scopes (`docs/workflows/user-management.md:136-137`).
No group scope, no `chrome.management.reports.readonly`, and no `admin.reports.audit.readonly` is configured.

### 4.2 Admin SDK mock

The facts below come from `@campuscommander/admin-sdk-mock` 0.3.0, read on 2026-11-30. `origin/main` pins 0.4.0 (`package.json:16`).
Each package file below is a path inside that package, not inside the repository.

| Surface          | Mock coverage                                                                                                                                                                                                          |
| ---------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Devices          | Returns `autoUpdateExpiration`, `autoUpdateThrough`, and `osVersionCompliance` (package file `dist/src/directory/devices.js`, lines 60 to 62). Seeds expired models (package file `dist/src/seed/models.js`, line 35). |
| `supportEndDate` | Listed as a schema name only. The device resource omits it.                                                                                                                                                            |
| Telemetry        | `telemetry.devices.list` and `.get` (package file `dist/src/routes.js`, lines 80 to 95).                                                                                                                               |
| Groups           | Groups, members, derived membership, and `hasMember` (the package README, line 140).                                                                                                                                   |
| Not covered      | `countChromeOsDevices` and every Chrome Management `reports` method.                                                                                                                                                   |

### 4.3 Code that exists

`git ls-tree -d origin/main api/src/app/` lists auth, cache, configuration, database, devices, diagnostics, drive, events, health, jobs, orchestration, storage, and users.
`git ls-tree -d origin/main frontend/src/app/` lists account, customer-settings, devices, diagnostics, google-connection, and invitations.
It also lists jobs, login, platform-access, schools, setup, shell, startup, and users.
No Fleet Status, report, or group code exists.

### 4.4 What the cache holds

| Table                  | Fields that Fleet Status reads                                                                                                                                              | Source                                                          |
| ---------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------- |
| `cc.devices`           | `org_unit_path`, `last_contact`, `status`, `model`, `battery_status`, `battery_health`, `battery_capacity_percent`, `battery_reported_at`, `last_entity_sync`, `removed_at` | `deployment/postgres/migrations/016-device-inventory.sql:34-65` |
| `cc.device_sync_state` | `observed_at` (last full enumeration), `failure`, `telemetry_failure`, `device_count`                                                                                       | `deployment/postgres/migrations/016-device-inventory.sql:6-32`  |
| `cc.users`             | `org_unit_path`, `suspended`, `suspension_reason`, `archived`, `last_login_time`, `last_entity_sync`, `removed_at`                                                          | `deployment/postgres/migrations/019-user-inventory.sql:29-55`   |
| `cc.user_sync_state`   | `observed_at`, `failure`, `user_count`                                                                                                                                      | `deployment/postgres/migrations/019-user-inventory.sql:8-27`    |

`cc.devices` holds no support date. The device field mask omits every support field (`libs/google-connection/src/lib/devices.ts:96`).
No table holds groups or memberships.
`battery_reports` keeps at most 30 Google reports per device (`016-device-inventory.sql:50-51`). It is not a history store.

### 4.5 Code paths and SQL that the workflow touches

| Path                                                                                       | What changes or gets reused                                                                              |
| ------------------------------------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------- |
| `frontend/src/app/app.routes.ts:64`                                                        | The empty path redirects to `account`. A landing change edits this line.                                 |
| `frontend/src/app/shell/shell.html:30-58`                                                  | Main navigation items. Fleet Status adds one item here.                                                  |
| `frontend/src/app/devices/devices.ts:465`                                                  | The page reads only `?job=` today. Drill-through needs a filter handoff.                                 |
| `libs/application-contracts/src/lib/devices.ts:165-196`                                    | Device filter predicates. Battery, status, OU, and `lastContact` exist. A support date predicate is new. |
| `libs/application-contracts/src/lib/devices.ts:198-202`                                    | Group fields: OU, model, battery.                                                                        |
| `libs/application-contracts/src/lib/users.ts:231-238`                                      | User OU and status predicates exist.                                                                     |
| `libs/application-contracts/src/lib/device-export.ts:49-73`                                | Shared grid and report labels, including the battery class labels.                                       |
| `libs/application-contracts/src/lib/entity-cache.ts:19-22`                                 | Freshness thresholds: device 24 hours, user 24 hours.                                                    |
| `api/src/app/devices/device-query.ts:350-352`                                              | `deviceOrgUnitsSql` already counts devices per OU.                                                       |
| `api/src/app/devices/device-query.ts:457-472`                                              | `deviceGroupsSql` counts by OU, model, or battery.                                                       |
| `api/src/app/devices/device-query.ts:270-280`                                              | `staleCountSql` counts stale rows for a filter.                                                          |
| `api/src/app/devices/device-query.ts:190-200`                                              | `staleIdsSql` collects up to 100,000 stale IDs. Fleet Status does not call it.                           |
| `api/src/app/devices/devices.service.ts:276`                                               | A page read dispatches the refresh. Fleet Status does not reuse this path.                               |
| `api/src/app/devices/devices.controller.ts:155`                                            | `POST /api/devices/freshness` returns the stale count and the running state.                             |
| `libs/google-connection/src/lib/devices.ts:96` and `:601`                                  | Device field masks. Slice 2 adds `autoUpdateThrough`.                                                    |
| `deployment/postgres/migrations/016-device-inventory.sql:34-71`                            | `cc.devices` and its indexes. Slice 2 adds a column and an index. Development data is disposable.        |
| `deployment/postgres/migrations/023-device-removal-fence.sql:6`                            | The current `cc.upsert_devices`. Slice 2 writes the new column here.                                     |
| `deployment/postgres/migrations/016-device-inventory.sql:4` and `019-user-inventory.sql:5` | `devices:read` and `users:read` actions. Fleet Status reuses them.                                       |

## 5. Vocabulary

One name for one thing. "Stale" keeps its cache meaning. "Reports" keeps its bulk action meaning.

| UI label                                                          | Design term                                                                     | API or storage name                                                    |
| ----------------------------------------------------------------- | ------------------------------------------------------------------------------- | ---------------------------------------------------------------------- |
| Fleet Status                                                      | the status page of this workflow                                                | none                                                                   |
| Reports                                                           | the device report export bulk action (B19). Fleet Status never uses this label. | `device-export` report purpose                                         |
| Devices by organization unit                                      | topic "inventory by OU"                                                         | `orgUnitPath`, `cc.devices.org_unit_path`                              |
| Device contact                                                    | the device's last policy sync                                                   | `lastSync`, `cc.devices.last_contact`                                  |
| No recent contact                                                 | topic "stale device contact"                                                    | `lastSync` older than the contact threshold                            |
| Auto-update expiration                                            | topic "support dates"                                                           | `autoUpdateThrough` (proposed column `cc.devices.auto_update_through`) |
| Normal, Replace soon, Replace now, No battery report, Unavailable | battery class                                                                   | `batteryHealth`, `cc.devices.battery_health`, `battery_status`         |
| Suspended                                                         | suspended Google user                                                           | `User.suspended`, `cc.users.suspended`                                 |
| Group memberships                                                 | topic "suspended-user memberships"                                              | `groups.list?userKey`, `members.list`                                  |
| Last full sync                                                    | collection observation time                                                     | `cc.device_sync_state.observed_at`, `cc.user_sync_state.observed_at`   |
| Stale                                                             | read from Google more than 24 hours ago                                         | `last_entity_sync`, `ENTITY_FRESHNESS_HOURS`                           |
| No data                                                           | missing-data count of one section                                               | null source field                                                      |
| Organization unit                                                 | OU, OrgUnit                                                                     | `orgUnitPath`                                                          |

## 6. Proposed slices

Each slice ends in a demonstration. Each slice needs its own owner sign-off.

| Slice             | Content                                                                                                             | New data                                                   | Mockup must show                                                                                                                                                                                                                                                                                                       |
| ----------------- | ------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| FS1 Devices now   | The page, the freshness header, Devices by organization unit, No recent contact, Battery. Drill-through to Devices. | None. The cache holds every field.                         | Page with the header and three sections. OU tree with counts. Contact bands. Battery classes with No battery report and Unavailable. One drill-through landing in Devices with chips. Stale state. Failed full sync state. Empty state before the first sync. Telemetry failure state. Section without `devices:read`. |
| FS2 Support dates | Auto-update expiration section. Grid column and filter for the date.                                                | One column, one index, one field mask entry. No new scope. | Expiration bands with the No data count. Drill-through to Devices with the date chip. The new optional grid column. The date filter editor.                                                                                                                                                                            |
| FS3 Users         | Users by organization unit and Suspended users. Drill-through to Users.                                             | None.                                                      | User sections beside the device sections. Suspended count per OU. Drill-through landing in Users with the Status chip. Section without `users:read`.                                                                                                                                                                   |
| FS4 Memberships   | Suspended users that keep group memberships.                                                                        | Group and membership cache from the Groups workflow (G21). | Waits for the Groups workflow. No mockup in this round.                                                                                                                                                                                                                                                                |

### 6.1 Freshness interface for the scheduled sync

The scheduled-sync baseline designs the sync. Fleet Status needs these properties from it:

1. A full device enumeration and a full user enumeration complete at least once every 24 hours. This matches `ENTITY_FRESHNESS_HOURS`.
2. Each sync state row keeps the last successful full enumeration time, the last failure, and the running state.
3. A failed or partial enumeration keeps every row and every count (B18). Fleet Status then shows the previous counts as stale.
4. The full device enumeration carries the battery read and the `telemetry_failure` value, as Refresh Devices does today.
5. The full device enumeration uses the same field mask as the grid. Slice FS2 adds `autoUpdateThrough` to that one mask.
6. A completed full enumeration emits the existing `full-sync` event. Fleet Status reloads its counts on that event.
7. Fleet Status reads Postgres only. It never dispatches a per-row refresh. Question 3 asks the owner to confirm this.

## 7. Proposed defaults

These are engineering defaults, not owner decisions. Change any of them when the owner asks.

1. Fleet Status reads the Postgres cache only. Opening the page sends no Google request.
2. Counts exclude rows with `removed_at`, as the grids do.
3. Device sections exclude Deprovisioned devices. The inventory section shows the Deprovisioned count as its own line.
4. Each section shows its definition in one line. A help icon opens the full definition.
   The owner's rule puts instructions behind a help icon (`docs/research/user-management-planning-baseline.md:31`).
5. Each section shows its count, its No data count, and its observation age.
6. Each count is a link. It opens Devices or Users with the matching filter chips. The grid count then equals the section count.
7. The drill-through carries the filter in the page URL. The grid shows the chips and keeps them editable.
8. The OU section shows a tree. Each OU row counts the devices in that OU and in its descendants.
9. Fleet Status shows a section only to a person who holds that entity's Read permission. Access assignments later scope the counts as they scope the grid.
10. Thresholds are code constants. No settings page exists for them.
11. Times show relative age with the exact timestamp on hover (UI-06).
12. Fleet Status has no export. The admin drills through, then uses the existing Export or Reports bulk action.
13. The header shows Last full sync for devices and users. It offers Refresh Devices and Refresh Users, which start the existing full syncs.
14. FS1 uses Material tables and counts only. A chart library needs an owner pick.
15. Dates show in the browser time zone. Auto-update expiration shows as a date without a time.

## 8. Scenario data

Example values only. Shell identity: `example.org`, customer `C0123456`.

| Item                   | Example                                                                                                     |
| ---------------------- | ----------------------------------------------------------------------------------------------------------- |
| Devices                | 4,812 active or disabled, 37 deprovisioned. Last full sync 2 hours ago. Stale 0.                            |
| OU tree                | `/Students/High School` 1,904, `/Students/Middle School` 1,511, `/Staff` 622, `/Carts/Library` 775.         |
| No recent contact      | 0 to 7 days 3,960. 8 to 28 days 488. 29 to 90 days 241. Over 90 days 96. Never 27.                          |
| Battery                | Normal 3,702. Replace soon 418. Replace now 205. No battery report 451. Unavailable 36.                     |
| Auto-update expiration | Expired 312. Within 12 months 640. Later 3,801. No data 59.                                                 |
| Users                  | 6,240 users. Suspended 112. Last full sync 3 hours ago.                                                     |
| Failed state           | Device full sync failed 26 hours ago with "quota". Header reads "Last full sync 26 hours ago". Counts stay. |
| Drill-through          | "Replace now 205" opens Devices with the chip "Battery is Replace now" and 205 matching.                    |

## 9. Owner questions

Answer with the question number and the option letter. Option A is the recommendation.

1. Where does Fleet Status sit?
   - A. First main navigation item and the landing page after sign-in. Cost: edit `app.routes.ts:64` and the navigation. This closes the G05 landing question. (Recommended)
   - B. Main navigation item. Sign-in still lands on Account. Cost: the same navigation work. G05 landing stays open. (chosen)
   - C. A tab inside Devices. Cost: user sections do not belong in Devices. A later move changes routes and the mockup.
2. How many pages, and what name?
   - A. One Fleet Status page with one section per topic. No section uses the word "Reports". Cost: none beyond the page. (Recommended, chosen)
   - B. Fleet Status for counts plus a separate Report Dashboard page for topic tables. Cost: a second navigation item, a second mockup, a second freshness header.
   - C. One page named "Reports". Cost: two meanings for "Reports". One of them gets renamed later.
3. What happens to data freshness when the admin opens Fleet Status?
   - A. Show cached counts with their age. Start no Google reads. The scheduled sync keeps data within 24 hours. Cost: until the scheduled sync ships, data ages unless someone refreshes. (Recommended, chosen)
   - B. Refresh every stale device and user, as grid reads do (D4). Cost: one visit dispatches up to the whole inventory, and counts move while the admin reads.
   - C. Block the page until a full sync newer than a set age exists. Cost: a failed sync blanks the page. UI-06 asks to keep useful cached data.
4. What counts as No recent contact?
   - A. Google's rule: no policy sync for 28 days. Bands 0 to 7, 8 to 28, 29 to 90, over 90 days, and never. Cost: one code constant. (Recommended, chosen)
   - B. A district threshold on Platform Settings. Cost: a settings field, its permission, its audit record, and a G07 decision.
   - C. Bands only, no threshold. Cost: no single needs-attention count to drill through.
5. Which support date, and which bands?
   - A. Cache `autoUpdateThrough`. Bands Expired, Within 12 months, Later, No data. Cost: one column and one filter. No new scope. The mock returns the field. (Recommended, chosen)
   - B. The same field with school-year bands from July 1. Cost: a fixed year start that some districts do not use, or a new setting.
   - C. Google's AUE report method. Cost: new scope `chrome.management.reports.readonly`, counts by model and month only, no device drill-through, no mock support.
6. When does the suspended-user membership topic arrive?
   - A. FS3 shows suspended users by OU now. Memberships wait for the Groups workflow (G21). Cost: the membership part arrives later. (Recommended, chosen)
   - B. Read memberships of suspended users now. Cost: a group scope, a membership cache, and a sync. Groups work starts before OUs, against the development order.
   - C. Drop the topic. Cost: departs from the brief (B4).
7. Does FS1 include a battery section?
   - A. Yes. Current Google class counts, no history. Cost: none. The cache holds the data. (Recommended, chosen)
   - B. No. Wait for battery history (G13, P10.2). Cost: Fleet Status omits the one health signal already cached.
8. Do these slices record history for trends and date ranges?
   - A. No. Point-in-time counts only. Cost: no trend exists for days before recording starts. (Recommended, chosen)
   - B. Store one daily count per section and OU from FS1. Show no trend yet. Cost: one table, one daily job after each scheduled sync, and a retention rule for you to pick.
   - C. Store full daily history per device and user. Cost: storage grows with fleet size times days. Capacity proof comes first (P10.2).

## Owner answers — 2026-11-30

Owner reply, verbatim: "OU all A, FS 1B 4A, SS all A".

Reading: FS1 takes B (a main navigation item, sign-in still lands on Account). FS4 takes A (Google 28-day rule with bands).
FS2, FS3, FS5, FS6, FS7, and FS8 stay open. The reply matches the example reply shape of the question message. The main chat therefore asked the owner to confirm them.

Owner reply, verbatim (2026-11-30, after the re-ask): "approve, all A for everything".

Reading: FS2, FS3, FS5, FS6, FS7, and FS8 take A. Every section 9 question is now answered:
FS1 B, FS2 A, FS3 A, FS4 A, FS5 A, FS6 A, FS7 A, FS8 A.

Each answer is marked in section 9.

## Approval and answers to the hand-off — 2026-11-30

The eng-lead handed off the technical design, the 9 screens of the mockup, and questions FS9 to FS11. The owner answered in the main chat:

<!-- prettier-ignore -->
> I like the fleet status screens. I do not like the instructions added above the grids on the device and users pages. That is unnessicary.

Reading: the reply approves the 9 screens. The instructions that he names are the selection notes above the grids of Devices and Users.
That grey note box is built app behavior today. The main chat explained this and asked N1, N2, and FS9 to FS11. The owner answered:

<!-- prettier-ignore -->
> N1) A
> N2) A
> FS9) A
> fs10) B
> fs11) A

Reading:

- N1 A: the app drops the selection notes on Devices and Users. The note box stays for errors and the import status. It is absent when no such line exists. The notes are:
  - `Select one or more devices to update.`
  - `Select one or more devices to export.`
  - `Select one or more devices to create a report.`
  - `Select one or more users to set attributes.`
- N2 A: with nothing selected, the Bulk Actions items stay disabled, with no extra text and no tooltip.
- FS9 A: Fleet Status sits after Users and before Jobs in the main navigation, as drawn.
- FS10 B: devices that never synced count inside No recent contact. The headline stays 364, as drawn. Its drill-through needs a new date operator, "before or empty".
- FS11 A: after a failed telemetry read, every device shows Unavailable (frame 08), as the app does today.

N1 and N2 change the built Devices and Users pages. A separate frontend card carries them, outside the Fleet Status slices.

The hand-off stated six defaults. The owner accepted them without objection:

1. A device drill-through adds the chip "Status · Active, Disabled".
2. Device counts cover Active and Disabled devices. Deprovisioned and other statuses show on their own lines.
3. The contact bands count whole local days.
4. After a failed sync, the header shows the time of the last successful sync and "Failed". Frame 06 draws the time of the failed run, so this is a named build deviation from frame 06.
5. An age under two days reads in hours, for example "26 hours ago".
6. A device without an expiration date shows an empty cell.
