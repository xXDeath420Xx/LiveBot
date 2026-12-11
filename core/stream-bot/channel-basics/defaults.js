/*
 * Wave A (2026-11-23): the channel bot's ready-made commands. They live in the channel bot's built-in command system
 * (services/certifried-bot/command-registry.js, tokes_global_command_config + tokes_channel_commands), the home the gap
 * analysis picked, so there is no third command system: each is a built-in row (migration 503) with a handler here.
 *
 *   !uptime      how long the stream has been live                                    Twitch, Kick, YouTube*
 *   !game        the category; a mod or the streamer can type !game <name> to change it        Twitch, Kick
 *   !title       the title; a mod or the streamer can type !title <text> to change it          Twitch, Kick
 *   !followage   how long the viewer (or a named viewer) has followed                  Twitch only: GET /helix/channels/followers
 *                with broadcaster_id + user_id on the streamer's own grant (moderator:read:followers). Never user:read:follows.
 *   !accountage  how old the viewer's (or a named viewer's) account is                 Twitch only (GET /helix/users, app token)
 *   !redeems     how many times the viewer redeemed a channel point reward, or their top rewards   Twitch only (core/twitch-redemption-counts.js)
 *   !lurk        a friendly line for viewers who are watching quietly                  everywhere
 *   !commands    the commands this channel answers, and the public page when it is on  everywhere
 *   (!so already existed: services/certifried-bot/commands/shoutout.js)
 *   *YouTube chat is read by the stream bot, not the channel bot, so these answer on Twitch and Kick.
 *
 * Unlike the older built-ins these start OFF in every channel: they answer only once the channel has a tokes_channel_commands row
 * with is_enabled = 1 ("Add the starter set" or a switch on /studio/web/commands), so a channel that already runs another bot with
 * !uptime does not suddenly get two answers. Each can be switched off, renamed (custom_name), given aliases, a cooldown, mods
 * only, and its own reply text with the {{variables}} below.
 *
 * Kick: the public API has no follow dates and no account creation date, so !followage and !accountage say so in chat.
 * Missing grant or scope: the reply says what to reconnect (the streamer reads chat too); nothing fails silently.
 *
 *   DEFAULT_COMMANDS                         the rows and their default reply text
 *   DEFAULT_KEYS                             Set of their command keys
 *   renderReply(template, vars)              {{name}} → value for the variables a default knows
 *   BASE_REPLY_VARS, templateVars(t)         the variables every handler fills; the {{variables}} a template uses
 *   PLAIN_DEFAULTS                           replyOnly keys whose default reply has no live data (only {{username}}): lurk
 *   formatAge(fromMs, toMs)                  '2 years, 3 months'
 *   makeDefaultHandlers(deps)                { uptime, game, title, followage, accountage, lurk, commands, … redeems } (command-handler ctx)
 *   TWITCH_ONLY_DEFAULTS                     Set of the commands the Kick starter set skips (followage, accountage, redeems)
 *
 * Tested in tests/wave-a-defaults.test.js with fakes (no chat, no Twitch).
 */
import { formatUptime } from '../stream-info.js';
import { matchReward } from '../../twitch-redemption-counts.js';

