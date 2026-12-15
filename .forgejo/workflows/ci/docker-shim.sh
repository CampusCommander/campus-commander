#!/usr/bin/env bash
# Docker CLI shim for the Forgejo release gate.
#
# Every job that can create Docker resources installs this file as `docker` ahead
# of the real binary on PATH. It adds the release-gate ownership labels
# (cc.card, cc.ci_run, cc.ci_job) to containers, networks, volumes, built images,
# and Compose resources, so the matching cleanup step can remove exact owned
# resources without touching another job or another run.
#
# Scope 4 of the card requires a label or name with the run ID on every Docker
# resource a job creates. docker-args.mjs performs the argument rewrite:
#
# - Caller labels named cc.card/cc.ci_run/cc.ci_job are removed and the gate's
#   labels are appended last, so caller labels cannot replace the card owner.
# - Image-declared volumes (VOLUME instructions) are created as named volumes
#   with the gate labels and mounted at the declared path. Caller anonymous
#   mounts are rewritten the same way. Docker cannot label anonymous volumes
#   after creation.
# - The `rm` handler inspects the removed containers and deletes the exact
#   owned anonymous volumes mounted by them after `docker rm` returns.
# - Compose ignores CLI labels, so for `up`, `create`, and `run` the shim
#   renders the resolved Compose model once and passes a generated override
#   file that labels every service, volume, and network. If the override cannot
#   be generated, the shim refuses the command instead of creating unowned
#   resources.
#
# The built application images use daemon-global tags in deployment/images/build.mjs
# (campus-commander/{api,frontend,worker}:cc-6). Two runs would replace each
# other's tag while a run is testing. The shim rewrites exactly those three tags
# to cc-6-r<run id>, and the workflow binds the API integration tests to the
# matching repository:tag through CC_AUTH_*_IMAGE.
set -uo pipefail

self_dir="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"

if [ "${CC_DOCKER_SHIM_DEPTH:-0}" -ge 4 ]; then
  echo "cc docker shim: recursion detected" >&2
  exit 127
fi
export CC_DOCKER_SHIM_DEPTH=$(( ${CC_DOCKER_SHIM_DEPTH:-0} + 1 ))

real="${CC_DOCKER_SHIM_REAL:-}"
if [ -z "$real" ]; then
  for candidate in /usr/bin/docker /usr/local/bin/docker /bin/docker; do
    if [ -x "$candidate" ] && [ ! -d "$candidate" ]; then
      real="$candidate"
      break
    fi
  done
fi
if [ -z "$real" ]; then
  IFS=: read -r -a path_parts <<< "${PATH:-}"
  for part in "${path_parts[@]}"; do
    [ -n "$part" ] || continue
    [ "$part" = "$self_dir" ] && continue
    if [ -x "$part/docker" ] && [ ! -d "$part/docker" ]; then
      real="$part/docker"
      break
    fi
  done
fi
if [ -z "$real" ]; then
  echo "cc docker shim: docker not found on PATH" >&2
  exit 127
fi

run_id="${CC_CI_RUN_ID:-0}"
job="${CC_CI_JOB:-unknown}"
card="${CC_CARD:-unknown}"
tag_suffix="${CC_CI_RUN_TAG:-cc-6-r${run_id}}"
state="${CC_CI_STATE:-${TMPDIR:-/tmp}/cc-ci-state-${run_id}-${job}}"
mkdir -p "$state" 2>/dev/null || true

args=("$@")
cmd="${args[0]:-}"
sub="${args[1]:-}"

for value in "${args[@]}"; do
  if [ "$value" = "--help" ]; then
    exec "$real" "$@"
  fi
done

# Docker Desktop can keep a container's published host port bound for a moment
# after `docker rm`. A fixture that removes a container and immediately starts
# its replacement on the same port then fails to bind. Record the removed
# container's published ports and wait (bounded) until they leave the listener
# table before returning from `rm`.
published_ports=()
collect_published_ports() {
  local value mapping port
  for value in "$@"; do
    case "$value" in -*) continue ;; esac
    while IFS= read -r mapping; do
      [ -n "$mapping" ] || continue
      port="${mapping##*:}"
      case "$port" in ''|*[!0-9]*) continue ;; esac
      published_ports+=("$port")
    done < <("$real" port "$value" 2>/dev/null || true)
  done
}

wait_for_published_ports() {
  [ "${#published_ports[@]}" -gt 0 ] || return 0
  local deadline busy port
  deadline=$((SECONDS + 15))
  while :; do
    busy=0
    for port in "${published_ports[@]}"; do
      if ss -ltnH "sport = :${port}" 2>/dev/null | grep -q .; then
        busy=1
        break
      fi
    done
    [ "$busy" = "0" ] && return 0
    if [ "$SECONDS" -ge "$deadline" ]; then
      echo "cc docker shim: published ports still busy after rm: ${published_ports[*]}" >&2
      return 0
    fi
    sleep 0.2
  done
}

# Rewrite arguments through docker-args.mjs and replace this process with the
# real Docker CLI. A rewrite failure refuses the command so no resource is
# created without ownership.
rewrite_and_exec() {
  local out
  out="$(mktemp "$state/shim-args.XXXXXX" 2>/dev/null || true)"
  if [ -z "$out" ]; then
    echo "cc docker shim: refusing ${1:-docker}: cannot create argument file in $state" >&2
    exit 1
  fi
  if ! CC_DOCKER_SHIM_REAL="$real" CC_CI_RUN_ID="$run_id" CC_CI_JOB="$job" \
      CC_CARD="$card" CC_CI_RUN_TAG="$tag_suffix" \
      node "$self_dir/docker-args.mjs" rewrite "$out" "$@"; then
    rm -f "$out" 2>/dev/null || true
    echo "cc docker shim: refusing ${1:-docker}: cannot apply ownership or declared volumes" >&2
    exit 1
  fi
  mapfile -d '' -t rewritten < "$out"
  rm -f "$out" 2>/dev/null || true
  exec "$real" "${rewritten[@]}"
}

