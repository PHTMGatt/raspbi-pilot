// scripts/switch-to-clash-commander.sh against a fake Pi: fake systemctl, sudo, id and chown in a temp
// folder, real file copies. No Pi, no network, no real tokens, nothing outside the temp folder.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const root = path.join(__dirname, '..');
const SCRIPT = path.join(root, 'scripts', 'switch-to-clash-commander.sh');
const hasBash = !spawnSync('bash', ['-c', 'exit 0']).error;
const skip = hasBash ? false : 'no bash on this machine (CI has one)';
const FAKE_SECRET = ['fake', 'discord', 'value', 'for', 'tests'].join('.'); // not a real token
const slash = (p) => p.replace(/\\/g, '/');

const FAKES = {
  date: '#!/bin/sh\n[ -n "$FAKE_NOW" ] && { echo "$FAKE_NOW"; exit 0; }\nexec /bin/date "$@"\n',
  id: '#!/bin/sh\necho 0\n',
  chown: '#!/bin/sh\necho "chown $*" >> "$FAKE_LOG"\n',
  systemctl: `#!/bin/sh
echo "systemctl $*" >> "$FAKE_LOG"
[ "$2" = "--quiet" ] && u="$3" || u="$2"
case "$1" in
  is-active) test -f "$FAKE_STATE/$u.active" ;;
  is-enabled) test -f "$FAKE_STATE/$u.enabled" ;;
  start) touch "$FAKE_STATE/$u.active"
    # The fake bot writes its first heartbeat on start, unless FAKE_BOT_HB=0 (it crashes before its first poll).
    if [ "$u" = clash-commander ] && [ "\${FAKE_BOT_HB:-1}" = 1 ] && [ -n "$FAKE_NEWDIR" ]; then echo '{}' > "$FAKE_NEWDIR/data/heartbeat.json"; fi ;;
  stop) rm -f "$FAKE_STATE/$u.active" ;;
  enable) touch "$FAKE_STATE/$u.enabled" ;;
  disable) rm -f "$FAKE_STATE/$u.enabled" ;;
  *) exit 0 ;;
esac
`,
  sudo: `#!/bin/sh
echo "sudo $*" >> "$FAKE_LOG"
[ "$1" = "-u" ] && shift 2
case "$1 $2" in
  "git clone") for last in "$@"; do :; done; mkdir -p "$last/.git" "$last/src" ;;
  "npm run")
    case "$*" in *preflight*) exit "\${FAKE_PREFLIGHT:-0}" ;; *live-check*) exit "\${FAKE_LIVECHECK:-0}" ;; esac ;;
  "node src/health.js") [ -f data/heartbeat.json ] || exit 1; exit "\${FAKE_HEALTH:-0}" ;;
  "mkdir -p") exec "$@" ;;
esac
exit 0
`,
};

