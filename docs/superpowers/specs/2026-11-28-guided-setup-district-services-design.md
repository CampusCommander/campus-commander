# Technical design addendum: guided setup lets the operator choose the district services

Status: proposed. Card `t_de4480d2`. Code base: `fe553abc220a2c51b290e53e20b9e6cc8e608aeb` (`fe553abc`).
This addendum changes no code. It decides the question flow of guided setup and the card plan.

## Owner direction

<!-- prettier-ignore -->
> Ask, 2026-11-28, in the main chat: "Should guided setup let you pick which services are your own: one, several or all? I recommend later. Reply `3 now` or `3 later`."
> Owner: "3 now".

"Your own" means a district service: a service with `placement.kind` `external` (`readme:75`).
Owner direction, 2026-10-19: "We are building a doghouse. We dont need to choose the curtains."
Each card of this plan keeps to one surface. A layout without a source goes to the owner as a question.

## Conventions

Every `alias:N` and `path:N` cites the tree at `fe553abc`. A range `a-b` cites lines a to b.

| Alias                                               | File                                                       |
| --------------------------------------------------- | ---------------------------------------------------------- |
| `readme`                                            | `deployment/README.md`                                     |
| `dep`                                               | `deployment/src/lib/deployment.ts`                         |
| `hr`                                                | `deployment/profiles/hybrid/render.mjs`                    |
| `ht`                                                | `deployment/profiles/hybrid/render.test.mjs`               |
| `hp`                                                | `deployment/profiles/hybrid/prepare.mjs`                   |
| `hreadme`                                           | `deployment/profiles/hybrid/README.md`                     |
| `ar`                                                | `deployment/profiles/all-docker/render.mjs`                |
| `ap`                                                | `deployment/profiles/all-docker/prepare.mjs`               |
| `setup`                                             | `deployment/installer/setup.mjs`                           |
| `st`                                                | `deployment/installer/setup.test.mjs`                      |
| `pre`                                               | `deployment/installer/preflight.mjs`                       |
| `sec`                                               | `deployment/installer/secrets.mjs`                         |
| `orch`                                              | `deployment/installer/orchestrator.mjs`                    |
| `kr`                                                | `deployment/kubernetes/render.mjs`                         |
| `kreadme`                                           | `deployment/kestra/README.md`                              |
| `guide`                                             | `docs/install/existing-services.md`                        |
| `plan`                                              | `docs/superpowers/plans/2026-10-06-entity-cache-client.md` |
| `hybrid.json`, `all-docker.json`, `kubernetes.json` | `deployment/examples/<name>`                               |

| Name               | Meaning                                                                                     |
| ------------------ | ------------------------------------------------------------------------------------------- |
| District service   | A service with `placement.kind` `external`. The district operates it (`readme:75`).         |
| Local service      | A service with `placement.kind` `local`. The installation runtime runs it (`readme:74`).    |
| PostgreSQL pair    | `applicationDatabase` and `kestraDatabase`. They share one placement (`hr:171-175`).        |
| Worker host count  | `host.workerHosts`. With one host the workers run in the controller project (`hr:457-460`). |
| Combination A to H | One row of the table in Decide 1.                                                           |

## Decision summary

1. The choice sits in the hybrid profile alone. All-Docker and the Kubernetes guided setup stay unchanged.
2. Guided setup asks three yes/no questions: district PostgreSQL pair, district Redis, and district Kestra. The defaults reproduce `hybrid.json`.
3. Guided setup offers combinations A, B, C, and E. C and E hold one district service each. They need the one-host layout of question Q1.
   C also needs the Redis TLS probe of card R3 (fact T).
4. Guided setup refuses D, F, G, and H before it asks the worker host count. Each refusal prints one exact text.
5. The preflight checks stay unchanged. The `external-${name}` checks follow the choice (`pre:397-427`).
6. The plan has seven cards: R1, R2, R3, P1, S1, S2, and G1. Four owner questions gate them.

## 1. Allowed combinations

The contract lets a district operate these services and storage locations:

