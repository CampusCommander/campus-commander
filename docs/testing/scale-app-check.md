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

The rehearsal gives the mock the same 2,012 users and 249 units as the live domain. It takes about 4 minutes.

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
