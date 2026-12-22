#!/usr/bin/env bash
# server1 -> server2 FORWARD tunnel to the residential music resolver.
#   127.0.0.1:49998 (here) -> server2:127.0.0.1:49999
# The listener belongs to this ssh client, so a dead link can always be torn down and rebuilt by
# pm2. (The server2-initiated reverse tunnel on :49999 can be wedged by a stale listener that only
# server1's sshd can reap — this path is independent of that.) The key is restricted on server2 to
# forwarding 127.0.0.1:49999 only: no shell, no other ports.
# The key belongs to the user that runs the CertiFried apps (certifried since 2026-11-21): $HOME/.ssh/music_tunnel.
#
# Target (2026-11-23): the public server2 DNS name is being retired. The host to dial is MUSIC_TUNNEL_HOST from the
# environment, else from the repo's .env (that one key is read; the file is never sourced). Unset or not a plain
# host name -> the old public name. Whatever name is dialled, the host key is checked under the old name
# (HostKeyAlias), so the existing known_hosts entry keeps matching.
# Tests: MUSIC_TUNNEL_ENV_FILE points at another .env, MUSIC_TUNNEL_SSH at another ssh binary,
# MUSIC_TUNNEL_BACKOFF_BASE (seconds, default 5) and MUSIC_TUNNEL_STATE (failure counter file).
#
# Backoff (2026-12-21): pm2 restarts this script the moment ssh exits, with no delay. While server2 was unreachable on
# 2026-12-16 that was 3,562 restarts in about four hours. Now a connection that lasted under a minute counts as a
# failure and the script waits before exiting: 5, 10, 20, 40, 80, then 120 s at most. One that lasted a minute or more
# resets the count, so a normal reconnect is immediate.
KEY_NAME=server2.certifriedmultitool.com
env_file="${MUSIC_TUNNEL_ENV_FILE:-$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)/.env}"
host="${MUSIC_TUNNEL_HOST:-}"
if [ -z "$host" ] && [ -r "$env_file" ]; then
    host="$(sed -n 's/^MUSIC_TUNNEL_HOST=//p' "$env_file" 2>/dev/null | tail -n 1 | tr -d "\"' \r")"
fi
case "$host" in ''|-*|*[!A-Za-z0-9.-]*) host=$KEY_NAME ;; esac
state="${MUSIC_TUNNEL_STATE:-$HOME/.cache/music-resolver-tunnel.failures}"
base="${MUSIC_TUNNEL_BACKOFF_BASE:-5}"
case "$base" in ''|*[!0-9]*) base=5 ;; esac
started=$(date +%s)
"${MUSIC_TUNNEL_SSH:-/usr/bin/ssh}" -NT \
    -i "${MUSIC_TUNNEL_KEY:-$HOME/.ssh/music_tunnel}" \
    -L 127.0.0.1:49998:127.0.0.1:49999 \
    -o BatchMode=yes \
    -o IdentitiesOnly=yes \
    -o ExitOnForwardFailure=yes \
    -o ServerAliveInterval=15 \
    -o ServerAliveCountMax=3 \
    -o ConnectTimeout=15 \
    -o HostKeyAlias=$KEY_NAME \
    "death@$host" &
child=$!
# pm2 stop/restart: take ssh down with us
trap 'kill "$child" 2>/dev/null; wait "$child" 2>/dev/null; exit 143' TERM INT
wait "$child"
rc=$?
lived=$(( $(date +%s) - started ))
fails=$(cat "$state" 2>/dev/null || true)
case "$fails" in ''|*[!0-9]*) fails=0 ;; esac
if [ "$lived" -ge 60 ]; then fails=0; else fails=$(( fails + 1 )); fi
mkdir -p "$(dirname "$state")" 2>/dev/null && printf '%s\n' "$fails" > "$state" 2>/dev/null
if [ "$fails" -gt 0 ]; then
    n=$(( fails > 6 ? 6 : fails ))
    delay=$(( base * (1 << (n - 1)) ))
    [ "$delay" -gt 120 ] && delay=120
    [ "$delay" -gt 0 ] && sleep "$delay"
fi
exit "$rc"
