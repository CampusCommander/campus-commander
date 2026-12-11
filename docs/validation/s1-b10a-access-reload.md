# S1-B10a evidence: reload open grid rows after an access change

Task t_a78bdfcf. Branch `codex/ou-access-s1-b10a-access-reload`.
Base `e1cfbde4189b8b19be58dd2c662dadbc6ea38294`.
Code head `43ea0191`. The walk ran at `43ea0191`.
The record commit after it adds this file only.

## Change

`LiveFeeds.reloadAccess` asks `JobStream.restart('access-changed')` after a successful restore.
`JobStream` holds the reason as pending state. The first successful open of the replacement
reports the reason once and clears it. A replacement that closes before its first open keeps the
reason for the reopen. A later native reconnect of the same connection opens on the ordinary path.
`LiveFeeds` keeps the invalidation on the feed when the restore completes while the tab is hidden.
The next visible open restarts with the reason.

`EntityFeed` forwards the reason. Devices and Users bump the grid revision on that open, and
`reconcile` stops after the status read so one loader runs. Fleet Status keeps its count guard on
a replaced connection. An ordinary reconnect carries no reason and reloads no grid when the
status is unchanged.

Production lines: 103 added, 27 removed, net +76, in five files.

## Regression tests

- `job-stream.spec.ts`: the reason reaches the first open only. A replacement that never opened
  keeps the reason for the next open.
- `live-feeds-access.spec.ts`: the reason is absent on a native reconnect. A restore that
  completes while hidden restarts with the reason when the tab returns.
- `devices.store.spec.ts`: one reload after the access open. No reload on the native reconnect.
  One reload when the replacement fails before it opens. One reload after a hidden restore.
- `users.store.spec.ts`: the native reconnect and the failed replacement sequences.
- `fleet-status.store.spec.ts`: the existing G3 test covers the count reload.

## Final gates

| Gate                | Command                                                                                                                | Result                                     |
| ------------------- | ---------------------------------------------------------------------------------------------------------------------- | ------------------------------------------ |
| Lint and unit tests | `npm exec -- nx run-many -t lint,test -p frontend --skip-nx-cache`                                                     | PASS, 131 files, 2581 tests, lint 0 errors |
| Affected set        | `npm exec -- nx affected -t lint,test,build,typecheck --base=e1cfbde4189b8b19be58dd2c662dadbc6ea38294 --skip-nx-cache` | PASS, 5 tasks, frontend and frontend-e2e   |
| Format              | `npm exec nx format:check -- --base=e1cfbde4189b8b19be58dd2c662dadbc6ea38294`                                          | PASS, exit 0                               |
| Secrets             | `secrets-scan.sh <worktree> e1cfbde4189b8b19be58dd2c662dadbc6ea38294`                                                  | 0 matches, 0 history matches               |
| Merge of main       | `git rev-list --count HEAD..origin/main`                                                                               | 0; origin/main equals the base, no merge   |

The workspace has no `typecheck` target. Nx ran lint, test, and build for both affected projects.
No API, SQL, event payload, or fixture shape changed, so the browser suite condition does not
trigger.

## Guards and mutations

Each mutation ran in a detached scratch worktree at `43ea0191`. Each made the named tests fail.
The focused runs use the four changed spec files unless the row names a narrower selection.

| Guard | Mutation                                                                  | Result                                            |
| ----- | ------------------------------------------------------------------------- | ------------------------------------------------- |
| R1    | the open listener keeps the reason for every open of the source           | FAIL, 4 tests: both stores, the service, and G4   |
| R2a   | the scheduled reopen clears the pending reason                            | FAIL, 3 tests: devices, users, and the job stream |
| R2b   | a restore that finishes hidden returns without recording the invalidation | FAIL, 2 tests: the service and the devices store  |
| G1    | `feed.stream.restart()` in `reloadAccess` drops the reason                | FAIL, 9 tests, G1 and G2 among them               |
| G3    | the Fleet Status count guard reloads only while a sync runs               | FAIL, 4 tests, G3 among them                      |
| G4    | the Devices revision bumps on every open                                  | FAIL, 13 device tests, G4 among them              |
| G5    | `reloadAccess` drops its in-flight restore guard                          | FAIL, 2 service tests, G5 among them              |

G3 differs from the card. A restart always replaces the connection, and Fleet Status reloads on a
replaced connection, so dropping the reason alone leaves G3 green. The status gate is the defect
that G3 excludes. The store keeps its replaced-connection guard.

## Walk evidence

The walk ran in a scratch tree at `43ea0191`. Walk files are not committed on this branch.
Each OA-04 run used a fresh `api-e2e:client-review-ou-access` stack.

| Run | Selection      | Stack               | Result              |
| --- | -------------- | ------------------- | ------------------- |
| 1   | OA-04          | fresh `ou-access`   | PASS, 31.3 s        |
| 2   | OA-04          | fresh `ou-access`   | PASS, 31.4 s        |
| 3   | SA-01 to SA-04 | fresh `ou-access`   | PASS, 4 steps, 6 s  |
| 4   | FS-09          | fresh review mock   | PASS, 107.9 s       |
| 5   | AC-01 to AC-05 | the same mock stack | PASS, 5 steps, 12 s |

Both OA-04 reload screenshots show the caption `Smith Elementary, Jones Middle`, the status line
`835 matching devices · 835 in your access`, and grid paging `1 to 100 of 835`. The first
assignment serves 455 devices, so the row and count reload is visible.

Reports and screenshots sit in the profile scratch folder under `cc-runs/b10a-walk-r2/` in the
folders `run1`, `run2`, `sa`, `fs09`, and `ac`.

## Departures

1. OA-04 cannot pass as written. Its `Close` locator matches the dialog header icon-button and the
   footer button. The scratch copy scopes the click to `.export-actions`. Card S1-V2 owns walk
   line 679.
2. G3's mutation differs from the card. See the G3 row above.
3. AC-01 needs a stack with no custom role, and AC-03 needs the person that FS-09 creates. SA ran
   on a fresh OU access stack. FS-09 then AC-01 to AC-05 ran on one fresh medium mock stack.
4. The `nx affected` target list has no `typecheck` target in this workspace.
5. The scratch tree prints the mock Google port and CA that the S1-V2 walk helpers read. It also
   holds the OA walk file and two helpers. None of these files are on this branch.
6. Production lines are net +76 (103 added, 27 removed), under the 90-line block point.

## Follow-ups

- Card S1-V2: scope the `Close` click in `70-ou-access-review.walk.ts` to the dialog footer.