| Item                    | District form                                                                                                                                           | Rule          |
| ----------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------- |
| Application PostgreSQL  | `external`, persistence `external-managed`                                                                                                              | `dep:437-457` |
| Kestra PostgreSQL       | `external`, persistence `external-managed`                                                                                                              | `dep:437-457` |
| Redis                   | `external`, persistence `external-managed`                                                                                                              | `dep:437-457` |
| Kestra                  | `external`, internal storage `external-managed`                                                                                                         | `dep:437-457` |
| Kestra internal storage | Follows Kestra. A local Kestra needs `shared-filesystem` with two or more hosts (`dep:458-468`) and in every hybrid preparation (`hp:83-87`).           | `dep:437-468` |
| Application artifacts   | Never `external-managed`. A district shared filesystem enters as kind `shared-filesystem` (`hybrid.json:346-351`). Two or more hosts require that kind. | `dep:419-427` |

Frontend, API, and workers stay local (`dep:340-348`). The HTTPS edge stays local in every profile (`readme:102`, `hreadme:11`).

Each cell names the rule that decides it. An accepted cell also passes `dep:360-367` and the other rules of `hr:169-192`.

| ID    | PostgreSQL pair      | Redis    | Kestra   | One worker host                                                                                                                       | Two or more worker hosts                                                                                                      |
| ----- | -------------------- | -------- | -------- | ------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------- |
| A     | District             | District | Local    | Accepted: `hr:176-180` applies to more hosts only. Docker integration: `deployment/profiles/hybrid/integration.mjs:229-262`.          | Accepted: district PostgreSQL passes `hr:176-180`. CI qualification: `api-e2e/hybrid-cli.test.mjs:333-398`.                   |
| B     | District             | District | District | Accepted: district PostgreSQL passes `hr:181-183`. Fails at run time (fact K). No test.                                               | Accepted: district PostgreSQL passes `hr:181-183`. Unit test only: `ht:157-174`.                                              |
| C     | District             | Local    | Local    | Accepted: `hr:169-192` holds no Redis rule. Fails at startup (fact T). No test.                                                       | Accepted: `hr:169-192` holds no Redis rule. Fails at startup (fact T) and at run time (fact R). Unit test only: `ht:176-209`. |
| D     | District             | Local    | District | Accepted: district PostgreSQL passes `hr:181-183`. Fails at startup (fact T) and at run time (fact K). No test.                       | Accepted: district PostgreSQL passes `hr:181-183`. Fails at startup (fact T) and at run time (fact R). No test.               |
| E     | Local                | District | Local    | Accepted: `hr:171-175` passes for a local pair. Unit tests only: `ht:211-254`, `deployment/profiles/hybrid/prepare.test.mjs:140-181`. | Rejected: `hr:176-180`.                                                                                                       |
| F     | Local                | District | District | Rejected: `hr:181-183`.                                                                                                               | Rejected: `hr:176-180` and `hr:181-183`.                                                                                      |
| G     | Local                | Local    | District | Rejected: `hr:181-183`.                                                                                                               | Rejected: `hr:176-180` and `hr:181-183`.                                                                                      |
| H     | Local                | Local    | Local    | Rejected: `dep:360-367`.                                                                                                              | Rejected: `dep:360-367`.                                                                                                      |
| Split | One database of each | Any      | Any      | Rejected: `hr:171-175`.                                                                                                               | Rejected: `hr:171-175`.                                                                                                       |

- Fact R. A remote worker host joins only the `egress` network (`hr:544`). A local Redis joins only the `internal` network (`ar:277`), and Compose marks that network internal (`ar:537`).
  The workers read Redis (`hr:358-371`, `ht:145-155`). Follow-up N1 records the rule "reject a hybrid local Redis with distributed workers at render time" (`plan:3852`).
  The plan says of N1 and the other follow-ups: "The owner has not scheduled them" (`plan:3849`).
