// Screenshot for the server-tune-up guide: dashboard/views/partials/manage/tune-up.ejs. The scan's answer (GET /api/guilds/:id/tune-up/scan) is
// invented; titles and reasons are worded as core/tune-up/tune-up-logic.js words them.
export default async function ({ manage, ctx, demo }) {
    const { channels, D } = demo;
    const f = (id, severity, title, reason, evidence, extra = {}) => ({ id, fp: id, kind: extra.kind || 'other', severity, recommended: true, ownerOnly: false, blocked: null, title, target: null, before: {}, after: {}, reason, evidence, ...extra });
    ctx.stub(/^\/api\/guilds\/\d+\/tune-up\/scan$/, () => ({
        findings: [
            f('everyone', 'high', 'Stop @everyone from pinging @everyone and @here', 'Any member can alert the whole server at once.', ['1,284 members']),
            f('verify', 'medium', 'Require a verified email to chat', 'Throwaway accounts without an email can write as soon as they join.', ['Changes one server setting'], { kind: 'verification_level', before: { value: 0 }, after: { value: 1 } }),
            f('quiet', 'low', 'Archive #old-projects', 'Nobody has written here for 90 days.', ['0 messages in 90 days', 'Counted since August'], { kind: 'archive_channel', before: { parentName: 'Community' }, after: { parentName: 'Archive' } }),
            f('role', 'low', 'Delete the role Beta testers', 'No member has it, and nothing in the bot\'s settings uses it.', ['0 members']),
        ],
        notes: [], summary: { scannedAt: D(2026, 11, 18, 19, 42).toISOString(), activityDays: 90, auditDays: 45, channels: channels.length, roles: demo.roles.length }, isOwner: true,
        settings: { weekly: false, channelId: null, lastScanAt: null }, channels: channels.map((c) => ({ id: c.id, name: c.name })),
    }));
    manage('server-tune-up-page', 'tune-up', {}, {
        alt: 'Server tune-up with four suggestions, each with its reason and evidence, under Security, Protection and Tidying, and an Apply button.',
        guides: ['server-tune-up'], height: 900,
        prepare: { fn: async () => {
            await new Promise((r) => setTimeout(r, 600));
            const h = [...document.querySelectorAll('h2')].find((x) => /Suggested changes/.test(x.textContent));
            window.scrollTo(0, Math.max(0, h.getBoundingClientRect().top + window.scrollY - 90));
            document.querySelectorAll('.cf-toasts').forEach((n) => { n.style.display = 'none'; });
        } },
    });
}
