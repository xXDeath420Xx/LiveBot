'use strict';
/*
 * Studio 0.2.23 (Wave F, gap #62): Studio's own pages for OBS, served on this PC only (127.0.0.1), for what must not leave
 * the PC: live captions and translated chat. Off until captions or translation is turned on (Tools tab).
 *
 *   createLocalOverlay({ port = 43392, logger, getStyle }) → { start() → { port }, stop(), push(kind, data), status(), urls() }
 *     GET /captions   the captions page (browser source)        GET /chat   translated chat lines (browser source)
 *     GET /events     server-sent events: caption { text }, chat { user, platform, text, translated }, style { … }
 *   Only requests whose Host is 127.0.0.1:<port> or localhost:<port> are answered (a web page elsewhere cannot reach it
 *   through DNS rebinding), nothing is ever read from the request, no cross-origin headers are sent, and text reaches the
 *   page only through textContent. At most 8 open pages.
 */
const http = require('node:http');

const PAGE = (kind) => `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><title>CertiFried ${kind === 'captions' ? 'captions' : 'chat translation'}</title>
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; connect-src 'self'">
<style>
html,body{margin:0;background:transparent;overflow:hidden;font-family:"Segoe UI",system-ui,sans-serif}
#box{position:fixed;left:0;right:0;bottom:0;padding:12px 16px;display:flex;flex-direction:column;gap:6px;align-items:var(--align,center)}
.line{max-width:96vw;padding:6px 12px;border-radius:6px;background:rgba(10,10,12,var(--bg,.72));color:var(--fg,#fff);font-size:var(--size,34px);line-height:1.25;text-shadow:0 1px 2px #000;transition:opacity .4s}
.line .who{opacity:.7;font-weight:600;margin-right:.4em}.line .orig{display:block;opacity:.6;font-size:.62em}
.line.old{opacity:0}
</style></head><body><div id="box"></div>
<script>
(function(){var kind=${JSON.stringify(kind)};var box=document.getElementById('box');var keep=kind==='captions'?2:6;var hold=kind==='captions'?7000:20000;
function add(parts){var d=document.createElement('div');d.className='line';parts.forEach(function(p){var s=document.createElement('span');if(p.cls)s.className=p.cls;s.textContent=p.text;d.appendChild(s);});box.appendChild(d);while(box.children.length>keep)box.removeChild(box.firstChild);setTimeout(function(){d.classList.add('old');setTimeout(function(){if(d.parentNode)d.parentNode.removeChild(d);},500);},hold);}
function style(s){var r=document.documentElement.style;if(s.size)r.setProperty('--size',s.size+'px');if(s.color)r.setProperty('--fg',s.color);if(s.background!=null)r.setProperty('--bg',String(s.background));if(s.align)r.setProperty('--align',s.align==='left'?'flex-start':s.align==='right'?'flex-end':'center');}
var es=new EventSource('/events');
es.addEventListener('style',function(e){try{style(JSON.parse(e.data));}catch(x){}});
if(kind==='captions')es.addEventListener('caption',function(e){try{var d=JSON.parse(e.data);add([{text:d.text}]);}catch(x){}});
else es.addEventListener('chat',function(e){try{var d=JSON.parse(e.data);add([{cls:'who',text:d.user+':'},{text:d.translated},{cls:'orig',text:d.text}]);}catch(x){}});
})();
</script></body></html>`;

function createLocalOverlay({ port = 43392, logger = null, getStyle = () => ({}) } = {}) {
    let server = null;
    let actual = port;
    const clients = new Set();
    const okHost = (h) => h === `127.0.0.1:${actual}` || h === `localhost:${actual}`;
    const send = (res, ev, data) => { try { res.write(`event: ${ev}\ndata: ${JSON.stringify(data)}\n\n`); } catch { /* closed */ } };

    function handle(req, res) {
        const host = String(req.headers.host || '').toLowerCase();
        if (!okHost(host) || req.method !== 'GET') { res.writeHead(403, { 'content-type': 'text/plain' }); res.end('Forbidden'); return; }
        const url = String(req.url || '/').split('?')[0];
        const common = { 'cache-control': 'no-store', 'x-content-type-options': 'nosniff', 'referrer-policy': 'no-referrer' };
        if (url === '/captions' || url === '/chat') {
            res.writeHead(200, { ...common, 'content-type': 'text/html; charset=utf-8' });
            res.end(PAGE(url === '/captions' ? 'captions' : 'chat'));
            return;
        }
        if (url === '/events') {
            if (clients.size >= 8) { res.writeHead(503, common); res.end(); return; }
            res.writeHead(200, { ...common, 'content-type': 'text/event-stream', connection: 'keep-alive' });
            res.write('retry: 3000\n\n');
            clients.add(res);
            send(res, 'style', getStyle());
            const ping = setInterval(() => { try { res.write(': ping\n\n'); } catch { /* closed */ } }, 20000);
            ping.unref?.();
            req.on('close', () => { clearInterval(ping); clients.delete(res); });
            return;
        }
        res.writeHead(404, { ...common, 'content-type': 'text/plain' });
        res.end('Not found');
    }

    return {
        start() {
            if (server) return Promise.resolve({ port: actual });
            return new Promise((resolve, reject) => {
                const s = http.createServer(handle);
                s.on('error', (e) => { server = null; reject(Object.assign(new Error(e.code === 'EADDRINUSE' ? `Port ${port} is in use` : 'The local page could not start'), { code: e.code === 'EADDRINUSE' ? 'port_in_use' : 'failed' })); });
                s.listen(port, '127.0.0.1', () => { server = s; actual = s.address().port; logger?.info?.('[local pages] on', { port: actual }); resolve({ port: actual }); });
            });
        },
        stop() {
            for (const c of clients) { try { c.end(); } catch { /* gone */ } }
            clients.clear();
            const s = server;
            server = null;
            return new Promise((r) => (s ? s.close(() => r()) : r()));
        },
        push(kind, data) { let n = 0; for (const c of clients) { send(c, kind, data); n++; } return n; },
        status: () => ({ running: !!server, port: actual, pages: clients.size }),
        urls: () => ({ captions: `http://127.0.0.1:${actual}/captions`, chat: `http://127.0.0.1:${actual}/chat` }),
    };
}

module.exports = { createLocalOverlay };
