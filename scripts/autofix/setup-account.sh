#!/usr/bin/env bash
# One-time root setup for `cfautofix`, the locked-down account the auto-fix Claude run uses on this server
# (spec: docs/superpowers/specs/2026-11-27-autofix-design.md, section 2).
#
#   sudo bash scripts/autofix/setup-account.sh <public-key-file>          create or repair everything (safe to run again)
#   sudo bash scripts/autofix/setup-account.sh --check [<public-key-file>]  report what exists; changes nothing
#   --db NAME   the bot database to grant SELECT on (default: DB_NAME from the production .env; nothing else is read)
#
# What cfautofix gets: an ssh key login (no password, no sudo, no groups but its own, no crontab); read access to
# exactly $P/.git, $P/node_modules and $P/logs, plus traverse-only (x, never r) on /home/death and $P, where every other
# entry is closed to it with a `u:cfautofix:---` ACL entry (it would otherwise see whatever "other" may read there).
# Nothing under /var/lib/certifried (ruling 11: PM2 logs are read through Loki); entries an earlier version added there
# are removed. A home it cannot change: /home/cfautofix is root:cfautofix 0750 with root-owned .ssh, .my.cnf and
# .gitconfig; only repo/ (its clone of $P/.git) and work/ are its own. A MariaDB user cfautofix_ro@localhost with SELECT
# on the bot database's tables, never on a column whose name looks like a credential (rulings 10/10b, SECRET_COLUMNS).
# death may run /usr/local/sbin/cfautofix-upload-pack as cfautofix (the clone side of propose.mjs's fetch, see
# core/autofix/git.js); death needs no access to the clone itself.
#
# Root never writes through anything cfautofix controls: the home is made root-owned, the account is expired (no logins,
# no lingering services) for the whole run and every cfautofix process is killed first; a symlink (or a file with other
# hard links, or a wrong type) where .ssh, .my.cnf, .gitconfig, repo, work or a shell startup file belongs stops the run;
# anything else cfautofix owns in its home is moved aside; files are written by root from a root-only temporary
# directory. Commands run as cfautofix in a new session with no environment, and never get the admin's terminal: stdin
# is /dev/null, stdout is /dev/null unless captured, stderr goes to a root-only file shown only as printable text. git
# runs without hooks or fsmonitor and never checks files out. A run that does not finish leaves the account expired.
# Re-run after big changes in /home/death or $P (new entries there are not closed automatically) and after migrations
# (new tables are granted on the next run); --check lists anything cfautofix can reach that it should not.
set -euo pipefail
umask 077
cd /

U=cfautofix
H=/home/cfautofix
CLONE=$H/repo
WORK=$H/work
SSHDIR=$H/.ssh
CNF=$H/.my.cnf
GITCONFIG=$H/.gitconfig
ASIDE=$H/.replaced-by-setup # root-only: where files an earlier version left cfautofix-owned are moved
P=/home/death/CertiFriedUtility
PM2_HOME_DIR=/var/lib/certifried/.pm2 # ruling 11: no access at all (pm2 save recreates dump.pm2)
WRAPPER=/usr/local/sbin/cfautofix-upload-pack
SUDOERS=/etc/sudoers.d/cfautofix-upload-pack
DB_USER=cfautofix_ro
ENV_FILE=$P/.env
# .env (a symlink to .secrets/.env) is read by its owner and by the app user certifried; nobody else may read it.
ENV_READER_USERS=(death certifried)
ENV_READER_GROUPS=(certifried)
GIT_NAME='CertiFried Auto-fix'
GIT_EMAIL='cfautofix@certifried.invalid'

# The only trees cfautofix may read (recursive rX + default ACL). Never the tree root.
READ_TREES=("$P/.git" "$P/node_modules" "$P/logs")
# Directories it may only pass through (x), each with the entries it may continue into.
TRAVERSE=("/home/death|CertiFriedUtility" "$P|.git node_modules logs")

usage() { sed -n '2,8p' "$0" | sed 's/^# \{0,1\}//'; }
step() { printf '\n==> %s\n' "$*"; }
info() { printf '    %s\n' "$*"; }
die() { printf 'REFUSED: %s\n' "$*" >&2; exit 1; }

if [ "$(id -u)" -ne 0 ]; then
    echo "setup-account.sh must run as root: sudo bash $0 <public-key-file>" >&2
    exit 1
fi

MODE=setup KEY='' DB=''
while [ $# -gt 0 ]; do
    case "$1" in
        --check) MODE=check ;;
        --db) DB="${2:?--db needs a database name}"; shift ;;
        -h|--help) usage; exit 0 ;;
        -*) usage >&2; die "unknown option $1" ;;
        *) [ -z "$KEY" ] || die "give one public key file"; KEY=$1 ;;
    esac
    shift
done
[ "$MODE" = check ] || [ -n "$KEY" ] || { usage >&2; exit 1; }

# A root-only scratch directory for everything this run writes before installing it.
ROOT_TMP=$(mktemp -d /run/cfautofix-setup.XXXXXX)
AS_ERR=$ROOT_TMP/as_user.err # stderr of the last command run as another user
LOCKED=0 # 1 while this run holds the account expired (ruling 13)
# The temp dir goes first (it can hold the new DB password); the message may fail (closed stderr, dropped ssh).
cleanup() {
    local rc=$?
    rm -rf -- "$ROOT_TMP" || true
    [ "$LOCKED" != 1 ] || echo "The run did not finish: $U is left EXPIRED (no logins, no cron) on purpose. Fix the problem above and run again." >&2 || true
    return "$rc"
}
trap cleanup EXIT
# Ctrl-C, kill or a dropped session end the run (once the current child returns) instead of carrying on to the unlock.
trap 'exit 130' INT
trap 'exit 143' TERM
trap 'exit 129' HUP
# Root's original stdout (device:inode): a command as another user never writes to it (see as_user).
ORIG_STDOUT=$(stat -L -c '%d:%i' "/proc/$$/fd/1" 2>/dev/null || echo none)

