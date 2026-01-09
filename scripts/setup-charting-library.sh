#! /usr/bin/env sh

set -e

ZIP_PATH=${1:-charting_library-master.zip}
DEST_DIR="frontend/vendor"
TARGET_DIR="${DEST_DIR}/charting_library"

if [ ! -f "${ZIP_PATH}" ]; then
  echo "Missing ${ZIP_PATH}. Place the zip at repo root or pass the path as the first argument." >&2
  exit 1
fi

if [ -d "${TARGET_DIR}" ]; then
  echo "${TARGET_DIR} already exists. Remove it before re-running this script." >&2
  exit 1
fi

mkdir -p "${DEST_DIR}"
unzip -q "${ZIP_PATH}" -d "${DEST_DIR}"

if [ -d "${DEST_DIR}/charting_library-master" ]; then
  mv "${DEST_DIR}/charting_library-master" "${TARGET_DIR}"
elif [ -d "${DEST_DIR}/charting_library" ]; then
  mv "${DEST_DIR}/charting_library" "${TARGET_DIR}"
else
  echo "Could not find charting_library content after unzip." >&2
  exit 1
fi