function pi({ oldRunning = true, data = { 'alerts_sent.json': '["w:120"]', 'war_snapshot.json': '{"state":"inWar"}', 'heartbeat.json': '{}' } } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rp-switch-'));
  const bin = path.join(dir, 'bin');
  const state = path.join(dir, 'state');
  const bots = path.join(dir, 'opt-bots');
  const systemd = path.join(dir, 'systemd');
  for (const d of [bin, state, systemd, path.join(bots, 'War-Oracle-Bot', 'data')]) fs.mkdirSync(d, { recursive: true });
  for (const [name, body] of Object.entries(FAKES)) fs.writeFileSync(path.join(bin, name), body, { mode: 0o755 });
  fs.writeFileSync(path.join(bots, 'War-Oracle-Bot', '.env'), `DISCORD_TOKEN=${FAKE_SECRET}\n`);
  for (const [n, v] of Object.entries(data)) fs.writeFileSync(path.join(bots, 'War-Oracle-Bot', 'data', n), v);
  fs.writeFileSync(path.join(systemd, 'war-oracle.service'), '[Unit]\n');
  if (oldRunning) { fs.writeFileSync(path.join(state, 'war-oracle.active'), ''); fs.writeFileSync(path.join(state, 'war-oracle.enabled'), ''); }
  const log = path.join(dir, 'calls.log');
  fs.writeFileSync(log, '');
  const run = (args = [], env = {}) => {
    const r = spawnSync('bash', [slash(SCRIPT), ...args], {
      encoding: 'utf8',
      env: { ...process.env, PATH: `${bin}${path.delimiter}${process.env.PATH}`, FAKE_LOG: slash(log), FAKE_STATE: slash(state), FAKE_NEWDIR: slash(path.join(bots, 'Clash-Commander-Bot')), BRANCH: 'claude-forge', BOTS_DIR: slash(bots), SYSTEMD_DIR: slash(systemd), WAIT_SECONDS: '0', SETTLE_SECONDS: '0', ...env },
    });
    return { code: r.status, out: `${r.stdout}${r.stderr}` };
  };
  const units = () => fs.readdirSync(state).sort();
  const calls = () => fs.readFileSync(log, 'utf8').split('\n').filter(Boolean);
  const changes = () => calls().filter((l) => !/systemctl is-(active|enabled)/.test(l));
  return { dir, bots, systemd, run, units, calls, changes, newDir: path.join(bots, 'Clash-Commander-Bot'), oldDir: path.join(bots, 'War-Oracle-Bot') };
}