- Fact K. A Kestra flow calls the worker endpoint over HTTPS (`kreadme:132`, `hp:188`). With one host the workers stay in the controller project (`hr:457-460`) and publish no port.
  The controller publishes the edge port only (`ar:507`, `orch:1098-1100`). With more hosts each worker publishes its port on a district interface (`hr:545-548`).
- Fact T. A local Redis with TLS listens on its TLS port alone: `port 0` and `tls-port` (`deployment/redis/runtime.mjs:30-31`, `deployment/redis/runtime.mjs:48-57`).
  The inherited probe sends a plaintext `ping` (`ar:278-287`). The hybrid renderer adds only the server certificate and key (`hr:284-287`).
  The API waits for a healthy `redis` (`ar:495`). `hr:455` keeps that wait for a local Redis. So the API of C never starts. Card R3 repairs the probe.
- Fact T does not apply to a local PostgreSQL pair. Its probe `pg_isready` names no host and no TLS option (`ar:215`, `ar:237`).
  `configurePostgresTls` keeps that probe (`hr:116-131`).
- Guided setup produces only A with two or more hosts today (`setup:377-379`, `setup:536-537`). The guide states this limit (`guide:77-80`).

## 2. Profiles

- The choice sits in the hybrid profile alone. All-Docker requires local services (`dep:334-339`), one worker host (`dep:368-373`), and local artifacts (`dep:428-436`). Hybrid requires one district service (`dep:360-367`).
- All-Docker guided setup asks no new question. Its flow stays unchanged.
- The Kubernetes renderer accepts district services. It requires network ranges for each one (`kr:185-186`). It refuses administration references for a district database (`kr:210-217`). It opens egress to those ranges (`kr:963-974`).
- The Kubernetes guided setup offers no district service. It loads `kubernetes.json` (`setup:377-379`), whose services are all local (`readme:102-111`).
  It keeps `externalEgress` empty (`deployment/kubernetes/operator.example.json:48`) and asks only the Google ranges (`setup:703-712`). `kr:185-186` then refuses every district service.
- A Kubernetes choice needs an owner answer. Q4 asks it. The plan holds no Kubernetes card.

## 3. Question flow

The new questions run for the hybrid profile only. They follow the lab exceptions (`setup:487-509`) and precede the worker host count (`setup:530`).

| Order | Answer key                    | Prompt (draft)                                                              | Default | Validation                    |
| ----- | ----------------------------- | --------------------------------------------------------------------------- | ------- | ----------------------------- |
| 1     | `districtServices.postgresql` | `Use district PostgreSQL for the application and Kestra databases (yes/no)` | `yes`   | `yes` or `no`, as `setup:428` |
| 2     | `districtServices.redis`      | `Use district Redis (yes/no)`                                               | `yes`   | `yes` or `no`                 |
| 3     | `districtServices.kestra`     | `Use district Kestra (yes/no)`                                              | `no`    | `yes` or `no`                 |

The helper appends the default in brackets (`setup:146`). The defaults match `hybrid.json:149-152`, `hybrid.json:185-188`, `hybrid.json:221-224`, and `hybrid.json:255-257`.
An answers file without these keys takes the defaults (`setup:142-149`). With the defaults the flow edits no block and asks the questions of today.
The current answers then produce the configuration of `hybrid.json` again.

After question 3 the flow checks the answers. It stops with `fail` (`setup:56-58`), as the bind address check does (`setup:552-555`). No dependent question runs first.
One question covers both databases, so the flow never produces a split pair (`hr:171-175`).

| ID  | Condition                                                                                           | Refusal text (draft)                                                                                                                | Source                   |
| --- | --------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------- | ------------------------ |
| X1  | All three answers `no`                                                                              | `Select at least one district service. Use the all-docker profile to run every service on one server.`                              | `dep:360-367`            |
| X2  | Kestra `yes`, PostgreSQL `no`                                                                       | `District Kestra requires district PostgreSQL.`                                                                                     | `hr:181-183`             |
| X3  | Kestra `yes`, Redis `no`                                                                            | `District Kestra requires district Redis. Local Redis requires one worker host, and district Kestra requires two or more.`          | Facts R and K            |
| X4  | PostgreSQL or Redis `no`, and the answers file holds `workerHosts` or a `workerBindAddresses.N` key | `With local PostgreSQL or local Redis, the workers run on this controller. Remove the workerHosts and workerBindAddresses answers.` | Q1, `hr:176-180`, fact R |

