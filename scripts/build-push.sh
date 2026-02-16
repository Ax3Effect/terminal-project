#! /usr/bin/env sh

# Exit in case of error
set -e

sh ./scripts/ensure-docker-network.sh "${DOKPLOY_NETWORK_NAME-dokploy-network}"

TAG=${TAG?Variable not set} \
FRONTEND_ENV=${FRONTEND_ENV-production} \
sh ./scripts/build.sh

docker-compose -f docker-compose.yml push