export const DEFAULT_COMMANDS = Object.freeze([
    { key: 'uptime', aliases: [], category: 'utility', cooldown: 10, modOnly: false, description: 'How long the stream has been live',
        reply: '{{channel_name}} has been live for {{uptime}}.', offline: '{{channel_name}} is not live right now.' },
    { key: 'game', aliases: ['category'], category: 'utility', cooldown: 10, modOnly: false, description: 'The category now; mods can type !game <name> to change it',
        reply: '{{channel_name}} is in {{game}}.', changed: 'Category changed to {{game}}.' },
    { key: 'title', aliases: [], category: 'utility', cooldown: 10, modOnly: false, description: 'The stream title; mods can type !title <text> to change it',
        reply: 'Title: {{title}}', changed: 'Title changed to: {{title}}' },
    { key: 'followage', aliases: ['followtime'], category: 'utility', cooldown: 10, modOnly: false, description: 'How long a viewer has followed (Twitch)',
        reply: '{{target}} has followed {{channel_name}} for {{followage}}.', none: '{{target}} does not follow {{channel_name}}.' },
    { key: 'accountage', aliases: ['created'], category: 'utility', cooldown: 10, modOnly: false, description: 'How old a viewer\'s account is (Twitch)',
        reply: '{{target}} made their account {{accountage}} ago.' },
    // replyOnly: the handler does nothing but render and send its reply (the import may carry an old bot's reply into it).
    { key: 'lurk', aliases: [], category: 'fun', cooldown: 30, modOnly: false, replyOnly: true, description: 'Tell chat you are watching quietly',
        reply: '{{username}} is lurking. Enjoy the stream, and thanks for being here.' },
    { key: 'commands', aliases: ['cmds'], category: 'utility', cooldown: 15, modOnly: false, description: 'The commands this channel answers',
        reply: 'Commands: {{list}}', withPage: 'Commands: {{list}} · All of them: {{page_url}}' },
    // Wave G fun defaults pack (gap #63; rows from migration 510). Off until switched on, like the ones above.
    { key: '8ball', aliases: ['eightball', 'ask8'], category: 'fun', cooldown: 10, modOnly: false, description: 'Ask the magic 8-ball a yes or no question',
        reply: '{{username}}, the 8-ball says: {{answer}}', ask: 'Ask it a yes or no question, like this: !8ball Will it rain tomorrow?' },
    { key: 'lovemeter', aliases: ['love'], category: 'fun', cooldown: 10, modOnly: false, description: 'How much two people love each other (just for fun)',
        reply: '{{username}} and {{target}}: {{percent}}% love.' },
    // alsoDoes: what it does besides replying, for the import's reason when it does not copy an old bot's reply.
    { key: 'vanish', aliases: ['selftimeout'], category: 'fun', cooldown: 30, modOnly: false, alsoDoes: 'times the viewer out', description: 'Time yourself out for a moment to clear your messages (Twitch)',
        reply: '{{username}} vanished in a puff of smoke.' },
    { key: 'winner', aliases: ['randomchatter'], category: 'fun', cooldown: 10, modOnly: true, description: 'Pick a random viewer who chatted recently (mods)',
        reply: 'And the winner is… {{winner}}!', none: 'Nobody else has chatted in the last 15 minutes.' },
    { key: 'emotes', aliases: [], category: 'fun', cooldown: 30, modOnly: false, description: 'This channel\'s own emotes (Twitch)',
        reply: '{{channel_name}}\'s emotes: {{list}}', none: '{{channel_name}} has no channel emotes yet.' },
    // Per-viewer channel point redemption counts (migration 529 row). Off until switched on, Twitch only.
    { key: 'redeems', aliases: [], category: 'utility', cooldown: 10, modOnly: false, description: 'How many times you redeemed a channel point reward (Twitch)',
        reply: '{{username}} has redeemed {{reward}} {{times}} in the last year.',
        zero: '{{username}} has not redeemed {{reward}} in the last year.',
        top: '{{username}}\'s top rewards this year: {{list}}',
        nothing: '{{username}} has not redeemed any channel point rewards here in the last year.',
        noData: 'CertiFried has no channel point redemptions recorded for {{channel_name}} yet.',
        noMatch: 'There is no reward called "{{args}}" here.',
        which: 'Which reward? {{list}}' },
]);
/** Commands that only exist on Twitch (Kick has no follow dates, account dates or channel points for bots). The Kick starter set skips them. */
export const TWITCH_ONLY_DEFAULTS = new Set(['followage', 'accountage', 'redeems']);
/** The 8-ball's own answers (a channel can replace them: its reply text with answers separated by |). Original wording. */
export const EIGHT_BALL_ANSWERS = Object.freeze([
    'Yes, without a doubt.', 'It looks that way.', 'Signs point to yes.', 'Count on it.', 'Most likely.', 'Yes.',
    'Ask again after a snack.', 'The fog is too thick to tell.', 'Better not say yet.', 'Concentrate and ask again.',
    'Do not count on it.', 'The stars say no.', 'Very doubtful.', 'No.', 'Not in this timeline.',
]);
/** The love meter: the same pair gets the same answer all day (UTC), so asking twice does not change it. Just for fun. */
export function lovePercent(a, b, day) {
    const pair = [String(a || '').toLowerCase(), String(b || '').toLowerCase()].sort().join('|');
    let h = 2166136261;
    for (const ch of `${pair}#${day}`) { h ^= ch.codePointAt(0); h = Math.imul(h, 16777619) >>> 0; }
    return h % 101;
}
export const DEFAULT_KEYS = new Set(DEFAULT_COMMANDS.map((c) => c.key));
export const defaultByKey = (k) => DEFAULT_COMMANDS.find((c) => c.key === k) || null;

