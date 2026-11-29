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
# Tests: MUSIC_TUNNEL_ENV_FILE points at another .env, MUSIC_TUNNEL_SSH at another ssh binary.
KEY_NAME=server2.certifriedmultitool.com
env_file="${MUSIC_TUNNEL_ENV_FILE:-$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)/.env}"
host="${MUSIC_TUNNEL_HOST:-}"
if [ -z "$host" ] && [ -r "$env_file" ]; then
    host="$(sed -n 's/^MUSIC_TUNNEL_HOST=//p' "$env_file" 2>/dev/null | tail -n 1 | tr -d "\"' \r")"
fi
case "$host" in ''|-*|*[!A-Za-z0-9.-]*) host=$KEY_NAME ;; esac
exec "${MUSIC_TUNNEL_SSH:-/usr/bin/ssh}" -NT \
    -i "${MUSIC_TUNNEL_KEY:-$HOME/.ssh/music_tunnel}" \
    -L 127.0.0.1:49998:127.0.0.1:49999 \
    -o BatchMode=yes \
    -o IdentitiesOnly=yes \
    -o ExitOnForwardFailure=yes \
    -o ServerAliveInterval=15 \
    -o ServerAliveCountMax=3 \
    -o ConnectTimeout=15 \
    -o HostKeyAlias=$KEY_NAME \
    "death@$host"
