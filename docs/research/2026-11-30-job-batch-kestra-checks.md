# Job batch Kestra checks and the batch runner measurement

Status: measured record, 2026-11-30. Card P1 of the job fan-out addendum.
Source: `docs/superpowers/specs/2026-11-29-job-fan-out-fan-in-design.md`, sections 5, 12.1, 16, and 17.

This record answers questions Q1 to Q4 of card P1 and measures one batch runner proxy.
It changes no product code, flow, profile, or installer file.

## Environment

| Item                    | Value                                                                                                                                                                                 |
| ----------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Host                    | WSL2, kernel 6.18.33.2-microsoft-standard-WSL2, 32 logical CPUs, 23 GiB RAM                                                                                                           |
| Docker Engine           | 29.8.0                                                                                                                                                                                |
| Docker Compose          | 5.5.1                                                                                                                                                                                 |
| Kestra                  | `docker.io/kestra/kestra@sha256:c9e6551c671d8e13274b85f3ccafb945065b8e35e33cf2ea3eeff817d52e7114`, version 1.3.37, no plugins. The pinned digest of `deployment/kestra/runtime.json`. |
| Kestra PostgreSQL       | `postgres@sha256:4ef4dbc939d61acea57712655ddb4b4ab27419c913f94cca0cd57cb3ea3c2280`                                                                                                    |
| Stub and proxy Node     | `node@sha256:244cc2b53f46f9e876304391d17682b0ddae9ac33491f4857e25e35a36ba7995`, Node 24.19.0 on Alpine 3.23. The base image of `deployment/images/worker.Dockerfile`.                 |
| Kestra container limits | 2.0 CPUs and 2048 MiB. The `kestra` placement of `deployment/examples/all-docker.json`.                                                                                               |
| Stub container          | One Node process, no CPU or memory limit.                                                                                                                                             |
| Worker resource default | 500 millicores and 512 MiB (`deployment/profiles/all-docker/render.mjs:50-66`).                                                                                                       |

`$P1` names the profile scratch folder of this card. The hand-off lists its absolute path.
The commands below use `$P1` and an `$ORIGIN` value that the `docker compose port` command prints.

The throwaway flow `$P1/flow.yaml` has one task.
The task copies the request task of `deployment/kestra/device-update.yaml:25-52`: `io.kestra.plugin.core.http.Request`, `timeout: PT1H`, `connectTimeout: PT3S`, `readIdleTimeout: PT1H`, the constant retry of `PT5S` with `maxAttempts: 3`, and the bearer secret header.
The URI is the stub `/hold` path.
The stub `$P1/stub.mjs` holds each request open for `HOLD_MS` and appends one JSON line to `$P1/out/requests.jsonl`.

The measurement stack starts with this command:

```bash
docker compose --env-file "$P1/compose.env" -f "$P1/compose.yaml" up -d
```

Each run recreates only the Kestra container, so the flow and the PostgreSQL queue stay:

```bash
WORKER_THREADS=<n> docker compose --env-file "$P1/compose.env" -f "$P1/compose.yaml" up -d --force-recreate --no-deps kestra
ORIGIN="http://127.0.0.1:$(docker compose --env-file "$P1/compose.env" -f "$P1/compose.yaml" port kestra 8080 | sed 's/.*://')"
```

## Q1. Does a running `Request` task hold one Kestra worker thread?

### Commands

```bash
WORKER_THREADS=4 docker compose --env-file "$P1/compose.env" -f "$P1/compose.yaml" up -d --force-recreate --no-deps kestra
node "$P1/driver.mjs" --origin "$ORIGIN" --scenario q1-threads-4 --count 16 --start-concurrency 16 --hold-ms 15000 --poll-concurrency 8
docker compose --env-file "$P1/compose.env" -f "$P1/compose.yaml" logs kestra | grep "Worker started"

WORKER_THREADS=8 docker compose --env-file "$P1/compose.env" -f "$P1/compose.yaml" up -d --force-recreate --no-deps kestra
node "$P1/driver.mjs" --origin "$ORIGIN" --scenario q1-threads-8 --count 16 --start-concurrency 16 --hold-ms 15000 --poll-concurrency 8
docker compose --env-file "$P1/compose.env" -f "$P1/compose.yaml" logs kestra | grep "Worker started"
```

`driver.mjs` starts 16 executions with 16 parallel API calls, waits for every execution to reach a terminal state, and writes `$P1/out/<scenario>.json`.

### Numbers

| Measurement                           | 4 worker threads                  | 8 worker threads                  |
| ------------------------------------- | --------------------------------- | --------------------------------- |
| Worker log line                       | `Worker started with 4 thread(s)` | `Worker started with 8 thread(s)` |
| Executions started                    | 16                                | 16                                |
| Executions that reached `SUCCESS`     | 16                                | 16                                |
| Stub requests                         | 16                                | 16                                |
| Duplicate run IDs                     | 0                                 | 0                                 |
| Maximum requests in flight            | 4                                 | 8                                 |
| Start waves                           | 4 waves of 4                      | 2 waves of 8                      |
| Wave start intervals                  | 15,044, 15,029, 15,022 ms         | 15,076 ms                         |
| Task wait at the stub                 | 15,000 to 15,005 ms               | 14,999 to 15,001 ms               |
| First task start after the first POST | 2,685 ms                          | 3,350 ms                          |
| Last task start after the first POST  | 47,780 ms                         | 18,426 ms                         |

The per-execution rows of the 4-thread run:

