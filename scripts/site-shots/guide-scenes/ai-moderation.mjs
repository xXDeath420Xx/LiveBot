// Screenshot for the ai-moderation guide: dashboard/views/partials/manage/ai-moderation.ejs. The page loads its state from
// GET /api/guilds/:id/ai-moderation (dashboard/routes/api/features/ai-moderation.js); the answer below has the same shape and no catches.
import L from '../../../core/ai-moderation-logic.js';

export default async function ({ manage, ctx }) {
    const actions = Object.fromEntries(L.CATEGORIES.map((c) => [c, 'log']));
    Object.assign(actions, { scam: 'timeout', malicious_link: 'timeout', spam_bot: 'delete' });
    ctx.stub(/^\/api\/guilds\/\d+\/ai-moderation\/?$/, () => ({
        actor: { canConfigure: true, canReview: true },
        config: { enabled: true, actions, cloudSetting: 'deny', cloudAllowed: false, shareNetwork: true, shareChosen: true, useNetwork: true, scanImages: true, dailyCap: L.DEFAULT_DAILY_CAP, minConfidence: L.DEFAULT_MIN_CONFIDENCE, timeoutMinutes: 60 },
        migrated: true,
        categories: L.CATEGORIES.map((id) => ({ id, label: L.CATEGORY_LABEL[id], max: L.MAX_ACTION[id] })),
        actions: L.ACTIONS.map((id) => ({ id, label: L.ACTION_LABEL[id] })),
        catches: [], report: { ai: [], older: [], caughtByWeek: {} }, signals: [], usage: { today: {} }, autoEnforce: null,
        providers: { triage: [{ model: 'small model' }], escalate: [{ model: 'large model' }], cloud: { configured: false } },
    }));
    manage('ai-moderation-page', 'ai-moderation', {}, {
        alt: 'AI moderation, what happens for each category: scams and bad links are deleted with a timeout, spam bots deleted, everything else posts a card for moderators.',
        guides: ['ai-moderation'], height: 900,
        prepare: { fn: async () => {
            await new Promise((r) => setTimeout(r, 500));
            const h = [...document.querySelectorAll('h2')].find((x) => /What happens for each category/.test(x.textContent));
            window.scrollTo(0, Math.max(0, h.getBoundingClientRect().top + window.scrollY - 90));
            document.querySelectorAll('.cf-toasts').forEach((n) => { n.style.display = 'none'; });
        } },
    });
}