/** The {{variables}} a default reply may use (besides the channel bot's own {{username}}, {{channel_name}} …). */
export const REPLY_VARS = Object.freeze(['username', 'channel_name', 'target', 'uptime', 'game', 'title', 'followage', 'accountage', 'list', 'page_url', 'args', 'answer', 'percent', 'winner', 'reward', 'count', 'times']);

/** The {{variables}} every ready-made handler fills (base(ctx) in makeDefaultHandlers), whatever the command. */
export const BASE_REPLY_VARS = Object.freeze(['username', 'channel_name', 'target', 'args']);
/** The {{variables}} a template uses, lower case, each once. */
export const templateVars = (template) => [...new Set([...String(template ?? '').matchAll(/\{\{(\w+)\}\}/g)].map((m) => m[1].toLowerCase()))];
/**
 * Ready-made commands that only send their reply (marked replyOnly: the handler renders and sends it, nothing else) and whose
 * default reply has no live data (no variable other than {{username}}): today lurk. The stream bot import
 * (core/stream-bot/import/mapper.js) carries an old bot's reply for one of these into its custom_response. !vanish is not one:
 * it also times the viewer out.
 */
export const PLAIN_DEFAULTS = Object.freeze(DEFAULT_COMMANDS.filter((d) => d.replyOnly === true && templateVars(d.reply).every((v) => v === 'username')).map((d) => d.key));

export function renderReply(template, vars) {
    return String(template ?? '').replace(/\{\{(\w+)\}\}/g, (m, name) => {
        const v = vars[String(name).toLowerCase()];
        return v === undefined || v === null ? m : String(v);
    }).slice(0, 500);
}

export function formatAge(fromMs, toMs) {
    const days = Math.max(0, Math.floor((toMs - fromMs) / 86_400_000));
    if (days < 1) return 'less than a day';
    const y = Math.floor(days / 365);
    const mo = Math.floor((days % 365) / 30);
    const d = (days % 365) % 30;
    const part = (n, w) => (n ? `${n} ${w}${n === 1 ? '' : 's'}` : null);
    return [part(y, 'year'), part(mo, 'month'), y ? null : part(d, 'day')].filter(Boolean).join(', ') || 'less than a day';
}

const LOGIN = /^@?[a-zA-Z0-9_]{1,25}$/;

/**
 * @param {object} deps
 *   streamInfo({ platform, channelId })              → { live, title, category, startedAt } | null
 *   profileFor(platform, channelId)                  → profile id that linked the channel | null
 *   setTitle({ platform, channelId, profileId, text })     → { title }   (throws with .code missing_scope / no_grant / …)
 *   setCategory({ platform, channelId, profileId, text })  → { name }
 *   followedAt({ profileId, userId, channelId })                → ISO string | null   (throws .code missing_scope / no_grant)
 *   twitchUser(loginOrId)                            → { id, login, display_name, created_at } | null   (app token)
 *   listCommands(channelRowId, prefix)               → ['!uptime', '!lurk', …]
 *   pageUrl(platform, channelId)                     → the public page address when it is on | null
 *   timeoutUser({ platform, channelId, profileId, userId, seconds, reason })   → { ok, error }   (!vanish; Twitch)
 *   recentChatters(channelRowId, minutes)            → [{ id, name }] who chatted recently (!winner)
 *   channelEmotes(platform, channelId)               → ['emoteName', …] (!emotes; Twitch, app token)
 *   redemptionRewards(channelId, { days })           → [{ reward_id, title, kind, total, last_at }] (!redeems; core/twitch-redemption-counts.js)
 *   viewerRedemptions(channelId, { userId, login }, { rewardId, days, limit }) → [{ reward_id, title, count, last_at }] (!redeems)
 *   now(), rng()
 */