| #   | Task start, ms after the first POST | Queue delay, ms | Wait, ms |
| --- | ----------------------------------- | --------------- | -------- |
| 1   | 2685                                | 2685            | 15005    |
| 2   | 32758                               | 32758           | 15001    |
| 3   | 32758                               | 32757           | 15000    |
| 4   | 2685                                | 2684            | 15005    |
| 5   | 32758                               | 32757           | 15001    |
| 6   | 47780                               | 47779           | 15002    |
| 7   | 17730                               | 17728           | 15003    |
| 8   | 32758                               | 32756           | 15001    |
| 9   | 17730                               | 17728           | 15003    |
| 10  | 47781                               | 47779           | 15002    |
| 11  | 47781                               | 47779           | 15002    |
| 12  | 2685                                | 2683            | 15004    |
| 13  | 47781                               | 47779           | 15002    |
| 14  | 17729                               | 17726           | 15003    |
| 15  | 17729                               | 17726           | 15003    |
| 16  | 2685                                | 2682            | 15005    |

### Answer

Yes. A running `Request` task holds one Kestra worker thread for its whole wait.

With 4 threads, only 4 of the 16 stub requests were in flight at any moment.
The fifth request started 15,044 ms after the first wave, when a thread freed.
The task wait equals the stub hold of 15,000 ms.
With 8 threads, 8 requests ran at once and the second wave started 15,076 ms later.
A non-blocking task would have started all 16 requests at once in both runs.

## Q2. Do extra executions wait in Kestra and start as threads free?

### Commands

```bash
WORKER_THREADS=4 docker compose --env-file "$P1/compose.env" -f "$P1/compose.yaml" up -d --force-recreate --no-deps kestra
node "$P1/driver.mjs" --origin "$ORIGIN" --scenario q2-threads-4 --count 12 --start-concurrency 16 --hold-ms 15000 --poll-concurrency 8
```

### Numbers

| Measurement                           | Value                                                     |
| ------------------------------------- | --------------------------------------------------------- |
| Worker log line                       | `Worker started with 4 thread(s)`                         |
| Executions started                    | 12                                                        |
| Start waves                           | 3 waves of 4                                              |
| First task start after the first POST | 2,137 ms                                                  |
| Last task start after the first POST  | 32,202 ms                                                 |
| Wave start intervals                  | 15,044 ms and 15,021 ms                                   |
| Execution state `RUNNING`             | 1,152 to 1,646 ms after the first POST, all 12 executions |
| Task wait at the stub                 | 14,999 to 15,003 ms                                       |
| Executions that reached `SUCCESS`     | 12                                                        |
| Duplicate run IDs                     | 0                                                         |
| Missing run IDs                       | 0                                                         |

| #   | Task start, ms after the first POST | Queue delay, ms | Wait, ms |
| --- | ----------------------------------- | --------------- | -------- |
| 1   | 2137                                | 2137            | 15002    |
| 2   | 32202                               | 32201           | 15001    |
| 3   | 2137                                | 2136            | 15002    |
| 4   | 17181                               | 17180           | 14999    |
| 5   | 32202                               | 32201           | 15001    |
| 6   | 32202                               | 32200           | 15001    |
| 7   | 17181                               | 17179           | 14999    |
| 8   | 2137                                | 2135            | 15003    |
| 9   | 17181                               | 17179           | 14999    |
| 10  | 32202                               | 32200           | 15002    |
| 11  | 17181                               | 17178           | 14999    |
| 12  | 2137                                | 2134            | 15001    |

### Answer

Yes. The extra executions wait in Kestra and their tasks start as worker threads free.

All 12 executions reached the `RUNNING` state within 1.65 s.
Their tasks waited in the Kestra worker queue.
The second wave started about 15.0 s after the first wave, and the third wave started about 30.0 s after it.
Each extra wave waited one hold time for a free worker thread. That is the queue delay of section 5.

## Q3. 200 executions started within 10 seconds

### Commands

```bash
HOLD_MS=2000 docker compose --env-file "$P1/compose.env" -f "$P1/compose.yaml" up -d --no-deps stub
WORKER_THREADS=8 docker compose --env-file "$P1/compose.env" -f "$P1/compose.yaml" up -d --force-recreate --no-deps kestra
node "$P1/driver.mjs" --origin "$ORIGIN" --scenario q3-200-executions --count 200 --start-concurrency 32 --hold-ms 2000 --poll-concurrency 8 --timeout-ms 600000
```

The driver sends 200 start calls with 32 calls in flight, samples `GET /api/v1/main/executions?size=1` every 250 ms, and samples `docker stats --no-stream` every 500 ms plus the command time.

### Numbers

| Measurement                           | Value                                                                     |
| ------------------------------------- | ------------------------------------------------------------------------- |
| Executions started                    | 200                                                                       |
| Start span, first POST to last answer | 5,242 ms                                                                  |
| First POST                            | 2026-11-30T08:44:20.146Z                                                  |
| Last start answer                     | 2026-11-30T08:44:25.388Z                                                  |
| Executions that reached `SUCCESS`     | 200                                                                       |
| Stub requests                         | 200                                                                       |
| Unique run IDs                        | 200                                                                       |
| Duplicate run IDs                     | 0                                                                         |
| Missing run IDs                       | 0                                                                         |
| Maximum requests in flight            | 8                                                                         |
| Start waves                           | 25 waves of 8                                                             |
| Wave start intervals                  | 2,018 to 2,099 ms, median 2,023 ms                                        |
| Task wait at the stub                 | 1,998 to 2,004 ms                                                         |
| First task start after the first POST | 6,442 ms                                                                  |
| Last task start after the first POST  | 55,082 ms                                                                 |
| Last execution end                    | 57,829 ms after the first POST                                            |
| Execution state `RUNNING`             | 3,437 to 5,235 ms after the first POST, all 200 executions                |
| API latency samples                   | 215                                                                       |
| API latency p50, p95, and maximum     | 4 ms, 54 ms, and 452 ms                                                   |
| API answers slower than 1 s           | 0                                                                         |
| Kestra memory, 30 samples             | 439.8 to 667.5 MiB of the 2048 MiB limit                                  |
| Kestra CPU, 30 samples                | average 76.96%, maximum 203.31% of the 2 CPU limit                        |
| Kestra start time of the run          | 2026-11-30T08:44:19Z, from the `Worker started with 8 thread(s)` log line |