X4 reads the answers file through `q.hasAnswer` (`setup:158`). Interactive setup never asks those keys for C and E.

- PostgreSQL `yes` and Redis `yes` (A, B): the flow asks `workerHosts` and `workerBindAddresses.N` unchanged (`setup:530-556`).
- PostgreSQL `no` or Redis `no` (C, E): the flow skips both questions. It sets one worker host and one worker replica, as `setup:540` does.
  `runSetup` also skips the worker pause (`setup:1128-1194`). That branch reads `operator.workerBindAddresses[i]` (`setup:1173`).

The flow edits the `hybrid.json` block of each changed service before the service loop (`setup:630-688`):

| Choice                | Edit                                                                                                                                                                                                                                                                                                                                                                                            |
| --------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Local PostgreSQL pair | Copy `placement` and `persistence` from `all-docker.json:107-116`, `all-docker.json:137-142`, `all-docker.json:145-154`, and `all-docker.json:175-180`. Keep the endpoint TLS of `hybrid.json`. Add `serverTls` with `/run/secrets/<name>-certificate` and `/run/secrets/<name>-private-key` for `application-postgres` and `kestra-postgres`, as `ht:237-246`. `hr:116-131` reads those files. |
| Local Redis           | Copy `placement` and `persistence` from `all-docker.json:183-192` and `all-docker.json:210-215`. Keep the endpoint TLS of `hybrid.json`. Add `serverTls` with `/run/secrets/redis-certificate` and `/run/secrets/redis-private-key`, as `ht:194-203`. `hr:284-287` reads those files. The probe of `ar:278-287` fails on that TLS listener until R3 lands (fact T).                             |
| District Kestra       | Set `placement` to `external` with the asked operator (`setup:659-663`). Delete `serverTls` (`dep:327-333`). Set the internal storage kind to `external-managed` (`dep:437-457`).                                                                                                                                                                                                               |

| Choice                | Skipped questions                                                                                                                                                                                                                                                                                                                                                                                | Added or changed questions                                                                                                                                                                    |
| --------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Local PostgreSQL pair | Both `services.<database>.operator` keys (`setup:659-663`). Both `persistence.location` keys, as in all-Docker (`setup:510-515`, `setup:676-681`). `files.campus-database-password` and `files.kestra-database-password`, which join `generated` as in all-Docker (`setup:728-730`). `migrationRole` and `files.postgres-migrator` (`setup:784-804`). `workerHosts` and `workerBindAddresses.N`. | URL defaults `postgresql://application-postgres:5432` and `postgresql://kestra-postgres:5432` (`all-docker.json:118`, `all-docker.json:156`). Four `files.*` keys of the server certificates. |
| Local Redis           | `services.redis.operator`. `services.redis.persistence.location`. `files.redis-password`, which joins `generated`. `workerHosts` and `workerBindAddresses.N`.                                                                                                                                                                                                                                    | URL default `rediss://redis:6379`: the Compose service `redis` (`ar:265`), with the TLS scheme of `dep:308-317`. `files.redis-certificate` and `files.redis-private-key`.                     |
| District Kestra       | `files.kestra-certificate` and `files.kestra-private-key`.                                                                                                                                                                                                                                                                                                                                       | `services.kestra.operator`. `files.kestra-auth`, which leaves `generated` (`setup:725`). Q3 answer 1 adds `files.worker-dispatch`, which leaves `generated` (`setup:724`).                    |

The added `files.*` keys use the existing prompt template (`setup:763-771`). A local service keeps its capacity and operator questions with their defaults (`setup:516-528`).
For a local PostgreSQL pair the flow writes the entries of `ap:71-91` to `runtime/operator.json` (`setup:1060-1061`). `database-provision` reads them (`ar:290-321`, `deployment/postgres/cli.mjs:81-91`).

