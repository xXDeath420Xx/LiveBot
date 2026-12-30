/* The Restream page (/stream).
 * Manages the ingest panel, destination CRUD, and live status polling.
 * window.fetch is already CSRF-patched by /js/csrf.js (loaded before this). */
(function () {
  const $ = (s) => document.querySelector(s);
  const PLATFORMS = window.__PLATFORMS__ || {};

  // platform -> { icon HTML, css class } for the brand-colored badge
  const META = {
    twitch:    { icon: '<i class="fab fa-twitch"></i>',     cls: 'platform-twitch' },
    youtube:   { icon: '<i class="fab fa-youtube"></i>',    cls: 'platform-youtube' },
    kick:      { icon: '<b>K</b>',                          cls: 'platform-kick' },
    tiktok:    { icon: '<i class="fab fa-tiktok"></i>',     cls: 'platform-tiktok' },
    rumble:    { icon: '<b>R</b>',                          cls: 'platform-rumble' },
    facebook:  { icon: '<i class="fab fa-facebook-f"></i>', cls: 'platform-facebook' },
    instagram: { icon: '<i class="fab fa-instagram"></i>',  cls: 'platform-instagram' },
    twitter:   { icon: '<i class="fab fa-x-twitter"></i>',  cls: 'platform-twitter' },
    custom:    { icon: '<i class="fas fa-tower-broadcast"></i>', cls: 'platform-custom' },
  };
  const metaFor = (p) => META[p] || META.custom;
  const labelFor = (p) => (PLATFORMS[p] && PLATFORMS[p].name) || p;

  /* ---------- toast ---------- */
  function toast(message, kind = 'info') {
    const host = $('#toast-host');
    if (!host) return;
    const el = document.createElement('div');
    el.className = 'toast ' + (kind === 'ok' ? 'ok' : kind === 'err' ? 'err' : 'info');
    const ic = kind === 'ok' ? 'fa-circle-check' : kind === 'err' ? 'fa-circle-exclamation' : 'fa-circle-info';
    const i = document.createElement('i'); i.className = 'fas ' + ic;
    const span = document.createElement('span'); span.textContent = message;
    el.append(i, span);
    host.appendChild(el);
    setTimeout(() => { el.style.opacity = '0'; el.style.transition = 'opacity .3s'; setTimeout(() => el.remove(), 300); }, 3200);
  }

  /* ---------- ingest panel ---------- */
  document.querySelectorAll('[data-copy]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const el = document.querySelector(btn.dataset.copy);
      try {
        await navigator.clipboard.writeText(el.value);
        toast('Copied to clipboard', 'ok');
      } catch { el.select(); document.execCommand && document.execCommand('copy'); toast('Copied', 'ok'); }
    });
  });

  $('#regenKey')?.addEventListener('click', async () => {
    if (!await CFDialog.ask('Make a new stream key?', 'Make a new key', { text: 'The one you have stops working at once: a stream that is running ends, and OBS needs the new one.', keep: 'Keep this one', danger: true })) return;
    try {
      const res = await fetch('/stream/api/key/regenerate', { method: 'POST' });
      const data = await res.json();
      if (!res.ok || !data.ok) throw new Error(data.error || 'Failed');
      $('#streamKey').value = data.streamKey;   // it stays covered: somebody may be watching the screen
      toast('You have a new key. Copy it into OBS.', 'ok');
    } catch (err) { toast(err.message || 'Could not make a new key', 'err'); }
  });

  /* ---------- add-destination form: preset prefill ---------- */
  function applyPreset(key) {
    const p = PLATFORMS[key];
    const urlEl = $('#rtmpUrl'), keyEl = $('#destKey'), help = $('#helpUrl');
    if (!p) return;
    urlEl.value = p.rtmpUrl || '';
    if (p.keyPlaceholder) keyEl.placeholder = p.keyPlaceholder;
    // TikTok and X hand every streamer their own address: nothing to fill in, a line says where to copy it from.
    const hint = $('#addressHint');
    if (hint) { hint.textContent = p.addressHint || ''; hint.style.display = p.addressHint ? '' : 'none'; }
    if (p.helpUrl) { help.href = p.helpUrl; help.style.display = ''; } else { help.style.display = 'none'; }
  }
  $('#platformSel')?.addEventListener('change', (e) => applyPreset(e.target.value));
  if ($('#platformSel')) applyPreset($('#platformSel').value);

  /* ---------- destinations list ---------- */
  let lastDestinations = [];

  function renderDestinations(destinations) {
    lastDestinations = destinations;
    const list = $('#destList'), empty = $('#destEmpty');
    $('#destCount').textContent = destinations.length;
    $('#metaTotal').textContent = destinations.length;
    list.innerHTML = '';
    if (!destinations.length) { empty.style.display = ''; return; }
    empty.style.display = 'none';

    destinations.forEach((d) => {
      const m = metaFor(d.platform);
      const row = document.createElement('div');
      row.className = 'dest-item' + (d.enabled ? '' : ' is-disabled');
      row.dataset.name = d.name;

      const badge = document.createElement('div');
      badge.className = 'platform-icon ' + m.cls;
      badge.innerHTML = m.icon;

      const info = document.createElement('div');
      info.className = 'dest-info';
      const name = document.createElement('div'); name.className = 'dest-name'; name.textContent = d.name;
      const sub = document.createElement('div'); sub.className = 'dest-sub';
      const maskedKey = d.dest_stream_key ? '••••' + String(d.dest_stream_key).slice(-4) : 'no key';   // the server sends no more of it than that
      sub.textContent = labelFor(d.platform) + ' · ' + maskedKey;
      info.append(name, sub);

      const state = document.createElement('span');
      state.className = 'dest-state';
      state.innerHTML = '<span class="dot"></span><span class="lbl">' + (d.enabled ? 'Idle' : 'Off') + '</span>';

      const actions = document.createElement('div');
      actions.className = 'dest-actions';
      const toggle = document.createElement('button');
      toggle.className = 'icon-btn'; toggle.title = d.enabled ? 'Disable' : 'Enable';
      toggle.innerHTML = '<i class="fas ' + (d.enabled ? 'fa-toggle-on' : 'fa-toggle-off') + '"></i>';
      toggle.style.color = d.enabled ? 'var(--accent-green)' : '';
      toggle.onclick = () => patchDest(d.id, { enabled: !d.enabled });
      const del = document.createElement('button');
      del.className = 'icon-btn danger'; del.title = 'Delete';
      del.innerHTML = '<i class="fas fa-trash"></i>';
      del.onclick = () => deleteDest(d.id, d.name);
      // Key editor (static destinations only; dynamic platforms mint a key at go-live)
      const keyBtn = document.createElement('button');
      keyBtn.className = 'icon-btn' + (d.dest_stream_key ? '' : ' needkey');
      keyBtn.title = d.dest_stream_key ? 'Edit stream key' : 'Add stream key';
      keyBtn.innerHTML = '<i class="fas fa-key"></i>';
      keyBtn.onclick = async () => {
        const key = await CFDialog.field((d.dest_stream_key ? 'Replace the stream key of ' : 'Stream key for ') + d.name, 'Save the key', {
          label: labelFor(d.platform) + ' stream key', secret: true, max: 500,
          text: 'It stays covered here, so nobody who watches your screen can read it. Later the list shows only its last four characters.',
        });
        if (key && await patchDest(d.id, { dest_stream_key: key.trim() })) toast('Stream key saved', 'ok');
      };
      if (d.resolution === 'dynamic') actions.append(toggle, del);
      else actions.append(keyBtn, toggle, del);

      row.append(badge, info, state, actions);
      list.appendChild(row);
    });
  }

  async function loadDestinations() {
    try {
      const res = await fetch('/stream/api/destinations');
      if (!res.ok) return;
      const { destinations } = await res.json();
      renderDestinations(destinations || []);
    } catch {}
  }

  async function patchDest(id, body) {
    try {
      const res = await fetch('/stream/api/destinations/' + id, {
        method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
      });
      if (!res.ok) throw new Error((await res.json().catch(() => ({}))).error || 'Could not save that. Try again.');
      await loadDestinations();
      return true;
    } catch (err) { toast(err.message, 'err'); return false; }
  }

  async function deleteDest(id, name) {
    if (!await CFDialog.ask('Delete ' + name + '?', 'Delete the destination', 'Your stream is not sent there any more, and its key is forgotten.')) return;
    try {
      const res = await fetch('/stream/api/destinations/' + id, { method: 'DELETE' });
      if (!res.ok) throw new Error('Delete failed');
      toast('Destination removed', 'ok');
      await loadDestinations();
    } catch (err) { toast(err.message, 'err'); }
  }

  $('#addDest')?.addEventListener('submit', async (e) => {
    e.preventDefault();
    const body = Object.fromEntries(new FormData(e.target));
    try {
      const res = await fetch('/stream/api/destinations', {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || 'Failed to add destination');
      toast('Destination added', 'ok');
      e.target.reset();
      applyPreset($('#platformSel').value);
      await loadDestinations();
    } catch (err) { toast(err.message, 'err'); }
  });

  /* ---------- live status polling ---------- */
  function fmtUptime(ms) {
    const s = Math.floor(ms / 1000);
    const h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60), sec = s % 60;
    return (h ? h + ':' : '') + String(m).padStart(h ? 2 : 1, '0') + ':' + String(sec).padStart(2, '0');
  }

  function applyStatus(s) {
    const pill = $('#livePill'), pillText = $('#livePillText');
    const live = !!s.live;
    pill.classList.toggle('is-live', live);
    pillText.textContent = live ? 'LIVE' : 'Offline';
    $('#metaUptime').textContent = live && s.startedAt ? fmtUptime(Date.now() - s.startedAt) : '—';

    const byName = {};
    (s.destinations || []).forEach((d) => { byName[d.name] = d; });
    $('#metaActive').textContent = (s.destinations || []).filter((d) => d.state === 'live').length;

    document.querySelectorAll('#destList .dest-item').forEach((row) => {
      const st = byName[row.dataset.name];
      const stateEl = row.querySelector('.dest-state');
      const lbl = stateEl.querySelector('.lbl');
      stateEl.classList.remove('s-live', 's-failed', 's-connecting');
      if (!st || !live) { lbl.textContent = row.classList.contains('is-disabled') ? 'Off' : 'Idle'; return; }
      if (st.state === 'live') { stateEl.classList.add('s-live'); lbl.textContent = 'Live'; }
      else if (st.state === 'failed') { stateEl.classList.add('s-failed'); lbl.textContent = 'Not connected, trying again'; }
      else { stateEl.classList.add('s-connecting'); lbl.textContent = 'Connecting'; }
    });
  }

  /* ---------- recent sessions (per-destination results) ---------- */
  const STATE_LABEL = { live: 'Live', connecting: 'Connecting', failed: 'Failed', ended: 'Ended' };

  function el(tag, cls, text) {
    const n = document.createElement(tag);
    if (cls) n.className = cls;
    if (text !== undefined && text !== null) n.textContent = String(text);
    return n;
  }

  function fmtDuration(sec) {
    if (sec === null || sec === undefined) return '';
    const h = Math.floor(sec / 3600), m = Math.floor((sec % 3600) / 60), s = sec % 60;
    return h ? `${h}h ${m}m` : (m ? `${m}m ${s}s` : `${s}s`);
  }

  function renderSessions(sessions) {
    const list = $('#sessionList'), empty = $('#sessionEmpty');
    if (!list) return;
    list.replaceChildren();
    if (empty) empty.style.display = sessions.length ? 'none' : '';
    for (const s of sessions) {
      const item = el('div', 'session-item');
      const head = el('div', 'session-head');
      head.append(el('span', 'session-when', s.startedAt ? new Date(s.startedAt).toLocaleString() : 'Session'));
      const meta = s.status === 'active' && !s.endedAt ? 'In progress'
        : (s.status === 'error' ? 'Did not start' : (s.durationSeconds !== null && s.durationSeconds !== undefined ? fmtDuration(s.durationSeconds) : 'Ended'));
      head.append(el('span', 'session-meta', meta));
      item.append(head);
      if (s.error) item.append(el('div', 'session-error', s.error));
      const ul = el('ul', 'session-targets');
      for (const d of s.destinations || []) {
        const li = el('li', 'session-target');
        const state = el('span', 'dest-state s-' + (STATE_LABEL[d.state] ? d.state : 'ended'));
        state.append(el('span', 'dot'), el('span', 'lbl', STATE_LABEL[d.state] || d.state));
        const name = el('span', 'session-target-name', d.name || d.platform || 'Destination');
        if (d.name && d.platform) name.title = d.platform;
        if (d.lastError) name.append(el('span', 'session-target-error', d.lastError));
        li.append(state, name);
        ul.append(li);
      }
      if (!(s.destinations || []).length) ul.append(el('li', 'session-meta', 'No destination results were recorded for this session.'));
      item.append(ul);
      list.append(item);
    }
  }

  async function loadSessions() {
    try {
      const res = await fetch('/stream/api/sessions');
      if (!res.ok) return;
      const data = await res.json();
      renderSessions(Array.isArray(data.sessions) ? data.sessions : []);
    } catch {}
  }

  // Refresh the sessions list when a stream starts or ends, and every 15s while live.
  let wasLive = null, liveTicks = 0;
  async function pollStatus() {
    try {
      const res = await fetch('/stream/api/status');
      if (!res.ok) return;
      const s = await res.json();
      applyStatus(s);
      const live = !!s.live;
      if (wasLive !== null && live !== wasLive) setTimeout(loadSessions, 1500);
      else if (live && ++liveTicks % 8 === 0) loadSessions();
      wasLive = live;
    } catch {}
  }

  loadDestinations();
  loadSessions();
  pollStatus();
  setInterval(pollStatus, 2000);

  /* ---------- Add-Platform chooser ---------- */
  const addBtn = document.getElementById('addPlatformBtn');
  const menu = document.getElementById('connectMenu');
  addBtn?.addEventListener('click', () => { menu.hidden = !menu.hidden; });
  document.addEventListener('click', (e) => { if (menu && !menu.hidden && !menu.contains(e.target) && e.target !== addBtn) menu.hidden = true; });
  document.getElementById('manualOpt')?.addEventListener('click', () => { menu.hidden = true; document.getElementById('addDest')?.scrollIntoView({ behavior: 'smooth' }); });

  /* ---------- disconnect a connected account ---------- */
  document.querySelectorAll('[data-disconnect]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const platform = btn.dataset.disconnect;
      if (!await CFDialog.ask('Disconnect ' + labelFor(platform) + '?', 'Disconnect', 'The destinations that came with it are removed too.')) return;
      try {
        const res = await fetch('/stream/api/connections/' + platform, { method: 'DELETE' });
        if (!res.ok) throw new Error('Disconnect failed');
        toast('Disconnected ' + platform, 'ok');
        setTimeout(() => location.reload(), 600);
      } catch (err) { toast(err.message || 'Disconnect failed', 'err'); }
    });
  });

  /* ---------- "Message me when a destination stops getting my stream" ---------- */
  const tellMe = document.getElementById('tellMe');
  if (tellMe) tellMe.addEventListener('change', async () => {
    const on = tellMe.checked, note = document.getElementById('tellMeStatus');
    tellMe.disabled = true;
    try {
      const res = await fetch('/api/me/preferences', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ restreamMessages: on }) });
      if (!res.ok) throw new Error((await res.json().catch(() => ({}))).error || 'Could not save');
      note.textContent = on ? '(on)' : '(off)';
    } catch (err) { tellMe.checked = !on; note.textContent = ''; toast(err.message || 'Could not save', 'err'); }
    tellMe.disabled = false;
  });

  /* ---------- One-time notice from OAuth round-trip ---------- */
  (function notice() {
    const p = new URLSearchParams(location.search);
    const ok = p.get('ok'), err = p.get('error'), platform = p.get('platform') || '';
    if (ok === 'connected') toast(`Connected ${platform} — destination added`, 'ok');
    else if (ok === 'connected_need_key') toast(`Connected ${platform} — paste your stream key on the new destination`, 'info');
    else if (ok === 'connected_dynamic') toast(`Connected ${platform} — it'll go live automatically when you start streaming`, 'ok');
    else if (err === 'platform_coming_soon') toast('That platform is coming soon', 'info');
    else if (err) toast('Could not connect: ' + err.replace(/_/g, ' '), 'err');
    if (ok || err) history.replaceState({}, '', '/stream');
  })();
})();
