# Scale app check

The check runs the real app with the district of the [scale domain](scale-domain.md) and measures it.
A read gate stands between the app and Google. The app reads the domain through the gate, and no write passes.
Without the variables of a live run, the check is a rehearsal on the [Admin SDK mock](admin-sdk-mock.md).

## How the gate works

The gate is `api-e2e/google-read-gate.mjs`, a small HTTPS server in a container of the run.
The API container and the worker container get the address of the gate for each of the five Google names.
When the gate stops, the app gets no answer, and it does not find Google in another way.

- **Token rule.** A token request passes only when each scope is one of five read scopes. Each other token request gets 401.
  So no token of the app can write, and Google refuses each write.
- **Request rule.** A token check, a `GET` to the Directory API, and a Directory batch of `GET` parts pass. All else gets 403.
- **One reading.** The gate reads a request once, in the one spelling that the app uses.
  It builds the request to Google from what it read. It refuses a request that it cannot read in full.
- **Trust.** Each run makes a CA for one day and deletes its key at once. The gate checks the certificate of Google.
- **Counts.** The gate counts requests, answers, quota answers, bytes, and time by kind. It keeps no value of a request.

## Run the check

The rehearsal gives the mock 2,012 users, as in the live domain, and 249 units. The live domain has 250 units.
The rehearsal takes about 4 minutes.

```bash
export TMPDIR=/tmp NX_LOAD_DOT_ENV_FILES=false CC_CARD=<card id>
flock "$HOME/.cache/cc-postgres-lane.lock" npm exec -- nx run api-e2e:scale-app-check --skip-nx-cache
```

| Variable            | Value                                                                        |
| ------------------- | ---------------------------------------------------------------------------- |
| `CC_CARD`           | The card of the run. Each container and network gets the label `cc.card`     |
| `CC_SCALE_EVIDENCE` | The file for the record. The default is `dist/scale-app-check/evidence.json` |
| `CC_SCALE_KEY_FILE` | Live run only: the path of the key file                                      |
| `CC_SCALE_SUBJECT`  | Live run only: the address of the delegated administrator                    |
| `CC_SCALE_DOMAIN`   | Live run only: the primary domain                                            |

A live run needs its own card, an approval of security for this code, and all three live variables.
Run `verify` of the [scale domain](scale-domain.md) before and after it. Both must show 0 differences outside the test root.

## What the check measures

The expected numbers come from `deployment/evidence/scale-domain-seed-2026-12-25.json`.

| Step           | Content                                                                                            |
| -------------- | -------------------------------------------------------------------------------------------------- |
| Syncs          | Three full user syncs: time, state, users, and Google requests by kind                             |
| Data           | Each test user against its made-up person. The check counts the other accounts and prints no value |
| Org units      | 40 units below the test root and 209 outside it. The test root counts as outside                   |
| Pages          | All pages of 100 rows in two sort orders, with no user twice                                       |
| API speed      | 100 samples for each read, with an empty and with a filled query cache. The p95 limit is 1,000 ms  |
| Browser speed  | Five rounds of seven clicks, from the click until the right rows show. No limit is recorded        |
| Memory         | The API and the worker each 2 seconds: at rest, in the syncs, and from the pages to the last click |
| Refused writes | Rehearsal only: one Suspend, one value change, and three health checks. The mock accepts no write  |
| Gate stopped   | Rehearsal only: no app container gets an answer from a Google name                                 |

## Real accounts

PostgreSQL and Redis hold their data in memory. The teardown removes the containers and the run folder.
When the run is killed, a supervisor removes them after some seconds.
The check saves no screenshot, trace, or video. An error names its step, a status, and a code.
After a live run, `docker ps -a --filter label=cc.card=<card id>` must print no container.

## What the check does not prove

- It does not prove a write to Google. The gate refuses each one.
- It does not prove the sign-in. The run simulates it.
- It does not measure Google without the gate. The gate adds one step, and it asks for answers without compression.
- It measures one person at a time on one computer. A short memory peak between two samples does not show.
- It does not cover devices, Drive, or groups.