## 4. Worker hosts

- The contract asks for a positive count (`readme:60`, `dep:186`). Hybrid sets no minimum. One host is not distributed (`dep:275-276`).
- With one host the renderer keeps the workers in the controller project (`hr:457-460`). It writes no worker fragment (`hr:623-639`) and needs no bind address (`hr:609-614`). `hr:176-180` and `hr:184-191` apply to more hosts only.
- One host per combination: A ran in the Docker integration. B and D fail at run time (fact K). C fails at startup until R3 (fact T) and has no test. E has unit tests only.
- Guided setup refuses one host (`setup:536-537`), and the guide says so (`guide:71`).
- C needs one host (fact R). E needs one host (`hr:176-180`). No owner answer covers a one-host hybrid layout. Q1 asks it.

## 5. Checks and secrets

| Choice                   | Preflight checks                                                                                              | Secret files                                                                                                                                                                                                                   | Operator file entries                                                                      |
| ------------------------ | ------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------ |
| District PostgreSQL pair | `external-applicationDatabase` and `external-kestraDatabase` (`pre:397-407`)                                  | The operator supplies both passwords and `postgres-migrator` (`setup:763-771`, `setup:796-804`).                                                                                                                               | `runtime/operator.json` holds the migration role and password reference (`setup:784-795`). |
| Local PostgreSQL pair    | No external check. `host-memory` (`pre:294-309`) and `storage-capacity` (`pre:320-348`) count both databases. | The installer creates both passwords (`sec:101-106`). P1 creates both administrator passwords and `postgres-migrator`, as `ap:53-70`. The renderer requires them (`hr:404-418`). The operator supplies four certificate files. | `runtime/operator.json` adds the administration entries of `ap:71-91`.                     |
| District Redis           | `external-redis` (`pre:408-409`)                                                                              | The operator supplies `redis-password`.                                                                                                                                                                                        | None                                                                                       |
| Local Redis              | No external check. `host-memory` counts Redis.                                                                | The installer creates `redis-password` (`sec:101-106`). The operator supplies two certificate files. R3 also stages the Redis endpoint CA, `district-ca` (`hybrid.json:227-232`), in `redis`.                                  | None                                                                                       |
| District Kestra          | `external-kestra` (`pre:410-423`)                                                                             | The operator supplies `kestra-auth`, a JSON file (`kreadme:60-71`). Q3 answer 1 adds `worker-dispatch`.                                                                                                                        | None                                                                                       |
| Local Kestra             | No external check                                                                                             | The installer creates `kestra-auth` (`sec:107-114`).                                                                                                                                                                           | None                                                                                       |
| One worker host          | No change                                                                                                     | No change                                                                                                                                                                                                                      | `operator.json` holds no `workerBindAddresses` (`setup:541-556`).                          |

The preparation routing stays (`orch:1028-1035`). A local Kestra runs `prepareHybrid`, and a district Kestra runs `prepareSecrets`.
A local pair always has a local Kestra (`hr:181-183`). So `prepareHybrid` owns the P1 files. The plan adds no check kind. `preflight.mjs` and `secrets.mjs` stay unchanged.

## 6. Guides

`docs/install/existing-services.md` must state the following for A, B, C, and E:

- Intro (`guide:3-5`) and layout row (`guide:33`): the district operates an NFS export. It also operates one or more of PostgreSQL, Redis, and Kestra.
- "Which services can be your own" (`guide:65-80`): one row for each choice, with the PostgreSQL pair as one row. C and E run the workers on the controller. A and B need two or more worker hosts.
  The section lists A, B, C, and E, and each refused combination with its text X1 to X4. B, C, and E keep the untested statement of `guide:80`.
