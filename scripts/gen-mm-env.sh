#!/usr/bin/env bash
set -euo pipefail

ENV_FILE=".env"
WRITE=0
FORCE=0
WORKER_ID="mm-bot-1"

usage() {
  cat <<'USAGE'
Usage: scripts/gen-mm-env.sh [--write] [--force] [--env-file PATH] [--worker-id ID]

Generates values for MM_BOT_TOKEN, CREDENTIAL_ENCRYPTION_KEY, and MM_BOT_WORKER_ID.

Options:
  --write         Update the env file in place (default: print only)
  --force         Overwrite existing values in the env file
  --env-file PATH Path to .env file (default: ./.env)
  --worker-id ID  Set MM_BOT_WORKER_ID (default: mm-bot-1)
  --help          Show this help
USAGE
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    --write)
      WRITE=1
      ;;
    --force)
      FORCE=1
      ;;
    --env-file)
      ENV_FILE="$2"
      shift
      ;;
    --worker-id)
      WORKER_ID="$2"
      shift
      ;;
    --help)
      usage
      exit 0
      ;;
    *)
      echo "Unknown option: $1" >&2
      usage
      exit 1
      ;;
  esac
  shift
done

MM_BOT_TOKEN=$(python3 - <<'PY'
import secrets
print(secrets.token_urlsafe(32))
PY
)

CREDENTIAL_ENCRYPTION_KEY=$(python3 - <<'PY'
import base64
import os
print(base64.urlsafe_b64encode(os.urandom(32)).decode("ascii"))
PY
)

cat <<EOF
MM_BOT_TOKEN=${MM_BOT_TOKEN}
MM_BOT_WORKER_ID=${WORKER_ID}
CREDENTIAL_ENCRYPTION_KEY=${CREDENTIAL_ENCRYPTION_KEY}