The start time of each execution is in Appendix B.
Each row names the execution ID, the POST start and accepted times, the task start time, and the queue delay.

### Answer

Yes. Every execution ran once, none was lost or duplicated, and the API and the executor stayed responsive.

The 200 start calls completed in 5,242 ms, below the 10 s limit.
All 200 executions reached `SUCCESS` with one stub request each.
No run ID is missing or duplicated.
The worker ran 25 waves of 8, and the wave interval stayed between 2,018 ms and 2,099 ms.
The API answered every sample below 453 ms.
Kestra used at most 667.5 MiB of 2048 MiB and at most 203.31% of 2 CPUs.

## Q4. The worker thread setting and where the all-Docker profile passes it

### Commands

```bash
docker compose --env-file "$P1/compose.env" -f "$P1/compose.yaml" --profile tools up --no-deps kestra-help
docker compose --env-file "$P1/compose.env" -f "$P1/compose.yaml" logs kestra-help | grep -A3 "worker-thread"
docker compose --env-file "$P1/compose.env" -f "$P1/compose.yaml" logs kestra | grep "Worker started"
```

### Numbers

The pinned image's help prints:

```text
--worker-thread=<workerThread>
  the number of worker threads, defaults to eight
  times the number of available processors. Set it
  to 0 to avoid starting a worker.
  Default: 256
```

The help container had no CPU limit, so 256 is eight times the 32 processors of this host.
The log lines in the runs of Q1 and Q3 match the flag:

```text
Worker started with 8 thread(s)
Worker started with 4 thread(s)
Executor started with 4 thread(s)
```

### Answer

The setting is `--worker-thread` on the `server standalone` command of the pinned image.
The default is eight times the number of available processors.
The value 0 starts no worker.

The all-Docker profile starts Kestra at `deployment/profiles/all-docker/render.mjs:399-401`.
That command array ends with `exec docker-entrypoint.sh server standalone --config /run/kestra-runtime/application.yaml`.
Card B7 adds `--worker-thread <n>` to that array. It then passes through the image entrypoint to the server.

Not measured: a configuration-file property form of the same setting.
The pinned image's help documents the command-line flag, and this record tests only that form.

## The batch runner proxy

### Commands

```bash
VALUE_LENGTH=56 node "$P1/gen-input.mjs" "$P1/out/batch-input.json"
docker compose --env-file "$P1/compose.env" -f "$P1/compose.yaml" --profile tools up --force-recreate --no-deps proxy
docker compose --env-file "$P1/compose.env" -f "$P1/compose.yaml" logs --no-log-prefix proxy
```

The proxy runs in the `node@sha256:244cc2b53f46f9e876304391d17682b0ddae9ac33491f4857e25e35a36ba7995` image, which is the base image of the worker.
It reads `$P1/out/batch-input.json`, holds 1,000 item states, and writes `$P1/out/batch-result.json` once per round for 4 rounds.
It reports `process.resourceUsage().maxRSS`, `process.cpuUsage()`, and the byte sizes.

The input is 1,008,731 bytes with 1,000 items.
Each result file is 1,153,787 bytes.
The command ran three times.

| Run | Peak RSS                 | RSS over the Node baseline | CPU, user plus system | Wall time |
| --- | ------------------------ | -------------------------- | --------------------- | --------- |
| 1   | 65,900,544 B (62.85 MiB) | 14,905,344 B (14.22 MiB)   | 20.9 ms               | 24.8 ms   |
| 2   | 65,740,800 B (62.70 MiB) | 14,913,536 B (14.22 MiB)   | 19.1 ms               | 16.7 ms   |
| 3   | 65,470,464 B (62.44 MiB) | 14,405,632 B (13.74 MiB)   | 20.7 ms               | 31.3 ms   |

Node reports v24.19.0.
The baseline RSS is 50.8 to 51.1 MiB.
Run 1 holds the peak.

## The installer formula of section 12.1

The formula is `max(2, min(floor((memoryLimitMiB - 256) / 32), floor(cpuLimitMillis * 8 / 1000), 32))`.

For the all-Docker default of 512 MiB and 500 millicores:

- Memory term: `floor((512 - 256) / 32) = floor(256 / 32) = 8`.
- CPU term: `floor(500 * 8 / 1000) = floor(4) = 4`.
- `min(8, 4, 32) = 4`. `max(2, 4) = 4`.

The measurement supports both terms.

- Memory: one batch adds 13.74 to 14.22 MiB over the Node baseline.
  The formula reserves 32 MiB per batch.
  Eight batches add `8 * 14.22 = 113.76 MiB`.
  With the 50.8 MiB baseline, the total is `164.56 MiB`, below 512 MiB.
  Even with the full 62.85 MiB process peak for each batch, four batches use `4 * 62.85 = 251.4 MiB`.
  That is below the 256 MiB above the fixed base.
- CPU: one batch uses 19.1 to 20.9 ms of CPU for 4 rounds.
  Four batches that run one burst together use `4 * 20.9 = 83.6 ms`.
  The 500 millicore limit allows 500 ms of CPU per second.

