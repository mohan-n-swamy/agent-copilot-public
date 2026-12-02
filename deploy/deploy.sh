#!/bin/bash
set -Eeuo pipefail

SERVER="${SERVER:-ops_host}"
REMOTE_DIR="${REMOTE_DIR:-/opt/agent-copilot}"
REPO_ROOT="$(cd "$(dirname "$0")/.." && pwd)"
EXT_LIVE="$REMOTE_DIR/deploy/extension-dist"

DEPLOY_COMPLETE=0
REMOTE_SOURCE_MUTATED=0
IMAGE_TAGS_MAY_MUTATE=0
CONTAINERS_MAY_MUTATE=0
EXT_PROMOTED=0
PREV_REMOTE_SHA_FULL=""
PREV_SERVED_SHA=""
PREV_API_IMAGE=""
PREV_WEB_IMAGE=""
API_IMAGE_NAME=""
WEB_IMAGE_NAME=""
PREV_HTTP_CRX_SHA=""
PREV_HTTP_XML_SHA=""
PREV_HTTP_ZIP_SHA=""
PREV_HTTP_WEB_SHA=""
PREV_EXT_CODEBASE=""
PREV_CODEBASE_FILE=""
PREV_HTTP_CODEBASE_SHA=""
EXT_STAGE=""
EXT_BACKUP=""
LOCAL_PACK_ROOT=""
REMOTE_BUILD_ROOT=""
LOCAL_LOCK_DIR="/tmp/agent-copilot-deploy.lock"
REMOTE_LOCK_DIR="/tmp/agent-copilot-deploy.lock"
LOCAL_LOCK_ACQUIRED=0
REMOTE_LOCK_ACQUIRED=0

fail() {
  echo "!!! GATE FAILED: $*" >&2
  exit 1
}

sha256_file() {
  shasum -a 256 "$1" | awk '{print $1}'
}

http_sha256() {
  curl -sf "$1" | shasum -a 256 | awk '{print $1}'
}

version_gt() {
  node - "$1" "$2" <<'NODE'
const [next, prev] = process.argv.slice(2);
const parse = value => String(value || '').split('.').map(part => Number(part));
const a = parse(next);
const b = parse(prev);
if (a.some(Number.isNaN) || b.some(Number.isNaN)) process.exit(2);
const n = Math.max(a.length, b.length);
for (let i = 0; i < n; i += 1) {
  const av = a[i] || 0;
  const bv = b[i] || 0;
  if (av > bv) process.exit(0);
  if (av < bv) process.exit(1);
}
process.exit(1);
NODE
}

xml_attr() {
  local xml="$1"
  local attr="$2"
  if [ "$attr" = "version" ]; then
    printf '%s' "$xml" | sed -n "/<updatecheck /s/.* version='\([^']*\)'.*/\1/p" | head -n 1
    return
  fi
  printf '%s' "$xml" | sed -n "s/.*$attr='\([^']*\)'.*/\1/p" | head -n 1
}

