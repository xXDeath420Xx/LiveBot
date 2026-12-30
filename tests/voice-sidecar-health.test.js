/*
 * The voice service's /health (services/voice-sidecar/server.py): it marks a short clip and reads the number back instead of
 * saying that the models are loaded, which they also were while every clip failed. At most every five minutes, and at once when
 * a clip has failed since; in between it answers without waiting for the clip of somebody else. The real server on a socket of its own; the models and the packages for sound are stand-ins.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const SERVER = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'services/voice-sidecar/server.py');
const DRIVER = `
import contextlib, http.client, importlib.util, json, os, socket, sys, threading, types
for name in ('numpy', 'soundfile', 'torchaudio', 'torch'): sys.modules[name] = types.ModuleType(name)
sys.modules['torch'].__dict__.update(set_num_threads=lambda n: None, set_grad_enabled=lambda on: None, inference_mode=contextlib.nullcontext)
spec = importlib.util.spec_from_file_location('server', sys.argv[1]); s = importlib.util.module_from_spec(spec); spec.loader.exec_module(s)
s.MODELS['wm_gen'] = object(); s.log = lambda *a: None; s.traceback.print_exc = lambda **k: None
now = {'fails': False, 'reads': 4711, 'marked': 0}
def watermark(body, n):
    now['marked'] += 1
    if now['fails']: raise RuntimeError('No such file or directory')
    return body
s.watermark = watermark; s.detect = lambda body: {'message': now['reads']}; s.test_clip = lambda: b'clip'
sock = sys.argv[2]; srv = s.Server(sock, s.Handler); threading.Thread(target=srv.serve_forever, daemon=True).start()
def ask(method, path, body=None):
    c = http.client.HTTPConnection('localhost'); c.sock = socket.socket(socket.AF_UNIX); c.sock.connect(sock)
    c.request(method, path, body); r = c.getresponse(); data = r.read(); c.close()
    return [r.status, json.loads(data) if data.startswith(b'{') else data.decode()]
def health():
    status, j = ask('GET', '/health'); return [j['ok'], j['error'], now['marked']]
out = {'first': health()}
with s.LOCK: out['again'] = health()   # somebody else's long clip is being marked
now['fails'] = True; out['clip'] = ask('POST', '/watermark?msg=1', b'x')[0]; out['failed'] = health(); out['failed again'] = health()
now['fails'] = False; out['repaired, not tried yet'] = health(); s.HEALTH['at'] -= s.HEALTH_EVERY; out['repaired'] = health()
now['reads'] = 4712; s.HEALTH['at'] -= s.HEALTH_EVERY; out['unreadable'] = health()
print(json.dumps(out))
`;
const python = spawnSync('python3', ['-c', 'import socket; socket.AF_UNIX']).status === 0;

test('health marks a clip, at most every five minutes, and says why it cannot', { skip: !python && 'no python3 here' }, () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cf-sidecar-'));
    try {
        const r = spawnSync('python3', ['-c', DRIVER, SERVER, path.join(dir, 's.sock')], { encoding: 'utf8', timeout: 30_000, env: { ...process.env, VOICE_SIDECAR_CACHE: path.join(dir, 'models'), PYTHONDONTWRITEBYTECODE: '1' } });
        assert.equal(r.status, 0, r.stderr);
        assert.deepEqual(JSON.parse(r.stdout), {
            first: [true, null, 1], again: [true, null, 1],
            clip: 500, failed: [false, 'marking failed: RuntimeError', 3], 'failed again': [false, 'marking failed: RuntimeError', 3],
            'repaired, not tried yet': [false, 'marking failed: RuntimeError', 3], repaired: [true, null, 4],
            unreadable: [false, 'the mark could not be read back', 5],
        });
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});
