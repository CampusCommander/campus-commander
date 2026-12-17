#!/usr/bin/env bash
# Remove the exact Docker resources this job created.
#
# Ownership comes from the labels the Docker shim adds (cc.card, cc.ci_run,
# cc.ci_job), the Compose project names the shim records, and the labels written
# into Compose resources by compose-labels.mjs. The shim also gives image-declared
# and caller anonymous volumes the same labels (cc.ci_anonymous_volume=1) and
# removes them on `docker rm`. This cleanup removes only resources that carry
# this run and job label, or that belong to a Compose project this job recorded.
# It then prints what is left for the run label.
set -uo pipefail

run_id="${CC_CI_RUN_ID:-0}"
job="${CC_CI_JOB:-unknown}"
state="${CC_CI_STATE:-${TMPDIR:-/tmp}/cc-ci-state-${run_id}-${job}}"

if ! command -v docker >/dev/null 2>&1; then
  echo "cleanup: docker not available"
  exit 0
fi

filter=("--filter" "label=cc.ci_run=${run_id}" "--filter" "label=cc.ci_job=${job}")

container_ids="$(docker ps -aq "${filter[@]}" 2>/dev/null || true)"
if [ -n "$container_ids" ]; then
  docker rm -f $container_ids >/dev/null 2>&1 || echo "cleanup: left containers: $container_ids"
fi

if [ -f "$state/compose-projects" ]; then
  sort -u "$state/compose-projects" | while IFS= read -r project; do
    [ -n "$project" ] || continue
    compose_ids="$(docker ps -aq --filter "label=com.docker.compose.project=${project}" 2>/dev/null || true)"
    if [ -n "$compose_ids" ]; then docker rm -f $compose_ids >/dev/null 2>&1 || true; fi
    network_ids="$(docker network ls -q --filter "label=com.docker.compose.project=${project}" 2>/dev/null || true)"
    if [ -n "$network_ids" ]; then docker network rm $network_ids >/dev/null 2>&1 || true; fi
    volume_ids="$(docker volume ls -q --filter "label=com.docker.compose.project=${project}" 2>/dev/null || true)"
    if [ -n "$volume_ids" ]; then docker volume rm -f $volume_ids >/dev/null 2>&1 || true; fi
  done
fi

network_ids="$(docker network ls -q "${filter[@]}" 2>/dev/null || true)"
if [ -n "$network_ids" ]; then docker network rm $network_ids >/dev/null 2>&1 || true; fi
volume_ids="$(docker volume ls -q "${filter[@]}" 2>/dev/null || true)"
if [ -n "$volume_ids" ]; then docker volume rm -f $volume_ids >/dev/null 2>&1 || true; fi

owned_images="$(docker images -aq "${filter[@]}" 2>/dev/null || true)"
if [ -n "$owned_images" ]; then
  docker image prune -a -f "${filter[@]}" >/dev/null 2>&1 ||
    echo "cleanup: left images: $owned_images"
fi

left_containers="$(docker ps -aq "${filter[@]}" 2>/dev/null || true)"
left_networks="$(docker network ls -q "${filter[@]}" 2>/dev/null || true)"
left_volumes="$(docker volume ls -q "${filter[@]}" 2>/dev/null || true)"
left_images="$(docker images -aq "${filter[@]}" 2>/dev/null || true)"
echo "cleanup run=${run_id} job=${job}"
echo "leftover containers: ${left_containers:-none}"
echo "leftover networks: ${left_networks:-none}"
echo "leftover volumes: ${left_volumes:-none}"
echo "leftover images: ${left_images:-none}"
exit 0