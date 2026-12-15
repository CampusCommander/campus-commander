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
# resource a job creates. Direct `docker run/create/network create/volume create`
# calls take the labels on the command line. Compose ignores CLI labels, so the
# shim renders the resolved Compose model once and passes a generated override
# file that labels every service, volume, and network.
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

real=""
for candidate in /usr/bin/docker /usr/local/bin/docker /bin/docker; do
  if [ -x "$candidate" ] && [ ! -d "$candidate" ]; then
    real="$candidate"
    break
  fi
done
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

labels=(--label "cc.card=${card}" --label "cc.ci_run=${run_id}" --label "cc.ci_job=${job}")
args=("$@")
cmd="${args[0]:-}"
sub="${args[1]:-}"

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

# The fixture registry image starts an unused debug server on a fixed port 5001.
# On this PC a Firebase emulator owns 127.0.0.1:5001, and a host-network
# registry cannot bind it, so the registry exits. Disable that listener for the
# registry image only. The fixture file stays unchanged.
run_extra=()
for value in "${args[@]}"; do
  case "$value" in
    registry@sha256:*|registry:*) run_extra=(-e REGISTRY_HTTP_DEBUG_ADDR=) ;;
  esac
done

case "$cmd" in
  run|create)
    exec "$real" "$cmd" "${labels[@]}" "${run_extra[@]}" "${args[@]:1}"
    ;;
  rm)
    collect_published_ports "${args[@]:1}"
    "$real" "$@"
    rm_status=$?
    wait_for_published_ports
    exit "$rm_status"
    ;;
  container)
    if [ "$sub" = "run" ] || [ "$sub" = "create" ]; then
      exec "$real" container "$sub" "${labels[@]}" "${run_extra[@]}" "${args[@]:2}"
    fi
    if [ "$sub" = "rm" ]; then
      collect_published_ports "${args[@]:2}"
      "$real" "$@"
      rm_status=$?
      wait_for_published_ports
      exit "$rm_status"
    fi
    exec "$real" "$@"
    ;;
  network|volume)
    if [ "$sub" = "create" ]; then
      exec "$real" "$cmd" create "${labels[@]}" "${args[@]:2}"
    fi
    exec "$real" "$@"
    ;;
  build)
    rewritten=("${args[0]}")
    index=1
    count=${#args[@]}
    while [ "$index" -lt "$count" ]; do
      current="${args[$index]}"
      case "$current" in
        --tag=*)
          value="${current#--tag=}"
          case "$value" in
            campus-commander/api:cc-6|campus-commander/frontend:cc-6|campus-commander/worker:cc-6)
              rewritten+=("--tag=${value%%:cc-6}:${tag_suffix}") ;;
            *)
              rewritten+=("$current") ;;
          esac
          index=$((index + 1))
          ;;
        --tag|-t)
          next=$((index + 1))
          value="${args[$next]:-}"
          case "$value" in
            campus-commander/api:cc-6|campus-commander/frontend:cc-6|campus-commander/worker:cc-6)
              rewritten+=("$current" "${value%%:cc-6}:${tag_suffix}") ;;
            *)
              rewritten+=("$current" "$value") ;;
          esac
          index=$((index + 2))
          ;;
        *)
          rewritten+=("$current")
          index=$((index + 1))
          ;;
      esac
    done
    exec "$real" build "${labels[@]}" "${rewritten[@]:1}"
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
          if [ -n "$model" ] && [ -n "$override" ] &&
            "$real" compose "${global_args[@]}" config --format json > "$model" 2>/dev/null &&
            CC_CI_RUN_ID="$run_id" CC_CI_JOB="$job" CC_CARD="$card" \
              node "$self_dir/compose-labels.mjs" "$model" "$override" 2>/dev/null; then
            exec "$real" compose "${global_args[@]}" -f "$override" "${args[@]:$sub_index}"
          fi
          rm -f "$model" "$override" 2>/dev/null || true
          ;;
      esac
    fi
    exec "$real" "$@"
    ;;
  *)
    exec "$real" "$@"
    ;;
esac