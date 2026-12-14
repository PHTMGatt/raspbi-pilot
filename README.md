# raspbi-pilot

[![CI](https://github.com/PHTMGatt/raspbi-pilot/actions/workflows/ci.yml/badge.svg)](https://github.com/PHTMGatt/raspbi-pilot/actions/workflows/ci.yml)

![raspbi-pilot](docs/screenshot.png)

Two Discord bots, one Raspberry Pi: an installer and locked-down systemd services that keep both bots running, each on its own, after a crash or a reboot.

Solo project by Bryen Gatt, in Bash and systemd, with Node.js tests. It is a set of scripts, so there is no live site.

| Service | Repo | What it is |
| --- | --- | --- |
| `legacy-bot` | [Discord-Legacy-Bot](https://github.com/PHTMGatt/Discord-Legacy-Bot) | Commit formatter + GitHub push alerts |
| `clash-commander` | [Clash-Commander-Bot](https://github.com/PHTMGatt/Clash-Commander-Bot) | Clash of Clans player companion, war alerts + channel tools (was War Oracle) |

**The ideas worth a look**

- **One service per bot**, so a crash in one never takes the other down. The bot code stays in its own repo.
- **Least privilege:** a user with no login shell, a read-only file system except each bot's `data/` folder, and no way to gain new privileges ([`systemd/`](systemd)).
- **Secrets stay on the Pi:** the installer creates empty `.env` files that only the service user can read. It never asks for a token or prints one.
- **A switch that undoes itself:** [`switch-to-clash-commander.sh`](scripts/switch-to-clash-commander.sh) is a dry run by default, and starts the old bot again if any check fails.

## Status

**Not yet run on a real Pi.** `npm test` checks the installer's syntax and the unit files, and runs the switch script for real against a fake Pi (stand-ins for `systemctl` and `sudo`, real file copies), including failed switches and the rollback.

## What you need

- A Raspberry Pi with Raspberry Pi OS (64-bit) and internet.
- `git` and **Node 20+**. If Node is missing or old:
  ```bash
  curl -fsSL https://deb.nodesource.com/setup_22.x | sudo -E bash -
  sudo apt install -y nodejs git
  ```
- Two Discord bot tokens, one per bot (from the Discord developer portal). For **Legacy Bot**, open its app in the Developer Portal, go to **Bot**, and turn on the privileged **Message Content Intent**. Without it the bot cannot log in ("Used disallowed intents"). Clash Commander needs no privileged intents.
- **If the bots already run on another machine (the PC), stop them there first** (and disable any auto-start). Two copies logged in with the same token answer every command and send every alert twice. To keep the watched repos and the last war snapshot, copy the old `data/` folders over after the install (see "Move from the PC").
- A Clash of Clans API key, **created for the Pi's public IP** (keys are IP-locked, so the PC's key will not work on the Pi).

## Install

```bash
git clone https://github.com/PHTMGatt/raspbi-pilot.git
cd raspbi-pilot
sudo ./install.sh
```

The installer:

1. Creates a locked-down service user `bots` (no login shell) with home `/opt/bots`.
2. Clones both bots (branch `main`; override with `BRANCH=<name>`, or only Clash Commander's with `CLASH_BRANCH=<name>`, e.g. `CLASH_BRANCH=gw/clash-commander-1204 sudo -E ./install.sh`) and runs `npm ci --omit=dev`.
3. Creates an `.env` per bot from its own template (`env/legacy-bot.env.example`, `env/clash-commander.env.example`), `chmod 600`, owned by the service user, with **empty values**. Each file already has its own active `DISCORD_TOKEN=` line. It never asks for or stores tokens.
4. Installs and enables the two systemd units (hardened: no new privileges, read-only filesystem except the bot's own `data/` folder). It does not start them.

Then:

```bash
sudo -u bots nano /opt/bots/Discord-Legacy-Bot/.env   # tokens go here, nowhere else
sudo -u bots nano /opt/bots/Clash-Commander-Bot/.env
(cd /opt/bots/Clash-Commander-Bot && sudo -u bots npm run preflight)   # READY before you start (Clash Commander 3.3 and newer)
sudo systemctl start legacy-bot clash-commander
journalctl -u legacy-bot -u clash-commander -f
```

### Variables (names only)

The two files in `env/` list them (names only); the bot READMEs explain each one. Notes:

- Write plain `NAME=value` lines: no quotes, no `export`, no trailing `# comments` (systemd and dotenv parse them differently).
- Each bot has its **own** `DISCORD_TOKEN` (two separate Discord apps).
- Leave `DATA_DIR` unset. The units are read-only except `<bot dir>/data` (`ProtectSystem=strict`, `ReadWritePaths`). If you set it anyway, add that folder to `ReadWritePaths=` in the unit and run `sudo systemctl daemon-reload`.
- Clash Commander's `POLL_SECONDS` must be 30 or more.
- A start with an unfilled `.env` fails; `journalctl -u <service> -n 40` shows "DISCORD_TOKEN is not set". Clash Commander exits with code 78 for that and systemd does not restart-loop it. Fill the file, then `sudo systemctl restart <service>`.

| Bot | Needs |
| --- | --- |
| Legacy Bot | `DISCORD_TOKEN`, `GITHUB_WEBHOOK_SECRET` (for push alerts) |
| Clash Commander | `DISCORD_TOKEN` (its own), `COC_TOKEN`; `CLAN_TAG` and `WAR_ALERTS_CHANNEL_ID` for home-clan alerts; optional `OWNER_IDS`, `GUILD_ID` |

Overrides for the installer: `BOTS_USER`, `BOTS_DIR`, `BRANCH`, `CLASH_BRANCH`, `OWNER`.

## Operate

```bash
systemctl status legacy-bot clash-commander      # state
sudo systemctl restart clash-commander           # restart one
sudo ./install.sh && sudo systemctl restart legacy-bot clash-commander   # update both
```

Services restart on crash and start on boot.

### Move from the PC

Stop the PC copies, then (on the Pi, as a user that can read the files) copy the old state **before the first start**:

```bash
sudo systemctl stop legacy-bot clash-commander
# copy Discord-Legacy-Bot/data/store.json and Clash-Commander-Bot/data/*.json into the Pi's data folders
sudo chown bots:bots /opt/bots/Discord-Legacy-Bot/data/* /opt/bots/Clash-Commander-Bot/data/*
sudo systemctl start legacy-bot clash-commander
```

Starting empty is fine too: every `/watch` is then redone and the last war snapshot is gone.

### Back up and restore

```bash
sudo tar -czf ~/bot-data-$(date +%F).tgz -C /opt/bots Discord-Legacy-Bot/data Clash-Commander-Bot/data   # no .env inside
# restore: stop, inspect, extract as the service user, start
sudo systemctl stop legacy-bot clash-commander
tar -tzf ~/bot-data-DATE.tgz
sudo -u bots tar -xzf ~/bot-data-DATE.tgz -C /opt/bots
sudo systemctl start legacy-bot clash-commander
```

The `.env` files are not in the archive on purpose: keep the tokens in a password manager.

## Switch an existing Pi from War Oracle to Clash Commander

War Oracle's Discord app **is** Clash Commander now (renamed 2026-12-07), so its token, `.env` names and `data/` files carry over unchanged. `scripts/switch-to-clash-commander.sh` does the move. It is a **dry run unless you add `--apply`**, it never deletes or moves anything, and it never prints `.env` values.

```bash
cd ~/raspbi-pilot && git fetch origin && git checkout main && git pull --ff-only origin main
sudo BRANCH=main ./scripts/switch-to-clash-commander.sh                       # 1. dry run: shows every step, changes nothing
sudo BRANCH=main LIVE_TAG="#YOURTAG" ./scripts/switch-to-clash-commander.sh --apply   # 2. the switch
sudo ./scripts/switch-to-clash-commander.sh rollback --apply      # back to War Oracle, any time
```

`BRANCH` (the Clash-Commander-Bot branch to deploy) is required for the switch and has no default: without it the script stops before doing anything (exit code 2) instead of guessing. The rollback does not need it.

What `--apply` does, in order:

1. Clones `Clash-Commander-Bot` (branch `BRANCH`) into `/opt/bots/Clash-Commander-Bot` and runs `npm ci --omit=dev`. War Oracle keeps running meanwhile.
2. Stops `war-oracle`.
3. **Copies** `/opt/bots/War-Oracle-Bot/.env` (mode 600) and `data/*.json` into the new folder. The old folder is left exactly as it is. Files already in the new folder are never overwritten.
4. Installs the `clash-commander` unit, then runs the bot's `npm run preflight` and the read-only `npm run live-check` (with `LIVE_TAG`, it also checks the real Clash API answers for that player).
5. Only if both pass: enables and starts `clash-commander`, disables `war-oracle`, and waits up to 90 s for the first heartbeat written after that start. A heartbeat left in `data/` by an earlier attempt (for example one rolled back a few minutes ago) never counts.

If any step from 2 on fails, the script puts War Oracle back the way it was (running or not, starting on boot or not) and stops. `rollback --apply` stops and disables `clash-commander` and enables and starts `war-oracle`; the Clash Commander folder and unit stay for another try.

Switch outside a war's battle day if you can: the old War Oracle on `main` kept its sent alerts in memory only, so a war that is already running can get one repeated alert after the switch.

## GitHub push alerts need a way in

Legacy Bot receives GitHub webhooks on port 3000 (`/github`). From a home network, use a tunnel (for example a Cloudflare Tunnel to `http://localhost:3000`) instead of opening router ports. Publish **only** the `/github` path through the tunnel (an ingress rule such as `path: ^/github$`), so the status page and `/healthz` stay private; `/github` fails closed without `GITHUB_WEBHOOK_SECRET`. The bot listens on all interfaces, so keep port 3000 off the router. Slash commands, Legacy mode and all of Clash Commander only make outbound connections and need nothing opened.

## Not here yet (plan)

Heartbeat and monitoring, Mongo backups, wake-on-LAN for the PC, a job queue and a read-only dashboard are planned as later steps.

## CI

Every pull request runs the tests, `npm audit`, a gitleaks secret scan and a config check. The tests also make sure the files in `env/` hold no values.