# Run a command as another user: clean environment, its own session, and never the admin's terminal or output: stdin
# is /dev/null; stdout is /dev/null while it is still root's original stdout (a terminal, a pipe into tee, a log file,
# the ssh channel) and only a caller's own capture ($(...), a redirect to a file) receives it; stderr goes to $AS_ERR.
as_user() {
    local who=$1 home me=$BASHPID out
    shift
    home=$(getent passwd "$who" | cut -d: -f6)
    out=$(stat -L -c '%d:%i' "/proc/$me/fd/1" 2>/dev/null || echo none)
    if [ -t 1 ] || [ "$out" = "$ORIG_STDOUT" ] || [ "$out" = none ]; then
        setsid -w runuser -u "$who" -- env -i HOME="$home" USER="$who" LOGNAME="$who" PATH=/usr/local/bin:/usr/bin:/bin LANG=C.UTF-8 "$@" </dev/null >/dev/null 2>"$AS_ERR"
    else
        setsid -w runuser -u "$who" -- env -i HOME="$home" USER="$who" LOGNAME="$who" PATH=/usr/local/bin:/usr/bin:/bin LANG=C.UTF-8 "$@" </dev/null 2>"$AS_ERR"
    fi
}
as_u() { as_user "$U" "$@"; }
# Permission probe as cfautofix with bash's builtin test (access(2), so ACLs count). Never /usr/bin/test: uutils'
# test judges -r/-w/-x from the mode bits alone and ignores ACL entries.
as_test() { as_u /bin/bash -c 'test "$@"' as_test "$@"; }
# What the last command as another user wrote to stderr: printable characters only (no terminal escapes), last lines.
as_err() {
    [ -s "$AS_ERR" ] || return 0
    tr -cd '[:print:]\t\n' <"$AS_ERR" | tail -n 5 | sed 's/^/    | /' >&2
}
# The clone's own config file only, as cfautofix: no include.path is followed (an include pointing at a FIFO would hang
# the run; ruling 14), no repository discovery, at most 20 s.
clone_config() {
    as_u timeout -s KILL 20 git -c core.hooksPath=/dev/null -c core.fsmonitor=false config --no-includes --file "$CLONE/.git/config" "$@"
}
# git as cfautofix: none of the clone's hooks or fsmonitor run, whatever its config says.
as_git() {
    as_u git -c core.hooksPath=/dev/null -c core.fsmonitor=false -c protocol.file.allow=always "$@" || { local rc=$?; as_err; return "$rc"; }
}
user_exists() { id "$U" >/dev/null 2>&1; }
in_list() { local x=$1 y; shift; for y in "$@"; do [ "$x" = "$y" ] && return 0; done; return 1; }
MYSQL=$(command -v mariadb || command -v mysql || true) # the MariaDB client; `mysql` is its deprecated name
sql_root() { "$MYSQL" --batch --raw --skip-column-names "$@"; }

# ---------------------------------------------------------------- the .env readability check
# Prints why and fails when anyone but the allowed readers (owner, the app user and group) can read the real file.
# Entry permissions are judged without the ACL mask, which is stricter than the kernel.
env_readers_ok() {
    local f mode owner group gid line kind name perms g members m ok=0
    f=$(readlink -f -- "$ENV_FILE") || { echo "$ENV_FILE does not resolve"; return 1; }
    [ -f "$f" ] || { echo "$ENV_FILE ($f) is missing"; return 1; }
    read -r mode owner group < <(stat -c '%a %U %G' -- "$f")
    (( (8#$mode & 8#007) == 0 )) || { echo "$f: other users may access it (mode $mode)"; ok=1; }
    in_list "$owner" "${ENV_READER_USERS[@]}" || { echo "$f: owned by $owner"; ok=1; }
    while IFS= read -r line; do
        [ -n "$line" ] || continue
        IFS=: read -r kind name perms <<<"$line"
        [[ $perms == r* ]] || continue
        case $kind in
            user) [ -z "$name" ] || in_list "$name" "${ENV_READER_USERS[@]}" || { echo "$f: user $name may read it"; ok=1; } ;;
            group) g=${name:-$group}
                   in_list "$g" "${ENV_READER_GROUPS[@]}" || { echo "$f: group $g may read it"; ok=1; } ;;
            other) echo "$f: other users may read it"; ok=1 ;;
        esac
    done < <(getfacl -cpE -- "$f" 2>/dev/null)
    # Every member of a reader group must be an allowed reader too.
    for g in "${ENV_READER_GROUPS[@]}"; do
        gid=$(getent group "$g" | cut -d: -f3)
        members=$(getent group "$g" | cut -d: -f4 | tr ',' ' ')
        members="$members $(awk -F: -v gid="$gid" '$4 == gid { print $1 }' /etc/passwd | tr '\n' ' ')"
        for m in $members; do
            in_list "$m" "${ENV_READER_USERS[@]}" || { echo "$f: $m is in group $g, which may read it"; ok=1; }
        done
    done
    return $ok
}

# ---------------------------------------------------------------- the bot database name
env_value() { sed -n "s/^$2=//p" "$1" 2>/dev/null | tail -1 | tr -d "\"'\r"; }
resolve_db() {
    [ -n "$DB" ] || DB=$(env_value "$(readlink -f -- "$ENV_FILE")" DB_NAME)
    [[ "$DB" =~ ^[A-Za-z0-9_]+$ ]] || return 1
}