- What you need (`guide:84-97`): the PostgreSQL and Redis rows apply to district services. C and E need no worker host. B adds a Kestra row: Kestra Open Source 1.3.37 (`kreadme:3`, `kreadme:14`).
- Step 2 (`guide:203-252`): a local service gets a certificate for its Compose name: `application-postgres`, `kestra-postgres`, `redis`, or `workers`. B skips the `kestra` certificate.
  The operator creates passwords for district services only. B adds `kestra-auth`, and Q3 answer 1 adds `worker-dispatch`.
- Step 3 (`guide:254-300`) applies with district PostgreSQL. Step 4 (`guide:302-335`) applies with district Redis.
- A new step for B prepares the district Kestra. It names the dispatch secret, worker URL, and trust settings (`kreadme:78-83`). It also names the Kestra user (`kreadme:60-71`) and the internal storage of the Kestra team (`readme:93`).
- Step 5 (`guide:337-368`) applies to A, B, C, and E. B skips the `kestra-internal` directory. C and E export to the controller only.
- Step 6 (`guide:370-399`) and Step 9 (`guide:471-512`) apply to A and B only.
- Step 8 (`guide:409-469`) adds the three questions and the rows of the Decide 3 tables. C and E answer `https://workers:3001` for the worker endpoint (`hybrid.json:116`).
- Troubleshooting (`guide:557-588`) names the combinations of each entry. B adds an entry for the `external-kestra` check.

In `docs/install/single-server.md` only the layout row (`docs/install/single-server.md:29`) changes, to match `guide:33`. No step changes, because all-Docker stays unchanged.
`docs/install/kubernetes.md:31` holds the same row and changes with it.

## 7. Tests

`setup.test.mjs` runs in `deployment:installer-test` (`deployment/project.json:9-16`):

- The default path: `st:205-268` also asserts that the placement and storage kinds of the four services equal `hybrid.json`.
- B, C, and E each get one test of `configure`, `parseDeploymentConfig`, and `renderHybrid`, as `st:229-237`. Each test asserts the placements, the host count, and the keys of Decide 3.
- The C test also asserts the `--tls` probe of R3 in `redis`.
- X1 to X4 each get one test. Each test asserts the exact text, and that no `workerHosts` or `services.*.url` question ran.
- E asserts the administration entries of `runtime/operator.json`.
- A one-host `runSetup` test beside `st:493` asserts that no `workersReady` question runs.

`render.test.mjs` runs in `deployment:profiles-test` (`deployment/project.json:160-167`):

- R1: a local Redis with two hosts throws the N1 text. `ht:176-209` moves to one host.
- R2: E without a Google connection gives the controller workers the `egress` network.
- R3: C with one host renders `redis` and `workers` in the controller project. The `redis` probe uses TLS. Card R3 lists each assertion.

P1 adds a test to `deployment/profiles/hybrid/prepare.test.mjs`: a local pair creates and keeps the three files. Today `deployment/profiles/hybrid/prepare.test.mjs:140-181` prepares a local pair without them.

The CI hybrid qualification runs A with two worker hosts today. `api-e2e/hybrid-cli.test.mjs:333-398` starts from `hybrid.json` and keeps its placements.
The lifecycle run asserts two hosts (`deployment/installer/hybrid-lifecycle-integration.mjs:225-227`). The workflow runs both (`.github/workflows/phase-3-profile-check.yml:270-272`, `.github/workflows/phase-3-profile-check.yml:300-302`).
B, C, and E stay unqualified. The plan adds no qualification run (`AGENTS.md:30`).

## 8. Owner questions

1. Q1. One-host hybrid layout. C and E need one worker host (Decide 4). Guided setup accepts two or more today (`setup:536-537`).
   - Answer 1, recommended: offer one host for C and E only. The workers run on the controller. The operator then picks one, several, or all district services.
   - Answer 2: also offer one host for A. `workerHosts` then accepts 1, and B needs a new refusal (fact K).
   - Answer 3: offer no one-host layout. Guided setup offers A and B only. R2, R3, P1, and S1 drop, and S2 asks the Kestra question alone.
   - R2, R3, P1, and S1 wait for this answer.
