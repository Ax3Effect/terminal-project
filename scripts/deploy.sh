#! /usr/bin/env sh

# Exit in case of error
set -e

sh ./scripts/ensure-docker-network.sh "${DOKPLOY_NETWORK_NAME-dokploy-network}"

DOMAIN=${DOMAIN?Variable not set} \
STACK_NAME=${STACK_NAME?Variable not set} \
TAG=${TAG?Variable not set} \
docker-compose \
-f docker-compose.yml \
config > docker-stack.yml

docker-auto-labels docker-stack.yml

docker stack deploy -c docker-stack.yml --with-registry-auth "${STACK_NAME?Variable not set}"