# Remove containers, then remove the exact owned anonymous volumes those
# containers mounted. The volume list is collected before removal and removed
# with the real binary after the containers are gone. Docker Desktop can hold a
# just-removed container briefly; a bounded retry keeps that volume from waiting
# for the fallback cleanup step.
remove_owned_volume() {
  local volume="$1" attempt=0
  while :; do
    if "$real" volume rm "$volume" >/dev/null 2>&1; then
      return 0
    fi
    if ! "$real" volume inspect "$volume" >/dev/null 2>&1; then
      return 0
    fi
    attempt=$((attempt + 1))
    if [ "$attempt" -ge 25 ]; then
      echo "cc docker shim: could not remove owned volume $volume" >&2
      return 1
    fi
    sleep 0.2
  done
}

run_rm() {
  local volume_file owned_volume rm_status
  collect_published_ports "$@"
  volume_file="$(mktemp "$state/shim-rm-volumes.XXXXXX" 2>/dev/null || true)"
  if [ -n "$volume_file" ]; then
    if ! CC_DOCKER_SHIM_REAL="$real" CC_CI_RUN_ID="$run_id" CC_CI_JOB="$job" \
        CC_CARD="$card" node "$self_dir/docker-args.mjs" rm-volumes "$volume_file" "$@"; then
      echo "cc docker shim: could not collect owned volumes before rm" >&2
      : > "$volume_file" 2>/dev/null || true
    fi
  fi
  "$real" rm "$@"
  rm_status=$?
  wait_for_published_ports
  if [ -n "$volume_file" ]; then
    while IFS= read -r owned_volume; do
      [ -n "$owned_volume" ] || continue
      remove_owned_volume "$owned_volume" || true
    done < "$volume_file"
    rm -f "$volume_file" 2>/dev/null || true
  fi
  return "$rm_status"
}

case "$cmd" in
  run|create)
    rewrite_and_exec "$@"
    ;;
  rm)
    run_rm "${args[@]:1}"
    exit $?
    ;;
  container)
    if [ "$sub" = "run" ] || [ "$sub" = "create" ]; then
      rewrite_and_exec "$@"
    fi
    if [ "$sub" = "rm" ]; then
      run_rm "${args[@]:2}"
      exit $?
    fi
    exec "$real" "$@"
    ;;
  network|volume)
    if [ "$sub" = "create" ]; then
      rewrite_and_exec "$@"
    fi
    exec "$real" "$@"
    ;;
  build)
    rewrite_and_exec "$@"
    ;;
  compose)
    index=1
    count=${#args[@]}
    sub_index=-1
    while [ "$index" -lt "$count" ]; do
      current="${args[$index]}"
      case "$current" in
        -f|--file|-p|--project-name|--project-directory|--env-file|--profile|--ansi|--progress|--parallel)
          if [ "$current" = "-p" ] || [ "$current" = "--project-name" ]; then
            next=$((index + 1))
            if [ "$next" -lt "$count" ]; then
              printf '%s\n' "${args[$next]}" >> "$state/compose-projects"
            fi
          fi
          index=$((index + 2))
          ;;
        --project-name=*)
          printf '%s\n' "${current#--project-name=}" >> "$state/compose-projects"
          index=$((index + 1))
          ;;
        --*=*|-*)
          index=$((index + 1))
          ;;
        *)
          sub_index=$index
          break
          ;;
      esac
    done
    if [ "$sub_index" -ge 0 ]; then
      sub="${args[$sub_index]}"
      case "$sub" in
        up|create|run)
          global_args=("${args[@]:1:$((sub_index - 1))}")
          model="$(mktemp "$state/compose-model.XXXXXX" 2>/dev/null || true)"
          override="$(mktemp "$state/compose-override.XXXXXX.json" 2>/dev/null || true)"
          if [ -z "$model" ] || [ -z "$override" ]; then
            rm -f "$model" "$override" 2>/dev/null || true
            echo "cc docker shim: refusing compose $sub: cannot create ownership files in $state" >&2
            exit 1
          fi
          if ! "$real" compose "${global_args[@]}" config --format json > "$model" 2>"$state/compose-config.err"; then
            echo "cc docker shim: refusing compose $sub: compose config failed" >&2
            sed 's/^/cc docker shim: /' "$state/compose-config.err" >&2 || true
            rm -f "$model" "$override" "$state/compose-config.err" 2>/dev/null || true
            exit 1
          fi
          if ! CC_CI_RUN_ID="$run_id" CC_CI_JOB="$job" CC_CARD="$card" \
              node "$self_dir/compose-labels.mjs" "$model" "$override"; then
            echo "cc docker shim: refusing compose $sub: cannot generate ownership override" >&2
            rm -f "$model" "$override" "$state/compose-config.err" 2>/dev/null || true
            exit 1
          fi
          rm -f "$state/compose-config.err" 2>/dev/null || true
          exec "$real" compose "${global_args[@]}" -f "$override" "${args[@]:$sub_index}"
          ;;
      esac
    fi
    exec "$real" "$@"
    ;;
  *)
    exec "$real" "$@"
    ;;
esac