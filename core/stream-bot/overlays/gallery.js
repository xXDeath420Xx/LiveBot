/*
 * Stream bot overlays, wave 3 (W3.10, W33): ready-made looks. A look is a named set of style settings (font, colours,
 * background panel, position, sizes) for one overlay type; applying it keeps everything else (text, sources, targets, alerts'
 * wording, media). Replaces the StreamElements / Streamlabs theme galleries for CertiFried's own overlay types. Pure.
 *
 *   LOOKS                       { [type]: [{ key, label, description, style }] }
 *   looksFor(type)              → [{ key, label, description }]
 *   applyLook(type, config, key) → the config with the look's style laid over it, or null for an unknown look
 * The result still goes through config.js validateConfig before it is saved.
 * Tested in tests/stream-bot-wave3.test.js.
 */
const PANEL_DARK = { plate: 'solid', textColor: '#f4f4f5' };
const CLEAN = { plate: 'none', textColor: '#ffffff' };
const SOFT = { plate: 'soft', textColor: '#ffffff' };

const BASE = [
    { key: 'clean', label: 'Clean', description: 'No panel, white text with a shadow. Sits on any scene.', style: { ...CLEAN, font: 'system', accentColor: '#b4e04f' } },
    { key: 'panel', label: 'Dark panel', description: 'A solid dark card, easy to read over busy gameplay.', style: { ...PANEL_DARK, font: 'system', accentColor: '#9bd4ff' } },
    { key: 'neon', label: 'Neon', description: 'Soft panel with a bright pink accent.', style: { ...SOFT, font: 'bahnschrift', accentColor: '#ff4fd8', barColor: '#ff4fd8' } },
    { key: 'warm', label: 'Warm', description: 'Soft panel, amber accent, a serif font.', style: { ...SOFT, font: 'georgia', accentColor: '#f2c94c', barColor: '#e8833a' } },
    { key: 'mono', label: 'Terminal', description: 'Monospaced text and a green accent on a solid panel.', style: { ...PANEL_DARK, font: 'mono', accentColor: '#3ddc84', barColor: '#3ddc84' } },
];
const TYPES = ['chat', 'events', 'goal', 'counter', 'train', 'tipjar', 'poll', 'labels', 'viewers', 'heartrate', 'boss', 'sponsors', 'clock', 'front', 'leaderboard'];

export const LOOKS = Object.freeze(Object.fromEntries([
    ...TYPES.map((t) => [t, BASE]),
    ['alerts', BASE.map((l) => ({ ...l, style: { general: l.style } }))],
]));

export const looksFor = (type) => (LOOKS[type] || []).map(({ key, label, description }) => ({ key, label, description }));

export function applyLook(type, config, key) {
    const look = (LOOKS[type] || []).find((l) => l.key === key);
    if (!look) return null;
    const out = JSON.parse(JSON.stringify(config || {}));
    for (const [k, v] of Object.entries(look.style)) {
        if (v && typeof v === 'object' && !Array.isArray(v)) out[k] = { ...(out[k] || {}), ...v };
        else if (k === 'barColor' && out.barColor === undefined) continue;   // only types that have a bar
        else out[k] = v;
    }
    return out;
}

export default { LOOKS, looksFor, applyLook };
