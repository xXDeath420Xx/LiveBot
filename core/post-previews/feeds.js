/*
 * The Social feeds page: one preview per feed (`id`: its row), with the newest item the feed's own filters let through, read from the
 * site as the feed itself reads it.
 */
import pool from '../../utils/db.js';
import { getAuthorFeedDetailed, normalizeActor } from '../../utils/platforms/bluesky.js';
import { getUserTweets } from '../../utils/platforms/twitter-api.js';
import { classifyUploads, latestUploads } from '../../utils/platforms/youtube-uploads.js';
import { SOURCES, storyEmbed } from '../../jobs/fortnite-feed-checker.js';
import { blueskyPost, selectNewPosts } from '../bluesky-feed.js';
import { buildFeedContent, titlePasses } from '../feed-message.js';
import { redditMessage } from '../reddit-feed.js';
import { fetchFeed, newest, rssPost } from '../rss-feed.js';
import { filterTweets, getCachedAvatar, tweetPost } from '../twitter-feed.js';
import { uploadPost } from '../youtube-feed.js';
import { fromSite } from './outside.js';
import { dayOf } from './when.js';

const at = (name) => `@${String(name || '').replace(/^@/, '')}`;
const on = (saved, otherwise) => (saved === null || saved === undefined ? otherwise : saved);
const all = (row) => row.include_videos && row.include_shorts && row.include_live;

/**
 * What the kinds of feeds do differently:
 *   name(row)         what the feed follows
 *   when(name)        when the next post comes
 *   form(form, row)   its filters, as the poster reads them from the row
 *   read(row)         the items the site has now, newest first; throws or rejects when it does not answer
 *   pick(row, items)  the newest one that passes the filters, or nothing
 *   messages(row, item, name), date(item), word: what an item is called, example: a made-up item
 */
const KINDS = {
    youtube: {
        table: 'youtube_feeds', column: 'discord_channel_id', word: 'video',
        name: (row) => row.channel_name || 'this channel',
        when: (name) => `when ${name} uploads the next video`,
        form: (form, row) => Object.fromEntries(['include_videos', 'include_shorts', 'include_live'].map((k) => [k, form.on(k, on(row[k], 1)) ? 1 : 0])),
        missing: (row) => (row.include_videos || row.include_shorts || row.include_live ? [] : ['tick at least one kind of video']),
        key: (row) => (all(row) ? 'all' : 'kinds'),   // what is a Short or a stream takes more requests, as in the feed itself
        read: async (row) => {
            const { uploads } = await latestUploads(row.youtube_channel_id);
            if (all(row)) return uploads;
            const some = uploads.slice(0, 5);
            const kinds = await classifyUploads(some);
            return some.map((u) => ({ ...u, ...kinds.get(u.id) }));
        },
        pick: (row, items) => (all(row) ? items[0] : items.find((u) => (u.short ? row.include_shorts : u.live ? row.include_live : row.include_videos))),
        messages: (row, item, name) => [uploadPost(row, item, { channelName: name === 'this channel' ? 'This channel' : name, isShort: item.short })],
        date: (item) => item.published,
        example: { id: 'x', title: 'An example video title', url: 'https://www.youtube.com/', thumbnail: null, description: 'The start of the video\'s description.' },
        picture: 'The picture of the video',
    },
    twitter: {
        table: 'twitter_feeds', column: 'channel_id', word: 'post',
        name: (row) => at(row.twitter_username),
        when: (name) => `when ${name} posts next`,
        form: (form, row) => ({
            filter_replies: form.on('include_replies', !on(row.filter_replies, 1)) ? 0 : 1, filter_retweets: form.on('include_retweets', !on(row.filter_retweets, 1)) ? 0 : 1,
            filter_media_only: form.on('media_only', row.filter_media_only) ? 1 : 0, include_images: form.on('include_images', on(row.include_images, 1)) ? 1 : 0,
        }),
        read: (row) => getUserTweets(row.twitter_username.replace(/^@/, ''), 10),
        pick: (row, items) => filterTweets(items, row)[0],
        messages: async (row, item) => { const { post, more } = tweetPost(item, row, item.made ? null : await getCachedAvatar(row.twitter_username.replace(/^@/, ''))); return more ? [post, more] : [post]; },
        date: (item) => item.created_at,
        example: { made: true, id: '1', text: 'The text of the post appears here.', created_at: new Date() },
    },
    bluesky: {
        table: 'bluesky_feeds', column: 'channel_id', word: 'post',
        name: (row) => at(row.bluesky_handle),
        when: (name) => `when ${name} posts next`,
        form: (form, row) => ({
            filter_replies: form.on('include_replies', !on(row.filter_replies, 1)) ? 0 : 1, filter_reposts: form.on('include_reposts', !on(row.filter_reposts, 1)) ? 0 : 1,
        }),
        key: (row) => row.filter_replies,   // the site leaves the replies out itself
        read: async (row) => {
            const res = await getAuthorFeedDetailed(normalizeActor(row.bluesky_handle), { limit: 10, filter: row.filter_replies ? 'posts_no_replies' : 'posts_with_replies' });
            if (!res.ok) throw new Error(`Bluesky answered ${res.status}`);
            return res.feed;
        },
        pick: (row, items) => selectNewPosts(items, null, { filterReposts: !!row.filter_reposts })[0],
        messages: (row, item) => [blueskyPost(item, row, normalizeActor(row.bluesky_handle))],
        date: (item) => item.post?.record?.createdAt,
        example: (row) => ({ post: { uri: 'at://did:plc:example/app.bsky.feed.post/example', author: { handle: normalizeActor(row.bluesky_handle) }, record: { text: 'The text of the post appears here.', createdAt: new Date().toISOString() } } }),
    },
    rss: {
        table: 'rss_feeds', column: 'channel_id', word: 'item',
        name: (row) => row.feed_title || new URL(row.feed_url).hostname,
        when: (name) => `when something new appears in ${name}`,
        form: (form, row) => ({ title_include: form.text('title_include', row.title_include, 500), title_exclude: form.text('title_exclude', row.title_exclude, 500) }),
        read: async (row) => newest((await fetchFeed(row.feed_url)).items, 20),
        pick: (row, items) => items.find((i) => titlePasses({ include: row.title_include, exclude: row.title_exclude }, i.title)),
        messages: (row, item, name) => [rssPost(row, item, name)],
        date: (item) => item.published,
        example: { title: 'An example title', url: 'https://example.com/post', summary: 'The start of the text appears here.', author: 'Author' },
    },
    reddit: {
        table: 'reddit_feeds', column: 'channel_id', word: 'post',
        name: (row) => `r/${row.subreddit}`,
        when: (name) => `when somebody posts in ${name}`,
        form: () => ({}),
        missing: () => (process.env.REDDIT_CLIENT_ID && process.env.REDDIT_CLIENT_SECRET ? [] : ['Reddit does not let bots read it any more']),
        read: async () => [],
        pick: () => null,
        messages: (row, item) => [redditMessage(row, item)],
        example: { title: 'An example title', permalink: 'https://www.reddit.com/', selftext: 'The start of the post appears here.', author: 'example', flair: 'Discussion', score: null },
    },
    fortnite: {
        table: 'fortnite_feeds', column: 'channel_id', word: 'story',
        name: () => 'Fortnite',
        when: () => 'when there is something new, looked for every 20 minutes',
        form(form, row) {
            const saved = JSON.parse(row.sources || '[]');
            return { wanted: Object.keys(SOURCES).filter((key) => form.on(`source_${key}`, saved.includes(key))) };
        },
        missing: (row) => [...(row.enabled ? [] : ['it is switched off']), ...(row.wanted.length ? [] : ['choose at least one thing to post'])],
        key: (row) => row.wanted.join(),
        read: async (row) => {
            for (const key of row.wanted) {
                const items = await SOURCES[key]?.fetch().catch(() => []) ?? [];
                if (items.length) return items.map((item) => ({ ...item, key })).sort((a, b) => (b.at?.getTime() || 0) - (a.at?.getTime() || 0));
            }
            return [];
        },
        pick: (row, items) => items.find((i) => i.url),
        messages: (row, item) => {
            const { content, allowedMentions } = buildFeedContent({ template: null, vars: {}, pingRoleId: row.ping_role_id });
            return [{ content, allowedMentions, embeds: [storyEmbed(SOURCES[item.key], item)] }];
        },
        date: (item) => item.at,
        example: { key: 'epic_news', title: 'An example headline', blurb: 'The first line of the story.', url: 'https://www.fortnite.com/news' },
    },
};

