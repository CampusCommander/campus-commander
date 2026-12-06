# Fleet Status

Technical design · Campus Commander · 2026-11-30

Status: on 2026-11-30 the owner approved the 9 screens of the mockup. Owner, in the main chat: "I like the fleet status screens. I do not like the instructions added above the grids on the device and users pages. That is unnessicary."
He then answered N1, N2, and FS9 to FS11 ([section 14.2](#142-new-questions-answered-2026-11-30)). On 2026-11-30 he started the build ("A", FB1), and on 2026-12-01 he signed off slice FS1.

On 2026-11-30 the owner also answered the eight baseline questions: FS1 B, and FS2 to FS8 A ([section 14.1](#141-baseline-questions-answered-2026-11-30)). On 2026-12-04 he deferred live checks L1 to L3 (section 12.3).

Scope: the Fleet Status page, its counts, its freshness header, and the drill-through to Devices and Users.
Workflow gap: G22 in `docs/workflow-gaps.md`, with the evaluation finding AR-17.

Source: the planning baseline of 2026-11-30, the owner's words, and the repository records that each section cites.
The [planning baseline](fleet-status-planning-baseline.md) sits beside this document. This document cites it as "baseline section N".
Repository base: `origin/main` at `cabbfba`. Every `path:line` cites that commit.

Mockup: the approved [Fleet Status mockup](../ui/designs/2026-11-30-fleet-status.html), states 01 to 09, and its [notes](../ui/designs/2026-11-30-fleet-status-notes.md). The screens own the composition of the page. This document owns the data and the contracts.

Reading guide:

- [Purpose and authority](#1-purpose-and-authority), [scope](#2-outcome-and-scope), [vocabulary](#3-vocabulary), and [user workflows](#4-user-workflows)
- [Architecture](#5-architecture-and-reuse), [external API usage](#6-external-api-usage), [data model](#7-data-model), and [API contracts](#8-api-contracts)
- [UI integration](#9-ui-integration), [authorization](#10-authorization), [states and failures](#11-states-and-failures), and [testing](#12-testing-and-live-checks)
- [Risks](#13-risks), [owner questions and defaults](#14-owner-questions-and-engineering-defaults), [delivery plan](#15-delivery-plan), and the [Figma summary](#16-summary-for-the-figma-start-frame)

## 1. Purpose and authority

This document states the data, the contracts, the permission rules, and the tests that slices FS1 to FS3 need.
It leaves the layout to the mockup and the small choices to the engineering defaults (section 14.3).

### Conventions

- `ec` is `docs/superpowers/specs/2026-10-06-entity-cache-decisions.md`. `fo` is `docs/superpowers/specs/2026-11-29-job-fan-out-fan-in-design.md`.
- `016`, `019`, `021`, and `023` name files in `deployment/postgres/migrations/`, for example `016-device-inventory.sql`.
- B1 to B24 name the baseline binding decisions ([baseline section 2](fleet-status-planning-baseline.md#2-binding-decisions-already-recorded)). "Default N" names a baseline default ([baseline section 7](fleet-status-planning-baseline.md#7-proposed-defaults)).
- E1 to E15 name the defaults of this document. P1 to P7 name its departures from the baseline (section 14.4).
- FS1 to FS8 are the baseline questions. FS9 to FS11, N1, and N2 are the questions of the hand-off (section 14.2).

### Owner direction

| Date           | Direction, verbatim                                                                                                                                                                                                       | Source                                                                      |
| -------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------- |
| Planning brief | "compared to the Google Admin Console, vastly increase the admin's ability to make quick spot and bulk actions on Google assets (ChromeOS devices, users, OUs, groups) and to quickly assess the status of those assets." | [baseline section 1.1](fleet-status-planning-baseline.md#11-words-verbatim) |
| 2026-11-30     | Question: "Fleet Status (the main assess-status screen): start its record and mockup next? yes / no". Answer: "4. yes"                                                                                                    | [baseline section 1.1](fleet-status-planning-baseline.md#11-words-verbatim) |
| 2026-11-30     | "OU all A, FS 1B 4A, SS all A"                                                                                                                                                                                            | Main chat                                                                   |
| 2026-11-30     | "approve, all A for everything"                                                                                                                                                                                           | Main chat                                                                   |
| 2026-11-30     | "I like the fleet status screens. I do not like the instructions added above the grids on the device and users pages. That is unnessicary."                                                                               | Main chat                                                                   |
| 2026-11-30     | The answers to N1, N2, and FS9 to FS11, quoted in section 14.2                                                                                                                                                            | Main chat                                                                   |

Reading: Fleet Status is the "quickly assess the status" half of the product goal.
The answers fix the slices of section 15. The approval covers the 9 screens. Neither authorizes a build card.

### Binding decisions

| No.      | Decision                                                                                                        | Source                                                            |
| -------- | --------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------- |
| B1       | Development order step 7: "Define Fleet Status and reports before implementing them."                           | `docs/current-work.md`, Development order after the reset, step 7 |
| B2       | G22: calculations, filters, date ranges, coverage, drill-through, export, and layouts are open.                 | `docs/workflow-gaps.md:80`                                        |
| B4, B5   | Four topics. Reports show definitions, filters, observation age, missing data, and authorized drill-through.    | `docs/portfolio/01-product-brief.md:84-85`                        |
| B6       | Missing battery samples never show as healthy readings.                                                         | `docs/portfolio/04-ux-ui-spec.md:329`                             |
| B7, B8   | Battery history waits. Chrome fleet reports are a separate capability.                                          | `docs/portfolio/01-product-brief.md:81`, `:95`                    |
| B9, B10  | Local inventory by default. Phase 10 acceptance: definitions, age, missing data, matching entities.             | `docs/portfolio/06-work-breakdown.md:248`, `:474`                 |
| B12, B13 | Google classifies battery health: Normal above 80%, Replace soon 75% to 80%, Replace now below 75%.             | `docs/workflows/device-browsing.md:75-81`                         |
| B15, B17 | A row is stale 24 hours after its last read. The threshold is a code constant.                                  | `libs/application-contracts/src/lib/entity-cache.ts:18-22`        |
| B16      | Entity cache D4: a read dispatches every stale ID in the result set.                                            | `ec:53-57`                                                        |
| B18      | Entity cache D15: a failed sync keeps every row. Freshness only advances.                                       | `ec:142-144`                                                      |
| B19      | "Reports" names the device report export.                                                                       | `docs/workflows/batch-update-export-import.md:264`                |
| B20, B21 | G05 leaves the landing page and the navigation order open. Agents never invent navigation defaults.             | `docs/workflow-gaps.md:58`, `docs/README.md:103`, `AGENTS.md:10`  |
| B22      | Prefer horizontal tabs. Minimize scrolling below the initial viewport.                                          | `docs/ui/rules.md:182`, `:186`                                    |
| B23      | Distinguish observation, contact, telemetry, and write times. Show relative time with the exact time on demand. | `docs/ui/rules.md:85-87`                                          |

## 2. Outcome and scope

> **Superseded by version 3.** The [counts addendum](fleet-status-counts-addendum.md) replaces the per-unit Suspended users row of this section with the status counts.

An admin opens Fleet Status and reads the state of the fleet in counts, with each count's definition and age.
Each count opens Devices or Users with editable chips. The grid then shows the same number of rows.
The bulk actions of the grid act on those rows. Fleet Status itself writes nothing to Google.

| Capability                                                                          | Slice                                | Source               |
| ----------------------------------------------------------------------------------- | ------------------------------------ | -------------------- |
| Navigation item, page, and freshness header for devices                             | FS1                                  | FS1 B, FS3 A         |
| Devices by organization unit, with the OU tree                                      | FS1                                  | B4, default 8        |
| No recent contact, in bands                                                         | FS1                                  | FS4 A                |
| Battery, in Google classes                                                          | FS1                                  | FS7 A, B12           |
| Drill-through to Devices, with new date chip operators                              | FS1                                  | defaults 6, 7        |
| Auto-update expiration: column, field mask entry, grid column, date filter, section | FS2                                  | FS5 A                |
| Users by organization unit and Suspended users, with drill-through to Users         | FS3                                  | FS6 A                |
| Suspended users that keep group memberships                                         | FS4                                  | FS6 A, waits for G21 |
| No selection notes on Devices and Users, disabled Bulk Actions items without text   | Separate frontend card (section 9.1) | N1 A, N2 A           |

Excluded: history, trends, and date ranges (FS8 A). Charts (default 14). An export from Fleet Status (default 12).
Also excluded: district thresholds (B12) and Google's count-only report methods (FS5 A).
The design adds no second page (FS2 A) and no landing change (FS1 B).

## 3. Vocabulary

The vocabulary of [baseline section 5](fleet-status-planning-baseline.md#5-vocabulary) applies. One name for one thing. This table adds the design terms.

| Term              | Meaning                                                                                                          |
| ----------------- | ---------------------------------------------------------------------------------------------------------------- |
| Device population | The devices that the device sections count: not removed, status `ACTIVE` or `DISABLED` (E3).                     |
| Section           | One topic block of the page with its counts, its No data count, and its observation age.                         |
| Band              | One time range of a date section, for example 8 to 28 days.                                                      |
| Cutoff            | The start of a local day that bounds a band. The request time zone sets it (E4).                                 |
| Drill-through     | A link from one count to Devices or Users. Its chips select exactly the counted rows.                            |
| Headline          | The No recent contact count: devices last seen before the 28-day cutoff plus devices that never synced (FS10 B). |
| Subtree           | An organization unit and every descendant unit whose path the cache holds.                                       |
| Last full sync    | `observedAt` of the sync projection. It is the observation age of each section of that entity type.              |

## 4. User workflows

> **Superseded by version 3.** The [counts addendum](fleet-status-counts-addendum.md) replaces the version 1 Suspended users statements of this section.

1. **Assess.** The admin selects Fleet Status in the main navigation. The page reads the cache and shows each section.
2. **Drill through.** The admin selects "Replace now 205". Devices opens with two chips: "Status · Active, Disabled" and "Battery · Replace now".
   The grid shows 205 matching. The admin edits the chips or runs a bulk action.
3. **Refresh.** The header shows Last full sync 26 hours ago, marked stale. The admin selects Refresh Devices.
   The built full sync runs. Its `full-sync` event reloads the device sections.
4. **Support dates (FS2).** The admin selects "Expired 312". Devices opens with the Auto-update expiration chip. The admin shows the optional column.
5. **Users (FS3).** The admin selects "Suspended 112". Users opens with the chip "Status · Suspended" and 112 matching.

## 5. Architecture and reuse

| Responsibility      | Built component that it mirrors                                                                                                                                                                   | State                       |
| ------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------- |
| Count routes        | `GET /api/devices/org-units` and `GET /api/users/org-units`: read gate, then one SQL read (`api/src/app/devices/devices.controller.ts:251-255`, `api/src/app/users/users.controller.ts:221-225`)  | Two new routes beside them  |
| Read gate           | `cc.device_reader` and `cc.user_reader` inside the read transaction (`016:132-146`, `021:7`), through `DevicesService.read` (`api/src/app/devices/devices.service.ts:198-224`)                    | Reused                      |
| Count SQL           | `deviceOrgUnitsSql` and `deviceGroupsSql` (`api/src/app/devices/device-query.ts:350-355`, `:457-476`), `userOrgUnitsSql` (`api/src/app/users/user-query.ts:354-358`)                              | New statements, same shape  |
| Battery class       | The class expression with the telemetry failure rule (`api/src/app/devices/device-query.ts:24-36`)                                                                                                | Reused                      |
| User status         | Archived over Suspended over Active (`api/src/app/users/user-query.ts:12-14`)                                                                                                                     | Reused                      |
| Freshness           | Sync projection with `status` and `stale` (`016:148-155`). Schemas `libs/application-contracts/src/lib/devices.ts:349-360` and `libs/application-contracts/src/lib/users.ts:358-368`              | Reused                      |
| Refresh buttons     | Refresh Devices and Refresh Users start the full sync (`frontend/src/app/devices/devices.html:156`, `frontend/src/app/devices/devices.store.ts:593-596`, `frontend/src/app/users/users.html:203`) | Reused routes               |
| Reload              | The one event stream with `full-sync` and `user-full-sync` (`frontend/src/app/jobs/live-feeds.ts:9-16`), subscribed as `frontend/src/app/devices/devices.store.ts:453-466` does                   | New subscriber              |
| Drill-through entry | The `?job=` parameter of Devices (`frontend/src/app/devices/devices.ts:463-474`, `:566-571`)                                                                                                      | Adds `?filters=`            |
| Chips               | One chip per field (`frontend/src/app/devices/devices.ts:653-667`) and the filter model (`frontend/src/app/devices/device-filter-model.ts:14-51`)                                                 | Adds date operators         |
| Subtree chip        | The OU set filter stores a chosen subtree as a path list (`frontend/src/app/devices/device-filter-model.ts:47-49`)                                                                                | Reused                      |
| Navigation          | Shell items behind read checks (`frontend/src/app/shell/shell.html:30-49`) and route guards (`frontend/src/app/app.routes.ts:65-75`)                                                              | Adds one item and one route |
| Support date (FS2)  | Device field masks and observation (`libs/google-connection/src/lib/devices.ts:95-96`, `:425-438`, `:600-601`), upsert (`023:6`), grid fields (`frontend/src/app/devices/device-fields.ts:61-74`) | Adds one field              |

Fleet Status adds no worker code, no Kestra flow, and no job kind.
The scheduled sync keeps the data fresh. It is the refresh slice of the fan-out pipeline after card B9 (`fo:613`).
Its interval lives on the Job settings page. This design depends on it and does not design it.

## 6. External API usage

Opening Fleet Status sends no Google request (FS3 A, default 1). The built full syncs send the calls below.

| Production call                                          | Use for Fleet Status                                        | Test double                              | Live read-only check |
| -------------------------------------------------------- | ----------------------------------------------------------- | ---------------------------------------- | -------------------- |
| `chromeosdevices.list`, `projection=FULL`, list mask     | Full device sync. FS2 adds `autoUpdateThrough` to the mask. | admin-sdk-mock 0.4.0 (`package.json:16`) | L1, L2, L3           |
| `chromeosdevices.get` and its batch form, `deviceFields` | ID-list refresh and fresh reads. FS2 adds the field.        | same                                     | L3                   |
| `customers.telemetry.devices.list`                       | Battery classes. Unchanged.                                 | same                                     | L2                   |
| `users.list`                                             | Full user sync. Unchanged.                                  | same                                     | L4                   |

Fleet Status uses no Chrome Management report method and no `countChromeOsDevices` (FS5 A, B9). No new scope.
The Directory discovery document, revision 20261117, describes `autoUpdateThrough` with these words:
"The timestamp after which the device will stop receiving Chrome updates or support."
It declares the property as a string without a format. Source: <https://admin.googleapis.com/$discovery/rest?version=directory_v1>, read 2026-11-30.

### Provider behavior not verified

| No. | Behavior                                                                                                       | Design response                                                   | Live check |
| --- | -------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------- | ---------- |
| N1  | The value form of `autoUpdateThrough`: a date or an RFC 3339 timestamp.                                        | The parser accepts both and stores the date part (E10).           | L1         |
| N2  | Which devices omit `autoUpdateThrough`.                                                                        | They count as No data.                                            | L1, L3     |
| N3  | The `fields` mask accepts `autoUpdateThrough` under the device read scope.                                     | Both masks carry the field. L1 waits for a device (section 12.3). | L1         |
| N4  | Device `status` values beyond `ACTIVE`, `DISABLED`, and `DEPROVISIONED`. The discovery document lists no enum. | Other status line without a link (E3).                            | L2         |
| N5  | A device that never synced has no `lastSync`.                                                                  | Such a device counts as Never and inside the headline (FS10 B).   | L2         |

## 7. Data model

### 7.1 Stored data

FS1 and FS3 change no schema. FS8 A: no history table and no daily count.
FS2 changes `016` in place. Development data is disposable (`docs/current-work.md`, Standing constraints, and `AGENTS.md:28-29`).

| Change (FS2)                                                           | Source or mirror                                                  |
| ---------------------------------------------------------------------- | ----------------------------------------------------------------- |
| Column `auto_update_through date` on `cc.devices`, nullable            | FS5 A, default 15 (a date without a time)                         |
| Index `devices_auto_update(customer_id,auto_update_through,device_id)` | Mirrors `devices_contact` (`016:70`) for the grid sort and filter |
| `cc.upsert_devices` writes the column from each observation            | `023:6`                                                           |
| `autoUpdateThrough` in both device masks and in the page schema        | `libs/google-connection/src/lib/devices.ts:44-55`, `:96`, `:601`  |
| `deviceObservation` maps the value to the date part                    | `libs/google-connection/src/lib/devices.ts:425-438`               |
| `deviceColumns`, the row schema, and the sort fields carry the field   | `api/src/app/devices/device-query.ts:13-23`, `:46`                |

FS1 adds no index. Each route reads the customer's rows in one statement. Test group T7 measures it.

### 7.2 Count definitions

> **Superseded by version 3.** The [counts addendum](fleet-status-counts-addendum.md) replaces the `Suspended in P` and `Suspended users` rows of this table.

Every count reads rows with `removed_at IS NULL` (default 2). Each count names the chips of its drill-through.
`cN` is the start of the local day N days before today in the request time zone. `today` is the local date.

| Section                      | Count             | Definition                                                               | Drill-through chips                                  |
| ---------------------------- | ----------------- | ------------------------------------------------------------------------ | ---------------------------------------------------- |
| Devices by organization unit | Population        | `status IN ('ACTIVE','DISABLED')`                                        | Status · Active, Disabled                            |
|                              | OU row P          | Population, and the path is P or starts with P plus `/`                  | Status chip, Organization unit with the subtree of P |
|                              | Deprovisioned     | `status = 'DEPROVISIONED'`                                               | Status is Deprovisioned                              |
|                              | Other status      | Not removed, any other status or none                                    | None (E3)                                            |
| No recent contact            | 0 to 7 days       | Population, `last_contact >= c7`                                         | Status chip, Device contact after `c7`               |
|                              | 8 to 28 days      | Population, `c28 <= last_contact < c7`                                   | Status chip, Device contact between `c28` and `c7`   |
|                              | 29 to 90 days     | Population, `c90 <= last_contact < c28`                                  | Status chip, Device contact between `c90` and `c28`  |
|                              | Over 90 days      | Population, `last_contact < c90`                                         | Status chip, Device contact before `c90`             |
|                              | Never             | Population, `last_contact IS NULL`                                       | Status chip, Device contact is empty                 |
|                              | No recent contact | Population, `last_contact < c28 OR last_contact IS NULL` (FS4 A, FS10 B) | Status chip, Device contact before or empty `c28`    |
| Battery                      | Five classes      | Population, the built class expression                                   | Status chip, Battery is the class                    |
| Auto-update expiration (FS2) | Expired           | Population, `auto_update_through < today`                                | Status chip, expiration before `today`               |
|                              | Within 12 months  | Population, `today <= auto_update_through < today + 12 months`           | Status chip, expiration between the two dates        |
|                              | Later             | Population, `auto_update_through >= today + 12 months`                   | Status chip, expiration after `today + 12 months`    |
|                              | No data           | Population, `auto_update_through IS NULL`                                | Status chip, expiration is empty                     |
| Users by organization unit   | OU row P          | Every user under P                                                       | Organization unit with the subtree of P              |
|                              | Suspended in P    | Status `suspended` by the built precedence, under P                      | Subtree chip, Status is Suspended                    |
| Suspended users              | Suspended         | Status `suspended` by the built precedence                               | Status is Suspended                                  |

Each section has a No data count (default 5). Expiration uses No data. Battery uses No battery report plus Unavailable.

Contact shows No data 0, as frames 01, 02, 06, 08, and 09 draw it. Never keeps its own band row, and the headline counts it (FS10 B).
The five contact bands add up to the population. The headline adds the bands 29 to 90 days, Over 90 days, and Never.
In [baseline section 8](fleet-status-planning-baseline.md#8-scenario-data) the headline is 241 + 96 + 27 = 364.

The OU and user sections answer No data 0, because `org_unit_path` and `suspended` are `NOT NULL` (`016:40`, `019:33`, `019:37`).
A telemetry failure makes every battery Unavailable, as the grid shows it (`api/src/app/devices/device-query.ts:24-26`). Missing samples never count as Normal (B6).

### 7.3 OU tree aggregation

1. One statement groups the population by `org_unit_path` and counts each path's own rows. It has no row limit.
2. The API adds each path's count to the path and to each ancestor. It splits the path at `/` to find the ancestors.
3. An ancestor without its own rows gets a row with its own count 0. The root `/` row equals the population.
4. A path is under P when it equals P or starts with P plus `/`. `/Staff Room` is therefore not under `/Staff`.
5. The answer lists at most 10,000 rows in path order, as the built OU list does (`api/src/app/devices/device-query.ts:352`). Section totals still count every row.

The tree shows only paths that hold at least one counted row. It sends no Google read (default 1, E5).

## 8. API contracts

All routes answer JSON and validate with Zod schemas in a new file `fleet-status.ts` in `libs/application-contracts/src/lib/`.

### 8.1 Routes

| Route                                           | Gate           | Answer                                                             |
| ----------------------------------------------- | -------------- | ------------------------------------------------------------------ |
| `GET /api/devices/fleet-status?timeZone=<IANA>` | `devices:read` | 200 `DeviceFleetStatus`. 400 `invalid-time-zone`. 403 `forbidden`. |
| `GET /api/users/fleet-status`                   | `users:read`   | 200 `UserFleetStatus`. 403 `forbidden`.                            |

Each route runs the built read gate and its statement in one read-only transaction.
The 403 comes from the built translation of SQLSTATE 42501 (`api/src/app/devices/devices.service.ts:78-79`).
The page also calls these built routes: `POST /api/devices/sync`, `POST /api/users/sync`, `GET /api/devices/org-units`, `GET /api/users/org-units`, and `GET /api/events`.
Each route declaration sits before the `:deviceId` and `:userId` routes, as `org-units` does (E15).

### 8.2 Answers

> **Superseded by version 3.** The [counts addendum](fleet-status-counts-addendum.md) replaces the per-unit suspended fields of `UserFleetStatus`.

```ts
// The sync projection of the caller. Null means no Google connection, and every count is then absent.
type DeviceFleetStatus = {
  sync: DeviceSyncState | null;
  readAt: string; // server time of the statement
  timeZone: string;
  cutoffs: {
    contact7: string;
    contact28: string;
    contact90: string;
    today: string;
    expirationLater: string;
  } | null;
  devices: {
    population: number;
    deprovisioned: number;
    otherStatus: number;
  } | null;
  orgUnits: {
    rows: { path: string; own: number; total: number }[];
    truncated: boolean;
  } | null;
  contact: {
    days0to7: number;
    days8to28: number;
    days29to90: number;
    over90: number;
    never: number;
    noRecentContact: number;
  } | null; // noRecentContact includes never (FS10 B)
  battery: {
    normal: number;
    replaceSoon: number;
    replaceNow: number;
    noReport: number;
    unavailable: number;
  } | null;
  autoUpdate: {
    expired: number;
    within12Months: number;
    later: number;
    noData: number;
  } | null; // FS2
};
type UserFleetStatus = {
  sync: UserSyncState | null;
  readAt: string;
  users: { total: number; suspended: number } | null;
  orgUnits: {
    rows: {
      path: string;
      ownUsers: number;
      totalUsers: number;
      ownSuspended: number;
      totalSuspended: number;
    }[];
    truncated: boolean;
  } | null;
};
```

`DeviceSyncState` and `UserSyncState` are the built schemas. The answer reuses them unchanged.
Cutoffs travel as ISO timestamps. `today` and `expirationLater` travel as `YYYY-MM-DD`.

### 8.3 Predicate additions

| Field               | New operators                                                       | Values       | SQL                                                      | Slice |
| ------------------- | ------------------------------------------------------------------- | ------------ | -------------------------------------------------------- | ----- |
| `lastContact`       | `between` with `after` and `before`, `isEmpty`, and `beforeOrEmpty` | timestamps   | `>= after AND < before`, `IS NULL`, `< value OR IS NULL` | FS1   |
| `autoUpdateThrough` | `before`, `after`, `between`, and `isEmpty`                         | `YYYY-MM-DD` | as `lastContact`, on the date column                     | FS2   |

The built `before` and `after` keep their meaning: `<` and `>=` (`api/src/app/devices/device-query.ts:92-95`).
The grid filter model gains the date types `inRange` and `blank` (`frontend/src/app/devices/device-filter-model.ts:19-23`).
The one-chip-per-field rule stays. A band therefore needs `between` in one chip.

FS10 B adds the operator "before or empty" for `lastContact`. Only the headline link of No recent contact uses it.

| Part                | Specification                                                                                                                                                                                                                           |
| ------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Contract value      | `{"field":"lastContact","operator":"beforeOrEmpty","value":"<ISO timestamp>"}`. The operator enum of the built `lastContact` predicate gains `beforeOrEmpty` (`libs/application-contracts/src/lib/devices.ts:190-194`).                 |
| Query               | `(d.last_contact < $n::timestamptz OR d.last_contact IS NULL)`, beside the built `before` branch (`api/src/app/devices/device-query.ts:92-95`).                                                                                         |
| Chip text (drafted) | `Device contact before or empty: Nov 2, 2026`, in the grammar of the built `before` chip (`frontend/src/app/devices/device-fields.ts:124-125`). The date is `c28`.                                                                      |
| Editor (drafted)    | `DATE_OPERATORS` gains "Before or empty" (`frontend/src/app/devices/device-fields.ts:82-85`), so the chip stays editable. The grid date model gains the type `beforeOrEmpty` (`frontend/src/app/devices/device-filter-model.ts:19-23`). |
| Tests               | T10 (section 12.1). T4 covers the headline link.                                                                                                                                                                                        |

### 8.4 Drill-through URL contract

A count link opens `/devices?filters=<JSON>` or `/users?filters=<JSON>`. The JSON is URL-encoded.
The JSON is an array of grid predicates. One URL-only form names a subtree: `{"field":"orgUnitPath","operator":"within","path":"/Students"}`.
One function in the contracts library builds every link from a section, a count key, and the answer. Tests call the same function.

On arrival, the Devices or Users page runs these steps:

1. It parses the parameter with the new drill-through schema. A failed parse keeps the current chips and shows a state message.
2. It expands `within` to P and each path under P from the unit paths of the count answer. Devices reuses the stored answer of a Fleet Status visit, or reads `GET /api/devices/fleet-status` once (FS1d, PR #306).
3. It replaces every chip with the result through `setPredicates`, and the grid reads the cache.
4. It drops `filters` from the URL with `replaceUrl`, as the `?job=` handling does. Later chip edits stay.

The grid count equals the section count when no sync changed the cache between the two reads.
The grid read then dispatches its stale rows (B16), so its rows refresh after the landing.
Example: "Replace now 205" encodes `[{"field":"status","operator":"is","values":["ACTIVE","DISABLED"]},{"field":"battery","operator":"is","values":["replace-now"]}]`.
The headline "No recent contact 364" encodes the status predicate and `{"field":"lastContact","operator":"beforeOrEmpty","value":"<c28>"}`.

## 9. UI integration

| Point             | Data and behavior                                                                                                                                                                                                           |
| ----------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Route             | `fleet-status` beside `devices` in `frontend/src/app/app.routes.ts`. Guard: Device Read or User Read, else `/account`, as `:65-75` does. Title "Fleet Status · Campus Commander".                                           |
| Landing           | Unchanged. The empty path still redirects to `account` (`frontend/src/app/app.routes.ts:64`, FS1 B).                                                                                                                        |
| Navigation item   | One item in `frontend/src/app/shell/shell.html`, shown when either read check passes. It sits after Users and before Jobs (FS9 A).                                                                                          |
| Store             | `FleetStatusStore`, in a new folder `fleet-status` under `frontend/src/app/`, calls each readable route in parallel with the browser time zone.                                                                             |
| Header            | Per entity: `sync.status`, `observedAt`, `stale`, `failure`, and `telemetryFailure`. Refresh Devices and Refresh Users call the built sync routes.                                                                          |
| Failed sync       | The header shows `observedAt`, the time of the last successful full sync, and "Failed" (accepted default). Frame 06 draws the time of the failed run: a named build deviation.                                              |
| Device sections   | `devices`, `orgUnits`, `contact`, `battery`, and later `autoUpdate`, each with `cutoffs` and the device `observedAt` as its age.                                                                                            |
| User sections     | `users` and `orgUnits`, with the user `observedAt` as their age.                                                                                                                                                            |
| Labels            | Battery class labels come from `BATTERY_LABELS` (`libs/application-contracts/src/lib/device-export.ts:67-73`). New labels are drafted for the owner.                                                                        |
| Reload            | `full-sync` reloads the device route. `user-full-sync` reloads the user route. A replaced connection reloads both. Other events change nothing (E9).                                                                        |
| Times             | Relative age with the exact time on demand (B23). Dates in the browser time zone (default 15).                                                                                                                              |
| Ages              | An age under two days reads in hours, for example "26 hours ago" (accepted default). The built `relativeTime` writes "1 d ago" (`frontend/src/app/devices/device-fields.ts:236-238`), so Fleet Status formats its own ages. |
| Grid column (FS2) | Optional column "Auto-update expiration" in `DEVICE_FIELDS`, hidden at first, a date without a time. A device without the date shows an empty cell (accepted default). The Report export label joins `device-export.ts`.    |
| Date filter (FS2) | The date filter editor with before, after, between, and is empty.                                                                                                                                                           |

### 9.1 Selection notes on Devices and Users (N1 A, N2 A)

N1 and N2 change the built Devices and Users pages. A separate frontend card carries them, outside the Fleet Status slices.

1. N1 A: the app drops the four selection notes:
   - `Select one or more devices to update.` (`frontend/src/app/devices/device-update-messages.ts:202`)
   - `Select one or more devices to export.` (`frontend/src/app/devices/device-export-messages.ts:266`)
   - `Select one or more devices to create a report.` (`frontend/src/app/devices/device-export-messages.ts:271`)
   - `Select one or more users to set attributes.` (`frontend/src/app/users/user-attribute-bulk-messages.ts:11`)
2. The note box of Devices stays for error lines and the import status (`frontend/src/app/devices/devices.html:254-255`). It is absent when no such line exists. The Users box shows only the selection note today (`frontend/src/app/users/users.html:252-255`), so it goes.
3. N2 A: with nothing selected, the Bulk Actions items stay disabled, with no extra text and no tooltip.
4. Today the disabled state of each Devices item follows its note (`frontend/src/app/devices/devices.html:199-200`). The card derives the disabled state from the selection count. It drops each `aria-describedby` link to a removed note, on Users too (`frontend/src/app/users/users.html:225-226`).
5. Frames 03, 04, and 05 of the mockup draw the result. The card tests a grid with nothing selected, an error line, and the import status.

## 10. Authorization

1. A device section needs `devices:read`. A user section needs `users:read`. Each route applies its own gate (default 9).
2. The store calls only the routes whose action the session grants, as `devicesReadable` checks it (`frontend/src/app/devices/devices.store.ts:56-62`).
3. A 403 after a permission change hides that entity's sections. The other sections stay.
4. The navigation item and the route need either action. A person without both never sees Fleet Status.
5. The header shows a sync failure reason only when the built projection gives it to the caller (`api/src/app/devices/device-stream.ts:53-73`).
6. Refresh Devices and Refresh Users keep the rules of their built routes.
7. OU-scoped access, approved 2026-11-30: each count statement adds the grid's `scopeClause` on `org_unit_path`. A scoped person then counts and drills through only in-scope rows.

Drill-through never widens access. The grid applies the same gate and the same scope as the count.

## 11. States and failures

| State                      | Source                                 | Page behavior                                                                                                                             |
| -------------------------- | -------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------- |
| No Google connection       | `sync` is null                         | No counts. The connection state message.                                                                                                  |
| Before the first full sync | `status` `never`                       | The empty state with Refresh Devices or Refresh Users.                                                                                    |
| First full sync running    | `status` `running`, `observedAt` null  | The empty state with the running message.                                                                                                 |
| Fresh                      | `status` `ready`, `stale` false        | Counts and Last full sync age.                                                                                                            |
| Stale                      | `stale` true (`016:154-155`)           | Counts stay. The section shows the stale marker (UI-06, `docs/ui/rules.md:87`).                                                           |
| Failed full sync           | `status` `failed`                      | Counts stay and read stale (B18). The header shows the last successful sync time and "Failed". The reason shows when the caller holds it. |
| Refresh running over data  | `status` `running`, `observedAt` set   | Counts stay. The header shows the running state.                                                                                          |
| Telemetry failure          | `telemetryFailure` set                 | Every battery is Unavailable (FS11 A, frame 08). The battery section shows the state message.                                             |
| Section without permission | No grant                               | The section is absent.                                                                                                                    |
| Route failure              | Network or 5xx                         | That entity's sections show the error with Retry. Other sections stay.                                                                    |
| Invalid drill-through      | Parse failure on Devices or Users      | The grid keeps its chips and shows a state message.                                                                                       |
| Counts moved after a click | A sync published between the two reads | The grid shows its own count. Fleet Status reloads on the sync event.                                                                     |

## 12. Testing and live checks

### 12.1 Test groups

| Group | Content                                                                                                                                                                                                                                                   | Slice    |
| ----- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------- |
| T1    | Count SQL on seeded `cc.devices` rows: population, each band at its cutoff, null contact inside the headline, removed rows, other status, telemetry failure.                                                                                              | FS1      |
| T2    | Cutoffs in `America/New_York` across a daylight saving change. An invalid zone answers 400.                                                                                                                                                               | FS1      |
| T3    | OU tree: own and total counts, ancestors with own 0, the root, the `/Staff Room` trap, the 10,000-row cap with correct totals.                                                                                                                            | FS1, FS3 |
| T4    | Drill-through equality: for each count of a seeded answer, the built grid query with the built links answers `matching` equal to that count.                                                                                                              | FS1-FS3  |
| T5    | Routes: Device Read only, User Read only, both, neither, no connection, and a caller without the failure reason.                                                                                                                                          | FS1, FS3 |
| T6    | Frontend: navigation visibility, the guard, the `?filters=` landing, the URL drop, reload on each event, and a replaced connection.                                                                                                                       | FS1, FS3 |
| T7    | Scale: both routes on the mock `xlarge` tier of 400,000 devices (scheduled-sync baseline section 4.1). The report states each time.                                                                                                                       | FS1, FS3 |
| T8    | FS2: both masks, the parser with a date and a timestamp, the upsert, the column and index, filter, sort, grid column, and export label.                                                                                                                   | FS2      |
| T9    | End to end on the mock stack: a full sync publishes `full-sync`, and the page reloads with the new counts.                                                                                                                                                | FS1      |
| T10   | The `beforeOrEmpty` operator: the schema accepts it with a timestamp and rejects it without one. The SQL counts null contact and rows before the cutoff, not a row at the cutoff. The chip text, the editor option, and the grid filter model round trip. | FS1      |

T1 to T5 seed PostgreSQL rows directly. They need no mock change.

### 12.2 Mock additions

admin-sdk-mock is a separate repository. A pinned release carries these additions before T8 and T9 need them.

- M1: a fixture option that omits `autoUpdateThrough`. Today 0.4.0 derives one for every device from its model (package file `directory/devices.js`, line 61).
- M2: a fixture device with no `lastSync`. Today an absent fixture value gets a generated time (package file `seed/fixtures.js`, line 278).

### 12.3 Live checks

Live checks run under the standing read-only authorization (`AGENTS.md:38-48`). They write nothing to Google.
Records hold counts and value forms only, never tenant values.

| No. | When              | Check                                                                                                                                                    | Proves     |
| --- | ----------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------- |
| L1  | Deferred (L2-1 A) | One `chromeosdevices.list` call: `maxResults=10`, `projection=FULL`, `fields=nextPageToken,chromeosdevices(deviceId,status,lastSync,autoUpdateThrough)`. | N1, N2, N3 |
| L2  | Deferred (L2-1 A) | One built full device sync. Population plus Deprovisioned plus Other status equals `deviceCount`. A tally of status values and null contact.             | N4, N5     |
| L3  | Deferred (L2-1 A) | L2 again. The No data count. Five stored dates equal the date part of their raw values.                                                                  | N1, N2     |
| L4  | FS3 complete      | One built full user sync. Users total equals `userCount`. Suspended equals the Users grid with Status is Suspended.                                      | T4 on live |

On 2026-12-04 the owner deferred L1, L2, and L3 until his domain holds a ChromeOS device.
A read-only `chromeosdevices.list` call on his domain that day answered HTTP 200 with 0 devices.
With no device, the three checks prove only the connection.

The question was "L2-1. How should we handle the live check?"
Option A read "skip it for now. Keep the design's safe handling, record both questions as open, and move on to the Users and support-date slices. We run the live checks once the domain has a Chromebook."
Owner, in the main chat: "L2-1 A".

N1 to N5 of section 6 stay open. The build keeps the design defaults:

- E3: a device status other than `ACTIVE`, `DISABLED`, and `DEPROVISIONED` counts as Other status.
- FS10 B: a device without `lastSync` counts as Never, inside the headline.
- E10: the parser accepts a date or an RFC 3339 timestamp and stores the date part.

Slice FS2 no longer waits for L1 (section 15). L1, L2, and L3 run when the domain holds a ChromeOS device.

## 13. Risks

| Risk                                                                                                                | Control                                                                      |
| ------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------- |
| Until the scheduled sync ships, counts age unless someone selects Refresh (FS3 A cost).                             | The header marks the age and the stale state. The scheduled sync follows B9. |
| A sync between the count and the click moves the grid count.                                                        | The page reloads on the sync event. The grid shows its own count.            |
| The grid read refreshes stale rows after the landing (B16), so its count moves later.                               | Expected behavior. The scheduled sync keeps stale rows near zero.            |
| A subtree with more than 1,000 paths exceeds the OU chip (`libs/application-contracts/src/lib/devices.ts:175-179`). | That OU row shows its count without a link (E8).                             |
| Day bands differ from a rolling 28 days by less than one day (P6).                                                  | The definition line names local days.                                        |
| The `autoUpdateThrough` form is unverified (N1).                                                                    | L1 waits for a device (section 12.3). The parser accepts both forms.         |
| One statement per route slows at scale.                                                                             | T7 measures it. An index follows only from a measurement.                    |

## 14. Owner questions and engineering defaults

### 14.1 Baseline questions, answered 2026-11-30

The first reply answered FS1 and FS4. The eng-lead asked again for FS2, FS3, and FS5 to FS8. The owner answered:

<!-- prettier-ignore -->
> OU all A, FS 1B 4A, SS all A

<!-- prettier-ignore -->
> approve, all A for everything

Reading: FS1 B, FS2 A, FS3 A, FS4 A, FS5 A, FS6 A, FS7 A, FS8 A. Result: sections 2, 7, 8, and 9.

Option A was the recommendation of each question. The options and costs below copy [baseline section 9](fleet-status-planning-baseline.md#9-owner-questions).

| No. | Question                                                          | A                                                                                                                                                                                                        | B                                                                                                                                                                     | C                                                                                                                                                           |
| --- | ----------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------- |
| FS1 | Where does Fleet Status sit?                                      | First main navigation item and the landing page after sign-in. Cost: edit `app.routes.ts:64` and the navigation. This closes the G05 landing question. (Recommended)                                     | Main navigation item. Sign-in still lands on Account. Cost: the same navigation work. G05 landing stays open. (chosen)                                                | A tab inside Devices. Cost: user sections do not belong in Devices. A later move changes routes and the mockup.                                             |
| FS2 | How many pages, and what name?                                    | One Fleet Status page with one section per topic. No section uses the word "Reports". Cost: none beyond the page. (Recommended, chosen)                                                                  | Fleet Status for counts plus a separate Report Dashboard page for topic tables. Cost: a second navigation item, a second mockup, a second freshness header.           | One page named "Reports". Cost: two meanings for "Reports". One of them gets renamed later.                                                                 |
| FS3 | What happens to data freshness when the admin opens Fleet Status? | Show cached counts with their age. Start no Google reads. The scheduled sync keeps data within 24 hours. Cost: until the scheduled sync ships, data ages unless someone refreshes. (Recommended, chosen) | Refresh every stale device and user, as grid reads do (D4). Cost: one visit dispatches up to the whole inventory, and counts move while the admin reads.              | Block the page until a full sync newer than a set age exists. Cost: a failed sync blanks the page. UI-06 asks to keep useful cached data.                   |
| FS4 | What counts as No recent contact?                                 | Google's rule: no policy sync for 28 days. Bands 0 to 7, 8 to 28, 29 to 90, over 90 days, and never. Cost: one code constant. (Recommended, chosen)                                                      | A district threshold on Platform Settings. Cost: a settings field, its permission, its audit record, and a G07 decision.                                              | Bands only, no threshold. Cost: no single needs-attention count to drill through.                                                                           |
| FS5 | Which support date, and which bands?                              | Cache `autoUpdateThrough`. Bands Expired, Within 12 months, Later, No data. Cost: one column and one filter. No new scope. The mock returns the field. (Recommended, chosen)                             | The same field with school-year bands from July 1. Cost: a fixed year start that some districts do not use, or a new setting.                                         | Google's AUE report method. Cost: new scope `chrome.management.reports.readonly`, counts by model and month only, no device drill-through, no mock support. |
| FS6 | When does the suspended-user membership topic arrive?             | FS3 shows suspended users by OU now. Memberships wait for the Groups workflow (G21). Cost: the membership part arrives later. (Recommended, chosen)                                                      | Read memberships of suspended users now. Cost: a group scope, a membership cache, and a sync. Groups work starts before OUs, against the development order.           | Drop the topic. Cost: departs from the brief (B4).                                                                                                          |
| FS7 | Does FS1 include a battery section?                               | Yes. Current Google class counts, no history. Cost: none. The cache holds the data. (Recommended, chosen)                                                                                                | No. Wait for battery history (G13, P10.2). Cost: Fleet Status omits the one health signal already cached.                                                             | none                                                                                                                                                        |
| FS8 | Do these slices record history for trends and date ranges?        | No. Point-in-time counts only. Cost: no trend exists for days before recording starts. (Recommended, chosen)                                                                                             | Store one daily count per section and OU from FS1. Show no trend yet. Cost: one table, one daily job after each scheduled sync, and a retention rule for you to pick. | Store full daily history per device and user. Cost: storage grows with fleet size times days. Capacity proof comes first (P10.2).                           |

### 14.2 New questions, answered 2026-11-30

The eng-lead handed off this design, the 9 screens, and questions FS9 to FS11. The owner answered in the main chat:

<!-- prettier-ignore -->
> I like the fleet status screens. I do not like the instructions added above the grids on the device and users pages. That is unnessicary.

Reading: the reply approves the 9 screens. The instructions that he names are the selection notes in the grey note box above the grid.
That box is built app behavior on Devices and Users today (section 9.1). The main chat explained this and asked N1, N2, and FS9 to FS11 again. The owner answered:

<!-- prettier-ignore -->
> N1) A
> N2) A
> FS9) A
> fs10) B
> fs11) A

Result: sections 7.2, 8.3, 9, 9.1, 11, and 12.1.

FS9. Where in the main navigation does the Fleet Status item sit? G05 leaves the order open (B20), and B21 forbids a default.

- A. After Users, before Jobs, as frame 01 draws it. Cost: the status view sits below the grids that it summarizes. (Recommended, chosen)
- B. First item, above Devices. Cost: Devices moves down one place.
- C. After Jobs. Cost: the item sits below the work views.

FS10. Does the No recent contact count include devices that never synced?

- A. No. Never is its own band and the section's No data count. No recent contact counts 29 days and older, 337 in [baseline section 8](fleet-status-planning-baseline.md#8-scenario-data). Cost: a never-synced device stays out of the headline count, and frames 01, 02, 06, 08, and 09 change. (Recommended)
- B. Yes. The headline stays 364, as drawn. Cost: a new chip operator "before or empty", used by this one link only (section 8.3). (chosen)

FS11. What does the battery section show after a failed telemetry read?

- A. Every device shows Unavailable, as the grid shows it today (frame 08). Cost: one failed read hides every class until the next sync. (Recommended, chosen)
- B. Keep the last known classes and mark them stale. Cost: the drill-through count then differs from the grid count, which reads Unavailable.

FS11 takes its options from question 3 of the mockup notes. This design drafts the costs.

| ID   | Chosen option                                                                                                                                                 | Result            |
| ---- | ------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------- |
| N1   | A. Remove the selection notes from the app on Devices and Users. The note box stays for errors and the import status, and is absent when no such line exists. | Section 9.1       |
| N2   | A. With nothing selected, the Bulk Actions items stay disabled, with no extra text and no tooltip.                                                            | Section 9.1       |
| FS9  | A. After Users, before Jobs.                                                                                                                                  | Section 9         |
| FS10 | B. Never counts inside No recent contact. The drill-through uses "before or empty".                                                                           | Sections 7.2, 8.3 |
| FS11 | A. Every device shows Unavailable after a failed telemetry read.                                                                                              | Section 11        |

The hand-off stated six defaults. The owner accepted them without objection:

1. A device drill-through adds the chip "Status · Active, Disabled" (E14).
2. Device counts cover Active and Disabled devices. Deprovisioned and other statuses show on their own lines (E3).
3. The contact bands count whole local days (E4, P6).
4. After a failed sync, the header shows the time of the last successful sync and "Failed" (section 9). Frame 06 draws the time of the failed run, so this is a named build deviation from frame 06.
5. An age under two days reads in hours, for example "26 hours ago" (section 9).
6. A device without an expiration date shows an empty cell (section 9, FS2).

### 14.3 Engineering defaults

Baseline defaults 1 to 15 apply as written. The defaults below belong to this document. The owner accepted E3, E4, and E14 on 2026-11-30 (section 14.2). He can change each other one.

| No. | Default                                                                                                      | Reason                                                                                                                                            |
| --- | ------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------- |
| E1  | Two routes, one per entity type, in the built controllers.                                                   | Default 9 maps to the built read gates.                                                                                                           |
| E2  | One statement per route, grouped by path, with one filtered counter per count.                               | One snapshot, so the sections add up ([baseline section 8](fleet-status-planning-baseline.md#8-scenario-data)).                                   |
| E3  | Device population: `ACTIVE` or `DISABLED`. Other statuses get one count without a link. Accepted 2026-11-30. | Default 3, and the status chip holds three values (`libs/application-contracts/src/lib/devices.ts:156-160`).                                      |
| E4  | Bands start at local midnight in the browser time zone, sent as `timeZone`. Accepted 2026-11-30.             | Default 15. The date chip keeps a day (`frontend/src/app/devices/device-filter-model.ts:36-42`).                                                  |
| E5  | The OU tree comes from cached paths. Units without counted rows are absent.                                  | Default 1: no Google read.                                                                                                                        |
| E6  | The API aggregates the tree. A descendant path starts with P plus `/`.                                       | Default 8. One tested function.                                                                                                                   |
| E7  | Drill-through uses `?filters=` with `within`, expanded on arrival, then dropped from the URL.                | Defaults 6, 7. A short URL for any subtree.                                                                                                       |
| E8  | An OU row whose subtree holds more than 1,000 paths shows its count without a link.                          | The OU chip cap of 1,000 paths.                                                                                                                   |
| E9  | Reload on `full-sync`, `user-full-sync`, and a replaced connection. Ignore `entity-batch`.                   | Item 6 of [baseline section 6.1](fleet-status-planning-baseline.md#61-freshness-interface-for-the-scheduled-sync). A batch holds at most 100 IDs. |
| E10 | `auto_update_through` is a `date`. The parser keeps the date part of a date or a timestamp.                  | Default 15 and N1.                                                                                                                                |
| E11 | Index `devices_auto_update` for the FS2 column.                                                              | Mirrors `devices_contact`.                                                                                                                        |
| E12 | FS1 adds no index.                                                                                           | One read per route. T7 measures it.                                                                                                               |
| E13 | Each answer reuses the caller's sync projection.                                                             | The failure reason keeps its built visibility.                                                                                                    |
| E14 | Every device link carries the status chip "Status · Active, Disabled". Accepted 2026-11-30.                  | The grid count then equals the population count.                                                                                                  |
| E15 | The new routes sit before the `:deviceId` and `:userId` routes.                                              | The built `org-units` order.                                                                                                                      |

### 14.4 Departures from the baseline

| No. | Baseline text                                                                                                                                                        | This design                                                                                        | Reason                                                                                |
| --- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------- |
| P1  | The working copy of the baseline cited `origin/main` at `a3038d3`.                                                                                                   | The stored baseline and this design cite `cabbfba`.                                                | Main moved. The stored baseline re-points its lines to `cabbfba`.                     |
| P2  | admin-sdk-mock 0.3.0 facts ([baseline section 4.2](fleet-status-planning-baseline.md#42-admin-sdk-mock))                                                             | 0.4.0, pin at `package.json:16`. It returns `autoUpdateThrough` as a date without a time.          | The repository pin.                                                                   |
| P3  | One `full-sync` event ([baseline section 6.1](fleet-status-planning-baseline.md#61-freshness-interface-for-the-scheduled-sync) item 6)                               | `full-sync` for devices and `user-full-sync` for users                                             | The built event names (`libs/application-contracts/src/lib/entity-cache.ts:121-126`). |
| P4  | "The same field mask as the grid ... that one mask" ([baseline section 6.1](fleet-status-planning-baseline.md#61-freshness-interface-for-the-scheduled-sync) item 5) | Two device masks receive the field: `deviceFields` and the list mask.                              | The code holds two strings (`libs/google-connection/src/lib/devices.ts:96`, `:601`).  |
| P5  | Device sections exclude Deprovisioned devices (default 3).                                                                                                           | Device sections count `ACTIVE` and `DISABLED`. Other statuses get their own count.                 | The status chip offers three values. A chip cannot express "not Deprovisioned".       |
| P6  | No policy sync for 28 days (FS4 A)                                                                                                                                   | Bands start at local midnight.                                                                     | The date chip keeps a day. Exact instants break the equal-count rule.                 |
| P7  | Drill-through chip "Battery is Replace now" ([baseline section 8](fleet-status-planning-baseline.md#8-scenario-data))                                                | The landing shows the built chip grammar: "Status · Active, Disabled" and "Battery · Replace now". | E14 and the built `chipLabel` (`frontend/src/app/devices/device-fields.ts:110-115`).  |

## 15. Delivery plan

> **Superseded by version 3.** The [counts addendum](fleet-status-counts-addendum.md) replaces the Suspended users content of the FS3 row.

No card plan. Each slice ends with a demonstration and its own owner sign-off.

| Slice             | Content                                                                                            | Starts after                                                | Done when                                                                                                         |
| ----------------- | -------------------------------------------------------------------------------------------------- | ----------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------- |
| FS1 Devices now   | Device route, page, header, three device sections, date operators, drill-through, navigation item. | Met on 2026-11-30: the approval and the FS9 to FS11 answers | T1 to T6, T9, and T10 pass. The owner walks the scenario on the mock stack. L2 waits for a device (section 12.3). |
| FS2 Support dates | Column, index, masks, parser, grid column, date filter, Auto-update expiration section.            | FS1 and M1                                                  | T8 passes. L1 and L3 wait for a device.                                                                           |
| FS3 Users         | User route, Users by organization unit, Suspended users, drill-through to Users.                   | FS1                                                         | T3 to T7 pass for users. L4.                                                                                      |
| FS4 Memberships   | Suspended users that keep group memberships.                                                       | The Groups workflow (G21) and its cache                     | Its own design section.                                                                                           |

The scheduled sync is not a precondition. Until it ships, FS1 shows the age of the last manual sync (FS3 A).
The store of the approved mockup adds the workflow record `fleet-status.md` in `docs/workflows/`. It links the record from row G22 and from `docs/current-work.md`.
N1 and N2 run as a separate frontend card on Devices and Users (section 9.1). That card does not wait for FS1.

## 16. Summary for the Figma start frame

> **Superseded by version 3.** The [counts addendum](fleet-status-counts-addendum.md) replaces the Suspended users part of item 11.

1. Fleet Status is a new main navigation item after Users.
2. Sign-in still lands on Account.
3. The page reads cached data only. Opening it calls no Google API.
4. A header shows Last full sync for devices and users.
5. Refresh Devices and Refresh Users start the built full syncs.
6. Stale and failed syncs keep the counts and mark them.
7. Devices by organization unit shows a tree with subtree totals.
8. No recent contact shows five day bands and one headline count with Never inside.
9. Battery shows the five Google classes.
10. Auto-update expiration shows Expired, Within 12 months, Later, No data.
11. Users by organization unit and Suspended users follow in FS3.
12. Every count opens Devices or Users with editable chips.
13. The grid then shows the same count.
14. A person sees only the sections of the entities that the person can read.
