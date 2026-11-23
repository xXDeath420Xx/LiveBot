/**
 * Global CSRF helper - adds the CSRF token to every state-changing request this page makes to its own origin:
 *   - fetch() (header X-CSRF-Token)
 *   - XMLHttpRequest (header X-CSRF-Token)
 *   - <form method="post"> submits, including form.submit() from scripts (hidden _csrf field; multipart forms
 *     also get ?_csrf= on the action, because the server checks the token before the upload body is parsed)
 *
 * Reads the token from <meta name="csrf-token" content="...">. Safe to include more than once.
 * Requests to other origins never get the token.
 */
(function () {
    if (window.__cfCsrfInstalled) return;
    const meta = document.querySelector('meta[name="csrf-token"]');
    if (!meta) return;
    const token = meta.getAttribute('content');
    if (!token) return;
    window.__cfCsrfInstalled = true;

    // Make token available globally for scripts that need it directly
    window.csrfToken = token;

    const SAFE = { GET: 1, HEAD: 1, OPTIONS: 1 };
    function sameOrigin(url) {
        try { return new URL(url, location.href).origin === location.origin; } catch (e) { return false; }
    }

    // fetch()
    const originalFetch = window.fetch;
    if (originalFetch) {
        window.fetch = function (input, options) {
            options = options || {};
            const url = typeof input === 'string' ? input : (input && input.url) || String(input);
            const method = String(options.method || (input && typeof input === 'object' && input.method) || 'GET').toUpperCase();
            if (!SAFE[method] && sameOrigin(url)) {
                if (options.headers instanceof Headers) {
                    if (!options.headers.has('X-CSRF-Token')) options.headers.set('X-CSRF-Token', token);
                } else if (Array.isArray(options.headers)) {
                    if (!options.headers.some(function (h) { return String(h[0]).toLowerCase() === 'x-csrf-token'; })) options.headers.push(['X-CSRF-Token', token]);
                } else {
                    options.headers = Object.assign({}, options.headers || {});
                    if (!options.headers['X-CSRF-Token'] && !options.headers['x-csrf-token']) options.headers['X-CSRF-Token'] = token;
                }
            }
            return originalFetch.call(this, input, options);
        };
    }

    // XMLHttpRequest
    if (window.XMLHttpRequest) {
        const open = XMLHttpRequest.prototype.open;
        const send = XMLHttpRequest.prototype.send;
        XMLHttpRequest.prototype.open = function (method, url) {
            this.__cfCsrf = !SAFE[String(method || 'GET').toUpperCase()] && sameOrigin(url);
            return open.apply(this, arguments);
        };
        XMLHttpRequest.prototype.send = function () {
            if (this.__cfCsrf) { try { this.setRequestHeader('X-CSRF-Token', token); } catch (e) { /* already sent */ } }
            return send.apply(this, arguments);
        };
    }

    // Forms
    function prepareForm(form) {
        if (!form || form.tagName !== 'FORM') return;
        if (String(form.getAttribute('method') || 'get').toUpperCase() !== 'POST') return;
        const action = form.getAttribute('action') || location.href;
        if (!sameOrigin(action)) return;
        if (!form.querySelector('input[name="_csrf"]')) {
            const input = document.createElement('input');
            input.type = 'hidden';
            input.name = '_csrf';
            input.value = token;
            form.appendChild(input);
        }
        if (String(form.getAttribute('enctype') || '').toLowerCase() === 'multipart/form-data') {
            try {
                const u = new URL(action, location.href);
                if (!u.searchParams.has('_csrf')) {
                    u.searchParams.set('_csrf', token);
                    form.setAttribute('action', u.pathname + u.search + u.hash);
                }
            } catch (e) { /* leave the action alone */ }
        }
    }
    document.addEventListener('submit', function (e) { prepareForm(e.target); }, true);
    const nativeSubmit = HTMLFormElement.prototype.submit;
    HTMLFormElement.prototype.submit = function () {
        prepareForm(this);
        return nativeSubmit.apply(this, arguments);
    };
})();