const feed = (kind) => {
    const k = KINDS[kind];
    return {
        async settings({ guild, form, id }) {
            const [[row]] = await pool.execute(`SELECT * FROM ${k.table} WHERE id = ? AND guild_id = ?`, [id, guild.id]);
            if (!row) return null;
            return { ...row, ...k.form(form, row), channelId: form.id('channel_id', row[k.column]), ping_role_id: form.id('ping_role_id', row.ping_role_id, ['everyone']), custom_message: form.text('custom_message', row.custom_message, 1500) };
        },
        channel: (s) => s.channelId,
        next: async (s, { now }) => {
            const missing = [...(k.missing?.(s) ?? []), ...(s.suspended_until && new Date(s.suspended_until) > now ? ['it is paused for a day, because the site did not answer several times'] : [])];
            return missing.length ? { missing } : k.when(k.name(s));
        },
        async build(s) {
            const name = k.name(s);
            const items = await fromSite(`feed:${kind}:${s.id}:${k.key?.(s) ?? ''}`, () => k.read(s));
            const item = items?.length ? await k.pick(s, items) : null;
            if (items?.length && !item) return { nothing: `Nothing ${name} posted lately gets past the filters you set here, so nothing would come.` };
            if (item) {
                const day = k.date(item);
                return { messages: await k.messages(s, item, name), from: `the newest ${k.word} of ${name}${day && !Number.isNaN(new Date(day).getTime()) ? `, ${dayOf(day)}` : ''}`, picture: k.picture };
            }
            const example = typeof k.example === 'function' ? k.example(s) : k.example;
            return { messages: await k.messages(s, example, name), picture: k.picture, example: items || kind === 'reddit' ? `there is no ${k.word} of ${name} to show, so this one is made up` : `${name} could not be read just now, so this ${k.word} is made up` };
        },
    };
};

export const youtube = feed('youtube'), twitter = feed('twitter'), bluesky = feed('bluesky'), rss = feed('rss'), reddit = feed('reddit'), fortnite = feed('fortnite');
