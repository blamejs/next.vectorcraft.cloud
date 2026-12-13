#!/usr/bin/env bash
# packaging/web/package.sh in a release candidate's tree. scripts/cut-rc.sh puts this file there
# and moves VectorCraft's own script to packaging/web/package-vectorcraft.sh, which this file runs
# with the same arguments.
#
# On a GitHub-hosted Linux runner it first adds up to 16 GiB of swap, as publish.yml's build job
# does. The shared release workflow's web job runs on ubuntu-latest, which has 16 GB of memory and
# 2 GB of swap; without more swap the runner shut down while wasm-opt -Oz ran.
set -euo pipefail

if [[ ${GITHUB_ACTIONS:-} == true && ${RUNNER_OS:-} == Linux && ${RUNNER_ENVIRONMENT:-} == github-hosted ]]; then
  free -g
  df -h /
  # Up to 16 GiB, leaving 20 GiB of the free space on / for the build.
  free_gib=$(( $(df --output=avail -B1 / | tail -n 1 | tr -dc '0-9') / 1073741824 ))
  size=$((free_gib - 20))
  if [[ $size -gt 16 ]]; then size=16; fi
  if [[ $size -lt 2 ]]; then
    echo "::warning::only ${free_gib} GiB free on /; building without extra swap"
  else
    sudo fallocate -l "${size}G" /swapfile-web
    sudo chmod 600 /swapfile-web
    sudo mkswap /swapfile-web >/dev/null
    sudo swapon /swapfile-web
    free -g
  fi
fi

exec "$(dirname "${BASH_SOURCE[0]}")/package-vectorcraft.sh" "$@"