rollback_on_failure() {
  local original_rc=$?
  local rollback_failed=0
  if [ "$DEPLOY_COMPLETE" = "1" ]; then return; fi
  [ "$original_rc" -ne 0 ] || original_rc=1
  set +e
  echo "!!! DEPLOY FAILED — restoring and verifying last served state" >&2

  if [ "$EXT_PROMOTED" = "1" ]; then
    if ssh "$SERVER" "test -f '$EXT_BACKUP/agent-copilot.crx' && test -f '$EXT_BACKUP/updates.xml' && test -f '$EXT_BACKUP/agent-copilot.zip' && test -f '$EXT_BACKUP/$PREV_CODEBASE_FILE' && install -m 644 '$EXT_BACKUP/agent-copilot.crx' '$EXT_LIVE/agent-copilot.crx' && install -m 644 '$EXT_BACKUP/$PREV_CODEBASE_FILE' '$EXT_LIVE/$PREV_CODEBASE_FILE' && install -m 644 '$EXT_BACKUP/agent-copilot.zip' '$EXT_LIVE/agent-copilot.zip' && install -m 644 '$EXT_BACKUP/updates.xml' '$EXT_LIVE/.updates.xml.rollback' && mv -f '$EXT_LIVE/.updates.xml.rollback' '$EXT_LIVE/updates.xml'"; then
      echo "ROLLBACK · extension artifacts restored" >&2
    else
      echo "ROLLBACK FAILED · extension artifact restore" >&2
      rollback_failed=1
    fi
  fi

  # Reset source first. If this release changed compose structure, rollback must
  # recreate containers using the prior compose file and prior image names.
  if [ "$REMOTE_SOURCE_MUTATED" = "1" ]; then
    # --keep rewinds release source while preserving runtime-generated tracked
    # files whose committed blobs did not change. If a release overlaps such a
    # file, abort rollback instead of deleting live runtime state.
    if ssh "$SERVER" "cd '$REMOTE_DIR' && git reset --keep '$PREV_REMOTE_SHA_FULL'"; then
      echo "ROLLBACK · remote source restored ($PREV_REMOTE_SHA_FULL)" >&2
    else
      echo "ROLLBACK FAILED · remote source restore" >&2
      rollback_failed=1
    fi
  fi

  if [ "$IMAGE_TAGS_MAY_MUTATE" = "1" ]; then
    if ssh "$SERVER" "docker image tag '$PREV_API_IMAGE' '$API_IMAGE_NAME' && docker image tag '$PREV_WEB_IMAGE' '$WEB_IMAGE_NAME'"; then
      echo "ROLLBACK · prior image tags restored" >&2
    else
      echo "ROLLBACK FAILED · image tag restore" >&2
      rollback_failed=1
    fi
  fi

  if [ "$CONTAINERS_MAY_MUTATE" = "1" ]; then
    if ssh "$SERVER" "cd '$REMOTE_DIR/deploy' && docker compose up -d --no-deps --force-recreate api web"; then
      echo "ROLLBACK · prior containers recreated" >&2
    else
      echo "ROLLBACK FAILED · container recreation" >&2
      rollback_failed=1
    fi
  fi

  # Prove rollback outcome. Never print a generic failure while prod remains in
  # an unknown mixed state.
  if [ "$REMOTE_SOURCE_MUTATED" = "1" ]; then
    local rollback_head
    rollback_head=$(ssh "$SERVER" "cd '$REMOTE_DIR' && git rev-parse HEAD" 2>/dev/null)
    if [ "$rollback_head" != "$PREV_REMOTE_SHA_FULL" ]; then
      echo "ROLLBACK FAILED · remote HEAD=$rollback_head expected=$PREV_REMOTE_SHA_FULL" >&2
      rollback_failed=1
    fi
  fi

  if [ "$CONTAINERS_MAY_MUTATE" = "1" ]; then
    local rollback_health=""
    for _ in $(seq 1 30); do
      rollback_health=$(ssh "$SERVER" "curl -sf http://localhost:3005/api/health" 2>/dev/null) && break
      sleep 2
    done
    local rollback_sha
    rollback_sha=$(printf '%s' "$rollback_health" | jq -r '.commit // "unknown"' 2>/dev/null)
    if [ "$rollback_sha" != "$PREV_SERVED_SHA" ]; then
      echo "ROLLBACK FAILED · served API=$rollback_sha expected=$PREV_SERVED_SHA" >&2
      rollback_failed=1
    fi

    local rollback_web_image rollback_web_sha
    rollback_web_image=$(ssh "$SERVER" "docker inspect --format='{{.Image}}' copilot-web" 2>/dev/null)
    rollback_web_sha=$(http_sha256 http://localhost:3002/ 2>/dev/null)
    if [ "$rollback_web_image" != "$PREV_WEB_IMAGE" ]; then
      echo "ROLLBACK FAILED · web image=$rollback_web_image expected=$PREV_WEB_IMAGE" >&2
      rollback_failed=1
    fi
    if [ "$rollback_web_sha" != "$PREV_HTTP_WEB_SHA" ]; then
      echo "ROLLBACK FAILED · served web bytes differ from captured prestate" >&2
      rollback_failed=1
    fi
  fi

  if [ "$EXT_PROMOTED" = "1" ]; then
    local restored_crx restored_xml restored_zip restored_codebase
    restored_crx=$(http_sha256 http://localhost:3002/extension/agent-copilot.crx 2>/dev/null)
    restored_xml=$(http_sha256 http://localhost:3002/extension/updates.xml 2>/dev/null)
    restored_zip=$(http_sha256 http://localhost:3002/extension/agent-copilot.zip 2>/dev/null)
    restored_codebase=$(http_sha256 "$PREV_EXT_CODEBASE" 2>/dev/null)
    if [ "$restored_crx" != "$PREV_HTTP_CRX_SHA" ] ||
       [ "$restored_xml" != "$PREV_HTTP_XML_SHA" ] ||
       [ "$restored_zip" != "$PREV_HTTP_ZIP_SHA" ] ||
       [ "$restored_codebase" != "$PREV_HTTP_CODEBASE_SHA" ]; then
      echo "ROLLBACK FAILED · served extension bytes differ from captured prestate" >&2
      rollback_failed=1
    fi
  fi

  [ -z "$LOCAL_PACK_ROOT" ] || rm -rf "$LOCAL_PACK_ROOT"
  [ -z "$REMOTE_BUILD_ROOT" ] || ssh "$SERVER" "rm -rf '$REMOTE_BUILD_ROOT'" >/dev/null 2>&1
  if [ "$REMOTE_LOCK_ACQUIRED" = "1" ]; then
    ssh "$SERVER" "rmdir '$REMOTE_LOCK_DIR'" >/dev/null 2>&1 || rollback_failed=1
  fi
  if [ "$LOCAL_LOCK_ACQUIRED" = "1" ]; then
    rmdir "$LOCAL_LOCK_DIR" >/dev/null 2>&1 || rollback_failed=1
  fi
  # A verified rollback no longer needs deploy-owned staging/backup trees.
  # Retain them only when rollback itself failed, where they are recovery data.
  if [ "$rollback_failed" -eq 0 ] && { [ -n "$EXT_STAGE" ] || [ -n "$EXT_BACKUP" ]; }; then
    ssh "$SERVER" "[ -z '$EXT_STAGE' ] || rm -rf '$EXT_STAGE'; [ -z '$EXT_BACKUP' ] || rm -rf '$EXT_BACKUP'" \
      >/dev/null 2>&1 || rollback_failed=1
  fi
  if [ "$rollback_failed" -ne 0 ]; then
    echo "!!! ROLLBACK FAILED — remote backup retained at $EXT_BACKUP" >&2
    exit 70
  fi
  echo "ROLLBACK VERIFIED" >&2
  exit "$original_rc"
}
trap rollback_on_failure EXIT

mkdir "$LOCAL_LOCK_DIR" 2>/dev/null \
  || fail "another local deploy holds $LOCAL_LOCK_DIR (remove only after proving no deploy runs)"
LOCAL_LOCK_ACQUIRED=1
ssh "$SERVER" "mkdir '$REMOTE_LOCK_DIR'" 2>/dev/null \
  || fail "another remote deploy holds $REMOTE_LOCK_DIR (remove only after proving no deploy runs)"
REMOTE_LOCK_ACQUIRED=1

echo "=== Deploying Support AI Agent Copilot ==="
cd "$REPO_ROOT"

echo "=== Source integrity ==="
[ "$(git branch --show-current)" = "main" ] || fail "deploy requires local main branch"
[ -z "$(git status --porcelain --untracked-files=all)" ] || fail "local worktree is dirty; commit/push intended files first"
git fetch --quiet origin main
LOCAL_SHA_FULL=$(git rev-parse HEAD)
ORIGIN_SHA_FULL=$(git rev-parse origin/main)
[ "$LOCAL_SHA_FULL" = "$ORIGIN_SHA_FULL" ] || fail "local HEAD != origin/main"
LOCAL_SHA=$(git rev-parse --short HEAD)

REMOTE_DIRTY=$(ssh "$SERVER" "cd '$REMOTE_DIR' && git status --porcelain --untracked-files=all")
# Production keeps generated catalog/credential material beside compose files.
# Preserve it in place; block every other dirty path so source drift can never
# enter a release. Do not hide these files with skip-worktree: the gate must
# continue seeing and classifying them explicitly.
UNEXPECTED_REMOTE_DIRTY=""
while IFS= read -r line; do
  [ -n "$line" ] || continue
  path=${line:3}
  case "$path" in
    deploy/credentials/*|credentials/*|deploy/.env.production.bak-*) ;;
    *) UNEXPECTED_REMOTE_DIRTY+="$line"$'\n' ;;
  esac
done <<< "$REMOTE_DIRTY"
if [ -n "$UNEXPECTED_REMOTE_DIRTY" ]; then
  printf '%s' "$UNEXPECTED_REMOTE_DIRTY" >&2
  fail "remote worktree has non-runtime dirt"
fi
[ -z "$REMOTE_DIRTY" ] || echo "REMOTE RUNTIME DIRT · preserved; source gate clean"
PREV_REMOTE_SHA_FULL=$(ssh "$SERVER" "cd '$REMOTE_DIR' && git rev-parse HEAD")
REMOTE_ORIGIN_SHA_FULL=$(ssh "$SERVER" "cd '$REMOTE_DIR' && git fetch --quiet origin main && git rev-parse origin/main")
[ "$REMOTE_ORIGIN_SHA_FULL" = "$LOCAL_SHA_FULL" ] || fail "remote origin/main != intended local/origin HEAD"

# Capture all served prestate before any mutation; rollback checks against it.
PREV_HEALTH_JSON=$(ssh "$SERVER" "curl -sf http://localhost:3005/api/health") \
  || fail "cannot capture current API health"
PREV_SERVED_SHA=$(printf '%s' "$PREV_HEALTH_JSON" | jq -r '.commit // "unknown"')
[ "$PREV_SERVED_SHA" != "unknown" ] || fail "cannot parse current served API commit"
PREV_SERVED_XML=$(curl -sf http://localhost:3002/extension/updates.xml) \
  || fail "cannot fetch currently served updates.xml"
PREV_EXT_VERSION=$(xml_attr "$PREV_SERVED_XML" version)
PREV_EXT_APPID=$(xml_attr "$PREV_SERVED_XML" appid)
PREV_EXT_CODEBASE=$(xml_attr "$PREV_SERVED_XML" codebase)
[ -n "$PREV_EXT_VERSION" ] && [ -n "$PREV_EXT_APPID" ] && [ -n "$PREV_EXT_CODEBASE" ] \
  || fail "cannot parse current extension identity/version"
case "$PREV_EXT_CODEBASE" in
  http://localhost:3002/extension/agent-copilot*.crx) ;;
  *) fail "current extension codebase is outside the trusted release path" ;;
esac
PREV_CODEBASE_FILE=${PREV_EXT_CODEBASE##*/}
case "$PREV_CODEBASE_FILE" in
  *[!A-Za-z0-9._-]*|'') fail "unsafe current extension codebase filename" ;;
esac
PREV_HTTP_CRX_SHA=$(http_sha256 http://localhost:3002/extension/agent-copilot.crx)
PREV_HTTP_XML_SHA=$(http_sha256 http://localhost:3002/extension/updates.xml)
PREV_HTTP_ZIP_SHA=$(http_sha256 http://localhost:3002/extension/agent-copilot.zip)
PREV_HTTP_CODEBASE_SHA=$(http_sha256 "$PREV_EXT_CODEBASE")
PREV_HTTP_WEB_SHA=$(http_sha256 http://localhost:3002/)
PREV_DISK_CODEBASE_SHA=$(ssh "$SERVER" "sha256sum '$EXT_LIVE/$PREV_CODEBASE_FILE'" | awk '{print $1}')
[ "$PREV_DISK_CODEBASE_SHA" = "$PREV_HTTP_CODEBASE_SHA" ] \
  || fail "current extension XML codebase bytes differ between disk and HTTP"

PREV_API_IMAGE=$(ssh "$SERVER" "docker inspect --format='{{.Image}}' copilot-api")
PREV_WEB_IMAGE=$(ssh "$SERVER" "docker inspect --format='{{.Image}}' copilot-web")
API_IMAGE_NAME=$(ssh "$SERVER" "docker inspect --format='{{.Config.Image}}' copilot-api")
WEB_IMAGE_NAME=$(ssh "$SERVER" "docker inspect --format='{{.Config.Image}}' copilot-web")
[ -n "$PREV_API_IMAGE" ] && [ -n "$PREV_WEB_IMAGE" ] &&
[ -n "$API_IMAGE_NAME" ] && [ -n "$WEB_IMAGE_NAME" ] \
  || fail "cannot identify rollback images"

echo "=== Pre-deploy gate: full local verification ==="
npm run verify || fail "local verification red"
npm run test:extension:chrome || fail "real Chrome extension smoke red"
[ -z "$(git status --porcelain --untracked-files=all)" ] \
  || fail "verification mutated the clean source tree"

# Pack only committed extension files. Ignored files and test-generated bytes
# cannot enter CRX/ZIP because source comes from git archive, not the worktree.
echo "=== Packing committed extension artifact ==="
LOCAL_PACK_ROOT=$(mktemp -d /tmp/agent-copilot-release-XXXXXXXX)
git archive "$LOCAL_SHA_FULL" src/extension | tar -x -C "$LOCAL_PACK_ROOT"
ARTIFACT_DIR="$LOCAL_PACK_ROOT/extension-dist"
EXT_SRC_DIR="$LOCAL_PACK_ROOT/src/extension" EXT_OUT_DIR="$ARTIFACT_DIR" \
  "$REPO_ROOT/ops/pack-extension.sh" || fail "extension pack failed"
python3 -c 'import sys, xml.etree.ElementTree as ET; ET.parse(sys.argv[1])' "$ARTIFACT_DIR/updates.xml" \
  || fail "packed updates.xml is not valid XML"

EXT_VERSION=$(node -p "require('$LOCAL_PACK_ROOT/src/extension/manifest.json').version")
LOCAL_UPDATES_XML=$(<"$ARTIFACT_DIR/updates.xml")
LOCAL_EXT_APPID=$(xml_attr "$LOCAL_UPDATES_XML" appid)
[ "$LOCAL_EXT_APPID" = "$PREV_EXT_APPID" ] \
  || fail "extension signing identity changed ($LOCAL_EXT_APPID != fleet $PREV_EXT_APPID)"
version_gt "$EXT_VERSION" "$PREV_EXT_VERSION" \
  || fail "extension version $EXT_VERSION is not newer than served $PREV_EXT_VERSION"
LOCAL_CRX_SHA=$(sha256_file "$ARTIFACT_DIR/agent-copilot.crx")
LOCAL_XML_SHA=$(sha256_file "$ARTIFACT_DIR/updates.xml")
LOCAL_ZIP_SHA=$(sha256_file "$ARTIFACT_DIR/agent-copilot.zip")
VERSIONED_CRX="agent-copilot-$EXT_VERSION.crx"
LOCAL_VERSIONED_CRX_SHA=$(sha256_file "$ARTIFACT_DIR/$VERSIONED_CRX")

# Build from a git archive, not the worktree. `git status` cannot expose
# ignored files; an exact commit tree plus strict .dockerignore makes the
# release marker a real source proof.
echo "=== Building exact-commit API + web images (old containers stay live) ==="
REMOTE_BUILD_ROOT="/tmp/agent-copilot-release-$LOCAL_SHA-$$"
IMAGE_TAGS_MAY_MUTATE=1
ssh "$SERVER" "mkdir '$REMOTE_BUILD_ROOT' && cd '$REMOTE_DIR' && git archive '$LOCAL_SHA_FULL' | tar -x -C '$REMOTE_BUILD_ROOT' && cp deploy/.env.production '$REMOTE_BUILD_ROOT/deploy/.env.production' && cd '$REMOTE_BUILD_ROOT/deploy' && docker compose build --build-arg GIT_SHA='$LOCAL_SHA' api web" \
  || fail "exact-commit image build failed"
ssh "$SERVER" "rm -rf '$REMOTE_BUILD_ROOT'" || fail "cannot remove temporary release tree"
REMOTE_BUILD_ROOT=""

echo "=== Advancing remote source ==="
ssh "$SERVER" "cd '$REMOTE_DIR' && git merge --ff-only '$LOCAL_SHA_FULL'"
REMOTE_SOURCE_MUTATED=1
[ "$(ssh "$SERVER" "cd '$REMOTE_DIR' && git rev-parse HEAD")" = "$LOCAL_SHA_FULL" ] \
  || fail "remote HEAD != intended commit after fast-forward"

CONTAINERS_MAY_MUTATE=1
ssh "$SERVER" "cd '$REMOTE_DIR/deploy' && docker compose up -d --no-deps api web"

echo "=== Verifying served API + web ==="
HEALTH_JSON=""
for _ in $(seq 1 30); do
  HEALTH_JSON=$(ssh "$SERVER" "curl -sf http://localhost:3005/api/health" 2>/dev/null) && break
  sleep 2
done
[ -n "$HEALTH_JSON" ] || fail "health endpoint unreachable after 60s"
HEALTH_STATUS=$(printf '%s' "$HEALTH_JSON" | jq -r '.status // "unknown"')
SERVED_SHA=$(printf '%s' "$HEALTH_JSON" | jq -r '.commit // "unknown"')
[ "$HEALTH_STATUS" = "ok" ] || fail "health status is '$HEALTH_STATUS'"
[ "$SERVED_SHA" = "$LOCAL_SHA" ] || fail "served commit $SERVED_SHA != intended $LOCAL_SHA"
WEB_RELEASE=$(curl -sf http://localhost:3002/release.json) || fail "web release marker unreachable"
[ "$(printf '%s' "$WEB_RELEASE" | jq -r '.commit // "unknown"')" = "$LOCAL_SHA" ] \
  || fail "served web image is not intended commit"
WEB_ROOT=$(curl -sf http://localhost:3002/) || fail "web root unreachable"
grep -qi '<html' <<< "$WEB_ROOT" || fail "web root smoke failed"
WEB_SMOKE_URL=http://localhost:3002 node tests/web/chrome-smoke.mjs \
  || fail "real Chrome web interaction smoke red"

echo "=== Warming optimize path ==="
WARM_OK=0
for i in $(seq 1 30); do
  if curl -sf -m 10 -X POST http://localhost:3002/api/optimize \
       -H 'Content-Type: application/json' -d '{"tests":["KFT"],"city":"BLR"}' \
       | grep -q '"resolved"'; then
    echo "optimize warm after ~$((i*2))s"
    WARM_OK=1
    break
  fi
  sleep 2
done
[ "$WARM_OK" = "1" ] || fail "optimize path never warmed in 60s"

echo "=== Running live known-cases ==="
REQUIRE_KNOWN_CASES=1 KNOWN_CASES_BASE_URL=http://localhost:3002 \
  npx vitest run tests/known-cases.test.ts || fail "live known-case regression"

echo "=== Staging extension artifacts ==="
EXT_STAGE="$REMOTE_DIR/deploy/extension-dist.stage-$LOCAL_SHA"
EXT_BACKUP="$REMOTE_DIR/deploy/extension-dist.backup-$LOCAL_SHA"
ssh "$SERVER" "test -f '$EXT_LIVE/agent-copilot.crx' && test -f '$EXT_LIVE/updates.xml' && test -f '$EXT_LIVE/agent-copilot.zip' && test -f '$EXT_LIVE/$PREV_CODEBASE_FILE' && rm -rf '$EXT_STAGE' '$EXT_BACKUP' && mkdir -p '$EXT_STAGE' '$EXT_BACKUP' && cp -a '$EXT_LIVE/agent-copilot.crx' '$EXT_LIVE/updates.xml' '$EXT_LIVE/agent-copilot.zip' '$EXT_BACKUP/' && { [ '$PREV_CODEBASE_FILE' = 'agent-copilot.crx' ] || cp -a '$EXT_LIVE/$PREV_CODEBASE_FILE' '$EXT_BACKUP/'; }" \
  || fail "cannot create complete extension rollback backup"
REMOTE_LIVE_CRX_SHA=$(ssh "$SERVER" "sha256sum '$EXT_LIVE/agent-copilot.crx'" | awk '{print $1}')
REMOTE_LIVE_XML_SHA=$(ssh "$SERVER" "sha256sum '$EXT_LIVE/updates.xml'" | awk '{print $1}')
REMOTE_LIVE_ZIP_SHA=$(ssh "$SERVER" "sha256sum '$EXT_LIVE/agent-copilot.zip'" | awk '{print $1}')
[ "$REMOTE_LIVE_CRX_SHA" = "$PREV_HTTP_CRX_SHA" ] &&
[ "$REMOTE_LIVE_XML_SHA" = "$PREV_HTTP_XML_SHA" ] &&
[ "$REMOTE_LIVE_ZIP_SHA" = "$PREV_HTTP_ZIP_SHA" ] \
  || fail "remote live extension bytes differ from captured HTTP prestate"

scp "$ARTIFACT_DIR/agent-copilot.crx" "$ARTIFACT_DIR/updates.xml" \
    "$ARTIFACT_DIR/agent-copilot.zip" "$ARTIFACT_DIR/$VERSIONED_CRX" "$SERVER:$EXT_STAGE/"
STAGED_CRX_SHA=$(ssh "$SERVER" "sha256sum '$EXT_STAGE/agent-copilot.crx'" | awk '{print $1}')
STAGED_XML_SHA=$(ssh "$SERVER" "sha256sum '$EXT_STAGE/updates.xml'" | awk '{print $1}')
STAGED_ZIP_SHA=$(ssh "$SERVER" "sha256sum '$EXT_STAGE/agent-copilot.zip'" | awk '{print $1}')
STAGED_VERSIONED_CRX_SHA=$(ssh "$SERVER" "sha256sum '$EXT_STAGE/$VERSIONED_CRX'" | awk '{print $1}')
[ "$LOCAL_CRX_SHA" = "$STAGED_CRX_SHA" ] &&
[ "$LOCAL_XML_SHA" = "$STAGED_XML_SHA" ] &&
[ "$LOCAL_ZIP_SHA" = "$STAGED_ZIP_SHA" ] &&
[ "$LOCAL_VERSIONED_CRX_SHA" = "$STAGED_VERSIONED_CRX_SHA" ] \
  || fail "staged extension hashes differ from committed artifacts"

# Publish immutable payloads first. updates.xml is the fleet commit pointer and
# moves atomically only after every referenced/downloadable byte is present.
# On rollback, retain the failed release's immutable versioned CRX. A client
# that already observed the short-lived pointer can still finish its download;
# restored XML stops advertising it to every other client.
EXT_PROMOTED=1
ssh "$SERVER" "install -m 644 '$EXT_STAGE/$VERSIONED_CRX' '$EXT_LIVE/$VERSIONED_CRX' && install -m 644 '$EXT_STAGE/agent-copilot.crx' '$EXT_LIVE/agent-copilot.crx' && install -m 644 '$EXT_STAGE/agent-copilot.zip' '$EXT_LIVE/agent-copilot.zip' && install -m 644 '$EXT_STAGE/updates.xml' '$EXT_LIVE/.updates.xml.$LOCAL_SHA' && mv -f '$EXT_LIVE/.updates.xml.$LOCAL_SHA' '$EXT_LIVE/updates.xml'"

# Reverse-proxy cutover can briefly return the prior pointer after the atomic
# disk move. Verify one coherent HTTP snapshot (bytes + semantics) and retry;
# never combine a new hash from one response with old XML from the next.
EXT_HTTP_VERIFIED=0
SERVED_XML_FILE="$LOCAL_PACK_ROOT/served-updates.xml"
for _ in $(seq 1 15); do
  if curl -sf http://localhost:3002/extension/updates.xml -o "$SERVED_XML_FILE" 2>/dev/null; then
    HTTP_XML_SHA=$(sha256_file "$SERVED_XML_FILE")
    SERVED_XML=$(<"$SERVED_XML_FILE")
  else
    HTTP_XML_SHA=""
    SERVED_XML=""
  fi
  HTTP_CRX_SHA=$(http_sha256 http://localhost:3002/extension/agent-copilot.crx 2>/dev/null || true)
  HTTP_ZIP_SHA=$(http_sha256 http://localhost:3002/extension/agent-copilot.zip 2>/dev/null || true)
  HTTP_VERSIONED_CRX_SHA=$(http_sha256 "http://localhost:3002/extension/$VERSIONED_CRX" 2>/dev/null || true)
  if [ "$LOCAL_CRX_SHA" = "$HTTP_CRX_SHA" ] &&
     [ "$LOCAL_XML_SHA" = "$HTTP_XML_SHA" ] &&
     [ "$LOCAL_ZIP_SHA" = "$HTTP_ZIP_SHA" ] &&
     [ "$LOCAL_VERSIONED_CRX_SHA" = "$HTTP_VERSIONED_CRX_SHA" ] &&
     [ "$(xml_attr "$SERVED_XML" version)" = "$EXT_VERSION" ] &&
     [ "$(xml_attr "$SERVED_XML" appid)" = "$PREV_EXT_APPID" ] &&
     printf '%s' "$SERVED_XML" | grep -Fq "codebase='http://localhost:3002/extension/$VERSIONED_CRX'"; then
    EXT_HTTP_VERIFIED=1
    break
  fi
  sleep 2
done
if [ "$EXT_HTTP_VERIFIED" != "1" ]; then
  echo "extension cutover last-seen: version=$(xml_attr "$SERVED_XML" version) xml=$HTTP_XML_SHA expected=$LOCAL_XML_SHA" >&2
  fail "HTTP extension cutover did not converge to committed artifact"
fi

DEPLOY_COMPLETE=1
trap - EXIT
rm -rf "$LOCAL_PACK_ROOT"
ssh "$SERVER" "rm -rf '$EXT_STAGE' '$EXT_BACKUP' && rmdir '$REMOTE_LOCK_DIR'" \
  || echo "WARNING · release passed; remote stage/backup cleanup failed"
REMOTE_LOCK_ACQUIRED=0
rmdir "$LOCAL_LOCK_DIR"
LOCAL_LOCK_ACQUIRED=0

echo "=== Deploy complete ==="
echo "DEPLOYED · api=$SERVED_SHA web=$LOCAL_SHA health=$HEALTH_STATUS known-cases=pass extension-artifact=$EXT_VERSION"
echo "FIELD VERIFICATION PENDING · fleet-installed version + booking-check T8 must pass before feedback closure"
echo "URL: http://localhost:3002"
