#!/bin/bash
# Daily R2 usage check (death's crontab, 11:30 UTC, after restic's 08:40 run; installed by ops/logging/install.sh).
#
# The owner's rule: the R2 bucket must stay inside Cloudflare's free tier (10 GB-month of storage for the whole
# account) and hold no server1 archives. This measures the bucket with `rclone size --json` (a listing only: Class B
# operations, free) and writes one line per prefix plus a total to /home/death/logging/state/r2-usage.log, which
# Alloy ships to Loki as job="r2-usage":
#   ts=... level=info  msg="[R2Usage] bucket total" bytes=5548750843 gb=5.55 limit_gb=9 objects=325 breach=0
#   ts=... level=error msg="[R2Usage] over 9 GB: ..."      (breach=1 on the total line -> Loki rule R2UsageHigh, #server-alerts)
#   ts=... level=error msg="[R2Usage] check failed: ..."   -> Loki rule R2UsageCheckFailed
# Credentials: R2_* from the repo .env, parsed (never sourced) and handed to rclone only through its environment.
#
# Test hooks (never in cron): R2_USAGE_TEST_JSON='{"restic/":{"bytes":..,"count":..},...}' skips rclone and uses
# these sizes; R2_USAGE_LOG=/path writes there; R2_USAGE_LIMIT_GB overrides the 9 GB threshold.
set -uo pipefail
export PATH=/usr/local/bin:/usr/bin:/bin
ENVF=/home/death/CertiFriedUtility/.env
LOG=${R2_USAGE_LOG:-/home/death/logging/state/r2-usage.log}
LIMIT_GB=${R2_USAGE_LIMIT_GB:-9}

exec python3 -I - "$ENVF" "$LOG" "$LIMIT_GB" "${R2_USAGE_TEST_JSON:-}" <<'PY'
import json, os, re, subprocess, sys, time
envf, log, limit_gb, test_json = sys.argv[1], sys.argv[2], float(sys.argv[3]), sys.argv[4]
os.makedirs(os.path.dirname(log), exist_ok=True)
def emit(level, msg, **kv):
    ts = time.strftime('%Y-%m-%dT%H:%M:%SZ', time.gmtime())
    extra = ''.join(' %s=%s' % (k, v) for k, v in kv.items())
    line = 'ts=%s level=%s msg="%s"%s\n' % (ts, level, msg.replace('"', "'"), extra)
    with open(log, 'a') as f: f.write(line)
    sys.stdout.write(line)

def rclone_env():
    v = {}
    for line in open(envf, encoding='utf-8', errors='replace'):
        m = re.match(r'^\s*(?:export\s+)?(R2_[A-Z_]+)\s*=\s*(.*?)\s*$', line)
        if m:
            val = m.group(2)
            if len(val) >= 2 and val[0] == val[-1] and val[0] in '"\'': val = val[1:-1]
            v[m.group(1)] = val
    need = ('R2_ACCOUNT_ID', 'R2_ACCESS_KEY_ID', 'R2_SECRET_ACCESS_KEY', 'R2_BUCKET')
    miss = [k for k in need if not v.get(k)]
    if miss: raise RuntimeError('R2 settings missing in .env: ' + ' '.join(miss))
    p = 'RCLONE_CONFIG_R2_'
    env = {k: x for k, x in os.environ.items() if not k.startswith(p)}
    env.update({p + 'TYPE': 's3', p + 'PROVIDER': 'Cloudflare', p + 'REGION': 'auto', p + 'ACL': 'private',
                p + 'ENDPOINT': 'https://%s.r2.cloudflarestorage.com' % v['R2_ACCOUNT_ID'], p + 'NO_CHECK_BUCKET': 'true',
                p + 'ACCESS_KEY_ID': v['R2_ACCESS_KEY_ID'], p + 'SECRET_ACCESS_KEY': v['R2_SECRET_ACCESS_KEY']})
    return env, v['R2_BUCKET']

try:
    if test_json:
        sizes, bucket = json.loads(test_json), 'test'
    else:
        env, bucket = rclone_env()
        def run(*a):
            r = subprocess.run(['rclone', *a, '--config', '/dev/null'], env=env, capture_output=True, text=True, timeout=600)
            if r.returncode != 0: raise RuntimeError('rclone %s exited %d: %s' % (a[0], r.returncode, (r.stderr.strip().splitlines() or [''])[-1][:200]))
            return r.stdout
        tops = [l for l in run('lsf', '--dirs-only', 'r2:' + bucket).splitlines() if l.strip()]
        sizes = {}
        for t in tops:
            j = json.loads(run('size', '--json', 'r2:%s/%s' % (bucket, t)))
            sizes[t] = {'bytes': int(j.get('bytes', 0)), 'count': int(j.get('count', 0))}
        root = json.loads(run('size', '--json', '--max-depth', '1', 'r2:' + bucket))
        sizes['_root_files'] = {'bytes': int(root.get('bytes', 0)), 'count': int(root.get('count', 0))}
    total = sum(x['bytes'] for x in sizes.values()); count = sum(x['count'] for x in sizes.values())
    for name, x in sorted(sizes.items()):
        emit('info', '[R2Usage] prefix', prefix=name.rstrip('/') or '-', bytes=x['bytes'], gb='%.2f' % (x['bytes'] / 1e9), objects=x['count'])
    over = total > limit_gb * 1e9
    archives = any(n.startswith('archives') for n in sizes)
    # breach is this run's verdict; the R2UsageHigh rule reads the latest one, so the alert clears on the next good run.
    emit('info', '[R2Usage] bucket total', bucket=bucket, bytes=total, gb='%.2f' % (total / 1e9), limit_gb='%g' % limit_gb, objects=count,
         breach=1 if over or archives else 0)
    if over:
        big = ', '.join('%s %.2f GB' % (n.rstrip('/'), x['bytes'] / 1e9) for n, x in sorted(sizes.items(), key=lambda i: -i[1]['bytes'])[:4])
        emit('error', '[R2Usage] over %g GB: bucket %s holds %.2f GB (free tier 10 GB). Largest: %s' % (limit_gb, bucket, total / 1e9, big), bytes=total)
        sys.exit(1)
    if archives:
        emit('error', '[R2Usage] over policy: an archives/ prefix exists again (owner rule: no server1 archives in R2)', bytes=total)
        sys.exit(1)
except Exception as e:
    emit('error', '[R2Usage] check failed: %s' % str(e)[:300])
    sys.exit(2)
PY
