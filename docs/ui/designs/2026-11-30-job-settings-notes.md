# Job settings: proposal mockup notes (card M1)

Status: stored 2026-11-30 under the owner's pre-approval. The owner answered its three product questions on 2026-11-30.

## Approval and build rulings

The owner pre-approved the first version of this mockup on 2026-11-29. His answer to batch question 9, verbatim:

<!-- prettier-ignore -->
> 9) Ill preapprove you initial plan and we can update later.

The direction record quotes the question and the answer (`docs/research/job-fan-out-fan-in-direction.md`, section "Build authorization").
Cards B8 (settings routes) and F2 (the page) build from these states without an approval round.

| Workspace name | Stored file |
| --- | --- |
| `job-settings-mockup.html` | `docs/ui/designs/2026-11-30-job-settings.html` |
| `png/01-defaults.png` to `png/05-read-only.png` | `docs/ui/designs/2026-11-30-job-settings-01-defaults.png` to `-05-read-only.png` |

The owner answered the three product questions of the section "Questions that the screens expose" on 2026-11-30. His reply covered the open questions of several workflows, verbatim:

<!-- prettier-ignore -->
> approve, all A for everything

He chose the recommended option of each question:

1. `Job settings` stays a flat navigation entry after `Customer settings`. No Settings area starts now.
2. Job settings gets its own read and manage permissions. The platform administrator preset holds both.
3. A `Use installer value` action saves an empty Parallel batches value. The installer value then applies again.

No state draws the `Use installer value` action. The build adds it beside the Parallel batches field. This is a named deviation from the PNGs.
The build harness (`build.py`, `render.cjs`, `check-strings.py`, calibration, and snapshots) stays outside the repository.

## Owner direction

1. The quota rule, verbatim: "We dont try to be smart with quota. Google Tells us retry we rety, GoogleBatchRequest keeps retrying when it is getting valid quota backoff responses. some jobs may take a while. That is why we use async jobs so the user doesnt have the expectation of immediate resonses."
   The direction record quotes it in full as answer 3B (`docs/research/job-fan-out-fan-in-direction.md`).
2. The O4 answer, as the direction record quotes it: "4) B but we will expand the 25.  We will have a max wait time + jitter so we can track it possible by a max time vs max tries. We can say a batch that is still stalled will stop after X minutes (15 maybe?) and when that passes we record the successess and failures. We add the items unprocessed for quota as failures with a error like "unable to update, try again later" kind of error."
3. The pre-approval: "9) Ill preapprove you initial plan and we can update later."

Owner decision 5 on the addendum names the page: a "Job settings" page in the settings area, with a mockup before the build (addendum section 12.2).
The owner reviews this first version later. Cards B8 and F2 do not wait for an approval round.

The screens apply the standing UI rules of the owner:

- No line in the flow explains the settings. The info icon button `Job settings help` at the end of the title row leads to the help docs.
- The flow shows state messages only: the source of the values, the bounds, the unsaved change count, the error count, the field errors, the last change, and when each change applies.
- The shell shows `example.org`, `example.org`, and `C0123456`.
- The page shows only the five settings. It shows no sample job, no preview, and no decoration.

The shell keeps the review build header.
The banner reads "Development review. ..." as the app shows it in the review build.
The footer shows the version line, `Services ready`, and `Google results are out of date`.
The build card and the docs card list this header as an accepted exception.

## States

Every state is a light-theme capture at 1440 x 900 with deviceScaleFactor 1.
Every state is taller than the viewport, so each PNG is a full-page capture: 01 to 03 are 1,242 px tall, 04 is 1,330 px, and 05 is 1,020 px.
No state holds a dialog, so no state is a viewport capture.

| # | State | Content |
| --- | --- | --- |
| 01 | `defaults` | A fresh install with no saved change. Each field shows its default, its bounds, and its unit. Parallel batches shows 4 with `Default 4, set by the installer`. Save is disabled. |
| 02 | `edited` | The admin changed Parallel batches to 8 and Quota wait limit to 20 minutes (1,200 seconds). Both fields show the pending surface and when the change applies. Save is enabled. |
| 03 | `invalid` | Items per job batch 1500 and Items per Google request 300. Each field shows its error with its bounds. The action row counts `2 fields have errors`. Save is disabled. |
| 04 | `saved` | After the save of state 02. The status line names `admin@example.org` and the time. `Save confirmed` lists each change with the time it applies. |
| 05 | `read-only` | Review recipient, who can read the settings but not change them. The page shows the values without inputs and the sentence of the built Customer settings page. |

