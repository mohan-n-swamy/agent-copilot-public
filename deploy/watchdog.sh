#!/usr/bin/env bash
# copilot-api watchdog
# Probes /health; if 2 consecutive failures, restarts the container and posts to Slack.
# Runs every 2 min via cron. Log: /var/log/copilot-watchdog.log
set -u

ENV_FILE="/opt/agent-copilot/deploy/.env.production"
HEALTH_URL="http://127.0.0.1:3005/health"
# /api/health returns { status: "ok" | "degraded", abbreviations: {...} }
# Used to detect silent matching-engine degradation (abbrev sheet load failed)
API_HEALTH_URL="http://127.0.0.1:3005/api/health"
STATE_DIR="/var/lib/copilot-watchdog"
FAIL_COUNT_FILE="$STATE_DIR/fail_count"
DEGRADED_STATE_FILE="$STATE_DIR/degraded_state"
LOG_FILE="/var/log/copilot-watchdog.log"
FAIL_THRESHOLD=2

mkdir -p "$STATE_DIR"
touch "$FAIL_COUNT_FILE" "$DEGRADED_STATE_FILE" "$LOG_FILE"

log() {
  echo "$(date '+%Y-%m-%d %H:%M:%S') $*" >> "$LOG_FILE"
}

get_fail_count() {
  cat "$FAIL_COUNT_FILE" 2>/dev/null || echo 0
}

set_fail_count() {
  echo "$1" > "$FAIL_COUNT_FILE"
}

slack_post() {
  local text="$1"
  # Source env file to get SLACK_BOT_TOKEN + SLACK_CHANNEL
  # shellcheck disable=SC1090
  set -a; . "$ENV_FILE" 2>/dev/null || true; set +a
  if [ -z "${SLACK_BOT_TOKEN:-}" ]; then
    log "slack: SLACK_BOT_TOKEN unset, skipping alert"
    return 0
  fi
  local channel="${SLACK_CHANNEL:-#copilot-alerts}"
  local payload
  payload=$(printf '{"channel":"%s","text":%s}' "$channel" "$(printf '%s' "$text" | python3 -c 'import json,sys; print(json.dumps(sys.stdin.read()))')")
  local resp
  resp=$(curl -sS --max-time 10 \
    -H "Authorization: Bearer $SLACK_BOT_TOKEN" \
    -H "Content-Type: application/json; charset=utf-8" \
    -d "$payload" \
    https://slack.com/api/chat.postMessage 2>&1)
  if echo "$resp" | grep -q '"ok":true'; then
    log "slack: posted to $channel"
  else
    log "slack: post failed: $resp"
  fi
}

restart_container() {
  log "restart: stopping + recreating copilot-api"
  docker stop copilot-api >/dev/null 2>&1 || true
  docker rm copilot-api >/dev/null 2>&1 || true
  docker run -d \
    --name copilot-api \
    --restart unless-stopped \
    --env-file "$ENV_FILE" \
    -v /opt/agent-copilot:/app \
    -v /opt/agent-copilot/deploy/credentials:/app/credentials:ro \
    -p 127.0.0.1:3005:3002 \
    --network proxy-net \
    -w /app \
    node dist/server/index.js >/dev/null 2>&1
  local run_exit=$?
  if [ $run_exit -ne 0 ]; then
    log "restart: docker run failed with exit $run_exit"
    return 1
  fi
  # Wait up to 15s for /health to come back
  for i in 1 2 3 4 5 6 7 8; do
    sleep 2
    if curl -sS --max-time 3 "$HEALTH_URL" | grep -q '"ok":true'; then
      log "restart: /health ok after ${i}x2s"
      return 0
    fi
  done
  log "restart: /health still failing after 16s"
  return 1
}

# --- main probe ---
probe_output=$(curl -sS --max-time 5 "$HEALTH_URL" 2>&1)
probe_exit=$?

if [ $probe_exit -eq 0 ] && echo "$probe_output" | grep -q '"ok":true'; then
  # Uptime healthy — reset fail counter silently
  prev=$(get_fail_count)
  if [ "$prev" != "0" ]; then
    log "recovered: /health ok (prev fail count $prev)"
    set_fail_count 0
  fi

  # --- degraded-state probe ---
  # Hit /api/health for the richer body. If sheet load failed at boot, status
  # flips to "degraded" and we alert ONCE on the transition (not every 2 min).
  api_body=$(curl -sS --max-time 5 "$API_HEALTH_URL" 2>/dev/null || echo '')
  if echo "$api_body" | grep -q '"status":"degraded"'; then
    current_state="degraded"
  elif echo "$api_body" | grep -q '"status":"ok"'; then
    current_state="ok"
  else
    current_state="unknown"  # couldn't parse, don't alert
  fi
  prev_state=$(cat "$DEGRADED_STATE_FILE" 2>/dev/null || echo "ok")

  if [ "$current_state" = "degraded" ] && [ "$prev_state" != "degraded" ]; then
    log "degraded: abbreviations sheet load failed — posting alert"
    sheet_err=$(echo "$api_body" | python3 -c 'import json,sys; d=json.load(sys.stdin); print(d.get("abbreviations",{}).get("sheetError","(no error)"))' 2>/dev/null || echo '(parse error)')
    total_count=$(echo "$api_body" | python3 -c 'import json,sys; print(json.load(sys.stdin).get("abbreviations",{}).get("totalCount","?"))' 2>/dev/null || echo '?')
    slack_post ":warning: *copilot-api DEGRADED — abbreviations sheet load failed*
Matching engine running in fallback-only mode (${total_count} aliases instead of ~678).
Sheet access error: \`${sheet_err}\`
Fix: check /opt/agent-copilot/deploy/credentials/google-credentials.json service account has Editor on sheet 1EXAMPLE_SHEET_ID_00000000000000000000000000
See wiki/agent-copilot.md → Production Runbook → Google Sheets abbreviations
Host: \`$(hostname)\`"
    echo "degraded" > "$DEGRADED_STATE_FILE"
  elif [ "$current_state" = "ok" ] && [ "$prev_state" = "degraded" ]; then
    log "recovered: abbreviations sheet loaded — posting recovery"
    slack_post ":white_check_mark: *copilot-api RECOVERED — abbreviations sheet loaded*
Matching engine back to full strength.
Host: \`$(hostname)\`"
    echo "ok" > "$DEGRADED_STATE_FILE"
  fi

  exit 0
fi

# Failure path
fails=$(($(get_fail_count) + 1))
set_fail_count "$fails"
log "probe failed ($fails/$FAIL_THRESHOLD): exit=$probe_exit output=$(echo "$probe_output" | tr -d '\n' | head -c 200)"

if [ "$fails" -lt "$FAIL_THRESHOLD" ]; then
  exit 0
fi

# At threshold — restart + alert
container_state=$(docker inspect copilot-api --format '{{.State.Status}} exit={{.State.ExitCode}} oom={{.State.OOMKilled}}' 2>/dev/null || echo "missing")
log "ACTION: restarting (container state: $container_state)"

if restart_container; then
  set_fail_count 0
  slack_post ":green_heart: *copilot-api recovered*
Watchdog detected ${FAIL_THRESHOLD} failed /health probes and restarted the container.
Previous state: \`$container_state\`
Host: \`$(hostname)\`
Log: \`$LOG_FILE\`"
else
  slack_post ":rotating_light: *copilot-api restart FAILED*
Watchdog tried to restart after ${FAIL_THRESHOLD} failed probes but /health is still down.
Container state before restart: \`$container_state\`
Host: \`$(hostname)\`
Manual intervention needed. Log: \`$LOG_FILE\`"
fi
