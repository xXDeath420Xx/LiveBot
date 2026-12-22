#!/bin/bash
# Dependency probe (death's crontab, every 2 minutes; installed by ops/logging/install.sh).
# One request per target per run, all to 127.0.0.1 (our own tunnel endpoints and local services): not a scan.
# Writes one line per target to /home/death/logging/state/probe.log (Alloy ships it as job="probe"):
#   ts=... level=info  msg="[Probe] ok: pc-ollama" detail="..."
#   ts=... level=error msg="[Probe] down: pc-ollama" detail="..."
# The Loki rule ProbeDown fires when a target was down in at least 8 of the last 10 runs (about 20 minutes), so a
# single blip, a reconnecting tunnel or the PC waking up does not page anyone.
#
# Targets:
#   pc-ollama          PC Ollama through the reverse tunnel, 127.0.0.1:11434/api/tags, at least one model
#   server2-ollama     server2 Ollama through its tunnel, 127.0.0.1:11435/api/tags, at least one model
#   pc-voice-worker    PC voice worker, 127.0.0.1:4650 and :4651 answer HTTP (401 = alive)
#   music-tunnel       server2 music resolver tunnel, TCP connect to 127.0.0.1:49998
#   ci-main            Forgejo: newest commit on main does not have a failed CI state
#   systemd            no failed system units (one line per failed unit: systemd:<unit>)
#   prometheus         127.0.0.1:9090/-/healthy
#   alertmanager       127.0.0.1:9093/-/healthy (host Alertmanager, Prometheus alerts)
#   db-replica         the server2 standby is connected to the primary (Slaves_connected >= 1), read with the app's
#                      own DB login from its .env through a temporary 0600 defaults file (never on the command line)
# Test hooks: PROBE_LOG=/path, PROBE_ONLY="name ..." (run only these), PROBE_PORT_<NAME>=port overrides.
set -u
LOG=${PROBE_LOG:-/home/death/logging/state/probe.log}
ONLY=" ${PROBE_ONLY:-} "
mkdir -p "$(dirname "$LOG")"
ts() { date -u +%Y-%m-%dT%H:%M:%SZ; }
emit() { # emit ok|down NAME DETAIL
  local lvl=info; [ "$1" = down ] && lvl=error
  printf 'ts=%s level=%s msg="[Probe] %s: %s" detail="%s"\n' "$(ts)" "$lvl" "$1" "$2" "$(printf '%s' "$3" | tr '"\n' "' " | cut -c1-200)" >> "$LOG"
}
want() { [ "$ONLY" = "  " ] || [[ "$ONLY" == *" $1 "* ]]; }
port() { local v="PROBE_PORT_$1"; echo "${!v:-$2}"; }

http_code() { curl -s -o /dev/null -m 8 -w '%{http_code}' "$1" 2>/dev/null || true; }

ollama() { # NAME PORT
  local body n
  body=$(curl -s -m 8 "http://127.0.0.1:$2/api/tags" 2>/dev/null)
  if [ -z "$body" ]; then emit down "$1" "no answer on 127.0.0.1:$2 (tunnel or Ollama down)"; return; fi
  n=$(printf '%s' "$body" | python3 -I -c 'import json,sys
try: print(len(json.load(sys.stdin).get("models") or []))
except Exception: print(-1)' 2>/dev/null)
  if [ "${n:--1}" -ge 1 ] 2>/dev/null; then emit ok "$1" "$n models"; else emit down "$1" "answered but lists no models ($n)"; fi
}

if want pc-ollama; then ollama pc-ollama "$(port PC_OLLAMA 11434)"; fi
if want server2-ollama; then ollama server2-ollama "$(port SERVER2_OLLAMA 11435)"; fi

if want pc-voice-worker; then
  a=$(http_code "http://127.0.0.1:$(port VOICE_A 4650)/"); b=$(http_code "http://127.0.0.1:$(port VOICE_B 4651)/")
  if [ "${a:-000}" != 000 ] && [ "${b:-000}" != 000 ]; then emit ok pc-voice-worker "http $a / $b"
  else emit down pc-voice-worker "4650 -> ${a:-000}, 4651 -> ${b:-000} (000 = no answer; the PC may be asleep)"; fi
fi

if want music-tunnel; then
  p=$(port MUSIC 49998)
  if timeout 5 bash -c "exec 3<>/dev/tcp/127.0.0.1/$p" 2>/dev/null; then emit ok music-tunnel "tcp $p open"
  else emit down music-tunnel "tcp 127.0.0.1:$p refused or timed out (server2 ssh tunnel down)"; fi
fi

if want ci-main; then
  TOKF=/home/death/.config/forgejo/token
  if [ -r "$TOKF" ]; then
    # the token goes to curl on stdin (-K -), never in argv
    st=$(printf 'header = "Authorization: token %s"\n' "$(cat "$TOKF")" \
      | curl -s -m 10 -K - "http://127.0.0.1:3300/api/v1/repos/certifried/CertiFriedUtility/commits/main/status" 2>/dev/null \
      | python3 -I -c 'import json,sys
try:
    d=json.load(sys.stdin); print((d.get("state") or "none") + " " + (d.get("sha") or "")[:7])
except Exception: print("unreadable -")' 2>/dev/null)
    case "${st%% *}" in
      failure|error) emit down ci-main "main ${st#* } CI state ${st%% *}" ;;
      unreadable|"") emit down ci-main "Forgejo status API did not answer" ;;
      *) emit ok ci-main "main ${st#* } CI state ${st%% *}" ;;
    esac
  fi
fi

if want systemd; then
  failed=$(systemctl list-units --state=failed --no-legend --plain 2>/dev/null | awk '{print $1}')
  if [ -z "$failed" ]; then emit ok systemd "no failed units"
  else for u in $failed; do emit down "systemd:$u" "unit is in failed state (systemctl status $u)"; done; fi
fi

if want db-replica; then
  ENVF=${PROBE_CF_ENV:-/home/death/CertiFriedUtility/.env}
  if [ -r "$ENVF" ] && command -v mysql >/dev/null 2>&1; then
    cnf=$(mktemp); chmod 600 "$cnf"
    envget() { grep -E "^$1=" "$ENVF" | head -1 | cut -d= -f2- | sed -e 's/^["'"'"']//' -e 's/["'"'"']$//' | tr -d '\r'; }
    printf '[client]\nhost=%s\nuser=%s\npassword=%s\n' "$(envget DB_HOST)" "$(envget DB_USER)" "$(envget DB_PASSWORD)" > "$cnf"
    n=$(timeout 10 mysql --defaults-extra-file="$cnf" -N -B -e "SHOW GLOBAL STATUS LIKE 'Slaves_connected'" 2>/dev/null | awk '{print $2}')
    rm -f "$cnf"
    case "$n" in
      ''|*[!0-9]*) emit down db-replica "could not read replication status from the primary" ;;
      0) emit down db-replica "no standby connected to the primary (server2 cf-replica or its tunnel is down)" ;;
      *) emit ok db-replica "$n standby connected" ;;
    esac
  fi
fi

if want prometheus; then c=$(http_code "http://127.0.0.1:$(port PROMETHEUS 9090)/-/healthy")
  [ "$c" = 200 ] && emit ok prometheus "healthy" || emit down prometheus "/-/healthy -> ${c:-000}"; fi
if want alertmanager; then c=$(http_code "http://127.0.0.1:$(port ALERTMANAGER 9093)/-/healthy")
  [ "$c" = 200 ] && emit ok alertmanager "healthy" || emit down alertmanager "/-/healthy -> ${c:-000}"; fi
exit 0
