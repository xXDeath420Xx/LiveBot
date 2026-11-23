'use strict';
/*
 * The input helper process (Studio 0.2.15): src/input/input-helper.exe, one JSON object per line each way (see the .cs).
 * Started only while MIDI or game controllers are on, and stopped when both are off.
 *
 *   createInputHelper({ helperPath, spawnImpl, logger, setTimer, clearTimer, backoff })
 *     .request(op, params, timeoutMs) → the reply object; throws Error with .code (helper_missing, timeout, not_found, ...)
 *     .on('midi' | 'pad', fn)          events from the helper
 *     .on('ready', fn)                 after each (re)start, so callers can open their devices again
 *     .acquire(name) / .release(name)  who needs it; the process runs while anyone does
 *     .status()                        { running, error }
 *     .close()
 * The process is restarted after it stops, with backoff from 2 s doubling to 60 s, while it is still needed.
 */
const { spawn: defaultSpawn } = require('node:child_process');
const { EventEmitter } = require('node:events');
const fs = require('node:fs');

function fail(code, message) { const e = new Error(message || code); e.code = code; return e; }

function createInputHelper({ helperPath = null, spawnImpl = defaultSpawn, logger = null, setTimer = setTimeout, clearTimer = clearTimeout,
    backoff = { min: 2000, max: 60000 }, exists = (p) => fs.existsSync(p) } = {}) {
    const ev = new EventEmitter();
    const users = new Set();
    const pending = new Map();
    let child = null;
    let buf = '';
    let nextId = 1;
    let error = null;
    let delay = backoff.min;
    let restartTimer = null;
    let readyWaiters = [];
    let ready = false;
    const log = (lvl, m, meta) => { try { logger?.[lvl]?.(`[input] ${m}`, meta); } catch { /* ignore */ } };

    function onLine(line) {
        let m;
        try { m = JSON.parse(line); } catch { return; }
        if (!m || typeof m !== 'object') return;
        if (m.id != null && pending.has(m.id)) {
            const p = pending.get(m.id);
            pending.delete(m.id);
            clearTimer(p.timer);
            if (m.ok) p.resolve(m); else p.reject(fail(String(m.error || 'failed'), String(m.message || m.error || 'failed').slice(0, 200)));
            return;
        }
        if (m.type === 'ready') {
            ready = true;
            delay = backoff.min;
            error = null;
            const w = readyWaiters; readyWaiters = [];
            for (const fn of w) fn();
            ev.emit('ready');
            return;
        }
        if (m.type === 'midi' || m.type === 'pad') ev.emit(m.type, m);
        else if (m.type === 'log') log('info', String(m.message || '').slice(0, 300));
    }

    function start() {
        if (child || !users.size) return;
        if (!helperPath || !exists(helperPath)) { error = 'helper_missing'; return; }
        ready = false;
        let c;
        try { c = spawnImpl(helperPath, [], { stdio: ['pipe', 'pipe', 'ignore'], windowsHide: true, shell: false }); } catch (e) { error = e.message; scheduleRestart(); return; }
        child = c;
        buf = '';
        c.stdout.setEncoding?.('utf8');
        c.stdout.on('data', (d) => {
            buf += String(d);
            if (buf.length > 1_000_000) buf = buf.slice(-100_000);
            let i;
            while ((i = buf.indexOf('\n')) >= 0) { const line = buf.slice(0, i).trim(); buf = buf.slice(i + 1); if (line) onLine(line); }
        });
        c.on('error', (e) => { error = e.message; });
        c.on('exit', () => {
            if (child !== c) return;
            child = null;
            ready = false;
            for (const [, p] of pending) { clearTimer(p.timer); p.reject(fail('helper_stopped', 'The input helper stopped')); }
            pending.clear();
            if (users.size) { log('warn', 'helper stopped; restarting', { inMs: delay }); scheduleRestart(); }
        });
    }
    function scheduleRestart() {
        clearTimer(restartTimer);
        if (!users.size) return;
        const wait = delay;
        delay = Math.min(backoff.max, delay * 2);
        restartTimer = setTimer(() => { restartTimer = null; start(); }, wait);
    }
    function stop() {
        clearTimer(restartTimer);
        restartTimer = null;
        const c = child;
        child = null;
        ready = false;
        if (c) { try { c.stdin.end(); } catch { /* ignore */ } try { c.kill(); } catch { /* ignore */ } }
    }

    function whenReady(ms) {
        if (ready && child) return Promise.resolve();
        return new Promise((resolve, reject) => {
            const t = setTimer(() => { readyWaiters = readyWaiters.filter((f) => f !== done); reject(fail('timeout', 'The input helper did not start')); }, ms);
            const done = () => { clearTimer(t); resolve(); };
            readyWaiters.push(done);
        });
    }

    return Object.assign(ev, {
        acquire(name) { users.add(name); start(); },
        release(name) { users.delete(name); if (!users.size) stop(); },
        async request(op, params = {}, timeoutMs = 5000) {
            if (!users.size) throw fail('off', 'MIDI and game controllers are turned off in Studio');
            if (error === 'helper_missing') throw fail('helper_missing', 'The input helper is missing from this install');
            start();
            await whenReady(timeoutMs);
            const id = nextId++;
            return new Promise((resolve, reject) => {
                const timer = setTimer(() => { pending.delete(id); reject(fail('timeout', 'The input helper did not answer')); }, timeoutMs);
                pending.set(id, { resolve, reject, timer });
                try { child.stdin.write(`${JSON.stringify({ id, op, ...params })}\n`); } catch (e) { pending.delete(id); clearTimer(timer); reject(fail('failed', e.message)); }
            });
        },
        status: () => ({ running: !!child && ready, error }),
        close() { users.clear(); stop(); },
    });
}

module.exports = { createInputHelper };
