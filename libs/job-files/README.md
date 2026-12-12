# Job files library

`@campus/job-files` stores the files of the job execution pattern (design section 5).
The API and the worker import it. The library imports Node built-ins only.

## Layout

Every file sits under the artifacts directory of the deployment configuration, which both
processes read as `config.artifacts.location`:

```text
{artifacts.location}/jobs/{jobId}/jobConfig.json
{artifacts.location}/jobs/{jobId}/{executionId}/{stepName}/batch[N].json
{artifacts.location}/jobs/{jobId}/{executionId}/{stepName}/batchResults[N].json
{artifacts.location}/jobs/{jobId}/{executionId}/{stepName}/batchResults[N].round[R].json
{artifacts.location}/jobs/{jobId}/{executionId}/results.json
{artifacts.location}/jobs/{jobId}/{executionId}/export.csv
```

`N` starts at 0 and `R` starts at 1. Both are canonical decimals without a leading zero.
`stepName` is one of the 14 names of `JOB_STEP_NAMES`.
Every call takes a path relative to `jobs`, and every call parses it first.
`parseJobFilePath` accepts exactly those six forms.

The staged files live in `{artifacts.location}/job-staging`, outside the job root.

## Write once

A file is written once. `write` stages the bytes in a fresh file of `job-staging` with mode
`0600`, writes them, computes the size and the SHA-256, sets mode `0400`, syncs the file, and
publishes it with `link` to the final path. `link` fails with `EEXIST` when the path exists, so a
second write throws `JobFileExistsError` and the first bytes stay unchanged. A failure removes the
staging file only.

`link` requires a filesystem that supports hard links inside one directory tree. The artifacts
volume must provide them. The publish does not use `rename`, because `rename` replaces an existing
file and two writers would both succeed.

The library has no delete call. No call removes, renames, or truncates a path under `jobs`.
The files stay for the life of the installation (owner rule R10).

## Store

`createJobFileStore({ location })` answers `write`, `writeJson`, `openRead`, `readJson`, and
`exists`.

- The location must be an absolute directory whose real path equals it, without group or public
  write permission. The store creates `jobs` and `job-staging` with mode `0700` when they are
  missing, and refuses a symbolic link in place of either folder.
- `write` creates each missing folder of the path with mode `0700`, and refuses a symbolic link in
  place of any folder.
- `writeJson` writes one JSON document with a trailing newline.
- `openRead` opens the final file with `O_RDONLY | O_NOFOLLOW` and refuses a symbolic link in the
  path.
- `exists` answers true for a regular file and false for a missing file.
- `JobFileExistsError`, `JobFileNotFoundError`, and `JobFilePathError` each carry a stable `code`.

## Process configuration

The API reads `config.artifacts.location` in `api/src/app/storage/storage.service.ts`.
The worker reads the same value in `worker/src/google-connection.ts`.
Both containers mount the artifacts volume at that path (`docker-compose.yml`), so both processes
name the same job root.

Run `npm exec nx run job-files:test` for the path, write-once, and root checks.