Deep links `#01-defaults` to `#05-read-only` work on a fresh load and on a hash change. render.cjs tests five pairs.
The state switcher sits in a shadow root. No PNG and no snapshot holds it.

Map of the settings and the rules to the states:

| Setting or rule | 01 | 02 | 03 | 04 | 05 |
| --- | --- | --- | --- | --- | --- |
| `batchConcurrency`, Parallel batches, 1 to 64, installer value 4 (12.1) | 4, installer source | 8, changed | 4 | 8, saved | 8 batches |
| `jobBatchSize`, Items per job batch, 1 to 1,000, default 500 | 500 | 500 | 1500, error | 500 | 500 items |
| `googleBatchLimit`, Items per Google request, 1 to 250, default 250 | 250 | 250 | 300, error | 250 | 250 items |
| `quotaTimeLimitSeconds`, Quota wait limit, 60 to 3,600 seconds, default 900 | 15 minutes | 20 minutes, changed | 15 minutes | 20 minutes, saved | 20 minutes |
| `quotaMaxWaitSeconds`, Longest single wait, 1 to 300 seconds, default 60 | 60 seconds | 60 seconds | 60 seconds | 60 seconds | 60 seconds |
| 2.4: each save adds a revision with the actor and the time | | | | last change line | last change line |
| 2.4: without a saved revision the installer value applies | status line | status line | status line | | |
| 2.4: `batchConcurrency` applies at the next dispatcher pass, running batches continue | | end hint | | Save confirmed | |
| 2.4: `jobBatchSize` applies to jobs confirmed after the change | | | | | |
| 2.4: the other settings apply to batch attempts claimed after the change | | end hint (quota limit) | | Save confirmed (quota limit) | |
| J3: each entity type and job kind sets its job batch size | Device jobs card | Device jobs card | Device jobs card | Device jobs card | Device jobs card |
| J4: the installer sets batch concurrency, an admin changes it in settings | installer source | changed | | saved | |
| J5: each entity type sets its Google batch limit | Device jobs card | Device jobs card | error | Device jobs card | Device jobs card |
| J13: a quota time limit and a maximum wait | Google quota card | changed limit | Google quota card | saved limit | Google quota card |
| J14: items left by quota fail with a try-again-later error | | | | | |
| Owner rule: instructions behind a help button | help button | help button | help button | help button | help button |
| Owner rule: state messages in the flow | status line | count, end hints | count, errors | last change, Save confirmed | last change, permission line |
| Owner rule: example identity values | shell | shell | shell | shell | shell |

- No state shows the timing text of `jobBatchSize`. The scenario of the brief changes the other two settings. The build uses the same pattern with `Applies to jobs confirmed after you save.` and `Applies to jobs confirmed after this save.` (drafted).
- J14 shows on the job detail page (card F1), not on this page. The addendum section 7 leaves the failure text open for owner wording.

## Scenario and data

- Monday, November 30, 2026, US Eastern time. The save of state 04 happened at 10:42:15 AM.
- The signed-in Platform Admin is `admin@example.org`. The header shows the display name of the review build, `Review administrator`.
- State 05 shows `Review recipient`, the second person of the review builds. That person can read the settings and has no save permission.
- The customer is `C0123456` with the domain `example.org`.
- The installer value of `batchConcurrency` is 4 (addendum 12.1, the all-Docker default).
- State 02 and state 04: Parallel batches 8 and Quota wait limit 1,200 seconds, which the page shows as 20 minutes.
- State 03: Items per job batch 1500 and Items per Google request 300. The other fields keep their defaults.
- The inputs show the typed digits without group separators (composition choice 13).

## Fidelity and calibration

Every element is HTML and CSS. No state uses a screenshot or an image.
In each state render.cjs counts 0 `img`, 0 `canvas`, and 0 elements with a background image.

