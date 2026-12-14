#!/usr/bin/env bash
# Switch the Pi from the old War Oracle service to Clash Commander, or back again.
#
#   sudo BRANCH=main ./scripts/switch-to-clash-commander.sh           # DRY RUN of the switch (changes nothing)
#   sudo BRANCH=main ./scripts/switch-to-clash-commander.sh --apply   # do the switch
#   sudo ./scripts/switch-to-clash-commander.sh rollback            # DRY RUN of the rollback
#   sudo ./scripts/switch-to-clash-commander.sh rollback --apply    # go back to War Oracle
#
# Required for the switch: BRANCH, the Clash-Commander-Bot branch to deploy. There is no default:
#   the script refuses to guess (an old default pointed at a stale branch). The rollback needs none.
# Optional: LIVE_TAG="#YOURTAG" also checks the real Clash API answers for that player (read-only).
#
# The switch:
#   1. checks the Pi (root, git, Node 20+, the War Oracle folder and its .env exist)
#   2. clones or updates Clash-Commander-Bot (BRANCH) into /opt/bots/Clash-Commander-Bot and runs npm ci --omit=dev
#      (War Oracle keeps running meanwhile, so the bots are down only for the checks below)
#   3. stops war-oracle, so its data files are final and two bots never post the same alert
#   4. COPIES (never moves) War Oracle's .env and data/*.json into the new folder; the old folder stays
#      exactly as it is, for the rollback. Existing files in the new folder are never overwritten.
#   5. installs the clash-commander unit, runs the bot's preflight and read-only live check
#   6. only if both pass: enables and starts clash-commander, disables war-oracle, and waits for a fresh
#      heartbeat written after that start (a heartbeat left by an earlier run never counts). If anything
#      fails from step 3 on, war-oracle is put back as it was: running or not, on boot or not.
#
# Never prints .env values (it only tests that the file exists). Never deletes anything.
#
# Overrides (defaults shown): BOTS_USER=bots BOTS_DIR=/opt/bots
#   REPO_URL=https://github.com/PHTMGatt/Clash-Commander-Bot.git LIVE_TAG= WAIT_SECONDS=90
set -euo pipefail

usage() { sed -n '2,10p' "$0" | sed 's/^# \{0,1\}//'; }

MODE=switch
APPLY=0
for arg in "$@"; do
  case "$arg" in
    switch | rollback) MODE="$arg" ;;
    --apply) APPLY=1 ;;
    -h | --help) usage; exit 0 ;;
    *) echo "Unknown argument: $arg" >&2; usage >&2; exit 2 ;;
  esac
done

BOTS_USER="${BOTS_USER:-bots}"
BOTS_DIR="${BOTS_DIR:-/opt/bots}"
BRANCH="${BRANCH:-}"
REPO_URL="${REPO_URL:-https://github.com/PHTMGatt/Clash-Commander-Bot.git}"
SYSTEMD_DIR="${SYSTEMD_DIR:-/etc/systemd/system}"
LIVE_TAG="${LIVE_TAG:-}"
WAIT_SECONDS="${WAIT_SECONDS:-90}"
SETTLE_SECONDS="${SETTLE_SECONDS:-5}"

OLD_UNIT=war-oracle
NEW_UNIT=clash-commander
OLD_DIR="$BOTS_DIR/War-Oracle-Bot"
NEW_DIR="$BOTS_DIR/Clash-Commander-Bot"
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
UNIT_TEMPLATE="$HERE/../systemd/$NEW_UNIT.service"

step() { printf '\n== %s\n' "$*"; }
say() { printf '   %s\n' "$*"; }
die() { printf '\nSTOPPED: %s\n' "$*" >&2; exit 1; }
# Changes go through run(): printed in a dry run, executed with --apply. Arguments never hold secrets.
run() {
  if [ "$APPLY" = 1 ]; then "$@"; else printf '   [dry run] would run: %s\n' "$*"; fi
}
# A command as the service user inside the new bot folder (npm reads .env from there).
in_bot() {
  if [ "$APPLY" = 1 ]; then (cd "$NEW_DIR" && sudo -u "$BOTS_USER" "$@"); else printf '   [dry run] would run in %s: %s\n' "$NEW_DIR" "$*"; fi
}
active() { systemctl is-active --quiet "$1" 2>/dev/null; }
enabled() { systemctl is-enabled --quiet "$1" 2>/dev/null; }
state_of() { printf '%s: %s, %s' "$1" "$(active "$1" && echo running || echo stopped)" "$(enabled "$1" && echo 'starts on boot' || echo 'not on boot')"; }

# Copy one file without ever overwriting, owned by the service user, with the given mode.
copy_new() {
  local src="$1" dst="$2" mode="$3"
  if [ -e "$dst" ]; then say "kept $(basename "$dst") already in the new folder (not overwritten)"; return 0; fi
  if [ "$APPLY" = 1 ]; then
    cp -p "$src" "$dst"
    chown "$BOTS_USER:$BOTS_USER" "$dst"
    chmod "$mode" "$dst"
    say "copied $(basename "$dst")"
  else
    printf '   [dry run] would copy %s -> %s (mode %s)\n' "${src#"$BOTS_DIR"/}" "${dst#"$BOTS_DIR"/}" "$mode"
  fi
}

