#!/usr/bin/env bash
set -euo pipefail

SKIP_SYNC=false
DRY_RUN=false

while [[ $# -gt 0 ]]; do
  case "$1" in
    --skip-sync)
      SKIP_SYNC=true
      ;;
    --dry-run)
      DRY_RUN=true
      ;;
    -h|--help)
      cat <<'EOF'
Usage: bash scripts/generate-and-sync-openapi.sh [--skip-sync] [--dry-run]

Generate OpenAPI specs for all services in api-spec.config.json and sync
them to S3. No deployment. No Postman collections.

Options:
  --skip-sync  Generate local OpenAPI files only; do not sync to S3
  --dry-run    Show the S3 sync plan without uploading
  -h, --help   Show this help

Environment / config:
  API_SPEC_CONFIG     Config file (default: <repo>/api-spec.config.json)
  API_SPEC_DIR        Local output root (default: <repo>/api-spec)
  OPENAPI_VERSION     OpenAPI version passed to serverless (default: 3.0.4)
  OPENAPI_S3_BUCKET   Destination bucket (required unless set in config s3.bucket)
  OPENAPI_S3_PREFIX   Key prefix under the bucket (default: OpenAPI, or config s3.prefix)
  AWS_PROFILE         AWS profile used for S3 sync (optional)
  AWS_REGION          AWS region for S3 sync (optional; config s3.region)
  SERVERLESS_BIN      Override Serverless CLI path/name
EOF
      exit 0
      ;;
    *)
      echo "Unknown option: $1" >&2
      echo "Usage: bash scripts/generate-and-sync-openapi.sh [--skip-sync] [--dry-run]" >&2
      exit 2
      ;;
  esac
  shift
done

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"

if [[ -n "${NX_WORKSPACE_ROOT:-}" ]]; then
  ROOT_DIR="$(cd "$NX_WORKSPACE_ROOT" && pwd)"
elif ROOT_DIR="$(git -C "$SCRIPT_DIR" rev-parse --show-toplevel 2>/dev/null)"; then
  :
elif [[ "$(basename "$SCRIPT_DIR")" == "scripts" ]]; then
  ROOT_DIR="$(cd "$SCRIPT_DIR/.." && pwd)"
else
  ROOT_DIR="$SCRIPT_DIR"
fi

CONFIG_FILE="${API_SPEC_CONFIG:-$ROOT_DIR/api-spec.config.json}"
SPEC_ROOT="${API_SPEC_DIR:-$ROOT_DIR/api-spec}"
OPENAPI_VERSION="${OPENAPI_VERSION:-3.0.4}"

CURRENT_SERVICE="startup"
TEMP_DIR=""

fail() {
  printf 'ERROR: %s\n' "$*" >&2
  exit 1
}

cleanup() {
  if [[ -n "${TEMP_DIR:-}" && -d "$TEMP_DIR" ]]; then
    rm -rf "$TEMP_DIR"
  fi
}
trap cleanup EXIT

command -v jq >/dev/null 2>&1 || fail "jq is required"
[[ -f "$CONFIG_FILE" ]] || fail "Config file not found: $CONFIG_FILE"

jq -e '
  (.services | type == "array" and length > 0)
  and all(.services[];
    (.project | type == "string" and length > 0)
    and (.name | type == "string" and test("^[A-Za-z0-9][A-Za-z0-9._-]*$"))
  )
' "$CONFIG_FILE" >/dev/null || fail "Invalid services configuration in $CONFIG_FILE"

DUPLICATE_NAMES="$(jq -r '.services[].name' "$CONFIG_FILE" | sort | uniq -d)"
[[ -z "$DUPLICATE_NAMES" ]] || fail "Duplicate service names in config: $DUPLICATE_NAMES"

