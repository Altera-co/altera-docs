#!/usr/bin/env bash
set -euo pipefail

ACCOUNT_ID="${ALTERA_DOCS_MEDIA_ACCOUNT_ID:-${CLOUDFLARE_ACCOUNT_ID:-}}"
BUCKET="${ALTERA_DOCS_MEDIA_BUCKET:-}"
PUBLIC_BASE_URL="${ALTERA_DOCS_MEDIA_URL:-https://media.docs.altera.co}"

if [ "$#" -ne 2 ]; then
  echo "Usage: upload-docs-media.sh <local-file> <r2-key>" >&2
  echo "Example: upload-docs-media.sh /tmp/out/vid-01-v1.mp4 videos/v3/start/vid-01-v1.mp4" >&2
  exit 1
fi

if [ -z "$ACCOUNT_ID" ]; then
  echo "Error: set ALTERA_DOCS_MEDIA_ACCOUNT_ID or CLOUDFLARE_ACCOUNT_ID" >&2
  exit 1
fi

if [ -z "$BUCKET" ]; then
  echo "Error: set ALTERA_DOCS_MEDIA_BUCKET" >&2
  exit 1
fi

local_file="$1"
r2_key="${2#/}"

if [ ! -f "$local_file" ]; then
  echo "Error: file not found: $local_file" >&2
  exit 1
fi

if [[ "$r2_key" == *".."* ]] || [[ -z "$r2_key" ]]; then
  echo "Error: invalid R2 key: $r2_key" >&2
  exit 1
fi

ext="${local_file##*.}"
ext_lower="$(printf '%s' "$ext" | tr '[:upper:]' '[:lower:]')"
case "$ext_lower" in
  mp4) content_type="video/mp4" ;;
  webm) content_type="video/webm" ;;
  webp) content_type="image/webp" ;;
  png) content_type="image/png" ;;
  jpg|jpeg) content_type="image/jpeg" ;;
  vtt) content_type="text/vtt; charset=utf-8" ;;
  svg) content_type="image/svg+xml" ;;
  *) content_type="application/octet-stream" ;;
esac

CLOUDFLARE_ACCOUNT_ID="$ACCOUNT_ID" wrangler r2 object put \
  "${BUCKET}/${r2_key}" \
  --file "$local_file" \
  --content-type "$content_type" \
  --cache-control "public, max-age=31536000, immutable" \
  --remote >&2

printf '%s/%s\n' "${PUBLIC_BASE_URL%/}" "$r2_key"