## Results of 2026-12-25

The check ran one time with the scale domain, at commit `6ba6d46c`.
The record is `deployment/evidence/scale-app-check-2026-12-25.json`. Each measured number below comes from it.

**The app read all data correctly, and `verify` found no change in the domain.**
The check itself ended as `failed`, because it expects a wrong number of units:

- The check counts the test root as a unit outside and expects 209. The seed evidence and `verify` leave the test root out of this number.
- The app lists 251 units: 40 below the test root, the test root, 209 others, and the root of the domain. These counts are correct, because `verify` counts the same 40 and 209.
- The mock of the rehearsal holds 208 others, so the rehearsal passes with the wrong number.

| Measurement                                      | Result                                                                                                           |
| ------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------- |
| `verify` before and after                        | Both passed, with equal counts and 0 differences                                                                 |
| Google names, before the key                     | 5 of 5 names have the address of the gate, in the API container and in the worker container                      |
| Health check, three writes                       | `delegation-not-authorized` three times, and 3 refused tokens                                                    |
| Three full user syncs                            | 6.4, 5.2, and 5.2 seconds. Each one ended as `ready` with 2,012 users                                            |
| Last sync, after all reads                       | 5.7 seconds, `ready`, 2,012 users                                                                                |
| Google requests of each sync                     | 5 tokens, 5 token checks, and 5 pages of users, with 0 quota answers                                             |
| Data, after sync 3 and again after the last sync | 2,000 of 2,000 test users equal, 50 suspended, 40 units with the seed counts, and 12 other accounts              |
| All pages of 100 rows                            | 2,012 different users by name and by status, and none twice                                                      |
| Gate, from start to end                          | 70 requests to Google, each with status 200: 23 tokens, 23 token checks, and 24 reads. 3 refused tokens, no more |
| Memory of the API                                | 143.3 MiB at rest, 209.8 MiB in the syncs, and 374 MiB in the page reads                                         |
| Memory of the worker                             | 105.2 MiB at rest, 182.6 MiB in the syncs, and 175.2 MiB in the page reads                                       |

Each p95 of the API is under the limit of 1,000 ms. The highest one is 31.47 ms:

| API read, 100 samples | p95, empty cache | p95, filled cache |
| --------------------- | ---------------- | ----------------- |
| First page            | 19.62 ms         | 11.6 ms           |
| Sort by name          | 16.73 ms         | 12.07 ms          |
| Sort by unit          | 18.47 ms         | 10.42 ms          |
| One unit              | 11.14 ms         | 9.13 ms           |
| Suspended             | 14.11 ms         | 10.15 ms          |
| Name search           | 13.07 ms         | 9.31 ms           |
| One attribute value   | 31.47 ms         | 12.35 ms          |
| Offset 1,900          | 15.76 ms         | 11.84 ms          |
| Select all            | 6.83 ms          | No query cache    |

| Browser action, 5 rounds | Median   | Lowest and highest |
| ------------------------ | -------- | ------------------ |
| Open the Users page      | 240.4 ms | 218.2 and 251.2 ms |
| Sort by unit             | 51.6 ms  | 48.2 and 52.6 ms   |
| Filter by unit           | 53.4 ms  | 47.6 and 55.4 ms   |
| Filter by suspended      | 49.8 ms  | 48.7 and 56.8 ms   |
| Search by name           | 48.8 ms  | 48 and 51.9 ms     |
| Go to the last page      | 48.3 ms  | 47.6 and 65.1 ms   |
| Select all               | 329.6 ms | 329.4 and 329.8 ms |

The grid waits 300 ms before it sends a selection change. So this wait is the main part of the time for select all.

The live path of the check has no health check and no last sync. A client outside the check did both.
The check waited at its last file write during the last sync, so no measurement ran at the same time.

This run does not prove these points:

- The containers had no memory limit and no CPU limit. The example profile for Docker limits the API to 512 MiB and half a CPU.
- Google gave no quota answer, and the app sent no batch.
- The app started no sync of its own. Its daily syncs start at 02:00 and 03:00.
