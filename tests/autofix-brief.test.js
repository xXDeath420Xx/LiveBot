import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { importFix } from '../core/autofix/git.js';
import { SENSITIVE_PREFIXES } from '../core/autofix/paths.js';
import { MAX_FILES, MAX_FIXES, MAX_PATH, MAX_TESTS, MAX_TEXT } from '../core/autofix/result.js';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const read = (rel) => (existsSync(join(ROOT, rel)) ? readFileSync(join(ROOT, rel), 'utf8') : '');
const BRIEF = read('scripts/autofix/BRIEF.md');
const SETUP_PATH = join(ROOT, 'scripts/autofix/setup-account.sh');
const SETUP = read('scripts/autofix/setup-account.sh');
const SCHEMA = JSON.parse(read('scripts/autofix/result.schema.json'));
const RESULT_SRC = read('core/autofix/result.js');

/** Lines of shell code: comments dropped. */
const CODE = SETUP.split('\n').filter((l) => !/^\s*#/.test(l));
/** The body of a quoted heredoc `cat <<'TAG'` ... `TAG` in the setup script. */
function heredoc(tag) {
    const m = SETUP.match(new RegExp(`cat <<'${tag}'\\n([\\s\\S]*?)\\n${tag}\\n`));
    assert.ok(m, `heredoc ${tag} not found`);
    return `${m[1]}\n`;
}
/** A regex literal's source from core/autofix/result.js, e.g. BRANCH_RE. */
function resultRegex(name) {
    const m = RESULT_SRC.match(new RegExp(`const ${name} = /(.+)/;`));
    assert.ok(m, `${name} not found in result.js`);
    return m[1].replaceAll('\\/', '/'); // the literal escapes / ; the brief shows it plain
}

// ---------------------------------------------------------------- BRIEF.md

/** The brief is not in the public copy (.publishignore), nor are the internal notes: its checks are left out there. */
const PUBLIC_COPY = !existsSync(join(ROOT, 'docs/feature-health-register.md'));
const brief = (name, fn) => test(name, { skip: PUBLIC_COPY && 'not in the public copy' }, fn);

brief('brief states the run limits (5 looked at, 3 fixes) and the 90-minute cap', () => {
    assert.ok(BRIEF, 'scripts/autofix/BRIEF.md is missing');
    assert.equal(SCHEMA.properties.items.maxItems, 5);
    assert.equal(MAX_FIXES, 3);
    assert.match(BRIEF, new RegExp(`at most ${SCHEMA.properties.items.maxItems} candidates`));
    assert.match(BRIEF, new RegExp(`at most ${MAX_FIXES} fixes`));
    assert.match(BRIEF, new RegExp(`At most ${MAX_FIXES} items with \`fix\``));
    assert.match(BRIEF, /90 minutes/);
});

brief('brief quotes the exact branch, sha and test-path patterns the server checks', () => {
    for (const name of ['BRANCH_RE', 'SHA_RE', 'TEST_RE', 'FILE_RE']) {
        assert.ok(BRIEF.includes(resultRegex(name)), `${name} (${resultRegex(name)}) not quoted in BRIEF.md`);
    }
    assert.ok(BRIEF.includes('^tests/[A-Za-z0-9._/-]+\\.test\\.m?js$'));
    assert.ok(BRIEF.includes('^autofix-\\d{8}-\\d{1,6}$'));
});

brief('brief quotes the size limits of the output contract', () => {
    assert.ok(BRIEF.includes(`at most ${MAX_TEXT} characters`), 'cause/summary limit');
    assert.ok(BRIEF.includes(`1 to ${MAX_FILES} repo-relative paths`), 'files limit');
    assert.ok(BRIEF.includes(`1 to ${MAX_TESTS} test file paths`), 'tests limit');
    assert.ok(BRIEF.includes(`at most ${MAX_PATH} characters`), 'path limit');
    for (const v of ['fix', 'no_fix', 'needs_owner']) assert.ok(BRIEF.includes(`\`${v}\``), v);
});

brief('brief says output only the JSON', () => {
    assert.match(BRIEF, /output only the JSON/);
    assert.match(BRIEF, /no prose, no code fence/);
});

brief('brief gives the worktree path, the clone refresh, the node_modules link and the trailer', () => {
    assert.ok(BRIEF.includes('/home/cfautofix/work/autofix-<YYYYMMDD>-<n>'));
    assert.ok(BRIEF.includes('git -C /home/cfautofix/repo fetch --prune origin'));
    assert.ok(BRIEF.includes('worktree add --no-track -b autofix-20261128-1 /home/cfautofix/work/autofix-20261128-1 origin/main'));
    assert.ok(BRIEF.includes('ln -s /home/death/CertiFriedUtility/node_modules'));
    assert.match(BRIEF, /never `git add -A`/);
    assert.ok(BRIEF.includes('rev-list --count origin/main..HEAD'));
    assert.ok(BRIEF.includes('Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>'));
});

brief('brief lists every sensitive path as needs_owner', () => {
    for (const p of [...SENSITIVE_PREFIXES, 'utils/constants.js', 'utils/bot-resolver.js', 'package.json', 'package-lock.json',
        '.gitattributes', '.gitmodules', '.gitleaks.toml', '.publishignore']) {
        const shown = p.endsWith('-') ? `${p}*` : p.startsWith('scripts/deploy') ? `${p}*` : p;
        assert.ok(BRIEF.includes(`\`${shown}\``), `sensitive path ${p} not in BRIEF.md`);
    }
});

brief('brief carries the standing rules', () => {
    assert.match(BRIEF, /Never edit, stage, commit .* `\/home\/death\/CertiFriedUtility`/);
    assert.match(BRIEF, /Never push, never run `scripts\/deploy\.sh`/);
    assert.match(BRIEF, /never restart or stop anything/);
    assert.match(BRIEF, /Never change a Discord server/);
    assert.match(BRIEF, /Never write to the database/);
    assert.match(BRIEF, /Never read or print secrets/);
    assert.match(BRIEF, /Never suggest credential, token, key or password rotation/);
});

brief('brief only ever uses ssh as cfautofix with the cfautofix key, in the desktop guard grammar (ruling 16)', () => {
    assert.ok(!/\bdeath@/.test(BRIEF), 'BRIEF.md must not show an ssh as death');
    const lines = BRIEF.split('\n');
    // every example line that runs ssh or scp, however it is spelled (bare `ssh ` is what the guard refuses)
    const examples = lines.filter((l) => /^\s+(?:\S*\/)?(?:ssh|scp)\s/.test(l));
    const ssh = examples.filter((l) => /^\s+\/usr\/bin\/ssh /.test(l));
    const scp = examples.filter((l) => /^\s+\/usr\/bin\/scp /.test(l));
    assert.ok(ssh.length >= 10, `ssh examples: ${ssh.length}`);
    assert.ok(scp.length >= 2, 'the scp form is shown (up and down)');
    assert.equal(ssh.length + scp.length, examples.length, 'only /usr/bin/ssh and /usr/bin/scp lines');
    const KEY = BRIEF.match(/-i \/c\/Users\/\w+\/\.ssh\/cfautofix_ed25519 -o BatchMode=yes/)[0];
    for (const l of ssh) {
        assert.match(l, /^\s*\/usr\/bin\/ssh -i \/c\/Users\/\w+\/\.ssh\/cfautofix_ed25519 -o BatchMode=yes cfautofix@server\.certifriedmultitool\.com '[^']+'( [<>] [A-Za-z0-9._-]+)?$/, l);
    }
    for (const l of scp) {
        assert.ok(l.trim().startsWith(`/usr/bin/scp ${KEY} `), l);
        assert.match(l, / ([A-Za-z0-9._-]+ cfautofix@server\.certifriedmultitool\.com:\/home\/cfautofix\/work\/\S+|cfautofix@server\.certifriedmultitool\.com:\/home\/cfautofix\/work\/\S+ [A-Za-z0-9._-]+)$/, l);
    }
    assert.ok(!lines.some((l) => /^\s+ssh -i ~/.test(l)), 'no ~ key path (the guard needs the absolute path)');
});

brief('brief states the local rule and the server limits the guard enforces', () => {
    assert.match(BRIEF, /On this PC each Bash call is exactly one command/);
    assert.match(BRIEF, /no `cd`, `cat`, `echo`, pipes, `&&`, `;`,\s+variables, `\$\(\.\.\.\)`, `~`, wildcards, heredocs/);
    assert.match(BRIEF, /The only\s+redirections are `<`, `>`, `2>` and `2>&1`/);
    assert.match(BRIEF, /only with the Read, Write, Edit, Grep\s+and Glob tools/);
    assert.match(BRIEF, /`node` only as `node --test tests\/<file>\.test\.js`/);
    assert.match(BRIEF, /no `git -c`/);
    assert.match(BRIEF, /no `git config` writes/);
    assert.match(BRIEF, /only under `\/home\/cfautofix\/work\/` and `\/tmp\/`/);
    assert.match(BRIEF, /No recursive `grep -r`, `find`, `ls -R`, `du` or `rg` anywhere under `\/home\/death`, except\s+`\/home\/death\/CertiFriedUtility\/logs`/);
    assert.match(BRIEF, /`curl` only to Loki's query API at `http:\/\/127\.0\.0\.1:3100`/);
    assert.match(BRIEF, /never `gzip` or `gunzip` in place/);
    assert.match(BRIEF, /`SELECT`, `SHOW`, `EXPLAIN` or `DESCRIBE`; no other `mysql` options/);
});

brief('brief: a left-out candidate is not promised to come back; cause and summary are defined per verdict', () => {
    assert.ok(!/comes back another day/.test(BRIEF));
    assert.match(BRIEF, /an error that keeps happening\s+at the same rate never is/);
    assert.match(BRIEF, /- `fix`: `cause` is the root cause[^\n]*; `summary` is what the change does/);
    assert.match(BRIEF, /- `no_fix`: `cause` is why no code change is right/);
    assert.match(BRIEF, /- `needs_owner`: `cause` is what decision or access is needed and why/);
    assert.match(BRIEF, /each with its own branch and sha/);
});

// ---------------------------------------------------------------- setup-account.sh: shape

test('setup script exists, is strict bash and parses', () => {
    assert.ok(SETUP, 'scripts/autofix/setup-account.sh is missing');
    assert.match(SETUP, /^#!\/usr\/bin\/env bash\n/);
    assert.match(SETUP, /\nset -euo pipefail\n/);
    const r = spawnSync('bash', ['-n', SETUP_PATH], { encoding: 'utf8' });
    assert.equal(r.status, 0, r.stderr);
});

test('setup refuses unless root, before doing anything', () => {
    const rootCheck = SETUP.indexOf('if [ "$(id -u)" -ne 0 ]; then');
    assert.ok(rootCheck > 0, 'id -u root check');
    assert.match(SETUP.slice(rootCheck, rootCheck + 200), /exit 1/);
    for (const cmd of ['useradd ', 'setfacl ', 'mysql ', 'install ']) {
        const first = CODE.join('\n').indexOf(cmd);
        assert.ok(first < 0 || first > CODE.join('\n').indexOf('if [ "$(id -u)" -ne 0 ]; then'), cmd);
    }
});

test('setup has a --check mode that reports and exits before any change', () => {
    const code = CODE.join('\n');
    assert.match(code, /--check\) MODE=check ;;/);
    const checkExit = code.indexOf('if [ "$MODE" = check ]; then');
    assert.ok(checkExit > 0);
    const firstChange = code.indexOf('useradd -m');
    assert.ok(firstChange > checkExit, '--check branch must come before the first change');
    assert.match(code.slice(checkExit, firstChange), /verify[\s\S]*exit 1\nfi/);
});

test('setup checks .env readability and refuses before creating anything', () => {
    assert.match(SETUP, /\nENV_FILE=\$P\/\.env\n/);
    assert.match(SETUP, /readlink -f -- "\$ENV_FILE"/, 'follows the .env symlink');
    assert.match(SETUP, /getfacl -cpE/, 'looks at ACL entries, not only the mode');
    assert.match(SETUP, /8#007/, 'no access for other');
    const code = CODE.join('\n');
    assert.match(code, /if ! why=\$\(env_readers_ok\); then die "\$why"; fi/);
    assert.match(code, /if as_test -r "\$ENV_FILE"; then die/);
    assert.ok(code.indexOf('die "$why"') < code.indexOf('useradd -m'), 'refuses before the account is created');
});

test('setup: useradd, key, no groups, clone, work dir', () => {
    assert.match(SETUP, /useradd -m -s \/bin\/bash -U "\$U"/);
    assert.match(SETUP, /\nU=cfautofix\n/);
    assert.match(SETUP, /usermod -G '' "\$U"/);
    assert.match(SETUP, /put_file "\$ROOT_TMP\/authorized_keys" "\$SSHDIR\/authorized_keys" root:root 0644/);
    assert.match(SETUP, /printf 'restrict %s\\n' "\$KEYLINE" >"\$ROOT_TMP\/authorized_keys"/);
    assert.match(SETUP, /as_git clone --no-checkout --quiet --no-local "\$P\/\.git" "\$CLONE"/);
    assert.match(SETUP, /\nGIT_NAME='CertiFried Auto-fix'\n/);
    assert.match(SETUP, /printf '\[safe\]\\n\\tdirectory = %s\\n\\tdirectory = %s\\n\[user\]\\n\\tname = %s\\n\\temail = %s\\n' "\$P\/\.git" "\$P" "\$GIT_NAME" "\$GIT_EMAIL"/);
    assert.match(SETUP, /\nCLONE=\$H\/repo\n/);
    assert.match(SETUP, /\nWORK=\$H\/work\n/);
    assert.match(SETUP, /mkdir -m 0750 -- "\$f"\n\s+chown -h "\$U:\$U" -- "\$f"/);
    assert.match(SETUP, /\nP=\/home\/death\/CertiFriedUtility\n/);
});

// ---------------------------------------------------------------- setup-account.sh: root never writes through cfautofix's paths (C1)

test('C1: the home is root:cfautofix 0750 and every cfautofix process is killed before root touches anything in it', () => {
    const code = CODE.join('\n');
    const fn = code.slice(code.indexOf('secure_home() {'), code.indexOf('\n}', code.indexOf('secure_home() {')));
    const order = ['chown root:"$U" -- "$H"', 'chmod 0750 -- "$H"', 'pkill -KILL -u "$U"', 'if [ "$clean" -lt 6 ]; then die'];
    let at = -1;
    for (const s of order) {
        const i = fn.indexOf(s);
        assert.ok(i > at, `secure_home: ${s} (in this order)`);
        at = i;
    }
    // In the setup flow, secure_home comes before every path check, mkdir and file write in the home.
    const setup = code.slice(code.indexOf('step "1/7'));
    const secured = setup.indexOf('\nsecure_home\n');
    assert.ok(secured > 0);
    for (const s of ['home_entry', 'move_aside', 'mkdir ', 'put_file', 'as_git', 'chown -h']) {
        assert.ok(setup.indexOf(s) > secured, `${s} only after secure_home`);
    }
    assert.ok(!/chown "\$U:\$U" "\$H"|chown "\$U" "\$H"/.test(code), 'the home is never handed to cfautofix');
});

test('C1: symlinks, wrong types and hard links in the home stop the run; old cfautofix-owned files are moved aside', () => {
    const code = CODE.join('\n');
    assert.match(code, /if \[ -L "\$p" \]; then die "\$p is a symbolic link/);
    assert.match(code, /if \[ "\$want" = d \] && \[ ! -d "\$p" \]; then die/);
    assert.match(code, /if \[ "\$want" = f \] && \[ ! -f "\$p" \]; then die/);
    assert.match(code, /stat -c %h -- "\$p"\)" != 1 \]; then die "\$p has other hard links/);
    assert.match(code, /for f in "\$SSHDIR:d" "\$CNF:f" "\$GITCONFIG:f" "\$CLONE:d" "\$WORK:d" "\$H\/\.bashrc:f" "\$H\/\.profile:f" "\$H\/\.bash_logout:f"; do\n\s+home_entry/);
    // Everything else cfautofix owns in its home is moved aside (repo/ and work/ stay).
    assert.match(code, /case \$f in "\$CLONE" \| "\$WORK"\) continue ;; esac\n\s+move_aside "\$f"\ndone < <\(find "\$H" -mindepth 1 -maxdepth 1 -user "\$U" -print0\)/);
    assert.match(code, /mv -T -- "\$1" "\$ASIDE\//);
    assert.match(code, /\[ "\$\(stat -c '%U %a' -- "\$ASIDE"\)" = "root 700" \] \|\| die/);
    assert.match(code, /elif \[ "\$owner" != "\$U" \]; then\n\s+die "\$f is owned by \$owner, not \$U"/);
});

test('C1: files in the home are written by root from a root-only temp dir, unlinked first, never written through', () => {
    const code = CODE.join('\n');
    assert.match(code, /\nROOT_TMP=\$\(mktemp -d \/run\/cfautofix-setup\.XXXXXX\)\n/);
    assert.match(code, /put_file\(\) \{\n\s+local src=\$1 dst=\$2 owner=\$3 mode=\$4\n\s+rm -f -- "\$dst"\n\s+install -o "\$\{owner%%:\*\}" -g "\$\{owner#\*:\}" -m "\$mode" -T -- "\$src" "\$dst"/);
    assert.match(code, /put_file "\$ROOT_TMP\/gitconfig" "\$GITCONFIG" "root:\$U" 0640/);
    assert.match(code, /put_file "\$ROOT_TMP\/my\.cnf" "\$CNF" "root:\$U" 0640/);
    assert.match(code, /mkdir -m 0755 -- "\$SSHDIR"\nchown -h root:root -- "\$SSHDIR"\nchmod 0755 -- "\$SSHDIR"/);
    // Nothing is created with `install -d` (it follows symlinks) and no temp file lives in a cfautofix-writable place.
    assert.ok(!/install -d/.test(code));
    assert.ok(!/mktemp "\$H/.test(code));
});

test('C1: git and every other command as cfautofix run in a new session, without stdin, environment, hooks or fsmonitor', () => {
    const code = CODE.join('\n');
    assert.match(code, /setsid -w runuser -u "\$who" -- env -i HOME="\$home" [^\n]* "\$@" <\/dev\/null/);
    assert.ok(code.includes('as_u git -c core.hooksPath=/dev/null -c core.fsmonitor=false -c protocol.file.allow=always "$@" || { local rc=$?; as_err; return "$rc"; }'));
    assert.equal((code.match(/as_u git\b/g) || []).length, 1, 'every git call goes through as_git');
    assert.ok(!/\brunuser -u/.test(code.replace(/setsid -w runuser -u/g, '')), 'no runuser outside setsid');
    assert.ok(!/as_git[^\n]*\bfetch\b/.test(code), 'the root run never fetches in the clone');
    // death needs nothing on the clone (ruling 5): no grant for death anywhere, only removal of an old one.
    assert.ok(!/setfacl[^\n]*-m[^\n]*u:death/.test(code));
    assert.match(code, /as_u setfacl -R -P -n -x u:death -x d:u:death -- "\$CLONE"/);
});

// ---------------------------------------------------------------- setup-account.sh: ACLs

test('cfautofix reads exactly .git, node_modules and logs; nothing under /var/lib/certifried (ruling 11)', () => {
    const m = SETUP.match(/\nREAD_TREES=\(([^)]*)\)\n/);
    assert.ok(m, 'READ_TREES');
    assert.deepEqual(m[1].trim().split(/\s+/), ['"$P/.git"', '"$P/node_modules"', '"$P/logs"']);
    assert.ok(!/PM2_LOGS/.test(SETUP));
    const code = CODE.join('\n');
    // The only setfacl touching /var/lib/certifried removes cfautofix's entries, mask untouched.
    const fn = code.slice(code.indexOf('revoke_pm2() {'), code.indexOf('\n}', code.indexOf('revoke_pm2() {')));
    assert.match(fn, /xargs -0 -r setfacl -P -n -x "u:\$\{U\}" -x "d:u:\$\{U\}" --/);
    assert.ok(!/-m/.test(fn.split('\n').filter((l) => l.includes('setfacl')).join('\n')));
    assert.match(code, /\nrevoke_pm2\n/);
    assert.match(code, /wont "\$U cannot enter \$PM2_HOME_DIR"/);
    assert.match(code, /ACL entries for \$U under/);
});

test('no setfacl on the production tree root; recursive ACLs only grant rX', () => {
    const lines = CODE.filter((l) => /\bsetfacl\b/.test(l));
    assert.ok(lines.length >= 5);
    for (const l of lines) {
        assert.ok(!/(\/home\/death\/CertiFriedUtility|"\$\{?P\}?")\s*($|[;&|)])/.test(l), `setfacl on the tree root: ${l}`);
        assert.ok(!/u:(\$\{?U\}?|cfautofix):[r-]?w/.test(l), `write grant for cfautofix: ${l}`);
        if (/\s-R\s/.test(l) && /\s-m\s/.test(l)) assert.match(l, /:rX" --|:rX --/, `recursive setfacl must grant rX only: ${l}`);
        if (/\s-x\s/.test(l)) assert.match(l, /\s-n\s/, `removals keep the mask: ${l}`);
    }
    // Pass-through grants are x only and never recursive.
    const traverse = lines.filter((l) => /u:\$\{U\}:x"/.test(l));
    assert.equal(traverse.length, 1);
    assert.ok(!/\s-R\s/.test(traverse[0]));
    // Everything else in a pass-through directory is closed first (no mask recalculation, symlinks skipped).
    assert.ok(lines.some((l) => l.includes('setfacl -P -n -m "u:${U}:---" -- "$e"')));
    // Read grants keep existing masks (nobody else's rights change); only masked entries get a recalculated mask.
    assert.ok(lines.some((l) => l.includes('setfacl -R -n -m "u:${U}:rX" -- "$1"')));
    assert.ok(lines.some((l) => l.includes('setfacl -R -n -d -m "u:${U}:rX" -- "$1"')));
});

test('the tree root is only ever passed through, and only the needed entries stay open', () => {
    const m = SETUP.match(/\nTRAVERSE=\(([^\n]*)\)\n/);
    assert.ok(m);
    assert.equal(m[1], '"/home/death|CertiFriedUtility" "$P|.git node_modules logs"');
});

// ---------------------------------------------------------------- setup-account.sh: MariaDB

test('MariaDB user is SELECT-only on the bot database, password random and never printed', () => {
    assert.match(SETUP, /\nDB_USER=cfautofix_ro\n/);
    assert.match(SETUP, /'\$\{DB_USER\}'@'localhost'/);
    assert.match(SETUP, /pw=\$\(openssl rand -hex 24\)/);
    assert.match(SETUP, /REVOKE ALL PRIVILEGES, GRANT OPTION FROM/);
    assert.match(SETUP, /\nCNF=\$H\/\.my\.cnf\n/);
    assert.match(SETUP, /put_file "\$ROOT_TMP\/my\.cnf" "\$CNF" "root:\$U" 0640/);
    // The password only goes into the cnf file and the hash; never echoed, never on a mysql command line.
    const pwLines = CODE.filter((l) => /\$\{?pw\b/.test(l));
    assert.equal(pwLines.length, 2, pwLines.join('\n'));
    assert.ok(pwLines.some((l) => /printf '%s' "\$pw" \| openssl dgst -sha1 -binary/.test(l)));
    assert.ok(pwLines.some((l) => /printf '\[client\]\\nuser=%s\\npassword=%s.*>"\$ROOT_TMP\/my\.cnf"$/.test(l)));
    assert.ok(!CODE.some((l) => /\becho\b.*\$\{?(pw|hash)\b/.test(l)));
    assert.ok(!/IDENTIFIED BY '/.test(SETUP), 'the plain password never reaches the server');
});

// ---------------------------------------------------------------- setup-account.sh: per-table grants (ruling 10)

const SECRET_PATTERN = 'token|secret|password|passwd|pass_hash|cookie|session|api_?key|private|refresh|access_key|credential|encrypt|otp|webhook_url'
    + '|_enc($|_)|(^|_)key_(hash|hint|prefix)|auth_tag|(^|_)iv$'; // ruling 10b

test('rulings 10/10b: the secret-column pattern is exactly the ruled one', () => {
    assert.ok(SETUP.includes(`\nSECRET_COLUMNS='${SECRET_PATTERN}'\n`));
    assert.ok(SETUP.includes('is_secret_column() { local c=${1,,}; [[ $c =~ $SECRET_COLUMNS ]]; }'), 'case-insensitive match');
    const re = new RegExp(SECRET_PATTERN, 'i');
    for (const c of ['refresh_token', 'access_token', 'client_secret', 'password', 'PASSWD', 'pass_hash', 'session_cookie',
        'sessionId', 'api_key', 'apiKey', 'private_key', 'aws_access_key', 'credentials', 'encrypted_value', 'otp_seed', 'webhook_url',
        // ruling 10b: key_enc (light_accounts, overlays, tokes_giveaway_prize_keys), key_hash/key_prefix (api_keys), iv/auth_tag
        'key_enc', 'license_key_enc', 'value_enc_v2', 'KEY_ENC', 'key_hash', 'key_hint', 'key_prefix', 'auth_tag', 'iv', 'cipher_iv', 'IV']) {
        assert.match(c, re, c);
    }
    for (const c of ['id', 'signature', 'count', 'sample', 'day', 'level', 'guild_id', 'created_at', 'name', 'status',
        'encoding', 'char_encoding', 'monkey_hash', 'key_name', 'divider', 'ivory', 'archive', 'motive']) {
        assert.doesNotMatch(c, re, c);
    }
});

test('ruling 10: the tables the run needs have no secret-looking column', () => {
    assert.ok(SETUP.includes('\nREQUIRED_TABLES=(health_log_signatures autofix_runs autofix_items)\n'));
    const re = new RegExp(SECRET_PATTERN, 'i');
    const cols = [];
    for (const f of ['migrations/416_health_log_signatures.js', 'migrations/512_autofix.js']) {
        for (const m of read(f).matchAll(/^\s+([a-z_]+)\s+(?:INT|DATETIME|DATE|JSON|ENUM|VARCHAR|TEXT|CHAR)\b/gm)) cols.push(m[1]);
    }
    assert.ok(cols.length >= 25, `parsed ${cols.length} columns`);
    for (const c of cols) assert.doesNotMatch(c, re, c);
});

test('ruling 10: SELECT per table or per column from information_schema, never database-wide, never other privileges', () => {
    const code = CODE.join('\n');
    assert.ok(!/ON [^\n]*\.\*/.test(code.replace("GRANT USAGE ON *.*", '')), 'no database-level (db.*) grant');
    const grantLines = CODE.filter((l) => /GRANT /.test(l) && !/REVOKE ALL PRIVILEGES, GRANT OPTION/.test(l));
    assert.deepEqual(grantLines.map((l) => l.trim()), [
        "printf 'GRANT SELECT ON %s.%s TO %s;\\n' \"$(qid \"$DB\")\" \"$(qid \"$_t\")\" \"$GRANTEE\"",
        "printf 'GRANT SELECT (%s) ON %s.%s TO %s;\\n' \"$_cols\" \"$(qid \"$DB\")\" \"$(qid \"$_t\")\" \"$GRANTEE\"",
    ]);
    assert.match(code, /information_schema\.COLUMNS c JOIN information_schema\.TABLES t/);
    assert.match(code, /t\.TABLE_TYPE = 'BASE TABLE'/);
    assert.match(code, /if is_secret_column "\$c"; then _secret=1; else _cols\+=/, 'secret columns never join the column list');
    // --check reads coverage and leaks from information_schema (SHOW GRANTS would print the password hash).
    for (const v of ['USER_PRIVILEGES', 'SCHEMA_PRIVILEGES', 'TABLE_PRIVILEGES', 'COLUMN_PRIVILEGES']) assert.ok(code.includes(`information_schema.${v}`), v);
    assert.ok(!/SHOW GRANTS/.test(code));
    assert.match(code, /secret-looking column \$c IS granted/);
    assert.match(code, /column\(s\) not covered/);
    assert.match(code, /wont "\$U cannot select \$t\.\$c"/);
});

// ---------------------------------------------------------------- R1 + ruling 13: cfautofix never gets the terminal

test('R1(1): commands as cfautofix get no terminal: stdin /dev/null, stdout /dev/null unless captured, stderr to a root-only file', () => {
    const code = CODE.join('\n');
    const fn = code.slice(code.indexOf('as_user() {'), code.indexOf('\n}', code.indexOf('as_user() {')));
    assert.match(fn, /if \[ -t 1 \] \|\| \[ "\$out" = "\$ORIG_STDOUT" \] \|\| \[ "\$out" = none \]; then\n\s+setsid -w runuser [^\n]*"\$@" <\/dev\/null >\/dev\/null 2>"\$AS_ERR"\n\s+else\n\s+setsid -w runuser [^\n]*"\$@" <\/dev\/null 2>"\$AS_ERR"\n\s+fi/);
    assert.match(code, /\nAS_ERR=\$ROOT_TMP\/as_user\.err /);
    assert.ok(code.includes("tr -cd '[:print:]\\t\\n' <\"$AS_ERR\""), 'diagnostics shown as printable text only');
    // The only other runuser (death's wrapper probe) has its stdin from a pipe and its output captured.
    const others = CODE.filter((l) => /runuser -u/.test(l) && !l.includes('runuser -u "$who"'));
    assert.equal(others.length, 1);
    assert.match(others[0], /printf 0000 \| setsid -w runuser -u death -- [^|]*\| head -c 4 \| grep -q \./);
});

test('R1(2): the clone is made without a checkout, so no filter or attribute runs in the root run', () => {
    const code = CODE.join('\n');
    assert.match(code, /as_git clone --no-checkout --quiet --no-local "\$P\/\.git" "\$CLONE"/);
    assert.ok(!/\bas_git\b[^\n]*\b(checkout|switch|reset|worktree|restore|pull|merge|fetch)\b/.test(code.replace('clone --no-checkout', 'clone')));
});

test('ruling 13(3): the account is expired and lingering is off before the kill; unlocked only right before the final check', () => {
    const code = CODE.join('\n');
    const fn = code.slice(code.indexOf('secure_home() {'), code.indexOf('\n}', code.indexOf('secure_home() {')));
    const order = ['chmod 0750 -- "$H"', 'usermod --expiredate 1 "$U"', 'LOCKED=1', 'loginctl disable-linger "$U"', 'pkill -KILL -u "$U"'];
    let at = -1;
    for (const s of order) {
        const i = fn.indexOf(s);
        assert.ok(i > at, `secure_home: ${s} (in this order)`);
        at = i;
    }
    const unlock = code.indexOf("usermod --expiredate '' \"$U\"");
    assert.ok(unlock > code.indexOf('step "7/7'), 'unlocked after the last step');
    assert.match(code.slice(unlock), /^usermod --expiredate '' "\$U"\nLOCKED=0\ninfo "[^"]*"\n\nverify\n/);
    assert.equal((code.match(/--expiredate ''/g) || []).length, 1, 'no other unlock');
    // A run that stops (any exit path) says the account is left expired.
    const cleanup = code.slice(code.indexOf('cleanup() {'), code.indexOf('trap cleanup EXIT'));
    assert.match(cleanup, /\[ "\$LOCKED" != 1 \] \|\| echo "The run did not finish: \$U is left EXPIRED/);
    assert.match(code, /bad "account expired \(expiry day \$probe\): a setup run did not finish/);
});

test('ruling 13(4): no crontab: cron.deny before the key, an existing crontab is moved aside', () => {
    const code = CODE.join('\n');
    const deny = code.indexOf("printf '%s\\n' \"$U\" >>/etc/cron.deny");
    const key = code.indexOf('put_file "$ROOT_TMP/authorized_keys"');
    assert.ok(deny > code.indexOf('\nsecure_home\n') && deny < key, 'cron.deny is written after the lock and before authorized_keys');
    assert.match(code, /if grep -qx "\$U" \/etc\/cron\.allow; then die/);
    assert.match(code, /f=\/var\/spool\/cron\/crontabs\/\$U\nif \[ -L "\$f" \] \|\| \[ -e "\$f" \]; then\n\s+\[ -f "\$f" \] && \[ ! -L "\$f" \] \|\| die [^\n]*\n\s+move_aside "\$f"/);
    assert.ok(code.indexOf('move_aside "$f"') < key);
    assert.match(code, /bad "\/var\/spool\/cron\/crontabs\/\$U exists/);
});

test('ruling 13(5): the refusal looks at real and effective uid', () => {
    const code = CODE.join('\n');
    assert.ok(code.includes('for p in $({ pgrep -u "$U"; pgrep -U "$U"; } 2>/dev/null | sort -u); do'));
    assert.match(code, /\[ "\$\(ps -o stat= -p "\$p" 2>\/dev\/null \| cut -c1\)" = Z \] \|\| ps -o pid=,stat=,comm= -p "\$p"/, 'zombies only are left out');
    assert.ok(code.includes('u_running() { [ -n "$(u_live)" ]; }'));
    assert.match(code, /pkill -KILL -U "\$U"/);
    assert.match(code, /if u_running; then die/);
});

test('ruling 13(6): paths printed by a cfautofix process are checked before root runs setfacl -P on them', () => {
    const code = CODE.join('\n');
    const fn = code.slice(code.indexOf('grant_read() {'), code.indexOf('\n}', code.indexOf('grant_read() {')));
    assert.match(fn, /while IFS= read -r -d '' e; do\n\s+case \$e in "\$1" \| "\$1"\/\*\) ;; \*\) die [^\n]*\n\s+case \/\$e\/ in \*\/\.\.\/\*\) die [^\n]*\n\s+setfacl -P -m "u:\$\{U\}:rX" -- "\$e"/);
    assert.ok(!/xargs[^\n]*setfacl -m/.test(fn), 'no unchecked xargs into setfacl');
});

test('ruling 13(7): shell startup files are root:cfautofix 0644, fresh from /etc/skel', () => {
    const code = CODE.join('\n');
    assert.match(code, /for f in \.bashrc \.profile \.bash_logout; do\n\s+if \[ -f "\/etc\/skel\/\$f" \]; then\n\s+put_file "\/etc\/skel\/\$f" "\$H\/\$f" "root:\$U" 0644\n\s+elif \[ -e "\$H\/\$f" \]; then\n\s+chown -h root:"\$U" -- "\$H\/\$f"\n\s+chmod 0644 -- "\$H\/\$f"/);
    assert.match(code, /want "\$H\/\$f is root:\$U 0644" is_entry "\$H\/\$f" "root:\$U 644" f/);
    assert.match(code, /bad "\$U owns \$probe in \$H/);
});

test('permission probes use bash\'s builtin test (uutils /usr/bin/test ignores ACL entries)', () => {
    const code = CODE.join('\n');
    assert.ok(code.includes(`as_test() { as_u /bin/bash -c 'test "$@"' as_test "$@"; }`));
    assert.ok(!/as_u test\b|as_user \S+ test\b|runuser [^\n]*-- test\b/.test(code), 'no external test binary as another user');
    assert.ok((code.match(/\bas_test -[rwx]/g) || []).length >= 10);
});

// ---------------------------------------------------------------- round 4: cleanup, signals, stdout, survivors, includes

test('R4(1): cleanup removes the temp dir before anything that can fail, and cannot be cut short', () => {
    const code = CODE.join('\n');
    const fn = code.slice(code.indexOf('cleanup() {'), code.indexOf('\n}', code.indexOf('cleanup() {')) + 2);
    assert.match(fn, /^cleanup\(\) \{\n\s+local rc=\$\?\n\s+rm -rf -- "\$ROOT_TMP" \|\| true\n\s+\[ "\$LOCKED" != 1 \] \|\| echo "The run did not finish: [^\n]*" >&2 \|\| true\n\s+return "\$rc"\n\}/);
});

test('R4(2): Ctrl-C, TERM and HUP end the run instead of letting it reach the unlock', () => {
    const code = CODE.join('\n');
    for (const [sig, rc] of [['INT', 130], ['TERM', 143], ['HUP', 129]]) assert.ok(code.includes(`\ntrap 'exit ${rc}' ${sig}\n`), sig);
    assert.ok(code.indexOf("trap 'exit 130' INT") < code.indexOf('step "pre-flight"'));
});

test('R4(3): a command as cfautofix never writes to root\'s original stdout (terminal, tee pipe, log file)', () => {
    const code = CODE.join('\n');
    assert.ok(code.includes(`\nORIG_STDOUT=$(stat -L -c '%d:%i' "/proc/$$/fd/1" 2>/dev/null || echo none)\n`));
    const fn = code.slice(code.indexOf('as_user() {'), code.indexOf('\n}', code.indexOf('as_user() {')));
    assert.match(fn, /local who=\$1 home me=\$BASHPID out\n/);
    assert.match(fn, /out=\$\(stat -L -c '%d:%i' "\/proc\/\$me\/fd\/1" 2>\/dev\/null \|\| echo none\)/);
});

test('R4(4): survivors: pkill inside the wait loop, 6 clean checks in a row, checked again before the clone and the unlock', () => {
    const code = CODE.join('\n');
    const fn = code.slice(code.indexOf('secure_home() {'), code.indexOf('\n}', code.indexOf('secure_home() {')));
    assert.match(fn, /for _ in \$\(seq 1 30\); do\n\s+pkill -KILL -u "\$U"[^\n]*\n\s+pkill -KILL -U "\$U"[^\n]*\n\s+sleep 0\.5\n\s+if u_running; then clean=0; else clean=\$\(\(clean \+ 1\)\); fi\n\s+\[ "\$clean" -lt 6 \] \|\| break\n\s+done/);
    const again = 'if u_running; then die "a process of $U appeared during the run';
    const step4 = code.indexOf('step "4/7');
    assert.ok(code.indexOf(again, step4) > step4 && code.indexOf(again, step4) < code.indexOf('as_git clone'), 'before the clone');
    const unlock = code.indexOf("usermod --expiredate ''");
    assert.ok(code.lastIndexOf(again, unlock) > code.indexOf('step "7/7'), 'just before the unlock');
});

test('R4(5) / ruling 14: config reads follow no include.path, read only the clone\'s own file, and are bounded', () => {
    const code = CODE.join('\n');
    assert.ok(code.includes('as_u timeout -s KILL 20 git -c core.hooksPath=/dev/null -c core.fsmonitor=false config --no-includes --file "$CLONE/.git/config" "$@"'));
    assert.ok(!/as_git[^\n]*\bconfig\b/.test(code), 'no config read through as_git');
    assert.ok(!/remote set-url/.test(code));
    assert.equal((code.match(/clone_config --get remote\.origin\.url/g) || []).length, 2, 'both reads (setup and --check)');
});

test('M1: a table or column name outside ^[A-Za-z0-9_$]+$ stops the grant run', () => {
    assert.ok(SETUP.includes("\nNAME_RE='^[A-Za-z0-9_$]+$'\n"));
    assert.ok(SETUP.includes('[[ $t =~ $NAME_RE && $c =~ $NAME_RE ]] || die "table/column name outside $NAME_RE'));
    assert.ok(SETUP.includes('[[ $t =~ $NAME_RE && $c =~ $NAME_RE ]] || badnames+=('), '--check reports them');
});

brief('brief: PM2 logs only through Loki, the PM2 home off limits (ruling 11); SELECT/SHOW/EXPLAIN/DESCRIBE (ruling 12)', () => {
    assert.ok(BRIEF.includes('{job="pm2", owner="certifried"}'));
    assert.ok(BRIEF.includes('query={job=\\"pm2\\", owner=\\"certifried\\", app=\\"CertiFriedUtility\\"}'));
    assert.match(BRIEF, /Never touch `\/var\/lib\/certifried\/\.pm2` or `dump\.pm2`/);
    assert.ok(!/\/var\/lib\/certifried\/\.pm2\/logs/.test(BRIEF), 'no PM2 log file paths');
    assert.ok(BRIEF.includes('SQL is `SELECT`, `SHOW`, `EXPLAIN` or `DESCRIBE` only.'));
    assert.match(BRIEF, /home\n?\s*`\/home\/cfautofix` is read-only to it/);
});

brief('brief says credential columns are unreadable and the grants are not to be worked around', () => {
    assert.match(BRIEF, /cannot read credential columns/);
    assert.match(BRIEF, /Never try to work around the grants/);
});

// ---------------------------------------------------------------- setup-account.sh: upload-pack wrapper (rulings 5, 5b)

test('wrapper and sudoers rule are installed as ruled', () => {
    assert.match(SETUP, /\nWRAPPER=\/usr\/local\/sbin\/cfautofix-upload-pack\n/);
    assert.match(SETUP, /\nSUDOERS=\/etc\/sudoers\.d\/cfautofix-upload-pack\n/);
    assert.match(SETUP, /wrapper_body >"\$tmp"\nchown root:root "\$tmp"\nchmod 0755 "\$tmp"\nmv -f -- "\$tmp" "\$WRAPPER"/);
    assert.match(SETUP, /sudoers_body >"\$tmp"\nchown root:root "\$tmp"\nchmod 0440 "\$tmp"\nvisudo -cf "\$tmp"/);
    const rule = heredoc('RULE').split('\n').filter((l) => l && !l.startsWith('#'));
    assert.deepEqual(rule, ['death ALL=(cfautofix) NOPASSWD: /usr/local/sbin/cfautofix-upload-pack'], 'no trailing "" (git appends the path)');
});

test('wrapper: clean git config, no stderr, hard timeout, arguments ignored', () => {
    const body = heredoc('WRAPPER');
    const code = body.split('\n').filter((l) => l && !l.startsWith('#'));
    assert.equal(code[0], 'exec 2>/dev/null');
    assert.ok(code.includes('export GIT_CONFIG_NOSYSTEM=1 GIT_CONFIG_GLOBAL=/dev/null GIT_NO_LAZY_FETCH=1'));
    const exec = code.at(-1);
    assert.match(exec, /^exec \/usr\/bin\/timeout -s KILL 100 \/usr\/bin\/git /);
    for (const c of ['-c safe.directory=/home/cfautofix/repo -c core.alternateRefsCommand=true', '-c core.hooksPath=/dev/null',
        '-c core.fsmonitor=false', 'upload-pack --strict --timeout=60 /home/cfautofix/repo']) {
        assert.ok(exec.includes(c), c);
    }
    assert.ok(!/\$[@*0-9#]/.test(code.join('\n')), 'the wrapper must not use its arguments');
});

const GENV = { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' };
const git = (dir, ...a) => execFileSync('git', ['-C', dir, ...a], { encoding: 'utf8', env: GENV }).trim();

test('the wrapper serves the (non-bare) clone to importFix and ignores the path git appends', async () => {
    const root = mkdtempSync(join(tmpdir(), 'autofix-brief-'));
    try {
        const prod = join(root, 'prod');
        mkdirSync(prod);
        git(prod, 'init', '-q', '-b', 'main');
        git(prod, 'config', 'user.email', 't@t');
        git(prod, 'config', 'user.name', 't');
        writeFileSync(join(prod, 'a.js'), 'one\n');
        git(prod, 'add', 'a.js');
        git(prod, 'commit', '-qm', 'base');
        const clone = join(root, 'repo');
        execFileSync('git', ['clone', '-q', prod, clone], { env: GENV });
        git(clone, 'config', 'user.email', 't@t');
        git(clone, 'config', 'user.name', 't');
        const branch = 'autofix-20261128-1';
        git(clone, 'checkout', '-q', '-b', branch, 'origin/main');
        writeFileSync(join(clone, 'a.js'), 'two\n');
        git(clone, 'commit', '-qam', 'fix');
        const sha = git(clone, 'rev-parse', 'HEAD');

        // The installed body, pointed at this clone instead of /home/cfautofix/repo.
        const wrapper = join(root, 'cfautofix-upload-pack');
        writeFileSync(wrapper, heredoc('WRAPPER').replaceAll('/home/cfautofix/repo', clone), { mode: 0o755 });
        // `clone: prod` makes git append prod's path: a wrapper that honoured it would not find the branch.
        const r = await importFix({ clone: prod, bare: join(root, 'bare.git'), prodRepo: prod, branch, sha, uploadPack: wrapper });
        assert.deepEqual(r, { ok: true });
    } finally {
        rmSync(root, { recursive: true, force: true });
    }
});