common_checks() {
  step "Checks"
  if [ "$APPLY" = 1 ] && [ "$(id -u)" -ne 0 ]; then die "run it with sudo"; fi
  for c in git node npm systemctl sudo; do command -v "$c" >/dev/null || die "$c is missing"; done
  local major
  major="$(node -p 'process.versions.node.split(".")[0]')"
  [ "$major" -ge 20 ] || die "Node 20+ is required, found $(node -v)"
  say "Node $(node -v), user $BOTS_USER, folder $BOTS_DIR"
  say "$(state_of "$OLD_UNIT")"
  say "$(state_of "$NEW_UNIT")"
  [ "$APPLY" = 1 ] || say "DRY RUN: nothing below is changed. Add --apply to do it."
}

# ---------------------------------------------------------------- rollback
rollback() {
  common_checks
  [ -f "$SYSTEMD_DIR/$OLD_UNIT.service" ] || die "$OLD_UNIT is not installed ($SYSTEMD_DIR/$OLD_UNIT.service missing): nothing to go back to"
  [ -d "$OLD_DIR" ] || die "$OLD_DIR is missing: nothing to go back to"

  step "Stop Clash Commander (its folder, data and unit file stay, for another try later)"
  if active "$NEW_UNIT"; then run systemctl stop "$NEW_UNIT"; else say "$NEW_UNIT is not running"; fi
  if enabled "$NEW_UNIT"; then run systemctl disable "$NEW_UNIT"; else say "$NEW_UNIT does not start on boot"; fi

  step "Start War Oracle again"
  run systemctl enable "$OLD_UNIT"
  run systemctl start "$OLD_UNIT"
  if [ "$APPLY" = 1 ]; then
    sleep "$SETTLE_SECONDS"
    active "$OLD_UNIT" || die "$OLD_UNIT did not stay up. Look at: journalctl -u $OLD_UNIT -n 40"
    say "$(state_of "$OLD_UNIT")"
  fi

  step "Done"
  if [ "$APPLY" = 1 ]; then
    say "Back on War Oracle. Nothing was deleted: $NEW_DIR is kept."
  else
    say "Dry run finished. To roll back for real: sudo $0 rollback --apply"
  fi
}

# ---------------------------------------------------------------- switch
OLD_WAS_RUNNING=0
OLD_WAS_ENABLED=0
SWITCHED=0
STARTED_NEW=0
# If anything fails once War Oracle may have been touched, put it back the way it was.
restore_on_failure() {
  local code=$?
  if [ "$code" -ne 0 ] && [ "$SWITCHED" = 0 ]; then
    printf '\nSomething failed during the switch: putting War Oracle back.\n' >&2
    if [ "$STARTED_NEW" = 1 ]; then
      systemctl stop "$NEW_UNIT" || true
      systemctl disable "$NEW_UNIT" >/dev/null 2>&1 || true
    fi
    if [ "$OLD_WAS_ENABLED" = 1 ]; then systemctl enable "$OLD_UNIT" >/dev/null 2>&1 || true; fi
    if [ "$OLD_WAS_RUNNING" = 1 ]; then
      systemctl start "$OLD_UNIT" || true
      active "$OLD_UNIT" || printf 'War Oracle did NOT start, check: journalctl -u war-oracle -n 40\n' >&2
    fi
    printf '%s. Nothing was deleted. Read the lines above, fix, and run the switch again.\n' "$(state_of "$OLD_UNIT")" >&2
  fi
  exit "$code"
}

# Healthy = running, and src/health.js accepts a heartbeat written since this run started the unit.
# Without that check, a heartbeat left by an earlier run (e.g. rolled back a few minutes ago) is
# still "fresh" for health.js (limit 10 minutes) and would pass for a bot that never got going.
# The file's full timestamp is compared with the one taken just before the start, so even a
# heartbeat from the same second is told apart.
HEARTBEAT_BEFORE=
heartbeat_time() { stat -c %y "$NEW_DIR/data/heartbeat.json" 2>/dev/null; }
healthy() {
  local written
  active "$NEW_UNIT" || return 1
  written="$(heartbeat_time)" || return 1
  [ "$written" != "$HEARTBEAT_BEFORE" ] || return 1
  (cd "$NEW_DIR" && sudo -u "$BOTS_USER" node src/health.js >/dev/null 2>&1)
}