Result: keep the formula. The value stays 4 at the all-Docker default.
The 32 MiB per batch term is conservative against the measured 14.22 MiB increment.
The CPU term is conservative against the measured 20.9 ms per batch.
The memory term gives 8 and the CPU term gives 4 at the default resources.
The CPU term binds, and the value is 4.

Not measured: the memory and the CPU of the real batch runner with the Google client, the storage client, and the worker code.
The proxy measures the JSON and file work of one batch only.

## Not measured

- The real worker process. The proxy has no Google client, storage client, TLS buffers, or worker framework.
- Four batches in one worker process. The proxy is one process with one batch.
- Kestra with the 512 MiB and 500 millicore service default. The run used the example's 2048 MiB and 2000 millicores.
- More than 200 executions in one burst.
- The default worker thread count at 2 CPUs. All runs set `--worker-thread`.
- The split between the Kestra queue wait and the executor poll before `RUNNING`. The record measures only their total of 3.4 to 5.2 s.
- A configuration-file form of the worker thread setting.
- Restart, recovery, and at-least-once behavior. The 200-execution run had no worker or server failure.
- The executor thread count. The log reports 4 executor threads on every start, and this record does not vary it.
- The DNS and TLS phases of the request. The stub is plain HTTP on the compose network.

## Teardown

Acceptance 4 is not met. The safety guard blocked the teardown command in the worker session.
The block message names `docker compose ... down (container lifecycle)`.
The command was not retried, because the card forbids a second route to a blocked command.

The containers `p1kestra-kestra`, `p1kestra-stub`, and `p1kestra-postgres` remain up after this run.
The reviewer or the owner runs this command once to remove them:

```bash
docker compose --env-file "$P1/compose.env" -f "$P1/compose.yaml" --profile tools down --volumes --remove-orphans
```

After that command, `docker ps` shows no `p1kestra` container.

## Appendix A. Files in the scratch folder

The flow, the stub, the driver, and the proxy stay in the profile scratch folder.
The hand-off lists their absolute paths.
They are not committed.

## Appendix B. Start time of each of the 200 executions

`post_start_epoch_ms` is when the driver sent the start call.
`post_accepted_epoch_ms` is when the API answered the call.
`task_start_epoch_ms` is when the stub received the task request.
`queue_delay_ms` is `task_start_epoch_ms - post_start_epoch_ms`.