export function makeDefaultHandlers(deps) {
    const now = deps.now || (() => Date.now());
    const rng = deps.rng || Math.random;
    const def = (key) => defaultByKey(key);
    const tmpl = (ctx, key, field = 'reply') => (field === 'reply' && ctx.commandConfig?.response) || def(key)[field] || def(key).reply;
    // BASE_REPLY_VARS lists these keys: keep the two the same (the import relies on it).
    const base = (ctx) => ({ username: ctx.username, channel_name: ctx.channelName || ctx.channel?.channel_name || '', target: ctx.username, args: (ctx.args || []).join(' ') });
    const say = (ctx, text) => ctx.reply(String(text).slice(0, 500));
    const canEdit = (ctx) => !!(ctx.isBroadcaster || ctx.isMod);
    const grantWords = (err, what) => {
        if (err?.code === 'missing_scope') return `${what} needs the streamer to reconnect Twitch on CertiFried (Connections, Re-approve).`;
        if (err?.code === 'no_grant' || err?.code === 'no_profile') return `${what} needs the streamer to connect Twitch for the stream bot on CertiFried (Connections).`;
        if (err?.code === 'needs_reauth') return `${what} needs the streamer to reconnect Twitch on CertiFried: Twitch stopped accepting the old sign-in.`;
        if (err?.scope && err?.href) return String(err.message || `${what} needs the Kick channel bot sign-in.`).slice(0, 200);
        return `${what} did not work just now: ${String(err?.message || 'try again in a minute').slice(0, 160)}`;
    };
    const info = (ctx) => deps.streamInfo({ platform: ctx.platform, channelId: String(ctx.channelId) }).catch(() => null);

    async function change(ctx, key, kind) {
        const text = (ctx.args || []).join(' ').trim();
        const profileId = await deps.profileFor(ctx.platform, String(ctx.channelId)).catch(() => null);
        if (!profileId) return say(ctx, grantWords({ code: 'no_profile' }, kind === 'title' ? 'Changing the title' : 'Changing the category'));
        try {
            const r = kind === 'title'
                ? await deps.setTitle({ platform: ctx.platform, channelId: String(ctx.channelId), profileId, text })
                : await deps.setCategory({ platform: ctx.platform, channelId: String(ctx.channelId), profileId, text });
            return say(ctx, renderReply(def(key).changed, { ...base(ctx), title: r.title || text, game: r.name || text }));
        } catch (err) {
            return say(ctx, grantWords(err, kind === 'title' ? 'Changing the title' : 'Changing the category'));
        }
    }

    /** The named viewer of !followage / !accountage, or the viewer who typed it. */
    async function targetOf(ctx) {
        const a = String(ctx.args?.[0] || '').trim();
        if (!a || !LOGIN.test(a)) return { id: String(ctx.userId), name: ctx.username, self: true };
        const login = a.replace(/^@/, '').toLowerCase();
        if (login === String(ctx.username || '').toLowerCase()) return { id: String(ctx.userId), name: ctx.username, self: true };
        const u = await deps.twitchUser(login).catch(() => null);
        return u ? { id: String(u.id), name: u.display_name || u.login, self: false, user: u } : { missing: login };
    }

    return {
        async uptime(ctx) {
            const i = await info(ctx);
            if (!i) return say(ctx, `CertiFried could not read the stream just now. Try again in a minute.`);
            const vars = { ...base(ctx), uptime: i.live ? formatUptime(i.startedAt, now()) : 'offline', title: i.title, game: i.category };
            return say(ctx, renderReply(i.live ? tmpl(ctx, 'uptime') : def('uptime').offline, vars));
        },
        async game(ctx) {
            if (ctx.args?.length && canEdit(ctx)) return change(ctx, 'game', 'category');
            const i = await info(ctx);
            if (!i) return say(ctx, 'CertiFried could not read the stream just now. Try again in a minute.');
            return say(ctx, renderReply(tmpl(ctx, 'game'), { ...base(ctx), game: i.category || 'no category', title: i.title }));
        },
        async title(ctx) {
            if (ctx.args?.length && canEdit(ctx)) return change(ctx, 'title', 'title');
            const i = await info(ctx);
            if (!i) return say(ctx, 'CertiFried could not read the stream just now. Try again in a minute.');
            return say(ctx, renderReply(tmpl(ctx, 'title'), { ...base(ctx), title: i.title || '(no title)', game: i.category }));
        },
        async followage(ctx) {
            if (ctx.platform !== 'twitch') return say(ctx, 'Kick does not share follow dates with bots, so !followage only works on Twitch.');
            const t = await targetOf(ctx);
            if (t.missing) return say(ctx, `There is no Twitch user called ${t.missing}.`);
            if (String(t.id) === String(ctx.channelId)) return say(ctx, `${t.name} is the streamer.`);
            const profileId = await deps.profileFor('twitch', String(ctx.channelId)).catch(() => null);
            if (!profileId) return say(ctx, grantWords({ code: 'no_profile' }, '!followage'));
            let at;
            try { at = await deps.followedAt({ profileId, userId: t.id, channelId: String(ctx.channelId) }); } catch (err) { return say(ctx, grantWords(err, '!followage')); }
            const vars = { ...base(ctx), target: t.name };
            if (!at) return say(ctx, renderReply(def('followage').none, vars));
            return say(ctx, renderReply(tmpl(ctx, 'followage'), { ...vars, followage: formatAge(new Date(at).getTime(), now()) }));
        },
        async accountage(ctx) {
            if (ctx.platform !== 'twitch') return say(ctx, 'Kick does not share account creation dates with bots, so !accountage only works on Twitch.');
            const t = await targetOf(ctx);
            if (t.missing) return say(ctx, `There is no Twitch user called ${t.missing}.`);
            const u = t.user || await deps.twitchUser(String(t.id)).catch(() => null);
            if (!u?.created_at) return say(ctx, 'CertiFried could not look that account up just now. Try again in a minute.');
            return say(ctx, renderReply(tmpl(ctx, 'accountage'), { ...base(ctx), target: t.name, accountage: formatAge(new Date(u.created_at).getTime(), now()) }));
        },
        async lurk(ctx) {
            return say(ctx, renderReply(tmpl(ctx, 'lurk'), base(ctx)));
        },
        // ── Wave G fun defaults pack ──
        async '8ball'(ctx) {
            if (!(ctx.args || []).join(' ').trim()) return say(ctx, def('8ball').ask);
            // A channel's own reply text with answers separated by | replaces the built-in answers; any other text is the template.
            const own = String(ctx.commandConfig?.response || '');
            const answers = own.includes('|') ? own.split('|').map((x) => x.trim()).filter(Boolean).slice(0, 50) : EIGHT_BALL_ANSWERS;
            const answer = answers[Math.min(answers.length - 1, Math.floor(rng() * answers.length))];
            return say(ctx, renderReply(own && !own.includes('|') ? own : def('8ball').reply, { ...base(ctx), answer }));
        },
        async lovemeter(ctx) {
            const a = String(ctx.args?.[0] || '').trim().replace(/^@/, '');
            const target = a && LOGIN.test(a) ? a : (ctx.channelName || ctx.channel?.channel_name || 'the stream');
            const percent = lovePercent(ctx.username, target, new Date(now()).toISOString().slice(0, 10));
            return say(ctx, renderReply(tmpl(ctx, 'lovemeter'), { ...base(ctx), target, percent }));
        },
        async vanish(ctx) {
            if (ctx.platform !== 'twitch') return say(ctx, 'On Kick a timeout lasts at least a minute, so !vanish only works on Twitch.');
            if (ctx.isBroadcaster || ctx.isMod) return say(ctx, `${ctx.username}, Twitch does not let bots time out moderators or the streamer.`);
            if (typeof deps.timeoutUser !== 'function') return say(ctx, '!vanish is not available right now.');
            const profileId = await deps.profileFor('twitch', String(ctx.channelId)).catch(() => null);
            if (!profileId) return say(ctx, grantWords({ code: 'no_profile' }, '!vanish'));
            const r = await deps.timeoutUser({ platform: 'twitch', channelId: String(ctx.channelId), profileId, userId: String(ctx.userId), seconds: 1, reason: 'Asked to vanish (!vanish)' }).catch((err) => ({ ok: false, error: err }));
            if (!r?.ok) return say(ctx, grantWords(r?.error && typeof r.error === 'object' ? r.error : { message: r?.error }, '!vanish'));
            return say(ctx, renderReply(tmpl(ctx, 'vanish'), base(ctx)));
        },
        async winner(ctx) {
            let seen = [];
            try { seen = (await deps.recentChatters?.(ctx.channel?.id, 15)) || []; } catch { seen = []; }
            const list = seen.filter((u) => u && String(u.id) !== String(ctx.channelId) && String(u.id) !== String(ctx.userId));
            if (!list.length) return say(ctx, def('winner').none);
            const w = list[Math.min(list.length - 1, Math.floor(rng() * list.length))];
            return say(ctx, renderReply(tmpl(ctx, 'winner'), { ...base(ctx), winner: `@${w.name}` }));
        },
        async emotes(ctx) {
            if (ctx.platform !== 'twitch') return say(ctx, 'Kick does not list channel emotes for bots, so !emotes only works on Twitch.');
            const names = await (deps.channelEmotes?.('twitch', String(ctx.channelId)) || Promise.resolve(null)).catch(() => null);
            if (names == null) return say(ctx, 'CertiFried could not read the emotes just now. Try again in a minute.');
            if (!names.length) return say(ctx, renderReply(def('emotes').none, base(ctx)));
            let shown = names.slice(0, 60).join(' ');
            while (shown.length > 420 && shown.includes(' ')) shown = shown.slice(0, shown.lastIndexOf(' '));
            return say(ctx, renderReply(tmpl(ctx, 'emotes'), { ...base(ctx), list: `${shown}${shown.split(' ').length < names.length ? ' …' : ''}` }));
        },
        async redeems(ctx) {
            if (ctx.platform !== 'twitch') return say(ctx, 'Channel points are a Twitch feature, so !redeems only works on Twitch.');
            const d = def('redeems');
            const channelId = String(ctx.channelId);
            // The viewer is the platform user id; the login is only a fallback for old rows, and only when the name is a plain login (not a display name with spaces or symbols).
            const login = LOGIN.test(String(ctx.username || '')) ? String(ctx.username).replace(/^@/, '').toLowerCase() : null;
            const who = { userId: ctx.userId ? String(ctx.userId) : null, login };
            const days = 365;
            const vars = { ...base(ctx), channel_name: ctx.channelName || ctx.channel?.channel_name || '' };
            let rewards;
            try { rewards = await deps.redemptionRewards(channelId, { days }); } catch { return say(ctx, 'CertiFried could not read the redemptions just now. Try again in a minute.'); }
            if (!rewards?.length) return say(ctx, renderReply(d.noData, vars));
            try {
                const query = (ctx.args || []).join(' ').trim();
                if (!query) {
                    const rows = await deps.viewerRedemptions(channelId, who, { days, limit: 3 });
                    if (!rows?.length) return say(ctx, renderReply(d.nothing, vars));
                    return say(ctx, renderReply(d.top, { ...vars, list: rows.slice(0, 3).map((r) => `${r.title} (${r.count})`).join(', ') }));
                }
                const m = matchReward(rewards, query);
                if (m.none) return say(ctx, renderReply(d.noMatch, { ...vars, args: query.slice(0, 60) }));
                if (m.ambiguous) return say(ctx, renderReply(d.which, { ...vars, list: m.ambiguous.slice(0, 4).map((r) => r.title).join(' · ') }));
                const rows = await deps.viewerRedemptions(channelId, who, { rewardId: m.reward.reward_id, days, limit: 1 });
                const count = Number(rows?.[0]?.count) || 0;
                const rv = { ...vars, reward: m.reward.title, count, times: count === 1 ? 'once' : `${count} times` };
                // A channel's own reply text replaces the main reply only; the zero answer stays CertiFried's.
                return say(ctx, renderReply(count ? tmpl(ctx, 'redeems') : d.zero, rv));
            } catch { return say(ctx, 'CertiFried could not read the redemptions just now. Try again in a minute.'); }
        },
        async commands(ctx) {
            const prefix = ctx.channel?.command_prefix || '!';
            const list = await deps.listCommands(ctx.channel?.id, prefix).catch(() => []);
            const url = await deps.pageUrl(ctx.platform, String(ctx.channelId)).catch(() => null);
            let shown = list.slice(0, 40).join(', ') || 'none yet';
            const vars = { ...base(ctx), list: shown, page_url: url || '' };
            let text = renderReply(ctx.commandConfig?.response || (url ? def('commands').withPage : def('commands').reply), vars);
            while (text.length >= 500 && shown.includes(', ')) {   // keep the page link: drop commands from the end instead
                shown = shown.slice(0, shown.lastIndexOf(', ')) + ' …';
                text = renderReply(ctx.commandConfig?.response || (url ? def('commands').withPage : def('commands').reply), { ...vars, list: shown });
            }
            return say(ctx, text);
        },
    };
}

export default { DEFAULT_COMMANDS, DEFAULT_KEYS, TWITCH_ONLY_DEFAULTS, REPLY_VARS, BASE_REPLY_VARS, PLAIN_DEFAULTS, templateVars, renderReply, formatAge, makeDefaultHandlers, defaultByKey, EIGHT_BALL_ANSWERS, lovePercent };