# Bash 3.2 compatible replacement for mapfile/readarray.
SERVICE_ROWS=()
while IFS= read -r ROW; do
  SERVICE_ROWS[${#SERVICE_ROWS[@]}]="$ROW"
done < <(jq -r '.services[] | [.project, .name] | @tsv' "$CONFIG_FILE")

[[ ${#SERVICE_ROWS[@]} -gt 0 ]] || fail "No services configured in $CONFIG_FILE"

OPENAPI_ROOT="$SPEC_ROOT/OpenAPI"
mkdir -p "$OPENAPI_ROOT"

CONFIG_S3_BUCKET="$(jq -r '.s3.bucket // empty' "$CONFIG_FILE")"
CONFIG_S3_PREFIX="$(jq -r '.s3.prefix // empty' "$CONFIG_FILE")"
CONFIG_S3_REGION="$(jq -r '.s3.region // empty' "$CONFIG_FILE")"

OPENAPI_S3_BUCKET="${OPENAPI_S3_BUCKET:-$CONFIG_S3_BUCKET}"
OPENAPI_S3_PREFIX="${OPENAPI_S3_PREFIX:-${CONFIG_S3_PREFIX:-OpenAPI}}"
OPENAPI_S3_PREFIX="${OPENAPI_S3_PREFIX#/}"
OPENAPI_S3_PREFIX="${OPENAPI_S3_PREFIX%/}"

if [[ -n "${AWS_REGION:-}" ]]; then
  :
elif [[ -n "$CONFIG_S3_REGION" ]]; then
  AWS_REGION="$CONFIG_S3_REGION"
  export AWS_REGION
fi

validate_project() {
  local project="$1"

  [[ "$project" == apps/* ]] || fail "Project must be under apps/: $project"
  [[ "$project" != *".."* ]] || fail "Project path cannot contain '..': $project"
  [[ -d "$ROOT_DIR/$project" ]] || fail "Project directory not found: $ROOT_DIR/$project"
}

resolve_serverless() {
  local project_dir="$1"
  local configured_bin

  if [[ -n "${SERVERLESS_BIN:-}" ]]; then
    if [[ "$SERVERLESS_BIN" == */* ]]; then
      if [[ "$SERVERLESS_BIN" == /* ]]; then
        configured_bin="$SERVERLESS_BIN"
      else
        configured_bin="$ROOT_DIR/$SERVERLESS_BIN"
      fi

      [[ -x "$configured_bin" ]] || fail "Serverless CLI is not executable: $configured_bin"
      printf '%s\n' "$configured_bin"
    else
      command -v "$SERVERLESS_BIN" || fail "Cannot find Serverless CLI: $SERVERLESS_BIN"
    fi
  elif [[ -x "$project_dir/node_modules/.bin/serverless" ]]; then
    printf '%s\n' "$project_dir/node_modules/.bin/serverless"
  elif [[ -x "$ROOT_DIR/node_modules/.bin/serverless" ]]; then
    printf '%s\n' "$ROOT_DIR/node_modules/.bin/serverless"
  else
    command -v serverless || fail "Serverless CLI not found. Install it in the workspace or set SERVERLESS_BIN."
  fi
}

# Generate OpenAPI only from each service's project root.
for ROW in "${SERVICE_ROWS[@]}"; do
  IFS=$'\t' read -r PROJECT SERVICE_NAME <<< "$ROW"
  CURRENT_SERVICE="$SERVICE_NAME"

  validate_project "$PROJECT"

  PROJECT_DIR="$ROOT_DIR/$PROJECT"
  SERVERLESS_BIN_PATH="$(resolve_serverless "$PROJECT_DIR")"
  OPENAPI_SERVICE_DIR="$OPENAPI_ROOT/$SERVICE_NAME"

  mkdir -p "$OPENAPI_SERVICE_DIR"
  TEMP_DIR="$(mktemp -d "$SPEC_ROOT/.tmp.$SERVICE_NAME.XXXXXX")"

  printf '\n==> Generating OpenAPI for %s\n' "$SERVICE_NAME"

  (
    cd "$PROJECT_DIR"
    "$SERVERLESS_BIN_PATH" openapi generate \
      -o "$TEMP_DIR/openapi.json" \
      -f json \
      -a "$OPENAPI_VERSION"
  )

  [[ -s "$TEMP_DIR/openapi.json" ]] || fail "OpenAPI file was not created for $SERVICE_NAME"

  jq --arg title "Carish $SERVICE_NAME API" \
    '.info.title = $title' \
    "$TEMP_DIR/openapi.json" > "$TEMP_DIR/openapi.named.json"

  mv "$TEMP_DIR/openapi.named.json" "$OPENAPI_SERVICE_DIR/openapi.json"

  rm -f "$TEMP_DIR/openapi.json"
  rmdir "$TEMP_DIR"
  TEMP_DIR=""

  printf 'Saved: %s/openapi.json\n' "$OPENAPI_SERVICE_DIR"
done

if [[ "$SKIP_SYNC" == "true" ]]; then
  trap - EXIT
  printf '\nFinished. OpenAPI specs are in:\n'
  printf '  %s\n' "$OPENAPI_ROOT"
  printf 'S3 sync skipped (--skip-sync).\n'
  exit 0
fi

[[ -n "$OPENAPI_S3_BUCKET" ]] || fail "OPENAPI_S3_BUCKET is required (or set s3.bucket in $CONFIG_FILE)"
command -v aws >/dev/null 2>&1 || fail "aws CLI is required to sync OpenAPI specs to S3"

S3_URI="s3://${OPENAPI_S3_BUCKET}"
if [[ -n "$OPENAPI_S3_PREFIX" ]]; then
  S3_URI="${S3_URI}/${OPENAPI_S3_PREFIX}"
fi

printf '\n==> Syncing OpenAPI specs to %s\n' "$S3_URI"

SYNC_ARGS=(s3 sync "$OPENAPI_ROOT/" "${S3_URI}/" --delete --exact-timestamps)
if [[ "$DRY_RUN" == "true" ]]; then
  SYNC_ARGS+=(--dryrun)
fi

aws "${SYNC_ARGS[@]}"

trap - EXIT
printf '\nFinished. OpenAPI specs are in:\n'
printf '  Local: %s\n' "$OPENAPI_ROOT"
printf '  S3:    %s/\n' "$S3_URI"
if [[ "$DRY_RUN" == "true" ]]; then
  printf 'S3 sync was a dry run (--dry-run); nothing was uploaded.\n'
fi