```csv
index,execution_id,post_start_epoch_ms,post_accepted_epoch_ms,task_start_epoch_ms,queue_delay_ms,state
1,5YsdYxO6MxPQoiJLXaMBYk,1796028260146,1796028264319,1796028266589,6443,SUCCESS
2,1qwOTe72hzbtrpBuZXOx8N,1796028260147,1796028264328,1796028274798,14651,SUCCESS
3,2fydjXStreCevZ507CfF16,1796028260147,1796028264210,1796028266588,6441,SUCCESS
4,4zHPobdlZLDwbAwDARPuQu,1796028260147,1796028264325,1796028284922,24775,SUCCESS
5,4EX15g5oIckfzb5hWoAJX9,1796028260147,1796028264288,1796028268688,8541,SUCCESS
6,2ioGF8GT1dp86qDF33OZyk,1796028260148,1796028264326,1796028284921,24773,SUCCESS
7,2pJ8jdpsCLqKeKYwzmT0LS,1796028260148,1796028264323,1796028276818,16670,SUCCESS
8,QHyvIHfGdq13COUvDwJ6k,1796028260148,1796028264327,1796028276817,16669,SUCCESS
9,13rXe8FlTKvliZq0fPiuaD,1796028260148,1796028264329,1796028274796,14648,SUCCESS
10,4wSYhZAjjpD9gixE92Lhqy,1796028260148,1796028264286,1796028266588,6440,SUCCESS
11,3DWJa17h8dw1DwSd6tuNPk,1796028260149,1796028264329,1796028272738,12589,SUCCESS
12,6gLnQQGZqpdUqGeErOZinF,1796028260149,1796028264327,1796028270713,10564,SUCCESS
13,5O9I2imBIaLaRvo2iDBfrt,1796028260149,1796028264329,1796028284921,24772,SUCCESS
14,CcVTM25O0hUliKT68TKTd,1796028260149,1796028264325,1796028276818,16669,SUCCESS
15,2KChnntlFTC3IH2EWsJyy4,1796028260149,1796028264320,1796028272740,12591,SUCCESS
16,7VXi0KtMQ3RYPaNg8TurfY,1796028260149,1796028264322,1796028268689,8540,SUCCESS
17,4khCa7IaFjIkdFInMtC5Ee,1796028260149,1796028264284,1796028266589,6440,SUCCESS
18,5NvC4STK9gH6ihFyIIhK5S,1796028260149,1796028264287,1796028266588,6439,SUCCESS
19,2Shvs1ue0VDg8Ru1K8FfG2,1796028260149,1796028264323,1796028276818,16669,SUCCESS
20,9UMciA5l1PhmamN6W1U7e,1796028260149,1796028264285,1796028266588,6439,SUCCESS
21,PtJPmmekdzPhYFB8GkKcb,1796028260150,1796028264283,1796028266588,6438,SUCCESS
22,HvlGyafs41TVAqbayedKs,1796028260150,1796028264327,1796028272740,12590,SUCCESS
23,4aK7OlekiJVWmEQNjyQrqE,1796028260151,1796028264324,1796028276818,16667,SUCCESS
24,1IolKjKmhYgFD56bVtSeHI,1796028260151,1796028264328,1796028280882,20731,SUCCESS
25,56Bn8oXO9QJTeViPeJHQRi,1796028260151,1796028264286,1796028268687,8536,SUCCESS
26,7be4N4Jwi52hvswWvhIFho,1796028260151,1796028264211,1796028268688,8537,SUCCESS
27,3Kio2ZNgYsIigX2qTWx06i,1796028260151,1796028264289,1796028268688,8537,SUCCESS
28,2URtLhBQEGQl0e3vAJZtB2,1796028260151,1796028264282,1796028268688,8537,SUCCESS
29,30DkLVnDtYmJmOKuOINWjb,1796028260151,1796028264289,1796028270714,10563,SUCCESS
30,3c2IEpbDcpecj96L9xCExc,1796028260151,1796028264319,1796028266589,6438,SUCCESS
31,6sjbO3jSWR4kmuuAphzU3m,1796028260152,1796028264326,1796028280882,20730,SUCCESS
32,263S5Kv40TgDfcayx9UP68,1796028260152,1796028264322,1796028268689,8537,SUCCESS
33,3lRCXC7fQTp7s2QRhNUu5Z,1796028264210,1796028264330,1796028272738,8528,SUCCESS
34,5sP2WtFOLlVuHXZMEFWjf4,1796028264211,1796028264330,1796028311193,46982,SUCCESS
35,2r1A09lvSG3nIGnmgWbX4b,1796028264282,1796028264330,1796028286938,22656,SUCCESS
36,6WUkX9G0JOsNw48JjDzRDO,1796028264283,1796028264398,1796028282886,18603,SUCCESS
37,143vRUHbgPkpubmvtfOSEZ,1796028264285,1796028264396,1796028284921,20636,SUCCESS
38,743u6uqq7nr2sP2fwLOtIA,1796028264285,1796028264596,1796028280882,16597,SUCCESS
39,3ulcu8D3skVeMHhSQGEDk7,1796028264286,1796028264491,1796028280882,16596,SUCCESS
40,5ObjE3Cb1sMojw0IygOkj8,1796028264286,1796028264491,1796028278841,14555,SUCCESS
41,5Q4VQcduh6GL2E0G3PwjbW,1796028264288,1796028264487,1796028288953,24665,SUCCESS
42,6CqHmCscVeVNTbyovGifnV,1796028264288,1796028264583,1796028270714,6426,SUCCESS
43,3FzMdLvWbQqQlFRyBOY3KO,1796028264289,1796028264593,1796028272739,8450,SUCCESS
44,stXYa12HYPkCE7iAGIduD,1796028264290,1796028264584,1796028274799,10509,SUCCESS
45,3i0qCLQPCpZKjh1O6RzAQ8,1796028264319,1796028264582,1796028284910,20591,SUCCESS
46,1eExBLIeu1uQdvvVBL18QY,1796028264319,1796028264492,1796028278841,14522,SUCCESS
47,5cxwdk7p47fjWfiG0OA4ES,1796028264320,1796028264583,1796028288955,24635,SUCCESS
48,2NkTKZFMMLu9c7c3I4iLkD,1796028264322,1796028264397,1796028282901,18579,SUCCESS
49,TQDbp58r3c1dUI4eK6aFo,1796028264322,1796028264399,1796028270713,6391,SUCCESS
50,25nAEj6YxmZ954UiwTXm4y,1796028264323,1796028264485,1796028288953,24630,SUCCESS
51,6GubFUjMPCsI9o4k7u7clw,1796028264323,1796028264496,1796028288954,24631,SUCCESS
52,1iewFsAGGAsaEhSm1n3Gra,1796028264325,1796028264489,1796028272739,8414,SUCCESS
53,2gEEsndrqX9p07NtEQl7c6,1796028264325,1796028264496,1796028278840,14515,SUCCESS
54,3sFEWCufEaXRmlD2K6skVW,1796028264325,1796028264495,1796028272738,8413,SUCCESS
55,4XTsLk3HDiMPU6Kll71L40,1796028264326,1796028264686,1796028280882,16556,SUCCESS
56,4kUmlGCZGCqHglbYePurtz,1796028264326,1796028264399,1796028286930,22604,SUCCESS
57,7P4dZxDEpHVnrRjcCpVinu,1796028264327,1796028264495,1796028284921,20594,SUCCESS
58,2iKmPYRIzSmByCVoUeISqF,1796028264327,1796028264586,1796028282902,18575,SUCCESS
59,6cYFUKTlLB9Y48wqYLCDMl,1796028264327,1796028264489,1796028272739,8412,SUCCESS
60,5aDiEx2JnFaYitOYVCIeUv,1796028264328,1796028264490,1796028282902,18574,SUCCESS
61,7Oq2VruxhXcodniZwwyeRs,1796028264328,1796028264589,1796028284921,20593,SUCCESS
62,2KA1IGsX03P11unfgqGm61,1796028264329,1796028264484,1796028282886,18557,SUCCESS
63,6yWpkMOtZQxEvVdZUFcP3Z,1796028264329,1796028264685,1796028311192,46863,SUCCESS
64,7PzoTLdZeKnl1Gz1ZkRgXt,1796028264329,1796028264494,1796028274799,10470,SUCCESS
65,tNLfJnxflkfGObmYYrYWL,1796028264330,1796028264699,1796028311193,46863,SUCCESS
66,6Ff4WUa995P20V84fLyB6l,1796028264330,1796028264584,1796028278840,14510,SUCCESS
67,2rpQr54eJxbbvf5661GmoF,1796028264331,1796028264591,1796028286940,22609,SUCCESS
68,64rpuxhEuwqyS1131HWhiu,1796028264396,1796028264585,1796028270714,6318,SUCCESS
69,1C2SuH1Cqm8RMyfGpBF39B,1796028264397,1796028264694,1796028280863,16466,SUCCESS
70,4v4AZ65B5hQeytYikbRQ8Z,1796028264398,1796028264691,1796028280882,16484,SUCCESS
71,33Ol6NUIa9sJikzIEwQtQq,1796028264399,1796028264683,1796028282902,18503,SUCCESS
72,44KX1oOGXhC7V2Nu4RnbuQ,1796028264399,1796028264593,1796028282902,18503,SUCCESS
73,7248nwA0gWd3LzqFZ0KsbB,1796028264485,1796028264599,1796028274798,10313,SUCCESS
74,3OsHIozWyoDbWqBpwcXTCR,1796028264486,1796028264690,1796028278840,14354,SUCCESS
75,Hd4PqqTWHDaCY4elPceZq,1796028264488,1796028264592,1796028288956,24468,SUCCESS
76,3LddkyK786PECqwKSRgt6K,1796028264489,1796028264691,1796028274799,10310,SUCCESS
77,7d7QVfdFaz2G05XCGhNOrm,1796028264489,1796028264594,1796028288955,24466,SUCCESS
78,PdMbfZcEL6xKqFUUZjTzg,1796028264490,1796028264786,1796028280863,16373,SUCCESS
79,6PgOieAZytOW51Qh8O5tTY,1796028264491,1796028264688,1796028268690,4199,SUCCESS
80,79ghDKhwPqwSfq4YKCZ6IB,1796028264491,1796028264682,1796028276817,12326,SUCCESS
81,6ooXWV2cjU5gENjspe7G8m,1796028264492,1796028264700,1796028276817,12325,SUCCESS
82,A1tc7ta0yfEkYbqh37Yqa,1796028264494,1796028264693,1796028286939,22445,SUCCESS
83,69lv4nrOv2cGUCisg9ANhb,1796028264495,1796028264694,1796028274799,10304,SUCCESS
84,vsD5VHdqmnJxmdmYEqT33,1796028264495,1796028264699,1796028286940,22445,SUCCESS
85,3OYCASDOPXVaZMSG5oAurc,1796028264496,1796028264692,1796028274799,10303,SUCCESS
86,6FHJZyyX9TCcSOuMBJ0xhd,1796028264496,1796028264699,1796028286931,22435,SUCCESS
87,6l2UHOsxE6H3OFyjuTCXaU,1796028264582,1796028264782,1796028282902,18320,SUCCESS
88,oWShZsO6AzjYSprxQrkSa,1796028264583,1796028264698,1796028278841,14258,SUCCESS
89,1KGAa99xrxp6D98aAiAHty,1796028264583,1796028264793,1796028286939,22356,SUCCESS
90,4tbmdAFBGSxijrhgBFVTux,1796028264584,1796028264785,1796028270713,6129,SUCCESS
91,3kCdZC2bfRCJ9qACwfsNjW,1796028264585,1796028264782,1796028278841,14256,SUCCESS
92,2tea2rSpkYXYmw4tYWFHO4,1796028264585,1796028264786,1796028313210,48625,SUCCESS
93,2b2f9hUxshdJe2EJJhjI9z,1796028264587,1796028264701,1796028311192,46605,SUCCESS
94,GquTTak7Kh95ALcZVrmHV,1796028264589,1796028264794,1796028270713,6124,SUCCESS
95,2zAVTkgtphnp4lz6cUayma,1796028264591,1796028264797,1796028292994,28403,SUCCESS
96,1jKKxaotlL2IZZUKCAgMT7,1796028264592,1796028264884,1796028305128,40536,SUCCESS
97,5pmEfKaV2Rjx5B07e87eMS,1796028264593,1796028264701,1796028313212,48619,SUCCESS
98,3iWyFUgId9LuVgvD8asF69,1796028264593,1796028264791,1796028286939,22346,SUCCESS
99,62sMiP5GADxwwH3wgVkbX,1796028264595,1796028264795,1796028276817,12222,SUCCESS
100,yxEd7azUhrE9Awe2AF9Y9,1796028264596,1796028264792,1796028284910,20314,SUCCESS
101,2QkSPwh6tSnic48QcBEAx5,1796028264599,1796028264789,1796028278840,14241,SUCCESS
102,2EyEQgmM4eUtn9IFOCjkKs,1796028264682,1796028264787,1796028270714,6032,SUCCESS
103,1fneitAWsrgCswS3YL8rQa,1796028264683,1796028264795,1796028307151,42468,SUCCESS
104,6wfODIvHOjfi4d53UEqG2P,1796028264685,1796028264885,1796028309171,44486,SUCCESS
105,4vZBG3LcPUd0TTmHsv10Tj,1796028264686,1796028264794,1796028288956,24270,SUCCESS
106,cd84IrmqEn7codZbqM098,1796028264688,1796028264892,1796028297042,32354,SUCCESS
107,2teeiPvfQoI5S8Iwzm9Bcd,1796028264690,1796028264887,1796028301087,36397,SUCCESS
108,1iGDXac5OudRyJcA4PM6FZ,1796028264691,1796028264882,1796028290973,26282,SUCCESS
109,3POZWwdTsRIOUTDdYGH289,1796028264691,1796028264885,1796028303105,38414,SUCCESS
110,6SjbqVIAtru2aqltHsB349,1796028264692,1796028264884,1796028290973,26281,SUCCESS
111,504cPOTZjBhUhOWaziw1hY,1796028264693,1796028264891,1796028301085,36392,SUCCESS
112,6ESuJ2gkSYg1kdRRJ0rNfX,1796028264694,1796028264885,1796028311192,46498,SUCCESS
113,JGzOITqblT7ifUNAcxaC2,1796028264694,1796028264887,1796028303106,38412,SUCCESS
114,2AksVaksHtNEl2wSoyUIAn,1796028264698,1796028264890,1796028295019,30321,SUCCESS
115,4ex9Fg6XYwOC9dH5TsmnIx,1796028264699,1796028264889,1796028290973,26274,SUCCESS
116,3pBvy8h7FS8MTM3lacGWOI,1796028264699,1796028264888,1796028307150,42451,SUCCESS
117,50CbjIAnUqC9EnXdGhBDSo,1796028264699,1796028264983,1796028292994,28295,SUCCESS
118,4vuqJgAW0Flnh2D0vkFdk4,1796028264700,1796028264890,1796028301085,36385,SUCCESS
119,nUOZHPZ4TvZqP0jmuTMAp,1796028264701,1796028264896,1796028301087,36386,SUCCESS
120,7N2CNUX8Yy4NhCJDBJAc5e,1796028264701,1796028264983,1796028309172,44471,SUCCESS
121,35SMaQqK76nISiTOcbzQ9F,1796028264782,1796028264895,1796028315228,50446,SUCCESS
122,7e5nrjKouAGxg186taxJUB,1796028264782,1796028264893,1796028305129,40347,SUCCESS
123,6PCVnsiiXwwfLJ6zcub7UT,1796028264785,1796028264984,1796028292994,28209,SUCCESS
124,3DYkYNzkfVKQDjkHgnTTyk,1796028264786,1796028265004,1796028295019,30233,SUCCESS
125,4znF00sVKNHpLQVegcVhGd,1796028264786,1796028264893,1796028301086,36300,SUCCESS
126,5gVXYvTk08GsznitFBsJ5U,1796028264787,1796028264982,1796028307150,42363,SUCCESS
127,2dtfM9fg86dFe8ZFD1aFn5,1796028264790,1796028264987,1796028303105,38315,SUCCESS
128,5oaMZOtWtBTnxD5CoaBiMs,1796028264791,1796028264986,1796028315228,50437,SUCCESS
129,6NHNw5UeiZkbOYTvFE4CDw,1796028264792,1796028265084,1796028303105,38313,SUCCESS
130,kPpkiK5JlYkRioCZyqkok,1796028264793,1796028264985,1796028292995,28202,SUCCESS
131,6NHO5iT2YP8uPs1FTl6yU,1796028264794,1796028264986,1796028292995,28201,SUCCESS
132,abHv53zKpa86lYkmAeSdU,1796028264794,1796028265007,1796028301085,36291,SUCCESS
133,VStdRbHZMyejsxtdToFa3,1796028264795,1796028265005,1796028292994,28199,SUCCESS
134,4Yhhq11hZLgqTmXltsFg7Z,1796028264795,1796028265007,1796028307149,42354,SUCCESS
135,1fPgskfeUDp0wDASIynWuo,1796028264797,1796028265083,1796028315228,50431,SUCCESS
136,2pmco6MlGJe6yA6otj0rK0,1796028264883,1796028265006,1796028307151,42268,SUCCESS
137,74ipNXfGHsK8ltAdv0undH,1796028264884,1796028264984,1796028309171,44287,SUCCESS
138,eGjzQOnswtECoq894S0XE,1796028264884,1796028265006,1796028309172,44288,SUCCESS
139,1an5wFV23kET2v0aCYQyzP,1796028264885,1796028265083,1796028305128,40243,SUCCESS
140,4G1q0hzux643adVPeW8wZa,1796028264885,1796028265082,1796028297043,32158,SUCCESS
141,7Ya9hKrBAs8p23D1q8lhio,1796028264885,1796028265094,1796028305129,40244,SUCCESS
142,3ZUzk9gcOwtYtqLr7FVDdZ,1796028264887,1796028265091,1796028307149,42262,SUCCESS
143,3ZnHtcpFOqf5JGNgPJKDdO,1796028264888,1796028265002,1796028305128,40240,SUCCESS
144,30s5HVHpuY2mvw2QWVpzfD,1796028264888,1796028265007,1796028290973,26085,SUCCESS
145,3gEaNu02qqQ0ISPOqxrT1Z,1796028264889,1796028265085,1796028295019,30130,SUCCESS
146,7aBDdk0Tl6yEjEweiLkXOq,1796028264890,1796028265088,1796028290973,26083,SUCCESS
147,2EH9FiN9u0B1hjswQwWN3j,1796028264890,1796028265091,1796028290973,26083,SUCCESS
148,1VvadoOcByHv0MA6YZrpEI,1796028264892,1796028265192,1796028288957,24065,SUCCESS
149,33w9tEjCoBy4UQbRPaJCAl,1796028264892,1796028265089,1796028299065,34173,SUCCESS
150,3lPyTNAa7q20PtUzASzksh,1796028264893,1796028265091,1796028303105,38212,SUCCESS
151,7cTe6Dshcp1qGHzOfXcApV,1796028264893,1796028265183,1796028297042,32149,SUCCESS
152,1u0omayfoijOEiUxdRPbO,1796028264895,1796028265187,1796028303105,38210,SUCCESS
153,41lAh0AS1tVf806KRvb2Dl,1796028264896,1796028265093,1796028295020,30124,SUCCESS
154,1VYV8eEj9Mwrmd3HqHesHY,1796028264982,1796028265186,1796028297042,32060,SUCCESS
155,60RaTd064rDkTKx7ByUQdh,1796028264983,1796028265182,1796028315228,50245,SUCCESS
156,3KKDuwhXmTtlw2O3nITP6V,1796028264983,1796028265092,1796028313212,48229,SUCCESS
157,77fdjWakGpn9HzoBhdncBE,1796028264984,1796028265182,1796028311192,46208,SUCCESS
158,6Qz4nr9rvF162tbUPuXR8p,1796028264984,1796028265095,1796028295019,30035,SUCCESS
159,4cRH9MexLT2REVzuim9Bu3,1796028264985,1796028265095,1796028311193,46208,SUCCESS
160,28KPpwK9MhikSVgFWcXnxJ,1796028264986,1796028265184,1796028295020,30034,SUCCESS
161,5tQ14yKX6kodlia3ZXK5yW,1796028264986,1796028265086,1796028299066,34080,SUCCESS
162,2MQfg60MeSLHtOF4pGkz5y,1796028264987,1796028265191,1796028297042,32055,SUCCESS
163,7YnkNdPrBwCFrKwa9bavjA,1796028265002,1796028265188,1796028305128,40126,SUCCESS
164,4UUvJGXZzTXGU314gb7ULk,1796028265004,1796028265193,1796028305129,40125,SUCCESS
165,7AsV38fi3z7z0JTrriZbjT,1796028265005,1796028265184,1796028299066,34061,SUCCESS
166,3ZGU7Ayx1vNwWMgk00LtAF,1796028265006,1796028265190,1796028295019,30013,SUCCESS
167,4GPZXF7Y5QXyLstZV9eBUP,1796028265006,1796028265282,1796028299066,34060,SUCCESS
168,5difdTLOM1NRg07idGgzWp,1796028265007,1796028265283,1796028315228,50221,SUCCESS
169,437fa3EcNzk5rtDhhSlEK2,1796028265007,1796028265196,1796028307150,42143,SUCCESS
170,7g5V8UGKBQq1MleqL9tON6,1796028265007,1796028265187,1796028303105,38098,SUCCESS
171,7j5BAk87DjUsUr7BkFb6Pr,1796028265082,1796028265197,1796028313212,48130,SUCCESS
172,1MhF6l0LdAQAkYbKUPSzAr,1796028265083,1796028265284,1796028299066,33983,SUCCESS
173,40bI7nrJEn2fvXNN0pJ47k,1796028265084,1796028265281,1796028301087,36003,SUCCESS
174,59QKEPQEGvRzmQFB0wo3PC,1796028265084,1796028265290,1796028299065,33981,SUCCESS
175,5vxaPdjSNO45zLa4beYL8C,1796028265085,1796028265197,1796028290973,25888,SUCCESS
176,4PIiwnzAMDGMdhxdpofSKF,1796028265086,1796028265286,1796028299066,33980,SUCCESS
177,4oJn3gmHiiI8ux6qr1vHqe,1796028265088,1796028265287,1796028305128,40040,SUCCESS
178,63oNPdcXe3lgqmkUu8Cknp,1796028265090,1796028265292,1796028295019,29929,SUCCESS
179,7WVH6Y5yL1lRMoYK7foHKY,1796028265091,1796028265292,1796028303105,38014,SUCCESS
180,45l9eDullrFeE5aMCVVopv,1796028265091,1796028265292,1796028311192,46101,SUCCESS
181,1tvVEHWubI4f5zV4qNisIs,1796028265092,1796028265197,1796028297042,31950,SUCCESS
182,26lOcNmFiUuTcsC8MOHaur,1796028265092,1796028265282,1796028301085,35993,SUCCESS
183,7hO45Pg2k6cO7ewcJyKTLe,1796028265094,1796028265291,1796028309171,44077,SUCCESS
184,3ujkprXtZYoInotiMHENhJ,1796028265094,1796028265296,1796028292994,27900,SUCCESS
185,6uK8sKB9vYEetG8BPwlz5D,1796028265095,1796028265292,1796028299065,33970,SUCCESS
186,YTveHjQBjQsu0ceJYHhUS,1796028265095,1796028265299,1796028307148,42053,SUCCESS
187,5nZ9zyBcEzWRbTtOqle8zH,1796028265182,1796028265297,1796028297043,31861,SUCCESS
188,Qg2NS7cpOkElb5co15Vfq,1796028265182,1796028265285,1796028309171,43989,SUCCESS
189,2Lkah9erWsTVHZ01at4TFA,1796028265183,1796028265298,1796028292994,27811,SUCCESS
190,7kEIlg0b6dfuNIVm3alvKp,1796028265184,1796028265297,1796028309171,43987,SUCCESS
191,1d4FlnJBUpOZovfFHoIHFZ,1796028265184,1796028265293,1796028290972,25788,SUCCESS
192,4Cpj8qORcLNgrmvebIQikU,1796028265186,1796028265388,1796028315228,50042,SUCCESS
193,6rrsANi58JPR0gZ287srx5,1796028265187,1796028265388,1796028313212,48025,SUCCESS
194,4AfZXJuIVIraeuwNfYvMx2,1796028265187,1796028265388,1796028313211,48024,SUCCESS
195,3aT6u60s9Etwyyes05WaHV,1796028265188,1796028265298,1796028309171,43983,SUCCESS
196,6EACH1DBW6yu3e0zxL8tJL,1796028265190,1796028265295,1796028315228,50038,SUCCESS
197,1Teos2l0JqwCE6RJG89zzN,1796028265191,1796028265384,1796028313212,48021,SUCCESS
198,5YVyChsThDgKPqNz6jLn2p,1796028265192,1796028265388,1796028313211,48019,SUCCESS
199,54LZwUsy6tUDKLym2qbOd0,1796028265193,1796028265294,1796028297042,31849,SUCCESS
200,5xXwoRxKbnVbQyPqKdLTTQ,1796028265196,1796028265387,1796028315228,50032,SUCCESS
```