test('switch script: bash syntax, shellcheck when installed, and no delete or move commands', () => {
  if (!hasBash) return;
  const r = spawnSync('bash', ['-n', slash(SCRIPT)], { encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  const sc = spawnSync('shellcheck', ['-S', 'warning', SCRIPT], { encoding: 'utf8' });
  if (!sc.error) assert.equal(sc.status, 0, sc.stdout + sc.stderr);
  const code = fs.readFileSync(SCRIPT, 'utf8').split('\n').filter((l) => !/^\s*#/.test(l)).join('\n');
  assert.ok(!/(^|[\s;(])(rm|mv|rmdir)\s/m.test(code), 'the script must never delete or move files');
  assert.ok(!/(cat|less|more|head|tail|grep|source|\.)\s+[^\n]*\.env\b/.test(code), 'the script must never read .env');
});

test('switch: a dry run is the default and changes nothing', { skip }, () => {
  const p = pi();
  const before = p.units();
  const r = p.run();
  assert.equal(r.code, 0, r.out);
  assert.match(r.out, /DRY RUN/);
  assert.match(r.out, /would run: systemctl stop war-oracle/);
  assert.match(r.out, /would copy War-Oracle-Bot\/\.env -> Clash-Commander-Bot\/\.env/);
  assert.deepEqual(p.changes(), [], 'no command with an effect was run');
  assert.deepEqual(p.units(), before);
  assert.ok(!fs.existsSync(p.newDir));
  assert.ok(!r.out.includes(FAKE_SECRET));
});

test('switch --apply: copies (never moves) .env and data, checks first, then swaps the services', { skip }, () => {
  const p = pi();
  const r = p.run(['--apply'], { LIVE_TAG: '#2PP0JC8' });
  assert.equal(r.code, 0, r.out);
  assert.ok(!r.out.includes(FAKE_SECRET), 'never prints .env values');
  assert.deepEqual(p.units(), ['clash-commander.active', 'clash-commander.enabled']);
  // copies, with the old folder left whole
  assert.equal(fs.readFileSync(path.join(p.newDir, '.env'), 'utf8'), fs.readFileSync(path.join(p.oldDir, '.env'), 'utf8'));
  assert.ok(fs.existsSync(path.join(p.oldDir, '.env')));
  // heartbeat.json is never copied; the one there now is the new bot's own, written when it started.
  assert.deepEqual(fs.readdirSync(path.join(p.newDir, 'data')).filter((n) => n !== 'heartbeat.json').sort(), ['alerts_sent.json', 'war_snapshot.json']);
  assert.ok(!/would copy .*heartbeat/.test(r.out) && !/copied heartbeat/.test(r.out), 'War Oracle heartbeat not copied');
  assert.deepEqual(fs.readdirSync(path.join(p.oldDir, 'data')).sort(), ['alerts_sent.json', 'heartbeat.json', 'war_snapshot.json']);
  // the unit is rendered for this Pi
  const unit = fs.readFileSync(path.join(p.systemd, 'clash-commander.service'), 'utf8');
  assert.ok(!unit.includes('@BOTS_'), 'placeholders filled');
  assert.ok(unit.includes(`WorkingDirectory=${slash(p.bots)}/Clash-Commander-Bot`));
  // order: code first, then stop, then checks, then the switch
  const c = p.calls();
  const at = (re) => c.findIndex((l) => re.test(l));
  const order = [/git clone .*--branch claude-forge https:\/\/github.com\/PHTMGatt\/Clash-Commander-Bot.git/, /npm ci --omit=dev/, /systemctl stop war-oracle/, /npm run --silent preflight/, /npm run --silent live-check -- --tag #2PP0JC8/, /systemctl start clash-commander/, /systemctl disable war-oracle/, /node src\/health.js/].map(at);
  assert.ok(order.every((i) => i >= 0), `missing step: ${order}`);
  assert.deepEqual([...order].sort((a, b) => a - b), order, 'steps out of order');
});

test('switch --apply: existing files in the new folder are never overwritten; a re-run is a no-op', { skip }, () => {
  const p = pi();
  assert.equal(p.run(['--apply']).code, 0);
  fs.writeFileSync(path.join(p.newDir, 'data', 'alerts_sent.json'), '["newer"]');
  const again = p.run(['--apply']);
  assert.equal(again.code, 0, again.out);
  assert.match(again.out, /Already switched/);
  assert.equal(fs.readFileSync(path.join(p.newDir, 'data', 'alerts_sent.json'), 'utf8'), '["newer"]');
});

for (const [what, env] of [['preflight', { FAKE_PREFLIGHT: '1' }], ['live check', { FAKE_LIVECHECK: '1' }], ['first heartbeat', { FAKE_HEALTH: '1' }]]) {
  test(`switch --apply: when the ${what} fails, War Oracle is started again and Clash Commander is not left on`, { skip }, () => {
    const p = pi();
    const r = p.run(['--apply'], env);
    assert.equal(r.code, 1, r.out);
    assert.match(r.out, /putting War Oracle back/);
    assert.deepEqual(p.units(), ['war-oracle.active', 'war-oracle.enabled']);
    assert.ok(fs.existsSync(path.join(p.oldDir, '.env')));
  });
}

test('switch: refuses without the War Oracle .env, and changes nothing', { skip }, () => {
  const p = pi();
  fs.renameSync(path.join(p.oldDir, '.env'), path.join(p.dir, 'moved-away'));
  const r = p.run(['--apply']);
  assert.equal(r.code, 1);
  assert.match(r.out, /\.env is missing/);
  assert.deepEqual(p.units(), ['war-oracle.active', 'war-oracle.enabled']);
});

test('rollback: dry run by default; --apply brings War Oracle back and deletes nothing', { skip }, () => {
  const p = pi();
  assert.equal(p.run(['--apply']).code, 0);
  const before = p.units();
  const n = p.changes().length;
  const dry = p.run(['rollback']);
  assert.equal(dry.code, 0, dry.out);
  assert.match(dry.out, /would run: systemctl stop clash-commander/);
  assert.equal(p.changes().length, n, 'dry run changed nothing');
  assert.deepEqual(p.units(), before);
  const r = p.run(['rollback', '--apply']);
  assert.equal(r.code, 0, r.out);
  assert.deepEqual(p.units(), ['war-oracle.active', 'war-oracle.enabled']);
  assert.ok(fs.existsSync(path.join(p.newDir, '.env')), 'Clash Commander folder kept for another try');
  assert.ok(fs.existsSync(path.join(p.systemd, 'clash-commander.service')));
});

test('switch: unknown arguments are refused', { skip }, () => {
  const p = pi();
  assert.equal(p.run(['--aply']).code, 2);
  assert.deepEqual(p.changes(), []);
});

test('switch: refuses to run without an explicit BRANCH (no guessed default), and changes nothing', { skip }, () => {
  for (const args of [[], ['--apply']]) {
    const p = pi();
    const before = p.units();
    const r = p.run(args, { BRANCH: '' });
    assert.equal(r.code, 2, r.out);
    assert.match(r.out, /BRANCH is not set/);
    assert.match(r.out, /BRANCH=main/, 'says how to pass it');
    assert.deepEqual(p.changes(), [], 'no command with an effect was run');
    assert.deepEqual(p.units(), before);
    assert.ok(!fs.existsSync(p.newDir));
  }
  // The rollback never clones anything, so it needs no BRANCH.
  const p = pi();
  assert.equal(p.run(['rollback'], { BRANCH: '' }).code, 0);
});

test('switch --apply: a heartbeat left by an earlier run (rolled back minutes ago) does not count as healthy', { skip }, () => {
  const p = pi();
  assert.equal(p.run(['--apply']).code, 0);
  assert.equal(p.run(['rollback', '--apply']).code, 0);
  // The earlier run's heartbeat is 5 minutes old: fresh enough for src/health.js (limit 10 minutes).
  const hb = path.join(p.newDir, 'data', 'heartbeat.json');
  assert.ok(fs.existsSync(hb));
  const old = new Date(Date.now() - 5 * 60e3);
  fs.utimesSync(hb, old, old);
  // This time the new bot crashes before its first poll and never writes a heartbeat.
  const r = p.run(['--apply'], { FAKE_BOT_HB: '0' });
  assert.equal(r.code, 1, r.out);
  assert.match(r.out, /did not report healthy/);
  assert.match(r.out, /putting War Oracle back/);
  assert.deepEqual(p.units(), ['war-oracle.active', 'war-oracle.enabled']);
  // And when the new bot does write a fresh heartbeat, the same re-run succeeds.
  fs.utimesSync(hb, old, old);
  const ok = p.run(['--apply']);
  assert.equal(ok.code, 0, ok.out);
  assert.deepEqual(p.units(), ['clash-commander.active', 'clash-commander.enabled']);
});

test('switch --apply: War Oracle stopped but starting on boot is put back that way when the switch fails', { skip }, () => {
  const p = pi({ oldRunning: false });
  fs.writeFileSync(path.join(p.dir, 'state', 'war-oracle.enabled'), '');
  const r = p.run(['--apply'], { FAKE_HEALTH: '1' });
  assert.equal(r.code, 1, r.out);
  assert.match(r.out, /putting War Oracle back/);
  assert.deepEqual(p.units(), ['war-oracle.enabled']);
});

test('switch --apply: an earlier heartbeat from the same second as the start does not count', { skip }, () => {
  const p = pi();
  assert.equal(p.run(['--apply']).code, 0);
  assert.equal(p.run(['rollback', '--apply']).code, 0);
  const second = Math.floor(Date.now() / 1000);
  fs.utimesSync(path.join(p.newDir, 'data', 'heartbeat.json'), second + 0.1, second + 0.1);
  const r = p.run(['--apply'], { FAKE_BOT_HB: '0', FAKE_NOW: String(second) });
  assert.equal(r.code, 1, r.out);
  assert.match(r.out, /did not report healthy/);
  assert.deepEqual(p.units(), ['war-oracle.active', 'war-oracle.enabled']);
});
