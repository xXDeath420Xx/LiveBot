/*
 * The alert editor's "Preview my code" (views/stream-bot/overlay-edit.ejs, Studio Web gaps part 3, 2026-11-22).
 *
 * Runs the UNSAVED custom HTML, CSS and JavaScript of an alert box in a frame on this page only:
 *   - POST /stream/bot/api/overlays/:id/preview-alert { alert, config, code: true } builds one sample alert from the settings on
 *     the page (the overlay's own text and variable filling) and the frame document (core/stream-bot/wave4b/widgets.js
 *     codePreviewDocument). That route never saves and never sends anything to OBS; this file calls nothing else.
 *   - The frame is <iframe sandbox="allow-scripts" srcdoc="…">: no allow-same-origin, so the code gets an opaque origin and
 *     cannot read this page, its cookies or its storage; its own <meta> policy blocks fetch, forms and other frames.
 *   - Like the overlay page (public/js/stream-bot-overlay-ext.js), it waits for the frame's 'ready', then sends 'hello', the
 *     alert, and 'alert_end' when the alert's time is up. It reads nothing else from the frame.
 * window.SboCodePreview = { run, makeFrame, stop, SAMPLES }. Elements are made with createElement; no markup from strings.
 * Tested in tests/studio-web-gaps-3.test.js (a fake page: the sandbox attributes, and that only preview-alert is called).
 */
(function (root) {
    'use strict';
    var SAMPLES = ['follow', 'sub', 'cheer', 'raid', 'tip'];
    var cur = null;   // { frame, alert, media, timer }

    function makeFrame(doc, stage) {
        var f = root.document.createElement('iframe');
        f.className = 'sbo-code-frame';
        f.setAttribute('sandbox', 'allow-scripts');
        f.setAttribute('allow', '');
        f.setAttribute('referrerpolicy', 'no-referrer');
        f.setAttribute('title', 'Preview of your own code');
        f.setAttribute('tabindex', '-1');
        f.srcdoc = String(doc || '');
        while (stage.firstChild) stage.removeChild(stage.firstChild);
        stage.hidden = false;
        stage.appendChild(f);
        var w = Number(stage.clientWidth) || 480;   // a 1920×1080 canvas, scaled to the column like the live preview
        if (f.style) f.style.transform = 'scale(' + (w / 1920) + ')';
        return f;
    }
    function stop() {
        if (cur && cur.timer) root.clearTimeout(cur.timer);
        cur = null;
    }
    function onMessage(e) {
        if (!cur || !cur.frame || e.source !== cur.frame.contentWindow) return;
        var m = e.data;
        if (!m || m.cf !== 1 || m.kind !== 'ready') return;
        var w = cur.frame.contentWindow;
        var a = cur.alert || {};
        try {
            w.postMessage({ cf: 1, kind: 'hello', values: {}, media: cur.media || [] }, '*');
            w.postMessage({ cf: 1, kind: 'alert', alert: a }, '*');
        } catch (x) { return; }
        var ms = Math.max(2000, Math.min(30000, Number(a.durationMs) || 6000));
        var mine = cur;
        cur.timer = root.setTimeout(function () {
            if (cur !== mine) return;
            try { w.postMessage({ cf: 1, kind: 'alert_end', alert_end: { id: String(a.id || '') } }, '*'); } catch (x) { /* frame gone */ }
        }, ms);
    }
    root.addEventListener('message', onMessage);

    /** o: { call(method, url, body), api, key, config, stage, say(text, kind) } → Promise of the frame, or null. */
    function run(o) {
        var key = SAMPLES.indexOf(o.key) >= 0 ? o.key : 'follow';
        o.say('Building the preview…');
        return o.call('POST', o.api + '/preview-alert', { alert: key, amount: null, config: o.config, code: true }).then(function (r) {
            if (!r.ok || !r.data || typeof r.data.codeDoc !== 'string') {
                o.say((r.data && r.data.error) || 'Could not build the preview.', 'bad');
                return null;
            }
            stop();
            cur = { frame: null, alert: r.data.codedAlert || {}, media: r.data.media || [], timer: null };
            cur.frame = makeFrame(r.data.codeDoc, o.stage);
            o.say('Your unsaved code is running with a sample alert, only here. Nothing was saved or sent to OBS.', 'ok');
            return cur.frame;
        });
    }

    root.SboCodePreview = { run: run, makeFrame: makeFrame, stop: stop, SAMPLES: SAMPLES };
})(window);