- Source: the read-only worktree `mockup-src-main` at HEAD a3038d3. Its `frontend` and `libs` trees equal `origin/main` 3149a32. The commits after a3038d3 change only docs. The check ran at the start and again before these notes.
- The addendum and the direction record come from `origin/main` 3149a32 with `git show`.
- The shell copies `shell.html` and `shell.css`. The page copies the column, the card, the form field, the action row, and the dl rules of `customer-settings.html`, `customer-settings.css`, `drive-settings.html`, and `google-connection.css`.
- `work/material/extract.py` and `work/icons.py` ran on `mockup-src-main` (Angular Material 22.2.2). Every Material CSS file equals the file of `custom-attributes-mockup-v2` byte for byte. `work/theme/theme.css` compiles with the repository sass and equals the reference file.
- The unit after each value is a `matTextSuffix`. Angular Material ships no CSS for it, so the mockup gives it the secondary text color only.
- Roboto 400, 500, and 700 and Roboto Mono 400 are embedded as base64 `@font-face` from `@fontsource`.

Calibration (`work/cal/`): `cal.cjs` injects each case from the harness, so the deliverable holds no calibration string.
`cal.py` reads the real screenshots in place and copies none. The heat images `diff-*.png` keep only the measured regions.

| Region | Screenshot | Mean without icons | Mean in icon boxes | Mean of the region | Control |
| --- | --- | --- | --- | --- | --- |
| Navigation heading | q1c-start-connection | 0.000 | 0.731 | 0.029 | 13.926 |
| Navigation top items | q1c-start-connection | 0.000 | 5.777 | 0.340 | 11.880 |
| Navigation lower items | q1c-start-connection | 0.000 | 6.569 | 0.366 | 12.470 |
| Header | q1c-start-connection | 0.000 | 5.914 | 0.199 | 8.713 |
| Banner, title row, status line, outlined button | q1c-start-connection | 0.000 | none | 0.000 | 6.106 |
| Card heading | q1c-start-connection | 0.000 | none | 0.000 | 8.164 |
| dl rows | q1c-start-connection | 0.000 | none | 0.000 | 10.405 |
| h3 heading | q1c-start-connection | 0.000 | none | 0.000 | 7.440 |
| Card end and outlined button | q1c-start-connection | 0.000 | none | 0.000 | 9.972 |
| Second card heading | q1c-start-connection | 0.000 | none | 0.000 | 9.825 |
| Second card dl rows | q1c-start-connection | 0.000 | none | 0.000 | 8.896 |
| Filled and outlined buttons | q1c-start-connection | 0.000 | none | 0.000 | 28.702 |
| Footer | q1c-start-connection | 0.000 | none | 0.000 | 5.026 |
| Field with resting label | 45-phrase-gate-disabled | 0.000 | none | 0.000 | 9.527 |
| Field with floated label | 47-phrase-ready | 0.000 | none | 0.000 | 13.326 |

- The connection case draws the Google customer connection page of the real capture into the shell of the mockup (1440 x 1438, review build of 2026-10-20). The page shares the settings column, the card, the dl rows, and the buttons with the Job settings page.
- The connection case keeps the title row of the mockup with its help button hidden. The row equals a plain h1 to the pixel.
- The field cases move the first field of state 01 over the typed phrase field of the import dialog. The floated case differs in 2 pixels by 1 step.
- Icons differ at their edges only: the Figma rule draws them as SVG outlines, and the app draws font glyphs.
- No real capture shows a field with a text suffix, an end hint, or an error. Those parts use the Material bundle CSS without a calibration.

Checks:

- render.cjs finds no request, no page error, and no console error. Every flag fails the run, and the last run has 0 flags.
- It finds no clipped text, no element outside a card, nothing past 1,440 px, and no broken word except the banner break of service-account.
- It checks the settings column (x 480, 720 px wide), the navigation order, the active entry, each field width (686 px), each value, the hint lines, and the Save state of each state.
- `work/snapshot-check.cjs`: each of the 5 snapshots renders alone and equals its PNG pixel for pixel. Each holds no script and no image and stays under 215 KB.
- `work/scan-terms.py` finds 0 forbidden-term hits as bytes and 0 lines with the grep command of the brief.
- It finds no identity value other than `example.org` and `C0123456`.

