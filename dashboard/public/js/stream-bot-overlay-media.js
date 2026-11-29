/*
 * Wave D overlay types (core/stream-bot/overlays/types-wave-d.js; the live side is core/stream-bot/media/plugin.js), drawn on the
 * normal overlay page (views/stream-bot/overlay.ejs) through window.__sboExt[type].build(state, api) and .frame(d, api) like the
 * wave 4b types. api = { el, clear, placed, url, widget, layer, cfg, page, base, preview, frame, every, later }.
 * Every element is built with createElement and textContent; pictures come through this overlay's own img/ path.
 *
 *   clips      the Clip player: shoutout, replay and manual clips first, then the rotation of your own clips. Twitch's own clip
 *              player in a frame (clips.twitch.tv/embed, parent = this page's host); each clip stops after its length or maxSec.
 *   vods       the Away screen player: your videos back to back in Twitch's player (player.twitch.tv), each for maxMinutes at most.
 *   emoterain  emotes from chat fall (or rise); a burst explodes from a point on screen.
 *   gif        one GIF at a time from !gif, with the viewer's name.
 *   weather    the weather now and the local time at the chosen place (icons drawn here as SVG).
 *   steam      achievement progress, the latest unlocks, and a pop-up for each new one.
 *   topwords   the word vote's live ranking.
 *   socials    social handles with each platform's icon (Simple Icons paths, CC0), in a row, a column or one at a time.
 * Dashboard previews (?preview=1) start players muted and say what is missing; on stream a missing part shows nothing.
 */