switch() {
  common_checks
  [ -d "$OLD_DIR" ] || die "$OLD_DIR is missing. For a fresh Pi use install.sh instead."
  [ -f "$OLD_DIR/.env" ] || die "$OLD_DIR/.env is missing (it holds the tokens to carry over)"
  [ -f "$UNIT_TEMPLATE" ] || die "unit template missing: $UNIT_TEMPLATE"
  if active "$NEW_UNIT" && ! active "$OLD_UNIT"; then
    say "Already switched: $NEW_UNIT is running and $OLD_UNIT is stopped. Nothing to do."
    return 0
  fi

  step "Get Clash Commander ($BRANCH) into $NEW_DIR"
  if [ -d "$NEW_DIR/.git" ]; then
    run sudo -u "$BOTS_USER" git -C "$NEW_DIR" fetch --quiet origin "$BRANCH"
    run sudo -u "$BOTS_USER" git -C "$NEW_DIR" checkout --quiet "$BRANCH"
    run sudo -u "$BOTS_USER" git -C "$NEW_DIR" merge --ff-only --quiet "origin/$BRANCH"
  elif [ -e "$NEW_DIR" ]; then
    die "$NEW_DIR exists but is not a git checkout. Move it aside yourself, then run this again."
  else
    run sudo -u "$BOTS_USER" git clone --quiet --branch "$BRANCH" "$REPO_URL" "$NEW_DIR"
  fi
  in_bot npm ci --omit=dev --no-fund --no-audit
  in_bot mkdir -p data

  step "Stop War Oracle (its folder is left exactly as it is)"
  if [ "$APPLY" = 1 ]; then
    if active "$OLD_UNIT"; then OLD_WAS_RUNNING=1; fi
    if enabled "$OLD_UNIT"; then OLD_WAS_ENABLED=1; fi
    trap restore_on_failure EXIT
  fi
  if active "$OLD_UNIT"; then
    run systemctl stop "$OLD_UNIT"
  else
    say "$OLD_UNIT is not running"
  fi

  step "Copy settings and data from War Oracle (copies; nothing is moved or deleted)"
  copy_new "$OLD_DIR/.env" "$NEW_DIR/.env" 600
  local found=0 f name
  for f in "$OLD_DIR"/data/*.json; do
    [ -e "$f" ] || continue
    name="$(basename "$f")"
    case "$name" in heartbeat.json) continue ;; esac # War Oracle's liveness file means nothing to the new bot
    found=1
    copy_new "$f" "$NEW_DIR/data/$name" 640
  done
  [ "$found" = 1 ] || say "War Oracle has no data/*.json files: Clash Commander starts with empty history"

  step "Install the $NEW_UNIT service (not started yet)"
  if [ "$APPLY" = 1 ]; then
    sed -e "s#@BOTS_USER@#$BOTS_USER#g" -e "s#@BOTS_DIR@#$BOTS_DIR#g" "$UNIT_TEMPLATE" > "$SYSTEMD_DIR/$NEW_UNIT.service"
    say "wrote $SYSTEMD_DIR/$NEW_UNIT.service"
  else
    say "[dry run] would write $SYSTEMD_DIR/$NEW_UNIT.service from systemd/$NEW_UNIT.service"
  fi
  run systemctl daemon-reload

  step "Preflight (settings, data folder, slash commands, Discord and Clash API accept the tokens; prints no secret)"
  in_bot npm run --silent preflight || die "preflight failed: fix the lines marked with a cross above"

  step "Live check (read-only: bot identity, servers, registered commands${LIVE_TAG:+, real API fields for $LIVE_TAG})"
  if [ -n "$LIVE_TAG" ]; then
    in_bot npm run --silent live-check -- --tag "$LIVE_TAG" || die "live check failed: read the lines marked with a cross above"
  else
    in_bot npm run --silent live-check || die "live check failed: read the lines marked with a cross above"
  fi

  step "Switch: start $NEW_UNIT, retire $OLD_UNIT from boot"
  run systemctl enable "$NEW_UNIT"
  [ "$APPLY" = 1 ] && STARTED_NEW=1
  HEARTBEAT_BEFORE="$(heartbeat_time || true)"
  run systemctl start "$NEW_UNIT"
  if enabled "$OLD_UNIT" || [ "$APPLY" = 0 ]; then run systemctl disable "$OLD_UNIT"; fi

  if [ "$APPLY" = 1 ]; then
    step "Waiting up to ${WAIT_SECONDS}s for Clash Commander's first heartbeat"
    local waited=0
    until healthy; do
      [ "$waited" -lt "$WAIT_SECONDS" ] || die "$NEW_UNIT did not report healthy in ${WAIT_SECONDS}s. Look at: journalctl -u $NEW_UNIT -n 60"
      sleep 5
      waited=$((waited + 5))
    done
    SWITCHED=1
    say "healthy after about ${waited}s"
    say "$(state_of "$NEW_UNIT")"
    say "$(state_of "$OLD_UNIT")"
  fi

  step "Done"
  if [ "$APPLY" = 1 ]; then
    say "Clash Commander is live. Logs: journalctl -u $NEW_UNIT -f"
    say "Go back any time:  sudo $0 rollback --apply   ($OLD_DIR was not touched)"
  else
    say "Dry run finished: nothing was changed. To switch for real: sudo BRANCH=$BRANCH $0 --apply"
  fi
}

if [ "$MODE" = switch ] && [ -z "$BRANCH" ]; then
  printf 'BRANCH is not set. Say which Clash-Commander-Bot branch to deploy, for example:\n' >&2
  printf '  sudo BRANCH=main %s%s\n' "$0" "$([ "$APPLY" = 1 ] && echo ' --apply')" >&2
  exit 2
fi
if [ "$MODE" = rollback ]; then rollback; else switch; fi