# ---------------------------------------------------------------- what cfautofix_ro may read (rulings 10, 10b)
# A column whose name matches this (case-insensitive) may hold a credential and is never granted. A table without such
# a column gets table-level SELECT; a table with one gets column-level SELECT on its other columns only. Re-running setup
# resets this user's grants and grants again from information_schema, so new tables and columns are picked up.
SECRET_COLUMNS='token|secret|password|passwd|pass_hash|cookie|session|api_?key|private|refresh|access_key|credential|encrypt|otp|webhook_url|_enc($|_)|(^|_)key_(hash|hint|prefix)|auth_tag|(^|_)iv$'
# Table and column names we grant on; anything else stops the run (M1).
NAME_RE='^[A-Za-z0-9_$]+$'
# Tables the run must be able to read whole (none of them has a secret-looking column).
REQUIRED_TABLES=(health_log_signatures autofix_runs autofix_items)
GRANTEE="'${DB_USER}'@'localhost'"
GRANTEE_LIT="'''${DB_USER}''@''localhost'''" # the same as an SQL string literal (information_schema's GRANTEE column)
is_secret_column() { local c=${1,,}; [[ $c =~ $SECRET_COLUMNS ]]; }
qid() { local s=${1//\`/\`\`}; printf '`%s`' "$s"; }
# table<TAB>column for every column of every base table in $DB, in table order. Views are never granted.
db_columns() {
    sql_root -e "SELECT c.TABLE_NAME, c.COLUMN_NAME FROM information_schema.COLUMNS c JOIN information_schema.TABLES t
        ON t.TABLE_SCHEMA = c.TABLE_SCHEMA AND t.TABLE_NAME = c.TABLE_NAME
        WHERE c.TABLE_SCHEMA = '${DB}' AND t.TABLE_TYPE = 'BASE TABLE' ORDER BY c.TABLE_NAME, c.ORDINAL_POSITION"
}
_flush_grant() {
    [ -n "$_t" ] || return 0
    if [ "$_secret" = 0 ]; then
        printf 'GRANT SELECT ON %s.%s TO %s;\n' "$(qid "$DB")" "$(qid "$_t")" "$GRANTEE"
        GRANT_WHOLE=$((GRANT_WHOLE + 1))
    elif [ -n "$_cols" ]; then
        printf 'GRANT SELECT (%s) ON %s.%s TO %s;\n' "$_cols" "$(qid "$DB")" "$(qid "$_t")" "$GRANTEE"
        GRANT_COLS=$((GRANT_COLS + 1))
    else
        GRANT_NONE=$((GRANT_NONE + 1))
    fi
    return 0
}
# Prints one GRANT per table of $DB; counts tables in GRANT_WHOLE / GRANT_COLS (column-level) / GRANT_NONE (all secret).
grant_statements() {
    local t c
    _t='' _cols='' _secret=0 GRANT_WHOLE=0 GRANT_COLS=0 GRANT_NONE=0
    while IFS=$'\t' read -r t c; do
        [[ $t =~ $NAME_RE && $c =~ $NAME_RE ]] || die "table/column name outside $NAME_RE in $DB: $(printf '%q.%q' "$t" "$c")"
        if [ "$t" != "$_t" ]; then _flush_grant; _t=$t _cols='' _secret=0; fi
        if is_secret_column "$c"; then _secret=1; else _cols+="${_cols:+, }$(qid "$c")"; fi
    done < <(db_columns)
    _flush_grant
}

# ---------------------------------------------------------------- the upload-pack wrapper and its sudo rule
wrapper_body() {
    cat <<'WRAPPER'
#!/bin/bash
# cfautofix-upload-pack (installed by scripts/autofix/setup-account.sh; root:root 0755).
# The clone side of propose.mjs's fetch out of the cfautofix clone (core/autofix/git.js). death runs it as cfautofix:
#   sudo -n -u cfautofix /usr/local/sbin/cfautofix-upload-pack   (rule: /etc/sudoers.d/cfautofix-upload-pack)
# git appends a repo path; every argument is ignored. It only ever serves the one clone, without system or global
# config, hooks, fsmonitor or an alternate-refs command, never longer than 100 s, and never writes to death's stderr.
exec 2>/dev/null
cd / || exit 1
export GIT_CONFIG_NOSYSTEM=1 GIT_CONFIG_GLOBAL=/dev/null GIT_NO_LAZY_FETCH=1
# --strict takes the git directory itself (the clone is not bare, so that is repo/.git).
exec /usr/bin/timeout -s KILL 100 /usr/bin/git -c safe.directory=/home/cfautofix/repo -c core.alternateRefsCommand=true -c core.hooksPath=/dev/null -c core.fsmonitor=false upload-pack --strict --timeout=60 /home/cfautofix/repo/.git
WRAPPER
}

sudoers_body() {
    cat <<'RULE'
# Auto-fix (scripts/autofix/setup-account.sh): death may run the cfautofix upload-pack wrapper as cfautofix, nothing
# else. Arguments are allowed because git appends the repo path; the wrapper ignores them.
death ALL=(cfautofix) NOPASSWD: /usr/local/sbin/cfautofix-upload-pack
RULE
}

# cfautofix's global git config (root:cfautofix 0640): it may fetch from the production repo it does not own.
gitconfig_body() {
    printf '[safe]\n\tdirectory = %s\n\tdirectory = %s\n[user]\n\tname = %s\n\temail = %s\n' "$P/.git" "$P" "$GIT_NAME" "$GIT_EMAIL"
}

# ---------------------------------------------------------------- the home: root-owned, nothing written through
# Make the home root:cfautofix 0750 (cfautofix can no longer create, rename or replace entries in it), then stop every
# cfautofix process, so nothing can change the paths below while root works on them.
# Live processes of cfautofix by effective (-u) or real (-U) uid. Zombies are left out: they hold nothing and cannot
# act (and stay listed where nothing reaps them, e.g. a container whose PID 1 is not an init).
u_live() {
    local p
    for p in $({ pgrep -u "$U"; pgrep -U "$U"; } 2>/dev/null | sort -u); do
        [ "$(ps -o stat= -p "$p" 2>/dev/null | cut -c1)" = Z ] || ps -o pid=,stat=,comm= -p "$p" 2>/dev/null
    done
}
u_running() { [ -n "$(u_live)" ]; }
secure_home() {
    [ -d "$H" ] && [ ! -L "$H" ] || die "$H is not a directory"
    chown root:"$U" -- "$H"
    chmod 0750 -- "$H"
    # Lock the account for the whole run (ruling 13): no new logins, no lingering user services. Unlocked just
    # before the final check of a run that got that far; a run that stops leaves it expired.
    usermod --expiredate 1 "$U"
    LOCKED=1
    loginctl disable-linger "$U" >/dev/null 2>&1 || true
    # Kill, look again, kill again: done only after 6 clean checks in a row (3 s with nothing alive), at most 15 s.
    local clean=0
    for _ in $(seq 1 30); do
        pkill -KILL -u "$U" 2>/dev/null || true
        pkill -KILL -U "$U" 2>/dev/null || true
        sleep 0.5
        if u_running; then clean=0; else clean=$((clean + 1)); fi
        [ "$clean" -lt 6 ] || break
    done
    if [ "$clean" -lt 6 ]; then die "processes of $U are still running after pkill -KILL ($(u_live | tr -s ' \n' ' ')); stop them and run again"; fi
    info "$H is root:$U 0750; $U expired for this run; no $U processes running"
}

# $1 a path in the home, $2 `d` (directory) or `f` (regular file). Dies on a symlink, another type, or a file with
# other hard links; prints the owner when it exists, nothing when it does not.
home_entry() {
    local p=$1 want=$2
    if [ -L "$p" ]; then die "$p is a symbolic link; remove it by hand (rm -- $p) and run again"; fi
    [ -e "$p" ] || return 0
    if [ "$want" = d ] && [ ! -d "$p" ]; then die "$p is not a directory; remove it by hand and run again"; fi
    if [ "$want" = f ] && [ ! -f "$p" ]; then die "$p is not a regular file; remove it by hand and run again"; fi
    if [ "$want" = f ] && [ "$(stat -c %h -- "$p")" != 1 ]; then die "$p has other hard links; remove it by hand and run again"; fi
    stat -c %U -- "$p"
}

# Move an entry an earlier version left cfautofix-owned into the root-only $ASIDE (a rename; nothing is followed).
move_aside() {
    if [ -L "$ASIDE" ] || { [ -e "$ASIDE" ] && [ ! -d "$ASIDE" ]; }; then die "$ASIDE is not a directory"; fi
    # Inside the home a symlink is only renamed (never followed); outside it, refuse.
    [ "${1#"$H"/}" != "$1" ] || [ ! -L "$1" ] || die "$1 is a symbolic link"
    [ -d "$ASIDE" ] || mkdir -m 0700 -- "$ASIDE"
    [ "$(stat -c '%U %a' -- "$ASIDE")" = "root 700" ] || die "$ASIDE is not root's (0700); remove it by hand and run again"
    mv -T -- "$1" "$ASIDE/${1##*/}.$(date +%Y%m%d%H%M%S).$$"
    info "moved $1 (owned by $U) to $ASIDE"
}

# Install $1 (written in $ROOT_TMP) as $2 in a root-owned directory: the old entry is unlinked, never written through.
put_file() {
    local src=$1 dst=$2 owner=$3 mode=$4
    rm -f -- "$dst"
    install -o "${owner%%:*}" -g "${owner#*:}" -m "$mode" -T -- "$src" "$dst"
}

# ---------------------------------------------------------------- ACL helpers (the only places setfacl runs for cfautofix)
# Close every entry of $1 except the names in $2 to cfautofix (u:cfautofix:---, mask untouched), then let it pass
# through $1 itself (x only, never r: it cannot list the directory).
traverse_only() {
    local dir=$1 keep=$2 e n=0
    [ -d "$dir" ] && [ ! -L "$dir" ] || die "$dir is not a directory"
    while IFS= read -r -d '' e; do
        # shellcheck disable=SC2086 # $keep is a space-separated list of names
        in_list "${e##*/}" $keep && continue
        setfacl -P -n -m "u:${U}:---" -- "$e"
        n=$((n + 1))
    done < <(find "$dir" -mindepth 1 -maxdepth 1 ! -type l -print0)
    setfacl -m "u:${U}:x" -- "$dir"
    info "$dir ($(stat -c '%U:%G' -- "$dir")): pass-through only; $n other entries closed"
}

# Read (rX) on everything below $1, also for files created there later (default ACL). -n keeps every existing mask, so
# nobody else's effective rights change (a recalculated mask would e.g. turn node_modules' `group::rwx #effective:rw-`
# into rwx). Only where a mask still hides cfautofix's r (or x on a directory) is the mask recalculated, entry by entry.
grant_read() {
    local list=$ROOT_TMP/unreadable n=0 e
    [ -d "$1" ] && [ ! -L "$1" ] || die "$1 is not a directory"
    setfacl -R -n -m "u:${U}:rX" -- "$1"
    setfacl -R -n -d -m "u:${U}:rX" -- "$1"
    for _ in 1 2 3 4 5 6; do # a directory opened in one round shows its children in the next
        as_u find "$1" \( -type d \( ! -readable -o ! -executable \) -print0 -prune \) -o \( ! -type d ! -type l ! -readable -print0 \) \
            >"$list" 2>/dev/null || true
        [ -s "$list" ] || break
        # The list comes from a process running as cfautofix: only paths inside $1, without .. segments, and -P.
        while IFS= read -r -d '' e; do
            case $e in "$1" | "$1"/*) ;; *) die "unexpected path from find: $(printf '%q' "$e")" ;; esac
            case /$e/ in */../*) die "unexpected path from find: $(printf '%q' "$e")" ;; esac
            setfacl -P -m "u:${U}:rX" -- "$e"
            n=$((n + 1))
        done <"$list"
    done
    info "$1 ($(stat -c '%U:%G' -- "$1")): read$([ "$n" -eq 0 ] || echo " ($n entries needed their mask widened)")"
}

# Ruling 11: remove every cfautofix entry an earlier version put under /var/lib/certifried (pass-through on it and on
# .pm2, closing entries on their children, read on .pm2/logs). Masks are left alone; a missing entry is a no-op.
revoke_pm2() {
    local base=${PM2_HOME_DIR%/*}
    [ -d "$base" ] || return 0
    {
        find "$base" -maxdepth 1 ! -type l -print0
        if [ -d "$PM2_HOME_DIR" ]; then find "$PM2_HOME_DIR" -mindepth 1 -maxdepth 1 ! -type l -print0; fi
        if [ -d "$PM2_HOME_DIR/logs" ]; then find "$PM2_HOME_DIR/logs" -mindepth 1 ! -type l -print0; fi
    } | xargs -0 -r setfacl -P -n -x "u:${U}" -x "d:u:${U}" --
    info "$base: no entries for $U (ruling 11)"
}

# Entries of the TRAVERSE directories that must stay closed to cfautofix.
closed_entries() {
    local spec dir keep e
    for spec in "${TRAVERSE[@]}"; do
        dir=${spec%%|*} keep=${spec#*|}
        while IFS= read -r -d '' e; do
            # shellcheck disable=SC2086
            in_list "${e##*/}" $keep || printf '%s\0' "$e"
        done < <(find "$dir" -mindepth 1 -maxdepth 1 ! -type l -print0 2>/dev/null)
    done
}

# ---------------------------------------------------------------- verification (all of --check, and the end of setup)
FAILS=0
ok() { printf '    ok    %s\n' "$*"; }
bad() { printf '    FAIL  %s\n' "$*"; FAILS=$((FAILS + 1)); }
want() { local what=$1; shift; if "$@" >/dev/null 2>&1; then ok "$what"; else bad "$what"; fi; }
wont() { local what=$1; shift; if "$@" >/dev/null 2>&1; then bad "$what"; else ok "$what"; fi; }
first_file() { find "$1" -maxdepth 1 -type f -print -quit 2>/dev/null; }
# $1 path, $2 `owner:group mode`, $3 d|f: a real directory/file (not a symlink) with exactly that owner and mode.
is_entry() {
    [ ! -L "$1" ] || return 1
    case $3 in d) [ -d "$1" ] ;; f) [ -f "$1" ] ;; *) false ;; esac || return 1
    [ "$(stat -c '%U:%G %a' -- "$1")" = "$2" ]
}

