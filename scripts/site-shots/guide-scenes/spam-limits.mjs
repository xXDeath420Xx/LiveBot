// Screenshot for the spam-limits guide: the Spam limits page, a generated settings page (core/feature-config-spec.js 'automod-spam')
// switched on with its own default limits.
import { FEATURE_SPECS } from '../../../core/feature-config-spec.js';

export default async function ({ manage, ctx }) {
    const s = FEATURE_SPECS['automod-spam'];
    ctx.stub(/^\/api\/guilds\/\d+\/feature-config\/automod-spam$/, () => ({
        success: true, config: { ...Object.fromEntries(s.fields.map((f) => [f.key, f.default ?? null])), enabled: 1, action: 'mute' }, rows: [],
        spec: { key: 'automod-spam', label: s.label, icon: s.icon, iconPack: s.iconPack || 'fas', colour: s.colour, blurb: s.blurb, commands: s.commands || [], category: s.category || null, note: s.note || null,
            fields: s.fields.map((f) => ({ ...f, wired: f.wired !== false })), hasList: false, listTitle: null, listLabels: null },
    }));
    manage('spam-limits-page', 'automod-spam', {}, {
        alt: 'The Spam limits page: at most 5 messages in 10 seconds, 5 mentions, 15 emoji in a row and 10 repeats of a character; more than that is deleted with a timeout.',
        guides: ['spam-limits'], height: 940, scrollTo: '.cf-section, .cf-rows',
    });
}