## Composition choices (numbered)

1. Navigation: the entry `Job settings` with the `tune` glyph sits after `Customer settings` in the flat navigation of `shell.html`. The built app draws no Settings area, so the entry joins the settings pages of the flat list. The build shows the entry to a person who can read the settings, as the other entries do.
2. Page pattern: the Customer settings page. The column is 720 px wide, the title is an h1, `Refresh saved settings` sits under the status line, and one form holds the five fields. One `Save job settings` action saves all five, because one revision holds every setting (addendum 2.4).
3. Grouping: three cards. `All jobs` holds Parallel batches, the one pool of the install (J10). `Device jobs` holds the two sizes of device write jobs (J3, J5). `Google quota` holds the two quota settings (J13). A later job kind adds its own card with its own two sizes.
4. Help: the info icon button `Job settings help` at the end of the title row. The page drops the intro sentence that the built Customer settings page shows, because the owner keeps instructions in the help docs.
5. Units: Quota wait limit in minutes and Longest single wait in seconds. The owner proposed the limit as "15 minutes", and its bounds 60 to 3,600 seconds are whole minutes (1 to 60). The single wait follows the `Retry-After` hint of Google in seconds, and its bounds 1 to 300 need second steps. The page saves minutes times 60.
6. Hints: each field shows its bounds and its default as the start hint, for example `1 to 1,000 · Default 500`. Parallel batches names its source: `Default 4, set by the installer`. The unit sits in the field as a text suffix.
7. When a change applies: a state message beside the change, never a standing line. Before the save, a changed field shows the pending surface and an end hint with the old value and the timing. After the save, `Save confirmed` lists each change with its timing. A field without a change shows no timing.
8. Save row: `Save job settings` (filled) and `Discard edits` (text), then the state text. The state text counts unsaved changes or fields with errors. Save is disabled without a change and with any error.
9. Errors: each invalid field shows `Enter <minimum> to <maximum>.` in place of its hint and keeps the typed value. The count of state 03 uses the template of the custom attribute editor.
10. Saved state: the status line under the title names the last change, `Last changed by admin@example.org · Nov 30, 2026, 10:42:15 AM`. It replaces the line of state 01. The page does not show the word revision, as UI-05 asks.
11. Read-only: the values without inputs, as `drive-settings.html` shows them to a person without the manage permission. The sentence `You can view these settings. Ask your administrator for permission to edit them.` comes from `customer-settings.html`. A person who cannot read the settings sees no entry, and the route sends that person to Your account, as the route guards of `app.routes.ts` do. No state draws that case.
12. People: the header shows the display name of the signed-in person. `Review administrator` is the display name of `admin@example.org`, and the last change line names the email.
13. Values: the inputs show typed digits without group separators (`1500`). Hints, errors, and the read-only values use separators (`1,000`).

## Questions that the screens expose

Product questions for the owner:

1. UI-11 nests every platform setting under a Settings area, but the built navigation is a flat list. Keep `Job settings` as a flat entry after `Customer settings`, as drawn (recommended)? Or start a Settings area now and move the settings pages into it? (owner: recommended option chosen, 2026-11-30)
2. No permission exists for job settings (`libs/application-contracts/src/lib/authorization.ts`). Add a read and a manage permission for job settings and give both to the platform administrator preset (recommended)? Or reuse `jobs:manage`? State 05 needs the answer for the person who reads only. (owner: recommended option chosen, 2026-11-30)
3. A saved Parallel batches value overrides the installer value for good. A later install with more memory does not raise it. Add a `Use installer value` action that saves an empty value (recommended)? Or keep a typed value as drawn? (owner: recommended option chosen, 2026-11-30)

Design gaps that the build closes with these choices (no owner question):

- The timing text of Items per job batch shows in no state. The build uses the pattern of choice 7.
- The loading, stale, pending-save, and conflict states of the Customer settings page are not drawn. The build copies that page, with the expected revision as the conflict check.
- The addendum gives no error text. The build uses `Enter <minimum> to <maximum>.` for an empty value, a value out of bounds, and a value with a decimal part.
- Quota wait limit takes whole minutes only. The bounds hold no other value, so no stored value is lost.
- A later job kind (user jobs) adds its own card with its own sizes (choice 3).