2. Q2. N1 now. The plan records the rule without a schedule (`plan:3849`, `plan:3852`).
   - Answer 1, recommended: card R1 builds N1. The renderer then matches the refusal of guided setup.
   - Answer 2: not now. Guided setup still refuses C with two hosts. A hand-written configuration still renders it (`ht:176-209`).
   - R1 waits for this answer.
3. Q3. Worker dispatch secret of a district Kestra. The flows read that secret (`kreadme:78-81`). The installer creates it during preparation (`sec:98-100`).
   - Answer 1, recommended: the operator creates `worker-dispatch` in guide Step 2 and gives it to the Kestra team. Guided setup asks for its file.
     Preparation keeps an existing file (`sec:54-72`). The district passwords take the same path (`guide:242-252`).
   - Answer 2: the installer creates it as today. The guide tells the operator to give `private/worker-dispatch` to the Kestra team after installation. Jobs fail until the team adds it.
   - S2 waits for this answer.
4. Q4. Kubernetes guided setup (Decide 2).
   - Answer 1, recommended: no Kubernetes change in this plan.
   - Answer 2: a separate design adds the choice and the `externalEgress` questions that `kr:185-186` requires.
   - No card waits. Answer 2 starts a new design card.

## Card plan

Four surfaces carry the cards. The renderer owns `hr`, `ht`, and `hreadme`. The preparation helper owns `hp` and its tests. The guided setup flow owns `setup` and `st`. The guide owns `docs/install/`.

The preflight checks need no card (Decide 5). Each drafted string waits for the owner's approval before its release. The eng-lead asks Q1 to Q4 and the strings in one message.

1. R1. Hybrid renderer refuses a local Redis with distributed workers. Profile `platform`.
   - Scope: `hr:169-192` adds the N1 rule with the text `Distributed workers require district Redis. Worker hosts cannot reach a local Redis.` `ht:176-209` moves to one host. `hreadme:13` names the one-host limit.
   - Acceptance: `npm exec nx run deployment:profiles-test` passes. A new test throws the exact text for a local Redis with two hosts. A local Redis with one host renders `redis`.
   - Waits for Q2 answer 1. Depends on no card. Strings: the N1 text. Collides with R2 and R3 in `hr` and `ht`.
2. R2. Hybrid renderer connects the controller workers to a district Redis. Profile `platform`.
   - Scope: `hr:443-447` also adds `egress` to the controller workers for a district Redis. Today only the Google connection (`hr:442`) or a district application database adds it. E in phase 1 or 2 has no Google connection (`setup:693`).
   - Acceptance: `deployment:profiles-test` passes. A test of E without a Google connection finds `egress` in the worker networks.
   - Waits for Q1 answer 1 or 2. Depends on R1 when R1 runs. Strings: none. Collides with R1 and R3 in `hr` and `ht`.
3. R3. Hybrid renderer probes a local Redis over TLS. Profile `platform`.
   - Scope: for a Redis endpoint with TLS, the local Redis branch (`hr:264-288`) replaces the probe of `ar:278-287`.
     The new probe runs `redis-cli` with `--tls`, `--cacert`, `--sni`, `-h 127.0.0.1`, and the endpoint port, as `kr:652` does.
     It keeps `REDISCLI_AUTH` and `grep -qx PONG` (`ar:281`) and takes the CA path of `kr:102-105`.
     For `private-ca` the branch adds `caReference(services.redis)` (`hr:53-57`) to the `redis` secrets. `stageRuntimeFiles` stages it for user ID 1000 (`hr:476`, `ar:578-593`).
     With `tls-auth-clients no` (`deployment/redis/runtime.mjs:55`) the probe needs no client certificate.
   - Acceptance: `deployment:profiles-test` passes. A new test renders C with one host, the endpoint `rediss://redis:6379`, and the TLS of `hybrid.json:227-232`.
     The `redis` probe holds `--tls`, `--cacert /run/secrets/district-ca`, `--sni redis`, `-h 127.0.0.1`, and `-p 6379`.
     `mounted(compose, 'redis')` (`ht:17-26`) holds `redis-password`, `redis-certificate`, `redis-private-key`, and `district-ca`.
     `api.depends_on.redis.condition` stays `service_healthy`. `renderRedis` (`deployment/redis/runtime.mjs:22-59`) of the same configuration writes `port 0` and `tls-port 6379`.
   - Acceptance, other layouts: a `system-ca` endpoint gives `--cacert /etc/ssl/certs/ca-certificates.crt` and stages no CA. `hybrid.json` still renders no `redis` service (`hr:260-263`).
     No file in `deployment/profiles/all-docker/` changes. All-Docker keeps TLS mode `disabled` (`all-docker.json:195-197`) and the probe of `ar:278-287`.
   - Waits for Q1 answer 1 or 2. Depends on R2, which edits the same files. Strings: none. Collides with R1 and R2 in `hr` and `ht`.