verify() {
    local why exposed f g spec dir probe closed=()

    step "check: account and home"
    if ! user_exists; then
        bad "user $U does not exist (run without --check to create it)"
        return
    fi
    ok "user $U exists (uid $(id -u "$U"))"
    g=$(id -nG "$U")
    [ "$g" = "$U" ] && ok "groups: $g only" || bad "groups: $g (must be $U only)"
    [ "$(getent passwd "$U" | cut -d: -f7)" = /bin/bash ] && ok "shell /bin/bash" || bad "shell is not /bin/bash"
    want "$H is root:$U 0750" is_entry "$H" "root:$U 750" d
    want "$SSHDIR is root:root 0755" is_entry "$SSHDIR" "root:root 755" d
    f=$SSHDIR/authorized_keys
    if is_entry "$f" "root:root 644" f && [ "$(wc -l <"$f")" = 1 ] && grep -q '^restrict ' "$f"; then
        ok "authorized_keys: root:root 0644, one restricted key"
    else
        bad "authorized_keys missing, not root:root 0644, or not one 'restrict' key line"
    fi
    if [ -n "$KEY" ] && [ -f "$KEY" ]; then
        want "authorized_keys holds the key in $KEY" grep -qF -- "$(awk 'NF { print $2; exit }' "$KEY")" "$f"
    fi
    if is_entry "$GITCONFIG" "root:$U 640" f && cmp -s <(gitconfig_body) "$GITCONFIG"; then ok "$GITCONFIG root:$U 0640"; else
        bad "$GITCONFIG missing, changed or not root:$U 0640"
    fi
    want "$CNF is root:$U 0640" is_entry "$CNF" "root:$U 640" f
    want "$CLONE is $U's directory" is_entry "$CLONE" "$U:$U 750" d
    want "$WORK is $U's directory" is_entry "$WORK" "$U:$U 750" d
    for f in .bashrc .profile .bash_logout; do
        [ -e "$H/$f" ] || [ -L "$H/$f" ] || continue
        want "$H/$f is root:$U 0644" is_entry "$H/$f" "root:$U 644" f
    done
    probe=$(find "$H" -mindepth 1 -maxdepth 1 -user "$U" ! -path "$CLONE" ! -path "$WORK" -printf '%f ' 2>/dev/null)
    [ -z "$probe" ] && ok "$U owns nothing in $H but repo/ and work/" || bad "$U owns $probe in $H (re-run setup to move them aside)"
    [ ! -e "/var/spool/cron/crontabs/$U" ] && ok "no crontab" || bad "/var/spool/cron/crontabs/$U exists (re-run setup)"
    probe=$(getent shadow "$U" | cut -d: -f8)
    [ -z "$probe" ] && ok "account not expired" || bad "account expired (expiry day $probe): a setup run did not finish; run it again"
    wont "$U cannot create entries in $H" as_test -w "$H"
    if sudo -n -l -U "$U" 2>&1 | grep -q 'not allowed to run sudo'; then ok "no sudo"; else bad "$U has sudo rules"; fi
    if [ -e /etc/cron.allow ]; then
        wont "not in /etc/cron.allow" grep -qx "$U" /etc/cron.allow
    else
        want "in /etc/cron.deny" grep -qx "$U" /etc/cron.deny
    fi

    step "check: production .env stays unreadable"
    if why=$(env_readers_ok); then ok "$ENV_FILE: only ${ENV_READER_USERS[*]} / group ${ENV_READER_GROUPS[*]} may read it"; else bad "$why"; fi
    wont "$U cannot read $ENV_FILE" as_test -r "$ENV_FILE"
    wont "$U cannot read $(readlink -f -- "$ENV_FILE")" as_test -r "$(readlink -f -- "$ENV_FILE")"

    step "check: file access"
    for f in "${READ_TREES[@]}"; do
        want "$U can read $f" as_test -r "$f" -a -x "$f"
        probe=$(first_file "$f")
        [ -z "$probe" ] || want "$U can read $probe" as_test -r "$probe"
        probe=$(as_u find "$f" \( -type d \( ! -readable -o ! -executable \) -print -prune \) -o \( ! -type d ! -type l ! -readable -print \) 2>/dev/null | head -n 1)
        [ -z "$probe" ] && ok "$U can read everything below $f" || bad "$U cannot read $probe (re-run setup)"
        wont "$U cannot write $f" as_test -w "$f"
    done
    for spec in "${TRAVERSE[@]}"; do
        dir=${spec%%|*}
        want "$U can pass through $dir" as_test -x "$dir"
        wont "$U cannot list $dir" as_test -r "$dir"
    done
    # Everything else in those directories: closed (prints only paths, never contents).
    mapfile -d '' closed < <(closed_entries)
    exposed=$(as_u /bin/bash -c '
        for f do
            if [ -d "$f" ]; then { [ -x "$f" ] || [ -r "$f" ]; } && printf "%s\n" "$f"
            else [ -r "$f" ] && printf "%s\n" "$f"; fi
        done; true' probe "${closed[@]}")
    if [ -z "$exposed" ]; then ok "every other entry of those directories is closed to $U"; else
        while IFS= read -r f; do bad "$U can reach $f (re-run setup to close it)"; done <<<"$exposed"
    fi
    for f in /home/death/.ssh /home/death/.gitconfig /home/death/cf-deploy /home/death/cf-deploy/autofix-fixes.git \
             "$P/.secrets" "$P/data" "$PM2_HOME_DIR/dump.pm2" /etc/server-guard /root; do
        [ -e "$f" ] || continue
        wont "$U cannot read $f" as_test -r "$f"
    done
    # Ruling 11: nothing under /var/lib/certifried.
    [ -d "$PM2_HOME_DIR" ] && wont "$U cannot enter $PM2_HOME_DIR" as_test -x "$PM2_HOME_DIR"
    if [ -d "${PM2_HOME_DIR%/*}" ]; then
        probe=$({ find "${PM2_HOME_DIR%/*}" -maxdepth 1 ! -type l -print0
                  if [ -d "$PM2_HOME_DIR" ]; then find "$PM2_HOME_DIR" -mindepth 1 ! -type l -print0 2>/dev/null; fi; } \
                | xargs -0 -r getfacl -cp -- 2>/dev/null | grep -c -E "^(default:)?user:${U}:" || true)
        [ "$probe" = 0 ] && ok "no ACL entry for $U under ${PM2_HOME_DIR%/*}" || bad "$probe ACL entries for $U under ${PM2_HOME_DIR%/*} (re-run setup)"
    fi

    step "check: clone"
    if [ -d "$CLONE/.git" ] && [ ! -L "$CLONE/.git" ]; then
        [ "$(clone_config --get remote.origin.url 2>/dev/null)" = "$P/.git" ] \
            && ok "origin is $P/.git" || bad "origin of $CLONE is not $P/.git"
    else
        bad "$CLONE is not a clone"
    fi

    step "check: MariaDB $DB_USER@localhost"
    if ! resolve_db; then
        bad "no valid DB_NAME (pass --db NAME)"
    elif [ "$(sql_root -e "SELECT COUNT(*) FROM mysql.user WHERE User='${DB_USER}' AND Host='localhost'" 2>/dev/null)" != 1 ]; then
        bad "$DB_USER@localhost does not exist"
    else
        verify_db_grants
        want "$U can log in" as_u "$MYSQL" --batch --skip-column-names -e 'SELECT 1'
        wont "$U cannot write (DELETE ... WHERE 1=0 refused)" as_u "$MYSQL" --batch -e 'DELETE FROM health_log_signatures WHERE 1=0'
    fi

    step "check: upload-pack wrapper and sudo rule"
    if [ -f "$WRAPPER" ] && [ "$(stat -c '%U:%G %a' "$WRAPPER")" = "root:root 755" ] && cmp -s <(wrapper_body) "$WRAPPER"; then
        ok "$WRAPPER installed (root:root 0755)"
    else
        bad "$WRAPPER missing, changed or not root:root 0755"
    fi
    if [ -f "$SUDOERS" ] && [ "$(stat -c '%U:%G %a' "$SUDOERS")" = "root:root 440" ] && cmp -s <(sudoers_body) "$SUDOERS"; then
        want "$SUDOERS valid (visudo -cf)" visudo -cf "$SUDOERS"
    else
        bad "$SUDOERS missing, changed or not root:root 0440"
    fi
    [ -d "$CLONE/.git" ] && want "death can run the wrapper (ls-refs of the clone)" \
        bash -c 'printf 0000 | setsid -w runuser -u death -- /usr/bin/sudo -n -u cfautofix /usr/local/sbin/cfautofix-upload-pack /ignored | head -c 4 | grep -q .'
}

# Rulings 10/10b, read from information_schema (SHOW GRANTS also prints the password hash, so it is never used here).
verify_db_grants() {
    local t c n readable first_secret='' listed
    local -A whole=() colg=()
    local leaked=() uncovered=() badnames=()
    n=$(sql_root -e "SELECT
        (SELECT COUNT(*) FROM information_schema.USER_PRIVILEGES WHERE GRANTEE = $GRANTEE_LIT AND PRIVILEGE_TYPE <> 'USAGE')
      + (SELECT COUNT(*) FROM information_schema.SCHEMA_PRIVILEGES WHERE GRANTEE = $GRANTEE_LIT)
      + (SELECT COUNT(*) FROM information_schema.TABLE_PRIVILEGES WHERE GRANTEE = $GRANTEE_LIT AND (PRIVILEGE_TYPE <> 'SELECT' OR TABLE_SCHEMA <> '${DB}'))
      + (SELECT COUNT(*) FROM information_schema.COLUMN_PRIVILEGES WHERE GRANTEE = $GRANTEE_LIT AND (PRIVILEGE_TYPE <> 'SELECT' OR TABLE_SCHEMA <> '${DB}'))")
    [ "$n" = 0 ] && ok "only SELECT, only on tables/columns of $DB" || bad "$n grant(s) beyond table/column SELECT on $DB (re-run setup)"
    while IFS= read -r t; do whole[$t]=1; done < <(sql_root -e "SELECT TABLE_NAME FROM information_schema.TABLE_PRIVILEGES
        WHERE GRANTEE = $GRANTEE_LIT AND TABLE_SCHEMA = '${DB}' AND PRIVILEGE_TYPE = 'SELECT'")
    while IFS=$'\t' read -r t c; do colg["$t"$'\t'"$c"]=1; done < <(sql_root -e "SELECT TABLE_NAME, COLUMN_NAME FROM
        information_schema.COLUMN_PRIVILEGES WHERE GRANTEE = $GRANTEE_LIT AND TABLE_SCHEMA = '${DB}' AND PRIVILEGE_TYPE = 'SELECT'")
    while IFS=$'\t' read -r t c; do
        [[ $t =~ $NAME_RE && $c =~ $NAME_RE ]] || badnames+=("$(printf '%q.%q' "$t" "$c")")
        readable=0
        if [ -n "${whole[$t]:-}" ] || [ -n "${colg["$t"$'\t'"$c"]:-}" ]; then readable=1; fi
        if is_secret_column "$c"; then
            [ -n "$first_secret" ] || first_secret="$t"$'\t'"$c"
            [ "$readable" = 0 ] || leaked+=("$t.$c")
        else
            [ "$readable" = 1 ] || uncovered+=("$t.$c")
        fi
    done < <(db_columns)
    if [ ${#badnames[@]} -eq 0 ]; then ok "every table and column name matches $NAME_RE"; else
        for c in "${badnames[@]}"; do bad "name outside $NAME_RE: $c (setup refuses to run until it is renamed)"; done
    fi
    if [ ${#leaked[@]} -eq 0 ]; then ok "no secret-looking column is granted"; else
        for c in "${leaked[@]}"; do bad "secret-looking column $c IS granted (re-run setup)"; done
    fi
    if [ ${#uncovered[@]} -eq 0 ]; then ok "every other column of every table is readable"; else
        listed=$(printf '%s\n' "${uncovered[@]}" | head -n 20 | tr '\n' ' ')
        bad "${#uncovered[@]} column(s) not covered (new since the last setup? re-run it): $listed"
    fi
    for t in "${REQUIRED_TABLES[@]}"; do
        if [ -n "${whole[$t]:-}" ]; then
            want "$U can read table $t" as_u "$MYSQL" --batch -e "SELECT * FROM $(qid "$t") LIMIT 0"
        else
            bad "table $t is not granted whole (missing? apply its migration, then re-run setup)"
        fi
    done
    if [ -n "$first_secret" ]; then
        t=${first_secret%%$'\t'*} c=${first_secret#*$'\t'}
        wont "$U cannot select $t.$c" as_u "$MYSQL" --batch -e "SELECT $(qid "$c") FROM $(qid "$t") LIMIT 0"
    fi
}

# ================================================================ --check: report only
if [ "$MODE" = check ]; then
    echo "setup-account.sh --check: nothing is changed"
    verify
    echo
    if [ "$FAILS" -eq 0 ]; then echo "all checks passed"; exit 0; fi
    echo "$FAILS check(s) failed"
    exit 1
fi

# ================================================================ setup
step "pre-flight"
for t in useradd usermod passwd runuser setsid timeout pkill pgrep ps setfacl getfacl git openssl visudo ssh-keygen find stat install; do
    command -v "$t" >/dev/null || die "$t is not installed"
done
[ -n "$MYSQL" ] || die "the MariaDB client (mariadb or mysql) is not installed"
[ -f "$KEY" ] && [ -r "$KEY" ] || die "public key file $KEY not found"
[ "$(grep -cv '^[[:space:]]*$' "$KEY" || true)" = 1 ] || die "$KEY must hold exactly one public key line"
KEYLINE=$(grep -v '^[[:space:]]*$' "$KEY" | tr -d '\r')
[[ "$KEYLINE" =~ ^(ssh-ed25519|sk-ssh-ed25519@openssh\.com|ecdsa-sha2-nistp(256|384|521)|sk-ecdsa-sha2-nistp256@openssh\.com|ssh-rsa)\ [A-Za-z0-9+/=]+(\ [^[:cntrl:]]*)?$ ]] \
    || die "$KEY is not a plain OpenSSH public key line (no options)"
ssh-keygen -l -f "$KEY" >/dev/null 2>&1 || die "ssh-keygen cannot read $KEY"
info "key: $(ssh-keygen -l -f "$KEY" | awk '{ print $1, $2, $NF }')"
for f in "${READ_TREES[@]}"; do [ -d "$f" ] && [ ! -L "$f" ] || die "$f is not a directory"; done
if ! why=$(env_readers_ok); then die "$why"; fi
info ".env: only ${ENV_READER_USERS[*]} / group ${ENV_READER_GROUPS[*]} may read it"
resolve_db || die "no valid DB_NAME in $ENV_FILE (pass --db NAME)"
info "bot database: $DB"
sql_root -e 'SELECT 1' >/dev/null || die "cannot reach MariaDB as root"
[ "$(sql_root -e "SELECT COUNT(*) FROM information_schema.SCHEMATA WHERE SCHEMA_NAME='${DB}'")" = 1 ] || die "database $DB not found"

step "1/7 account $U and its root-owned home (ssh key only; no password, no sudo, no groups but its own)"
if user_exists; then
    info "user exists"
else
    useradd -m -s /bin/bash -U "$U"
    info "created"
fi
[ "$(id -gn "$U")" = "$U" ] || die "$U's primary group is $(id -gn "$U"), not $U"
[ "$(id -nG "$U")" = "$U" ] || usermod -G '' "$U"
passwd -l "$U" >/dev/null 2>&1 || true
secure_home
# No crontab, before the key goes in (ruling 13).
if [ -e /etc/cron.allow ]; then
    if grep -qx "$U" /etc/cron.allow; then die "$U is in /etc/cron.allow; remove it and run again"; fi
elif ! grep -qx "$U" /etc/cron.deny 2>/dev/null; then
    [ -e /etc/cron.deny ] || install -m 644 /dev/null /etc/cron.deny
    printf '%s\n' "$U" >>/etc/cron.deny
    info "added to /etc/cron.deny"
fi
f=/var/spool/cron/crontabs/$U
if [ -L "$f" ] || [ -e "$f" ]; then
    [ -f "$f" ] && [ ! -L "$f" ] || die "$f is not a regular file; remove it by hand and run again"
    move_aside "$f"
fi
# Every path below is now in a directory only root can change. Refuse anything planted where our files go; move aside
# anything else cfautofix owns there (an earlier version let it create files in its home).
for f in "$SSHDIR:d" "$CNF:f" "$GITCONFIG:f" "$CLONE:d" "$WORK:d" "$H/.bashrc:f" "$H/.profile:f" "$H/.bash_logout:f"; do
    home_entry "${f%:*}" "${f##*:}" >/dev/null
done
while IFS= read -r -d '' f; do
    case $f in "$CLONE" | "$WORK") continue ;; esac
    move_aside "$f"
done < <(find "$H" -mindepth 1 -maxdepth 1 -user "$U" -print0)
# Shell startup files: root:cfautofix 0644, fresh from /etc/skel.
for f in .bashrc .profile .bash_logout; do
    if [ -f "/etc/skel/$f" ]; then
        put_file "/etc/skel/$f" "$H/$f" "root:$U" 0644
    elif [ -e "$H/$f" ]; then
        chown -h root:"$U" -- "$H/$f"
        chmod 0644 -- "$H/$f"
    fi
done
for f in "$CLONE" "$WORK"; do
    owner=$(home_entry "$f" d)
    if [ -z "$owner" ]; then
        mkdir -m 0750 -- "$f"
        chown -h "$U:$U" -- "$f"
    elif [ "$owner" != "$U" ]; then
        die "$f is owned by $owner, not $U"
    fi
    chmod 0750 -- "$f"
done
[ -d "$SSHDIR" ] || mkdir -m 0755 -- "$SSHDIR"
chown -h root:root -- "$SSHDIR"
chmod 0755 -- "$SSHDIR"
home_entry "$SSHDIR/authorized_keys" f >/dev/null
printf 'restrict %s\n' "$KEYLINE" >"$ROOT_TMP/authorized_keys"
put_file "$ROOT_TMP/authorized_keys" "$SSHDIR/authorized_keys" root:root 0644
info "$SSHDIR/authorized_keys: root:root 0644, the key with 'restrict' (no forwarding, no pty)"
gitconfig_body >"$ROOT_TMP/gitconfig"
put_file "$ROOT_TMP/gitconfig" "$GITCONFIG" "root:$U" 0640
info "$GITCONFIG: root:$U 0640 (safe.directory for $P/.git, user.name '$GIT_NAME')"

step "2/7 production .env must stay unreadable to anyone but ${ENV_READER_USERS[*]}"
if ! why=$(env_readers_ok); then die "$why"; fi
if as_test -r "$ENV_FILE"; then die "$U can read $ENV_FILE"; fi
info "ok: $(stat -c '%a %U:%G' -- "$(readlink -f -- "$ENV_FILE")"), $U cannot read it"

step "3/7 read access: ${READ_TREES[*]}; nothing under ${PM2_HOME_DIR%/*}"
for spec in "${TRAVERSE[@]}"; do
    traverse_only "${spec%%|*}" "${spec#*|}"
done
for f in "${READ_TREES[@]}"; do
    grant_read "$f"
done
revoke_pm2

step "4/7 clone $CLONE (origin $P/.git), as $U"
if u_running; then die "a process of $U appeared during the run ($(u_live | tr -s ' \n' ' '))"; fi
if [ -d "$CLONE/.git" ] && [ ! -L "$CLONE/.git" ]; then
    [ "$(clone_config --get remote.origin.url || true)" = "$P/.git" ] \
        || clone_config remote.origin.url "$P/.git"
    info "clone exists (the run fetches it itself)"
else
    # --no-checkout: nothing in the work tree is written, so no filter or attribute can run during the root run
    # (the session works in worktrees from origin/main, never in the clone's own checkout).
    as_git clone --no-checkout --quiet --no-local "$P/.git" "$CLONE"
    info "cloned (no checkout)"
fi

step "5/7 nothing for death on the clone (the wrapper serves it as $U; ruling 5)"
# An earlier version gave death x on the home and rX on the clone: remove that (the clone part as its owner).
setfacl -n -x u:death -- "$H"
as_u setfacl -R -P -n -x u:death -x d:u:death -- "$CLONE" 2>/dev/null || true
info "death has no ACL entries on $H or $CLONE"

step "6/7 MariaDB $DB_USER@localhost: SELECT on $DB, never on secret-looking columns"
SOCK=$(sql_root -e 'SELECT @@socket')
if [ "$(sql_root -e "SELECT COUNT(*) FROM mysql.user WHERE User='${DB_USER}' AND Host='localhost'")" = 1 ] \
    && [ "$(home_entry "$CNF" f)" = root ] && as_u "$MYSQL" --batch --skip-column-names -e 'SELECT 1' >/dev/null 2>&1; then
    chown -h root:"$U" -- "$CNF"
    chmod 0640 -- "$CNF"
    info "user exists and its login works; password kept"
else
    # Random password, only ever in $CNF (root:cfautofix 0640). The server gets its mysql_native_password hash, not the text.
    pw=$(openssl rand -hex 24)
    hash="*$(printf '%s' "$pw" | openssl dgst -sha1 -binary | openssl dgst -sha1 -r | cut -d' ' -f1 | tr 'a-f' 'A-F')"
    printf '[client]\nuser=%s\npassword=%s\nsocket=%s\n\n[mysql]\ndatabase=%s\n' "$DB_USER" "$pw" "$SOCK" "$DB" >"$ROOT_TMP/my.cnf"
    unset pw
    sql_root <<SQL
CREATE USER IF NOT EXISTS '${DB_USER}'@'localhost' IDENTIFIED VIA mysql_native_password USING '${hash}';
ALTER USER '${DB_USER}'@'localhost' IDENTIFIED VIA mysql_native_password USING '${hash}';
SQL
    put_file "$ROOT_TMP/my.cnf" "$CNF" "root:$U" 0640
    info "password set; written to $CNF (root:$U 0640)"
fi
# Reset this user's grants, then one GRANT per table from information_schema (rulings 10, 10b).
{
    printf 'REVOKE ALL PRIVILEGES, GRANT OPTION FROM %s;\n' "$GRANTEE"
    grant_statements
    printf 'ALTER USER %s WITH MAX_USER_CONNECTIONS 3 MAX_STATEMENT_TIME 30;\n' "$GRANTEE"
} >"$ROOT_TMP/grants.sql"
sql_root <"$ROOT_TMP/grants.sql"
info "grants: $GRANT_WHOLE tables whole, $GRANT_COLS without their secret-looking columns, $GRANT_NONE withheld (every column secret-looking)"
info "at most 3 connections, 30 s per query"
for t in "${REQUIRED_TABLES[@]}"; do
    [ "$(sql_root -e "SELECT COUNT(*) FROM information_schema.TABLES WHERE TABLE_SCHEMA = '${DB}' AND TABLE_NAME = '${t}'")" = 1 ] \
        || echo "WARNING: table $t does not exist yet (apply its migration, then re-run this script)" >&2
done

step "7/7 $WRAPPER (root:root 0755) and $SUDOERS (0440)"
tmp=$(mktemp /usr/local/sbin/.cfautofix-upload-pack.XXXXXX)
wrapper_body >"$tmp"
chown root:root "$tmp"
chmod 0755 "$tmp"
mv -f -- "$tmp" "$WRAPPER"
# A name with a dot: sudo skips the file while it is written and checked.
tmp=$(mktemp /etc/sudoers.d/.cfautofix-upload-pack.XXXXXX)
sudoers_body >"$tmp"
chown root:root "$tmp"
chmod 0440 "$tmp"
visudo -cf "$tmp" >/dev/null || { rm -f -- "$tmp"; die "the sudoers rule does not validate"; }
mv -f -- "$tmp" "$SUDOERS"
visudo -c >/dev/null || echo "WARNING: visudo -c reports a problem in the sudoers files as a whole" >&2
info "installed"

# Every step done: unlock the account (ruling 13), then the final check.
if u_running; then die "a process of $U appeared during the run ($(u_live | tr -s ' \n' ' '))"; fi
usermod --expiredate '' "$U"
LOCKED=0
info "$U unlocked (expiry cleared)"

verify
echo
if [ "$FAILS" -eq 0 ]; then
    echo "cfautofix is set up; all checks passed"
    exit 0
fi
echo "setup finished, but $FAILS check(s) failed (see FAIL above)"
exit 1