Defects inherited from the reference build, and other findings:

- The reference scripts read Playwright, the fonts, and the Material bundles from the worktree `fix-fatal-batch-check-order`. This build reads them from `mockup-src-main`, as the brief asks.
- The reference render and snapshot checks detect a dialog by `.dlg`. This build checks `[role="dialog"]`.
- The check-strings corpus holds test fixtures. `example.org`, `C0123456`, `Review administrator`, `2 fields have errors`, and some digits pass the literal check only through tests or fixtures. These notes classify them by meaning.
- The review banner breaks service-account at its hyphen. The app does the same.
- `drive-slice-figma/snapshot-states.cjs` requires Playwright from the worktree `drive-df2-followups` unless `PLAYWRIGHT_DIR` is set. This build ran it with `PLAYWRIGHT_DIR` set to the `mockup-src-main` Playwright.

## App-sourced strings

Each string passes check-strings.py as a whole literal of `frontend/src/app` or `libs/application-contracts/src` at HEAD a3038d3.
A string marked template is the output of an app template with data.

- `Campus Commander`
- `Devices`
- `Users`
- `Jobs`
- `Google connection`
- `Customer settings`
- `Your account`
- `Diagnostics`
- `Schools`
- `Platform access`
- `Platform invitations`
- `Development review. Google sign-in and Workspace data are simulated. Use the sample service-account file. Do not upload real credentials.` (template: shell.html review notice, a strong element and its text)
- `Version development · Build client-review` (template: shell.html footer with the review build metadata)
- `Services ready`
- `Google results are out of date`
- `Refresh saved settings`
- `Save confirmed`
- `You can view these settings. Ask your administrator for permission to edit them.`
- `2 fields have errors` (template: the error count of user-category-messages.ts line 93)

## Mockup data

- `example.org`
- `C0123456`
- `Review administrator`
- `Review recipient`
- `4` (the installer value and the default of Parallel batches)
- `8` (the changed Parallel batches)
- `500` (the default of Items per job batch)
- `250` (the default of Items per Google request)
- `15` (the default of Quota wait limit in minutes)
- `20` (the changed Quota wait limit in minutes)
- `60` (the default of Longest single wait in seconds)
- `1500` (the invalid Items per job batch)
- `300` (the invalid Items per Google request)

## Drafted strings

The owner approves each one with the review of this first version.
A string with data comes from a drafted template. The template is named after the string.

- `Job settings` (the page name of owner decision 5)
- `No saved changes. The installer value and the defaults apply.`
- `All jobs`
- `Parallel batches`
- `batches`
- `1 to 64 · Default 4, set by the installer` (template: `<min> to <max> · Default <default>, set by the installer`)
- `Device jobs`
- `Items per job batch`
- `items`
- `1 to 1,000 · Default 500` (template: `<min> to <max> · Default <default>`)
- `Items per Google request`
- `1 to 250 · Default 250`
- `Google quota`
- `Quota wait limit`
- `minutes`
- `1 to 60 · Default 15`
- `Longest single wait`
- `seconds`
- `1 to 300 · Default 60`
- `Save job settings`
- `Discard edits`
- `Changed from 4. Applies when you save. Running batches continue.` (template: `Changed from <saved>. <timing>`)
- `Changed from 15. Applies to batches that start after you save.`
- `2 unsaved changes` (template: `<count> unsaved changes`)
- `Enter 1 to 1,000.` (template: `Enter <min> to <max>.`)
- `Enter 1 to 250.`
- `Last changed by admin@example.org · Nov 30, 2026, 10:42:15 AM` (template: `Last changed by <email> · <DatePipe medium>`)
- `Parallel batches: 8 batches. Applies now. Running batches continue.` (template: `<label>: <value> <unit>. <timing>`)
- `Quota wait limit: 20 minutes. Applies to batches that start after this save.`
- `8 batches` (template: `<value> <unit>`)
- `500 items`
- `250 items`
- `20 minutes`
- `60 seconds`

Accessible names that no state shows are drafted too: `Job settings help` and the nav label `Job settings`.
The drafted timing texts that no state shows: `Applies to jobs confirmed after you save.` and `Applies to jobs confirmed after this save.`