4. P1. Hybrid preparation creates the credentials of a local PostgreSQL pair. Profile `platform`.
   - Scope: `prepareHybrid` (`hp:66-275`) creates `application-postgres-admin-password`, `kestra-postgres-admin-password`, and `postgres-migrator` for a local pair, with the checks of `ap:53-70`. `deployment/installer/README.md:83` names the local pair.
   - Acceptance: `deployment:profiles-test` passes. A local pair creates the three files with mode 0600. A second run keeps their bytes. A district pair creates none.
   - Waits for Q1 answer 1 or 2. Depends on no card. Strings: none, because it reuses the text of `ap:66-68`. Collides with no card.
5. S1. Guided setup asks for district PostgreSQL and district Redis. Profile `platform`.
   - Scope: questions 1 and 2, X1, X4, and the one-host path. The local service edits of Decide 3, with their generated passwords, URL defaults, and skipped questions. The `runtime/operator.json` entries of a local pair. `runSetup` skips the worker pause with one host. Tests in `st`.
   - Acceptance: `npm exec nx run deployment:installer-test` passes. The default answers reproduce the placement and storage kinds of `hybrid.json`. C and E pass `parseDeploymentConfig` and `renderHybrid`. The C render holds the `--tls` probe of R3.
     X1 and X4 print their exact texts, and no `workerHosts` question runs. A one-host `runSetup` asks no `workersReady` question.
   - Waits for Q1 answer 1 or 2. Depends on P1, R2, and R3. E needs P1 and R2 to install. C needs R3 to start.
     Strings: prompts 1 and 2, X1, and X4. Collides with S2 in `setup` and `st`.
6. S2. Guided setup offers a district Kestra. Profile `platform`.
   - Scope: question 3, X2, X3, the district Kestra edits, `files.kestra-auth`, and with Q3 answer 1 `files.worker-dispatch`. Tests in `st`. Under Q1 answer 3, X2 and X3 drop.
   - Acceptance: `deployment:installer-test` passes. B passes `parseDeploymentConfig` and renders no `kestra` service, as `ht:157-174` does.
     The run asks `files.kestra-auth` and no `files.kestra-certificate`. X2 and X3 print their exact texts before any `workerHosts` question.
   - Waits for Q3. Depends on S1, or on no card under Q1 answer 3. Strings: prompt 3, X2, and X3. Collides with S1 in `setup` and `st`.
7. G1. The existing-services guide offers the district service choice. Profile `tech-writer`.
   - Scope: Decide 6 in `guide`, and the layout rows of `docs/install/single-server.md:29` and `docs/install/kubernetes.md:31`.
   - Acceptance: the guide quotes each released prompt and refusal exactly. Its table lists A, B, C, E, and each refused combination. Each step names its combinations. `npm exec nx format:check` passes.
   - Depends on every installer card that runs, and on the owner's approval of their strings. Collides with no card.

## Risks

- Only A has run. B, C, and E reach operators without a qualification run.
- C fails at startup until R3 lands (fact T). No container has run the TLS probe of R3.
- B depends on Kestra flow settings that the district applies by hand (`kreadme:78-83`). No test runs them.
- P1 adds preparation code to the hybrid profile. All-Docker runs the same steps today (`ap:53-91`).
