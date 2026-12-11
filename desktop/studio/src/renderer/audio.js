'use strict';
/*
 * Hidden audio player. Each play command gets its own HTMLAudioElement, routed to the chosen output device with
 * setSinkId. The main process (src/main/sound.js) decides what plays when; this only plays and reports back.
 */
(function () {
    const bridge = window.audioBridge;
    const playing = new Map();

    function cleanup(id) {
        const a = playing.get(id);
        if (!a) return;
        playing.delete(id);
        try { a.pause(); a.removeAttribute('src'); a.load(); } catch (e) { /* ignore */ }
    }

    bridge.onPlay(async (cmd) => {
        const a = new Audio();
        a.preload = 'auto';
        playing.set(cmd.id, a);
        a.addEventListener('ended', () => { cleanup(cmd.id); bridge.ended(cmd.id); });
        a.addEventListener('error', () => {
            const code = a.error ? a.error.code : 0;
            cleanup(cmd.id);
            bridge.error(cmd.id, code === 4 ? 'unsupported_or_missing_file' : code === 2 ? 'network_error' : code === 3 ? 'decode_error' : 'playback_error');
        });
        try {
            a.volume = Math.max(0, Math.min(1, Number(cmd.volume) || 0));
            if (cmd.sinkId && cmd.sinkId !== 'default' && typeof a.setSinkId === 'function') {
                try { await a.setSinkId(cmd.sinkId); } catch (e) { /* device unplugged: fall back to the default output */ }
            }
            a.src = cmd.src;
            await a.play();
            bridge.started(cmd.id);
        } catch (e) {
            if (!playing.has(cmd.id)) return;   // the error event already reported it
            cleanup(cmd.id);
            bridge.error(cmd.id, (e && e.name) || 'playback_error');
        }
    });

    bridge.onStop((id) => {
        if (id == null) { for (const k of [...playing.keys()]) { cleanup(k); bridge.ended(k); } return; }
        if (playing.has(id)) { cleanup(id); bridge.ended(id); }
    });

    bridge.onDevices(async (req) => {
        try {
            const kind = req.kind === 'audioinput' ? 'audioinput' : 'audiooutput';
            const list = await navigator.mediaDevices.enumerateDevices();
            bridge.reply(req.id, list.filter((d) => d.kind === kind).map((d, i) => ({ id: d.deviceId, groupId: d.groupId || null, label: d.label || (d.deviceId === 'default' ? 'Windows default' : `${kind === 'audioinput' ? 'Input' : 'Output'} ${i + 1}`) })));
        } catch (e) {
            bridge.reply(req.id, []);
        }
    });

    // ── 0.2.31: PC voice commands' 'pc-feedback' tones, on the same output device as Studio's sounds ──
    // done: one 120 ms 880 Hz blip; confirm: two 660 Hz blips (120 ms, 80 ms apart); refused: one 200 ms 220 Hz.
    // Sine at 30 % gain with 5 ms linear fades in and out (no clicks). One AudioContext, suspended again when it is quiet.
    // H1: a tone starts PC_LEAD after the context's current time, held at 0 until then: a start AT currentTime can be in
    // the past by the time the audio thread renders it, and the tone then jumps in mid-fade (a click). One quiet timer at
    // a time (a newer tone's replaces an older one's); a suspend still under way is waited for and the context resumed.
    const PC_TONES = {
        done: [{ hz: 880, at: 0, dur: 0.12 }],
        confirm: [{ hz: 660, at: 0, dur: 0.12 }, { hz: 660, at: 0.2, dur: 0.12 }],
        refused: [{ hz: 220, at: 0, dur: 0.2 }],
    };
    const PC_GAIN = 0.3;
    const PC_FADE = 0.005;
    const PC_LEAD = 0.01;
    let toneCtx = null;
    let toneSink = '';          // '' = the Windows default output (an AudioContext starts there)
    let toneIdle = null;
    let toneGen = 0;            // the newest tone asked; only it sets the quiet timer
    let toneSuspend = null;     // the suspend() under way, if any
    let toneBusyUntil = 0;      // Date.now() when the last tone scheduled so far ends
    function stopQuietTimer() { if (toneIdle) { clearTimeout(toneIdle); toneIdle = null; } }
    async function toneContext(sinkId) {
        if (toneSuspend) { try { await toneSuspend; } catch (e) { /* ignore */ } }
        if (!toneCtx || toneCtx.state === 'closed') { toneCtx = new AudioContext(); toneSink = ''; }
        const want = sinkId && sinkId !== 'default' ? String(sinkId) : '';
        if (want !== toneSink && typeof toneCtx.setSinkId === 'function') {
            // device unplugged: this tone stays on the output it had; the next one tries again
            try { await toneCtx.setSinkId(want); toneSink = want; } catch (e) { /* see above */ }
        }
        if (toneSuspend) { try { await toneSuspend; } catch (e) { /* ignore */ } }
        if (toneCtx.state === 'suspended') { try { await toneCtx.resume(); } catch (e) { /* ignore */ } }
        return toneCtx;
    }
    bridge.onPcFeedback(async (req) => {
        const tones = req && Object.prototype.hasOwnProperty.call(PC_TONES, req.kind) ? PC_TONES[req.kind] : null;
        if (!tones) return;
        const gen = ++toneGen;
        let playMs = 0;   // how long this tone plays from now (0 when it could not be scheduled)
        try {
            stopQuietTimer();
            const ctx = await toneContext(req.sinkId);
            const now = ctx.currentTime;
            const t0 = now + PC_LEAD;
            let end = t0;
            for (const t of tones) {
                const start = t0 + t.at;
                const stop = start + t.dur;
                const osc = ctx.createOscillator();
                osc.type = 'sine';
                osc.frequency.value = t.hz;
                const g = ctx.createGain();
                g.gain.setValueAtTime(0, now);
                g.gain.setValueAtTime(0, start);
                g.gain.linearRampToValueAtTime(PC_GAIN, start + PC_FADE);
                g.gain.setValueAtTime(PC_GAIN, stop - PC_FADE);
                g.gain.linearRampToValueAtTime(0, stop);
                osc.connect(g).connect(ctx.destination);
                osc.onended = () => { try { osc.disconnect(); g.disconnect(); } catch (e) { /* ignore */ } };
                osc.start(start);
                osc.stop(stop);
                end = Math.max(end, stop);
            }
            playMs = Math.ceil((end - now) * 1000);
        } catch (e) { /* a missing tone is not worth an error */ } finally {
            // fix round 1: the newest tone always arms the quiet timer, even when it failed, and the timer waits for the
            // end of every tone still playing (an older one may outlast a newer one that could not be scheduled)
            toneBusyUntil = Math.max(toneBusyUntil, Date.now() + playMs);
            if (gen === toneGen) armQuietTimer(gen);
            else if (toneIdle) armQuietTimer(toneGen);   // an older tone scheduled after the newest one's timer was armed
        }
    });
    function armQuietTimer(gen) {
        stopQuietTimer();
        toneIdle = setTimeout(() => {
            toneIdle = null;
            if (gen !== toneGen || !toneCtx || toneCtx.state !== 'running') return;
            const s = Promise.resolve().then(() => toneCtx.suspend()).catch(() => {});
            toneSuspend = s;
            s.then(() => { if (toneSuspend === s) toneSuspend = null; });
        }, Math.max(0, toneBusyUntil - Date.now()) + 1000);
    }

    // ── voice commands: microphone capture at 16 kHz mono, handed to the main process ──
    // 0.2.27: a microphone that goes away (unplugged, or a virtual one such as NVIDIA Broadcast restarting) or stops sending
    // sound is reopened by itself, every 2 seconds until it is back; before, voice commands stayed deaf until Studio restarted.
    const SILENT_MS = 3000;   // no audio at all (not quiet: no frames) for this long means the device is gone
    let mic = null;
    let want = null;          // the request voice commands asked for, kept so a lost microphone can be reopened
    let lost = false;
    let retryTimer = null;
    function clearRetry() { if (retryTimer) { clearTimeout(retryTimer); retryTimer = null; } }
    function retrySoon(ms) { clearRetry(); retryTimer = setTimeout(() => { retryTimer = null; if (want) openMic(want); }, ms); }
    async function stopMic() {
        const m = mic;
        mic = null;
        if (!m) return;
        try { clearInterval(m.watch); } catch (e) { /* ignore */ }
        try { m.node.port.onmessage = null; m.node.disconnect(); } catch (e) { /* ignore */ }
        try { m.stream.getTracks().forEach((t) => t.stop()); } catch (e) { /* ignore */ }
        try { await m.ctx.close(); } catch (e) { /* ignore */ }
    }
    function micLost(m) {
        if (!m || mic !== m) return;
        if (!lost) bridge.voiceState('error', 'DeviceLost');   // said once; the retries after it are quiet
        lost = true;
        stopMic().then(() => retrySoon(1000));
    }
    async function openMic(req) {
        await stopMic();
        try {
            // 0.2.27: no browser noise suppression or automatic gain. Automatic gain in Chromium also moves the microphone's
            // Windows input level by itself (it was found at 0% on the streamer's PC), and the microphone is often already
            // cleaned up (NVIDIA Broadcast, Voicemeeter); a second pass made real speech look unlike a voice to the detector.
            const constraints = { channelCount: 1, echoCancellation: false, noiseSuppression: false, autoGainControl: false };
            constraints.deviceId = { exact: req.deviceId };
            const stream = await navigator.mediaDevices.getUserMedia({ audio: constraints, video: false });
            if (want !== req) { stream.getTracks().forEach((t) => t.stop()); return; }   // stopped or changed while opening
            const ctx = new AudioContext({ sampleRate: 16000 });
            await ctx.audioWorklet.addModule('voice-worklet.js');
            const src = ctx.createMediaStreamSource(stream);
            const node = new AudioWorkletNode(ctx, 'certifried-pcm16');
            const m = { stream, ctx, node, watch: null, lastFrameAt: 0 };
            node.port.onmessage = (ev) => {
                m.lastFrameAt = Date.now();
                bridge.voicePcm(ev.data.pcm);
                bridge.voiceLevel(ev.data.level);
            };
            src.connect(node);
            // keep the worklet pulled by the graph, without playing the microphone back
            const mute = ctx.createGain();
            mute.gain.value = 0;
            node.connect(mute).connect(ctx.destination);
            const track = stream.getAudioTracks()[0];
            if (track) track.addEventListener('ended', () => micLost(m));
            // armed by the first frame, so a slow start is never taken for a lost device
            m.watch = setInterval(() => { if (m.lastFrameAt && Date.now() - m.lastFrameAt > SILENT_MS) micLost(m); }, 1000);
            mic = m;
            lost = false;
            bridge.voiceState('on');
        } catch (e) {
            await stopMic();
            if (lost && want === req) { retrySoon(2000); return; }   // still waiting for it to come back
            bridge.voiceState('error', (e && e.name) || 'mic_error');
        }
    }
    navigator.mediaDevices.addEventListener('devicechange', () => { if (want && lost) retrySoon(300); });
    bridge.onVoiceStart(async (req) => {
        clearRetry();
        lost = false;
        // 0.2.12: main always names a device (a saved one, or 'communications'). 0.2.15: without one, nothing is opened, so
        // Windows' default microphone is never used without the person knowing.
        if (!req || !req.deviceId || req.deviceId === 'default') { want = null; await stopMic(); bridge.voiceState('error', 'NoDeviceError'); return; }
        want = req;
        await openMic(req);
    });
    bridge.onVoiceStop(async () => { want = null; lost = false; clearRetry(); await stopMic(); bridge.voiceState('off'); });
})();
