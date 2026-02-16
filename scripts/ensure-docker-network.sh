#! /usr/bin/env sh

set -eu

NETWORK_NAME="${1:-dokploy-network}"

if docker network inspect "${NETWORK_NAME}" >/dev/null 2>&1; then
  exit 0
fi

echo "Creating missing Docker network: ${NETWORK_NAME}"
docker network create "${NETWORK_NAME}" >/dev/null