(function () {
    'use strict';
    var ext = window.__sboExt = window.__sboExt || {};
    var SVG = 'http://www.w3.org/2000/svg';
    var host = window.location.hostname;
    var CLIP_ID = /^[A-Za-z0-9_-]{1,128}$/;
    var VIDEO_ID = /^\d{1,20}$/;
    var IMG = /^img\/[a-z0-9-]{2,20}\/[A-Za-z0-9_.\/-]{1,300}$/;
    // Social icons: Simple Icons (simpleicons.org, CC0 1.0) paths on a 24 x 24 grid; the website globe is our own.
    var ICONS = {
        bluesky: 'M12 10.8c-1.087-2.114-4.046-6.053-6.798-7.995C2.566.944 1.561 1.266.902 1.565.139 1.908 0 3.08 0 3.768c0 .69.378 5.65.624 6.479.815 2.736 3.713 3.66 6.383 3.364.136-.02.275-.039.415-.056-.138.022-.276.04-.415.056-3.912.58-7.387 2.005-2.83 7.078 5.013 5.19 6.87-1.113 7.823-4.308.953 3.195 2.05 9.271 7.733 4.308 4.267-4.308 1.172-6.498-2.74-7.078a8.741 8.741 0 0 1-.415-.056c.14.017.279.036.415.056 2.67.297 5.568-.628 6.383-3.364.246-.828.624-5.79.624-6.478 0-.69-.139-1.861-.902-2.206-.659-.298-1.664-.62-4.3 1.24C16.046 4.748 13.087 8.687 12 10.8Z',
        discord: 'M20.317 4.3698a19.7913 19.7913 0 00-4.8851-1.5152.0741.0741 0 00-.0785.0371c-.211.3753-.4447.8648-.6083 1.2495-1.8447-.2762-3.68-.2762-5.4868 0-.1636-.3933-.4058-.8742-.6177-1.2495a.077.077 0 00-.0785-.037 19.7363 19.7363 0 00-4.8852 1.515.0699.0699 0 00-.0321.0277C.5334 9.0458-.319 13.5799.0992 18.0578a.0824.0824 0 00.0312.0561c2.0528 1.5076 4.0413 2.4228 5.9929 3.0294a.0777.0777 0 00.0842-.0276c.4616-.6304.8731-1.2952 1.226-1.9942a.076.076 0 00-.0416-.1057c-.6528-.2476-1.2743-.5495-1.8722-.8923a.077.077 0 01-.0076-.1277c.1258-.0943.2517-.1923.3718-.2914a.0743.0743 0 01.0776-.0105c3.9278 1.7933 8.18 1.7933 12.0614 0a.0739.0739 0 01.0785.0095c.1202.099.246.1981.3728.2924a.077.077 0 01-.0066.1276 12.2986 12.2986 0 01-1.873.8914.0766.0766 0 00-.0407.1067c.3604.698.7719 1.3628 1.225 1.9932a.076.076 0 00.0842.0286c1.961-.6067 3.9495-1.5219 6.0023-3.0294a.077.077 0 00.0313-.0552c.5004-5.177-.8382-9.6739-3.5485-13.6604a.061.061 0 00-.0312-.0286zM8.02 15.3312c-1.1825 0-2.1569-1.0857-2.1569-2.419 0-1.3332.9555-2.4189 2.157-2.4189 1.2108 0 2.1757 1.0952 2.1568 2.419 0 1.3332-.9555 2.4189-2.1569 2.4189zm7.9748 0c-1.1825 0-2.1569-1.0857-2.1569-2.419 0-1.3332.9554-2.4189 2.1569-2.4189 1.2108 0 2.1757 1.0952 2.1568 2.419 0 1.3332-.946 2.4189-2.1568 2.4189Z',
        github: 'M12 .297c-6.63 0-12 5.373-12 12 0 5.303 3.438 9.8 8.205 11.385.6.113.82-.258.82-.577 0-.285-.01-1.04-.015-2.04-3.338.724-4.042-1.61-4.042-1.61C4.422 18.07 3.633 17.7 3.633 17.7c-1.087-.744.084-.729.084-.729 1.205.084 1.838 1.236 1.838 1.236 1.07 1.835 2.809 1.305 3.495.998.108-.776.417-1.305.76-1.605-2.665-.3-5.466-1.332-5.466-5.93 0-1.31.465-2.38 1.235-3.22-.135-.303-.54-1.523.105-3.176 0 0 1.005-.322 3.3 1.23.96-.267 1.98-.399 3-.405 1.02.006 2.04.138 3 .405 2.28-1.552 3.285-1.23 3.285-1.23.645 1.653.24 2.873.12 3.176.765.84 1.23 1.91 1.23 3.22 0 4.61-2.805 5.625-5.475 5.92.42.36.81 1.096.81 2.22 0 1.606-.015 2.896-.015 3.286 0 .315.21.69.825.57C20.565 22.092 24 17.592 24 12.297c0-6.627-5.373-12-12-12',
        kick: 'M1.333 0h8v5.333H12V2.667h2.667V0h8v8H20v2.667h-2.667v2.666H20V16h2.667v8h-8v-2.667H12v-2.666H9.333V24h-8Z',
        kofi: 'M11.351 2.715c-2.7 0-4.986.025-6.83.26C2.078 3.285 0 5.154 0 8.61c0 3.506.182 6.13 1.585 8.493 1.584 2.701 4.233 4.182 7.662 4.182h.83c4.209 0 6.494-2.234 7.637-4a9.5 9.5 0 0 0 1.091-2.338C21.792 14.688 24 12.22 24 9.208v-.415c0-3.247-2.13-5.507-5.792-5.87-1.558-.156-2.65-.208-6.857-.208m0 1.947c4.208 0 5.09.052 6.571.182 2.624.311 4.13 1.584 4.13 4v.39c0 2.156-1.792 3.844-3.87 3.844h-.935l-.156.649c-.208 1.013-.597 1.818-1.039 2.546-.909 1.428-2.545 3.064-5.922 3.064h-.805c-2.571 0-4.831-.883-6.078-3.195-1.09-2-1.298-4.155-1.298-7.506 0-2.181.857-3.402 3.012-3.714 1.533-.233 3.559-.26 6.39-.26m6.547 2.287c-.416 0-.65.234-.65.546v2.935c0 .311.234.545.65.545 1.324 0 2.051-.754 2.051-2s-.727-2.026-2.052-2.026m-10.39.182c-1.818 0-3.013 1.48-3.013 3.142 0 1.533.858 2.857 1.949 3.897.727.701 1.87 1.429 2.649 1.896a1.47 1.47 0 0 0 1.507 0c.78-.467 1.922-1.195 2.623-1.896 1.117-1.039 1.974-2.364 1.974-3.897 0-1.662-1.247-3.142-3.039-3.142-1.065 0-1.792.545-2.338 1.298-.493-.753-1.246-1.298-2.312-1.298',
        mastodon: 'M23.268 5.313c-.35-2.578-2.617-4.61-5.304-5.004C17.51.242 15.792 0 11.813 0h-.03c-3.98 0-4.835.242-5.288.309C3.882.692 1.496 2.518.917 5.127.64 6.412.61 7.837.661 9.143c.074 1.874.088 3.745.26 5.611.118 1.24.325 2.47.62 3.68.55 2.237 2.777 4.098 4.96 4.857 2.336.792 4.849.923 7.256.38.265-.061.527-.132.786-.213.585-.184 1.27-.39 1.774-.753a.057.057 0 0 0 .023-.043v-1.809a.052.052 0 0 0-.02-.041.053.053 0 0 0-.046-.01 20.282 20.282 0 0 1-4.709.545c-2.73 0-3.463-1.284-3.674-1.818a5.593 5.593 0 0 1-.319-1.433.053.053 0 0 1 .066-.054c1.517.363 3.072.546 4.632.546.376 0 .75 0 1.125-.01 1.57-.044 3.224-.124 4.768-.422.038-.008.077-.015.11-.024 2.435-.464 4.753-1.92 4.989-5.604.008-.145.03-1.52.03-1.67.002-.512.167-3.63-.024-5.545zm-3.748 9.195h-2.561V8.29c0-1.309-.55-1.976-1.67-1.976-1.23 0-1.846.79-1.846 2.35v3.403h-2.546V8.663c0-1.56-.617-2.35-1.848-2.35-1.112 0-1.668.668-1.67 1.977v6.218H4.822V8.102c0-1.31.337-2.35 1.011-3.12.696-.77 1.608-1.164 2.74-1.164 1.311 0 2.302.5 2.962 1.498l.638 1.06.638-1.06c.66-.999 1.65-1.498 2.96-1.498 1.13 0 2.043.395 2.74 1.164.675.77 1.012 1.81 1.012 3.12z',
        patreon: 'M22.957 7.21c-.004-3.064-2.391-5.576-5.191-6.482-3.478-1.125-8.064-.962-11.384.604C2.357 3.231 1.093 7.391 1.046 11.54c-.039 3.411.302 12.396 5.369 12.46 3.765.047 4.326-4.804 6.068-7.141 1.24-1.662 2.836-2.132 4.801-2.618 3.376-.836 5.678-3.501 5.673-7.031Z',
        reddit: 'M12 0C5.373 0 0 5.373 0 12c0 3.314 1.343 6.314 3.515 8.485l-2.286 2.286C.775 23.225 1.097 24 1.738 24H12c6.627 0 12-5.373 12-12S18.627 0 12 0Zm4.388 3.199c1.104 0 1.999.895 1.999 1.999 0 1.105-.895 2-1.999 2-.946 0-1.739-.657-1.947-1.539v.002c-1.147.162-2.032 1.15-2.032 2.341v.007c1.776.067 3.4.567 4.686 1.363.473-.363 1.064-.58 1.707-.58 1.547 0 2.802 1.254 2.802 2.802 0 1.117-.655 2.081-1.601 2.531-.088 3.256-3.637 5.876-7.997 5.876-4.361 0-7.905-2.617-7.998-5.87-.954-.447-1.614-1.415-1.614-2.538 0-1.548 1.255-2.802 2.803-2.802.645 0 1.239.218 1.712.585 1.275-.79 2.881-1.291 4.64-1.365v-.01c0-1.663 1.263-3.034 2.88-3.207.188-.911.993-1.595 1.959-1.595Zm-8.085 8.376c-.784 0-1.459.78-1.506 1.797-.047 1.016.64 1.429 1.426 1.429.786 0 1.371-.369 1.418-1.385.047-1.017-.553-1.841-1.338-1.841Zm7.406 0c-.786 0-1.385.824-1.338 1.841.047 1.017.634 1.385 1.418 1.385.785 0 1.473-.413 1.426-1.429-.046-1.017-.721-1.797-1.506-1.797Zm-3.703 4.013c-.974 0-1.907.048-2.77.135-.147.015-.241.168-.183.305.483 1.154 1.622 1.964 2.953 1.964 1.33 0 2.47-.81 2.953-1.964.057-.137-.037-.29-.184-.305-.863-.087-1.795-.135-2.769-.135Z',
        soundcloud: 'M23.999 14.165c-.052 1.796-1.612 3.169-3.4 3.169h-8.18a.68.68 0 0 1-.675-.683V7.862a.747.747 0 0 1 .452-.724s.75-.513 2.333-.513a5.364 5.364 0 0 1 2.763.755 5.433 5.433 0 0 1 2.57 3.54c.282-.08.574-.121.868-.12.884 0 1.73.358 2.347.992s.948 1.49.922 2.373ZM10.721 8.421c.247 2.98.427 5.697 0 8.672a.264.264 0 0 1-.53 0c-.395-2.946-.22-5.718 0-8.672a.264.264 0 0 1 .53 0ZM9.072 9.448c.285 2.659.37 4.986-.006 7.655a.277.277 0 0 1-.55 0c-.331-2.63-.256-5.02 0-7.655a.277.277 0 0 1 .556 0Zm-1.663-.257c.27 2.726.39 5.171 0 7.904a.266.266 0 0 1-.532 0c-.38-2.69-.257-5.21 0-7.904a.266.266 0 0 1 .532 0Zm-1.647.77a26.108 26.108 0 0 1-.008 7.147.272.272 0 0 1-.542 0 27.955 27.955 0 0 1 0-7.147.275.275 0 0 1 .55 0Zm-1.67 1.769c.421 1.865.228 3.5-.029 5.388a.257.257 0 0 1-.514 0c-.21-1.858-.398-3.549 0-5.389a.272.272 0 0 1 .543 0Zm-1.655-.273c.388 1.897.26 3.508-.01 5.412-.026.28-.514.283-.54 0-.244-1.878-.347-3.54-.01-5.412a.283.283 0 0 1 .56 0Zm-1.668.911c.4 1.268.257 2.292-.026 3.572a.257.257 0 0 1-.514 0c-.241-1.262-.354-2.312-.023-3.572a.283.283 0 0 1 .563 0Z',
        spotify: 'M12 0C5.4 0 0 5.4 0 12s5.4 12 12 12 12-5.4 12-12S18.66 0 12 0zm5.521 17.34c-.24.359-.66.48-1.021.24-2.82-1.74-6.36-2.101-10.561-1.141-.418.122-.779-.179-.899-.539-.12-.421.18-.78.54-.9 4.56-1.021 8.52-.6 11.64 1.32.42.18.479.659.301 1.02zm1.44-3.3c-.301.42-.841.6-1.262.3-3.239-1.98-8.159-2.58-11.939-1.38-.479.12-1.02-.12-1.14-.6-.12-.48.12-1.021.6-1.141C9.6 9.9 15 10.561 18.72 12.84c.361.181.54.78.241 1.2zm.12-3.36C15.24 8.4 8.82 8.16 5.16 9.301c-.6.179-1.2-.181-1.38-.721-.18-.601.18-1.2.72-1.381 4.26-1.26 11.28-1.02 15.721 1.621.539.3.719 1.02.419 1.56-.299.421-1.02.599-1.559.3z',
        steam: 'M11.979 0C5.678 0 .511 4.86.022 11.037l6.432 2.658c.545-.371 1.203-.59 1.912-.59.063 0 .125.004.188.006l2.861-4.142V8.91c0-2.495 2.028-4.524 4.524-4.524 2.494 0 4.524 2.031 4.524 4.527s-2.03 4.525-4.524 4.525h-.105l-4.076 2.911c0 .052.004.105.004.159 0 1.875-1.515 3.396-3.39 3.396-1.635 0-3.016-1.173-3.331-2.727L.436 15.27C1.862 20.307 6.486 24 11.979 24c6.627 0 11.999-5.373 11.999-12S18.605 0 11.979 0zM7.54 18.21l-1.473-.61c.262.543.714.999 1.314 1.25 1.297.539 2.793-.076 3.332-1.375.263-.63.264-1.319.005-1.949s-.75-1.121-1.377-1.383c-.624-.26-1.29-.249-1.878-.03l1.523.63c.956.4 1.409 1.5 1.009 2.455-.397.957-1.497 1.41-2.454 1.012H7.54zm11.415-9.303c0-1.662-1.353-3.015-3.015-3.015-1.665 0-3.015 1.353-3.015 3.015 0 1.665 1.35 3.015 3.015 3.015 1.663 0 3.015-1.35 3.015-3.015zm-5.273-.005c0-1.252 1.013-2.266 2.265-2.266 1.249 0 2.266 1.014 2.266 2.266 0 1.251-1.017 2.265-2.266 2.265-1.253 0-2.265-1.014-2.265-2.265z',
        twitch: 'M11.571 4.714h1.715v5.143H11.57zm4.715 0H18v5.143h-1.714zM6 0L1.714 4.286v15.428h5.143V24l4.286-4.286h3.428L22.286 12V0zm14.571 11.143l-3.428 3.428h-3.429l-3 3v-3H6.857V1.714h13.714Z',
        website: 'M12 2a10 10 0 1 0 0 20 10 10 0 0 0 0-20zm6.93 6h-2.95a15.6 15.6 0 0 0-1.38-3.56A8.03 8.03 0 0 1 18.93 8zM12 4.04c.83 1.2 1.48 2.53 1.91 3.96h-3.82c.43-1.43 1.08-2.76 1.91-3.96zM4.26 14a8.2 8.2 0 0 1 0-4h3.38a16.5 16.5 0 0 0 0 4H4.26zm.81 2h2.95c.32 1.25.78 2.45 1.38 3.56A7.99 7.99 0 0 1 5.07 16zm2.95-8H5.07a7.99 7.99 0 0 1 4.33-3.56A15.6 15.6 0 0 0 8.02 8zM12 19.96c-.83-1.2-1.48-2.53-1.91-3.96h3.82c-.43 1.43-1.08 2.76-1.91 3.96zM14.34 14H9.66a14.7 14.7 0 0 1 0-4h4.68a14.7 14.7 0 0 1 0 4zm.25 5.56c.6-1.11 1.06-2.31 1.38-3.56h2.95a8.03 8.03 0 0 1-4.33 3.56zM16.36 14a16.5 16.5 0 0 0 0-4h3.38a8.2 8.2 0 0 1 0 4h-3.38z',
        x: 'M18.901 1.153h3.68l-8.04 9.19L24 22.846h-7.406l-5.8-7.584-6.638 7.584H.474l8.6-9.83L0 1.154h7.594l5.243 6.932ZM17.61 20.644h2.039L6.486 3.24H4.298Z',
        youtube: 'M23.498 6.186a3.016 3.016 0 0 0-2.122-2.136C19.505 3.545 12 3.545 12 3.545s-7.505 0-9.377.505A3.017 3.017 0 0 0 .502 6.186C0 8.07 0 12 0 12s0 3.93.502 5.814a3.016 3.016 0 0 0 2.122 2.136c1.871.505 9.376.505 9.376.505s7.505 0 9.377-.505a3.015 3.015 0 0 0 2.122-2.136C24 15.93 24 12 24 12s0-3.93-.502-5.814zM9.545 15.568V8.432L15.818 12l-6.273 3.568z',
    };
    var COLORS = { x: '#e7e9ea', bluesky: '#1185fe', youtube: '#ff0033', twitch: '#9146ff', kick: '#53fc18', discord: '#5865f2', steam: '#c7d5e0', reddit: '#ff4500', soundcloud: '#ff5500', spotify: '#1ed760', github: '#f0f6fc', kofi: '#ff5e5b', patreon: '#ff424d', mastodon: '#6364ff', website: '#ffffff' };

    function svgIcon(path, size, color, cls) {
        var s = document.createElementNS(SVG, 'svg');
        s.setAttribute('viewBox', '0 0 24 24');
        s.setAttribute('width', String(size));
        s.setAttribute('height', String(size));
        s.setAttribute('aria-hidden', 'true');
        if (cls) s.setAttribute('class', cls);
        var p = document.createElementNS(SVG, 'path');
        p.setAttribute('d', path);
        p.setAttribute('fill', color || 'currentColor');
        s.appendChild(p);
        return s;
    }
    function frameEl(src, w, h, title) {
        var f = document.createElement('iframe');
        f.className = 'sbm-player';
        f.width = String(w); f.height = String(h);
        f.setAttribute('allow', 'autoplay; encrypted-media');
        f.setAttribute('referrerpolicy', 'strict-origin-when-cross-origin');
        f.setAttribute('scrolling', 'no');
        f.setAttribute('tabindex', '-1');
        f.setAttribute('title', title || 'Twitch player');
        f.src = src;
        return f;
    }
    function note(api, text) { if (api.preview) api.widget.appendChild(api.placed('center', api.el('p', 'sbo-blocked sbo-panel sbm-note', text))); }
    function dropNotes(api) { Array.prototype.forEach.call(api.widget.querySelectorAll('.sbm-note'), function (n) { var p = n.parentNode; if (p && p.parentNode) p.parentNode.removeChild(p); }); }
    function bump(n) { n.classList.remove('is-in'); void n.offsetWidth; n.classList.add('is-in'); }

    // ── Clip player ──
    var CP = null;
    function cpReset(api) { CP = { api: api, queue: [], rotation: [], at: 0, playing: null, timer: null, gapTimer: null }; }
    function cpEnd() {
        if (!CP || !CP.playing) return;
        var node = CP.playing.node;
        CP.playing = null;
        node.classList.add('sbo-out');
        CP.api.later(function () { if (node.parentNode) node.parentNode.removeChild(node); }, 400);
        var gap = CP.queue.length ? 600 : Math.max(0, Number(CP.api.cfg.gapSec) || 0) * 1000 + 400;
        CP.gapTimer = CP.api.later(cpNext, gap);
    }
    function cpPlay(item) {
        var api = CP.api, cfg = api.cfg || {};
        var w = Math.max(400, Math.min(1920, Number(cfg.width) || 960));
        var h = Math.round(w * 9 / 16);
        var card = api.el('div', 'sbm-clip sbo-panel is-in');
        var box = api.el('div', 'sbm-clip-frame');   // fills the card's width at 16:9 (the card's padding included)
        if (item.id && CLIP_ID.test(String(item.id))) {
            var muted = api.preview || cfg.muted ? 'true' : 'false';
            box.appendChild(frameEl('https://clips.twitch.tv/embed?clip=' + encodeURIComponent(item.id) + '&parent=' + encodeURIComponent(host) + '&autoplay=true&muted=' + muted, w, h, item.title));
        } else {
            box.appendChild(api.el('p', 'sbm-clip-test', item.title || 'A clip plays here'));
        }
        card.appendChild(box);
        var lines = api.el('div', 'sbm-clip-bar');
        if (cfg.showName !== false && item.name) lines.appendChild(api.el('p', 'sbm-clip-name', item.name));
        if (cfg.showTitle !== false && item.title && item.id) lines.appendChild(api.el('p', 'sbm-clip-title', item.title));
        var line = item.line != null && item.line !== '' ? item.line : (item.reason === 'shoutout' && cfg.shoutoutLine ? String(cfg.shoutoutLine).replace(/\{name\}/g, item.name || '') : '');
        if (line) lines.appendChild(api.el('p', 'sbm-clip-line', line));
        if (lines.firstChild) card.appendChild(lines);
        var node = api.placed(cfg.position, card, w);
        api.widget.appendChild(node);
        var secs = Math.max(3, Math.min(Number(item.maxSec) || Number(cfg.maxSec) || 30, Number(item.durationSec) || 30));
        CP.playing = { item: item, node: node };
        CP.timer = api.later(cpEnd, secs * 1000 + 1500);
    }
    function cpNext() {
        if (!CP || CP.playing) return;
        var item = CP.queue.shift();
        if (!item && CP.api.cfg.rotation && CP.rotation.length) {
            var r = CP.rotation[CP.at % CP.rotation.length];
            CP.at++;
            item = { id: r.id, title: r.title, name: r.name, durationSec: r.durationSec, reason: 'rotation' };
        }
        if (item) { dropNotes(CP.api); cpPlay(item); }
    }
    function cpCut() {
        if (!CP || !CP.playing) return;
        clearTimeout(CP.timer);
        var node = CP.playing.node;
        CP.playing = null;
        if (node.parentNode) node.parentNode.removeChild(node);
    }
    ext.clips = {
        build: function (state, api) {
            cpReset(api);
            CP.rotation = Array.isArray(state.rotation) ? state.rotation.filter(function (c) { return c && CLIP_ID.test(String(c.id)); }) : [];
            if (api.cfg.rotation && !CP.rotation.length) note(api, 'No clips to rotate yet. Your own Twitch clips appear here once there are some.');
            else if (!api.cfg.rotation) note(api, 'Waiting for a clip: a shoutout, a replay or Play on the Clips page.');
            api.later(cpNext, 800);
        },
        frame: function (d, api) {
            if (!CP) cpReset(api);
            CP.api = api;
            if (Array.isArray(d.rotation)) { CP.rotation = d.rotation.filter(function (c) { return c && CLIP_ID.test(String(c.id)); }); if (!CP.playing) cpNext(); }
            if (d.play) {
                if (CP.playing && CP.playing.item.reason === 'rotation') cpCut();
                if (CP.queue.length < 5) CP.queue.push(d.play);
                if (!CP.playing) { clearTimeout(CP.gapTimer); cpNext(); }
            }
        },
    };

    // ── Away screen player ──
    var VP = null;
    function vpPlay() {
        var api = VP.api, cfg = api.cfg || {};
        if (!VP.list.length) return;
        var v = VP.list[VP.at % VP.list.length];
        VP.at++;
        api.clear(api.widget);
        var w = Math.max(400, Math.min(1920, Number(cfg.width) || 1920));
        var h = Math.round(w * 9 / 16);
        var card = api.el('div', 'sbm-vod is-in');
        var muted = api.preview || cfg.muted ? 'true' : 'false';
        card.appendChild(frameEl('https://player.twitch.tv/?video=v' + encodeURIComponent(v.id) + '&parent=' + encodeURIComponent(host) + '&autoplay=true&muted=' + muted, w, h, v.title));
        if (cfg.showTitle !== false && v.title) card.appendChild(api.el('p', 'sbm-vod-title sbo-panel', v.title));
        api.widget.appendChild(api.placed(cfg.position, card, w));
        var secs = Math.max(30, Math.min((Number(cfg.maxMinutes) || 15) * 60, Number(v.durationSec) || 600));
        clearTimeout(VP.timer);
        VP.timer = api.later(vpPlay, secs * 1000);
    }
    ext.vods = {
        build: function (state, api) {
            VP = { api: api, list: (Array.isArray(state.videos) ? state.videos : []).filter(function (v) { return v && VIDEO_ID.test(String(v.id)); }), at: 0, timer: null };
            if (!VP.list.length) { note(api, 'No videos of that kind on your Twitch channel yet.'); return; }
            vpPlay();
        },
        frame: function (d, api) {
            if (!VP) VP = { api: api, list: [], at: 0, timer: null };
            VP.api = api;
            if (d.test) {
                clearTimeout(VP.timer);
                api.clear(api.widget);
                api.widget.appendChild(api.placed('center', api.el('p', 'sbm-clip-test sbo-panel', 'Your videos play here, one after another.')));
                VP.timer = api.later(function () { if (VP.list.length) vpPlay(); else api.clear(api.widget); }, 4000);
                return;
            }
            if (Array.isArray(d.videos)) {
                var had = VP.list.length;
                VP.list = d.videos.filter(function (v) { return v && VIDEO_ID.test(String(v.id)); });
                if (!had && VP.list.length) vpPlay();
            }
        },
    };

    // ── Emote rain ──
    var ER = null;
    function erDrop(src, opts) {
        var api = ER.api, cfg = api.cfg || {};
        if (ER.layer.childElementCount >= (Number(cfg.max) || 60) + (opts && opts.burst ? 120 : 0)) return;
        var size = Math.max(24, Math.min(256, Number(cfg.size) || 72));
        var n;
        if (src && IMG.test(src)) { n = api.el('img', 'sbm-drop'); n.alt = ''; n.src = api.url(src); } else n = api.el('span', 'sbm-drop sbm-dot');
        n.style.width = size + 'px';
        n.style.height = size + 'px';
        if (opts && opts.burst) {
            n.className += ' is-burst';
            var a = Math.random() * Math.PI * 2, r = 280 + Math.random() * 620;
            n.style.left = Math.round(opts.x - size / 2) + 'px';
            n.style.top = Math.round(opts.y - size / 2) + 'px';
            n.style.setProperty('--dx', Math.round(Math.cos(a) * r) + 'px');
            n.style.setProperty('--dy', Math.round(Math.sin(a) * r * 0.7) + 'px');
            n.style.setProperty('--rot', Math.round(Math.random() * 720 - 360) + 'deg');
            n.style.animationDuration = (1.6 + Math.random() * 1.2).toFixed(2) + 's';
        } else {
            n.className += cfg.mode === 'rise' ? ' is-rise' : ' is-fall';
            n.style.left = Math.round(Math.random() * (1920 - size)) + 'px';
            n.style.setProperty('--drift', Math.round(Math.random() * 160 - 80) + 'px');
            n.style.animationDuration = (Math.max(2, Number(cfg.fallSec) || 6) * (0.8 + Math.random() * 0.4)).toFixed(2) + 's';
        }
        n.addEventListener('animationend', function () { if (n.parentNode) n.parentNode.removeChild(n); });
        ER.layer.appendChild(n);
        api.later(function () { if (n.parentNode) n.parentNode.removeChild(n); }, 35000);
    }
    function erBurst(list, count) {
        var x = 360 + Math.random() * 1200, y = 280 + Math.random() * 520;
        var n = Math.max(5, Math.min(120, Number(count) || 30));
        for (var i = 0; i < n; i++) (function (i) { ER.api.later(function () { erDrop(list.length ? list[i % list.length] : null, { burst: true, x: x, y: y }); }, i * 18); })(i);
    }
    ext.emoterain = {
        build: function (state, api) {
            ER = { api: api, layer: api.el('div', 'sbm-rain') };
            api.widget.appendChild(ER.layer);
            if (!(Array.isArray(state.recent) && state.recent.length)) note(api, 'Emotes from chat appear here. Press Test for an explosion.');
        },
        frame: function (d, api) {
            if (!ER) ext.emoterain.build({ recent: [1] }, api);
            ER.api = api;
            dropNotes(api);
            if (Array.isArray(d.rain)) d.rain.forEach(function (src, i) { api.later(function () { erDrop(String(src)); }, i * 120); });
            if (d.burst) erBurst(Array.isArray(d.burst.list) ? d.burst.list.filter(function (s) { return IMG.test(String(s)); }) : [], d.burst.count);
        },
    };

    // ── GIFs from chat ──
    var GF = null;
    function gfNext() {
        if (!GF || GF.showing || !GF.queue.length) return;
        var api = GF.api, cfg = api.cfg || {};
        var g = GF.queue.shift();
        var fig = api.el('figure', 'sbm-gif sbo-panel is-in');
        var hgt = Math.max(120, Math.min(720, Number(cfg.height) || 320));
        if (g.src && IMG.test(String(g.src))) { var img = api.el('img', 'sbm-gif-img'); img.alt = ''; img.src = api.url(g.src); img.style.height = hgt + 'px'; fig.appendChild(img); }
        else { var ph = api.el('p', 'sbm-gif-test', 'A GIF shows here'); ph.style.height = hgt + 'px'; ph.style.width = Math.round(hgt * 1.4) + 'px'; fig.appendChild(ph); }
        var cap = [cfg.showName !== false && g.name ? g.name : '', cfg.showWords && g.words ? g.words : ''].filter(Boolean).join(': ');
        if (cap) fig.appendChild(api.el('figcaption', 'sbm-gif-cap', cap));
        if (g.src) fig.appendChild(api.el('span', 'sbm-gif-credit', 'via GIPHY'));
        var node = api.placed(cfg.position, fig);
        api.widget.appendChild(node);
        GF.showing = node;
        api.later(function () {
            fig.classList.add('sbo-out');
            api.later(function () { if (node.parentNode) node.parentNode.removeChild(node); GF.showing = null; gfNext(); }, 400);
        }, Math.max(3, Math.min(30, Number(g.durationSec) || Number(cfg.durationSec) || 8)) * 1000);
    }
    ext.gif = {
        build: function (state, api) { GF = { api: api, queue: [], showing: null }; },
        frame: function (d, api) {
            if (!GF) GF = { api: api, queue: [], showing: null };
            GF.api = api;
            if (d.gif && GF.queue.length < 5) { GF.queue.push(d.gif); gfNext(); }
        },
    };

    // ── Weather and time ──
    var WICON = {
        sun: 'M12 7a5 5 0 1 0 0 10 5 5 0 0 0 0-10zM11 1h2v3h-2zM11 20h2v3h-2zM1 11h3v2H1zM20 11h3v2h-3zM4.2 5.6l1.4-1.4 2.1 2.1-1.4 1.4zM16.3 17.7l1.4-1.4 2.1 2.1-1.4 1.4zM4.2 18.4l2.1-2.1 1.4 1.4-2.1 2.1zM16.3 6.3l2.1-2.1 1.4 1.4-2.1 2.1z',
        moon: 'M14.5 2.5a9.5 9.5 0 1 0 7 15.9A8 8 0 0 1 14.5 2.5z',
        cloud: 'M6.5 19h11a4.5 4.5 0 0 0 .6-8.96A6.5 6.5 0 0 0 5.6 11.6 3.75 3.75 0 0 0 6.5 19z',
        partly: 'M8 3a4.5 4.5 0 0 0-3.9 6.7 5.8 5.8 0 0 1 2.4-1A6.6 6.6 0 0 1 12 5.5 4.5 4.5 0 0 0 8 3zM7.5 21h10a4 4 0 0 0 .5-7.97 5.8 5.8 0 0 0-11.1 1.3A3.35 3.35 0 0 0 7.5 21z',
        rain: 'M6.5 15h11a4.5 4.5 0 0 0 .6-8.96A6.5 6.5 0 0 0 5.6 7.6 3.75 3.75 0 0 0 6.5 15zM7 17l-1.5 4h1.6L8.6 17zM11 17l-1.5 4h1.6l1.5-4zM15 17l-1.5 4h1.6l1.5-4z',
        drizzle: 'M6.5 15h11a4.5 4.5 0 0 0 .6-8.96A6.5 6.5 0 0 0 5.6 7.6 3.75 3.75 0 0 0 6.5 15zM8 17h1.5v2H8zM12 18h1.5v2H12zM16 17h1.5v2H16z',
        snow: 'M6.5 15h11a4.5 4.5 0 0 0 .6-8.96A6.5 6.5 0 0 0 5.6 7.6 3.75 3.75 0 0 0 6.5 15zM8 17.5a1.2 1.2 0 1 0 0 2.4 1.2 1.2 0 0 0 0-2.4zM12 19a1.2 1.2 0 1 0 0 2.4 1.2 1.2 0 0 0 0-2.4zM16 17.5a1.2 1.2 0 1 0 0 2.4 1.2 1.2 0 0 0 0-2.4z',
        storm: 'M6.5 14h11a4.5 4.5 0 0 0 .6-8.96A6.5 6.5 0 0 0 5.6 6.6 3.75 3.75 0 0 0 6.5 14zM12.5 15l-3 5h2.5l-1 3.5 4-5.5h-2.6l1.6-3z',
        fog: 'M3 8h18v2H3zM5 12h14v2H5zM3 16h18v2H3z',
    };
    var ICON_FOR = { clear: 'sun', 'clear-night': 'moon', partly: 'partly', 'partly-night': 'partly', cloudy: 'cloud', fog: 'fog', drizzle: 'drizzle', rain: 'rain', snow: 'snow', storm: 'storm' };
    var WX = null;
    function wxTime() {
        if (!WX || !WX.time) return;
        var cfg = WX.api.cfg || {};
        var opts = { hour: 'numeric', minute: '2-digit', hour12: !!cfg.hour12 };
        var tz = WX.data && WX.data.timeZone;
        try { if (tz) opts.timeZone = tz; WX.time.textContent = new Intl.DateTimeFormat('en-GB', opts).format(new Date()); } catch (e) { WX.time.textContent = new Date().toLocaleTimeString(); }
    }
    function wxDraw(w) {
        var api = WX.api, cfg = api.cfg || {};
        api.clear(api.widget);
        WX.time = null;
        WX.data = w || null;
        if (!w || w.error) { note(api, (w && w.error) || 'Pick a place in the settings.'); return; }
        var box = api.el('div', 'sbm-wx sbo-panel is-in');
        box.appendChild(svgIcon(WICON[ICON_FOR[w.icon] || 'cloud'], 64, null, 'sbm-wx-icon'));
        var txt = api.el('div', 'sbm-wx-text');
        var top = api.el('p', 'sbm-wx-main');
        top.appendChild(api.el('span', 'sbm-wx-temp', (w.temp == null ? '' : w.temp) + (w.unit || '')));
        if (w.words) top.appendChild(api.el('span', 'sbm-wx-words', w.words));
        txt.appendChild(top);
        var where = api.el('p', 'sbm-wx-place', cfg.label || w.place || '');
        if (cfg.showTime !== false) { WX.time = api.el('span', 'sbm-wx-time'); where.appendChild(WX.time); }
        txt.appendChild(where);
        var extra = [];
        if (cfg.showFeels && w.feels != null) extra.push('Feels like ' + w.feels + (w.unit || ''));
        if (cfg.showWind !== false && w.wind != null) extra.push('Wind ' + w.wind + ' ' + (w.windUnit || ''));
        if (cfg.showHumidity && w.humidity != null) extra.push('Humidity ' + w.humidity + '%');
        if (extra.length) txt.appendChild(api.el('p', 'sbm-wx-extra', extra.join(' · ')));
        box.appendChild(txt);
        api.widget.appendChild(api.placed(cfg.position, box));
        wxTime();
    }
    ext.weather = {
        build: function (state, api) { WX = { api: api, time: null, data: null }; wxDraw(state.weather); api.every(wxTime, 10000); },
        frame: function (d, api) { if (!WX) { WX = { api: api, time: null, data: null }; api.every(wxTime, 10000); } WX.api = api; if (d.weather) wxDraw(d.weather); },
    };

    // ── Steam achievements ──
    var ST = null;
    function stDraw(s) {
        var api = ST.api, cfg = api.cfg || {};
        api.clear(api.widget);
        if (!s || s.error || s.idle) { note(api, s && s.idle ? 'Not playing a Steam game right now.' : ((s && s.error) || 'Add your Steam ID in the settings.')); return; }
        var box = api.el('div', 'sbm-steam sbo-panel');
        box.appendChild(api.el('p', 'sbm-steam-game', s.game || 'Steam'));
        if (cfg.showProgress !== false) {
            box.appendChild(api.el('p', 'sbm-steam-nums', s.total ? s.unlocked + ' of ' + s.total + ' achievements (' + s.percent + '%)' : 'This game has no achievements'));
            var track = api.el('div', 'sbo-goal-track');
            var fill = api.el('div', 'sbo-goal-fill');
            fill.style.width = Math.max(0, Math.min(100, Number(s.percent) || 0)) + '%';
            track.appendChild(fill);
            box.appendChild(track);
        }
        var list = api.el('ul', 'sbm-steam-list');
        (s.recent || []).forEach(function (a) {
            var li = api.el('li', 'sbm-steam-row');
            if (a.icon && IMG.test(a.icon)) { var i = api.el('img', 'sbm-steam-icon'); i.alt = ''; i.src = api.url(a.icon); li.appendChild(i); }
            li.appendChild(api.el('span', 'sbm-steam-name', a.name));
            list.appendChild(li);
        });
        if (list.firstChild) box.appendChild(list);
        api.widget.appendChild(api.placed(cfg.position, box, cfg.width));
    }
    function stPop(a) {
        var api = ST.api, cfg = api.cfg || {};
        if (cfg.popup === false || !a) return;
        var pop = api.el('div', 'sbm-steam-pop sbo-panel is-in');
        if (a.icon && IMG.test(a.icon)) { var i = api.el('img', 'sbm-steam-pop-icon'); i.alt = ''; i.src = api.url(a.icon); pop.appendChild(i); }
        var t = api.el('div', 'sbm-steam-pop-text');
        t.appendChild(api.el('p', 'sbm-steam-pop-head', 'Achievement unlocked'));
        t.appendChild(api.el('p', 'sbm-steam-pop-name', a.name || ''));
        if (a.description) t.appendChild(api.el('p', 'sbm-steam-pop-desc', a.description));
        pop.appendChild(t);
        var node = api.placed('top', pop);
        api.layer.appendChild(node);
        api.later(function () { pop.classList.add('sbo-out'); api.later(function () { if (node.parentNode) node.parentNode.removeChild(node); }, 400); }, Math.max(3, Number(cfg.popupSec) || 8) * 1000);
    }
    ext.steam = {
        build: function (state, api) { ST = { api: api }; stDraw(state.steam); },
        frame: function (d, api) {
            if (!ST) ST = { api: api };
            ST.api = api;
            if (d.steam) stDraw(d.steam);
            (Array.isArray(d.unlocked) ? d.unlocked : []).slice(0, 3).forEach(function (a, i) { api.later(function () { stPop(a); }, i * 2500); });
        },
    };

    // ── Top words ──
    var TW = null;
    function twDraw(v) {
        var api = TW.api, cfg = api.cfg || {};
        api.clear(api.widget);
        var words = v && Array.isArray(v.words) ? v.words.slice(0, Math.max(3, Number(cfg.count) || 5)) : [];
        if (!words.length && cfg.hideWhenIdle !== false && !(v && v.open)) { note(api, 'Start a word vote on Studio Web (GIFs and word votes), or a mod types !words start in chat.'); return; }
        var box = api.el('div', 'sbm-words sbo-panel');
        var head = api.el('p', 'sbm-words-head');
        if (cfg.title) head.appendChild(api.el('span', 'sbm-words-title', cfg.title));
        head.appendChild(api.el('span', 'sbm-words-state', v && v.open ? 'Type in chat' : 'Final'));
        box.appendChild(head);
        var max = words.reduce(function (m, w) { return Math.max(m, Number(w.count) || 0); }, 1);
        var list = api.el('ol', 'sbm-words-list');
        words.forEach(function (w, i) {
            var li = api.el('li', 'sbm-words-row' + (i === 0 ? ' is-top' : ''));
            li.appendChild(api.el('span', 'sbm-words-word', w.word));
            if (cfg.showCounts !== false) li.appendChild(api.el('span', 'sbm-words-count', String(w.count)));
            var bar = api.el('span', 'sbm-words-bar');
            bar.style.width = Math.round((Number(w.count) || 0) / max * 100) + '%';
            li.appendChild(bar);
            list.appendChild(li);
        });
        if (!words.length) list.appendChild(api.el('li', 'sbm-words-row is-empty', 'No votes yet'));
        box.appendChild(list);
        api.widget.appendChild(api.placed(cfg.position, box, cfg.width));
    }
    ext.topwords = {
        build: function (state, api) { TW = { api: api }; twDraw(state.words); },
        frame: function (d, api) { if (!TW) TW = { api: api }; TW.api = api; if (d.words) twDraw(d.words); },
    };

    // ── Social links ──
    ext.socials = {
        build: function (state, api) {
            var cfg = api.cfg || {};
            var items = Array.isArray(cfg.items) ? cfg.items.filter(function (it) { return it && ICONS[it.platform] && it.handle; }) : [];
            if (!items.length) { note(api, 'Add your handles in the settings.'); return; }
            var size = Math.max(16, Math.min(96, Number(cfg.iconSize) || 36));
            var row = api.el('div', 'sbm-socials sbm-socials--' + (cfg.mode || 'row'));
            row.style.gap = (Number(cfg.gap) || 0) + 'px';
            row.style.setProperty('--sbm-shadow', cfg.shadowColor || '#000000');
            var nodes = items.map(function (it) {
                var n = api.el('span', 'sbm-social');
                n.appendChild(svgIcon(ICONS[it.platform], size, cfg.iconColor === 'text' ? null : (COLORS[it.platform] || null), 'sbm-social-icon'));
                n.appendChild(api.el('span', 'sbm-social-handle', it.handle));
                row.appendChild(n);
                return n;
            });
            api.widget.appendChild(api.placed(cfg.position, row));
            if (cfg.mode === 'rotate') {
                var at = 0;
                var show = function () { var k = at % nodes.length; nodes.forEach(function (n, i) { n.hidden = i !== k; if (i === k) bump(n); }); at++; };
                show();
                if (nodes.length > 1) api.every(show, Math.max(2, Number(cfg.rotateSec) || 6) * 1000);
            }
        },
        frame: function (d, api) { if (d.flash) { var r = api.widget.querySelector('.sbm-socials'); if (r) bump(r); } },
    };
})();
