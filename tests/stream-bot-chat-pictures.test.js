/*
 * Twitch cheers and GIFs in the Chat overlay (MKT-37): a cheer is its picture and the number of Bits; a GIF is shown only where the streamer
 * switched GIFs on, from the address Twitch gave; whatever shows no pictures reads the same words as before.
 */
import './fixtures/test-log-dir.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { twitchChat } from '../core/stream-bot/overlays/chat.js';
import { splitEmotes } from '../core/stream-bot/overlays/emotes.js';
import { createImageProxy } from '../core/stream-bot/overlays/images.js';
import { createOverlayService } from '../core/stream-bot/overlays/service.js';
import { defaultConfig, validateConfig } from '../core/stream-bot/overlays/config.js';
import { widgetChat } from '../core/stream-bot/wave4b/widgets.js';
import { overlayPage, renderView } from './fixtures/studio-page.js';

const GIF = 'https://media4.giphy.com/media/l0MYt5jPR6QX5pnqM/giphy.gif?cid=ecf05e47a&ep=v1_gifs&rid=giphy.gif&ct=g';
const said = (fragments, id = 'm1') => twitchChat('channel.chat.message', { broadcaster_user_id: '9', chatter_user_id: '4', chatter_user_login: 'wren', chatter_user_name: 'Wren', message_id: id, message: { text: fragments.map((f) => f.text).join(''), fragments } });
const cheer = { type: 'cheermote', text: 'Cheer150', cheermote: { prefix: 'cheer', bits: 150, tier: 100 } };
const gif = (url = GIF) => ({ type: 'gif', text: '[Yay GIF by Maple]', gif: { id: 'g1', url } });
const words = (m) => widgetChat(m).text;

test('a cheer becomes its picture and the number; a GIF keeps its address; both still read as the words Twitch sent', () => {
    const m = said([{ type: 'text', text: 'gg ' }, cheer, { type: 'text', text: ' ' }, gif()]).message;
    assert.deepEqual(m.parts, [{ t: 'text', v: 'gg ' }, { t: 'text', v: 'Cheer', pic: 'img/tw-cheer/cheer/100' }, { t: 'text', v: '150' }, { t: 'text', v: ' ' }, { t: 'text', v: '[Yay GIF by Maple]', gif: GIF }]);
    assert.equal(words(m), 'gg Cheer150 [Yay GIF by Maple]', 'custom widgets');
    assert.deepEqual(splitEmotes(m.parts, new Map([['Cheer', { src: 'img/7tv-emote/1' }], ['GIF', { src: 'img/7tv-emote/2' }]])), m.parts, 'no 7TV emote inside them');
});

test('only GIPHY\'s own picture addresses, only a cheer that is written as one', () => {
    for (const url of ['https://media.giphy.com.evil.example/x.gif', 'http://media.giphy.com/x.gif', 'https://evil.example/?https://media.giphy.com/x.gif', 'javascript:alert(1)', 'https://media.giphy.com/x.gif" onerror="x', undefined]) {
        assert.deepEqual(said([gif(url)].map((g) => ({ ...g, gif: { url } }))).message.parts, [{ t: 'text', v: '[Yay GIF by Maple]' }], String(url));
    }
    for (const c of [{ prefix: '../x', bits: 150, tier: 100 }, { prefix: 'cheer', bits: 99, tier: 1 }, { prefix: 'cheer', bits: 150 }, null]) {
        assert.deepEqual(said([{ ...cheer, cheermote: c }]).message.parts, [{ t: 'text', v: 'Cheer150' }]);
    }
});

test('the picture of a cheer: the channel\'s own list, read once; a list Twitch did not give is asked for again soon', async () => {
    let t = 1e12; const asked = []; let up = true;
    const picture = (n) => `https://d3aqoihi2n8ty8.cloudfront.net/actions/${n}/dark/animated/100/2.gif`;
    const images = createImageProxy({ now: () => t, appToken: async () => 'app', clientId: 'c', fetchImpl: async (url) => {
        asked.push(url);
        if (url.startsWith('https://api.twitch.tv/')) return up ? { ok: true, json: async () => ({ data: [{ prefix: 'Cheer', tiers: [{ min_bits: 1, images: {} }, { min_bits: 100, images: { dark: { animated: { 2: picture('cheer') } } } }] }, { prefix: 'Evil', tiers: [{ min_bits: 100, images: { dark: { animated: { 2: 'https://evil.example/x.gif' } } } }] }] }) } : { ok: false };
        return { ok: true, url, headers: new Map([['content-type', 'image/gif']]), arrayBuffer: async () => Buffer.from('GIF89a') };
    } });
    const get = (...parts) => images.get('tw-cheer', parts, { twitchChannelId: '9' });
    assert.equal((await get('cheer', '100')).type, 'image/gif');
    assert.deepEqual(asked, ['https://api.twitch.tv/helix/bits/cheermotes?broadcaster_id=9', picture('cheer')]);
    assert.deepEqual([await get('cheer', '1'), await get('evil', '100'), await get('../x', '100'), await images.get('tw-cheer', ['cheer', '100'])], [null, null, null, null]);
    assert.equal(asked.length, 2, 'nothing else was fetched');
    up = false; t += 7 * 3600_000; assert.equal(await get('cheer', '100'), null);
    up = true; t += 6 * 60_000; assert.ok(await get('cheer', '100'), 'not only after another six hours');
});

test('an overlay gets GIF addresses only when its GIFs are on, also for the lines it shows when it opens; a deleted message goes', async () => {
    const row = (id, gifs) => ({ id, profileId: 7, type: 'chat', config: { ...defaultConfig('chat'), gifs }, state: null });
    const svc = createOverlayService({ timers: false, store: { profilesForChannel: async () => [{ profileId: 7 }], listChannels: async () => [] }, ostore: { list: async () => [], touch: async () => {} } });
    const page = () => { const got = []; return { got, send: (e, d) => got.push([e, d]), close() {} }; };
    const [on, off, late] = [page(), page(), page()];
    await svc.attach(row(1, true), on); await svc.attach(row(2, false), off);
    await svc.onChat('twitch', said([gif()]));
    assert.deepEqual([on, off].map((p) => p.got.at(-1)[1].parts), [[{ t: 'text', v: '[Yay GIF by Maple]', gif: GIF }], [{ t: 'text', v: '[Yay GIF by Maple]' }]]);
    await svc.attach(row(3, false), late);
    assert.deepEqual([late.got[0][1].state.messages.length, JSON.stringify(late.got).includes('giphy')], [1, false]);
    await svc.onChat('twitch', twitchChat('channel.chat.message_delete', { broadcaster_user_id: '9', message_id: 'm1' }));
    assert.deepEqual(on.got.at(-1), ['chat_remove', { id: 'tw:m1' }]);
    svc.close();
});

test('on the page: the pictures, the words when one does not load or GIFs are off, and nothing left of a deleted message', async () => {
    const line = said([cheer, { type: 'text', text: ' ' }, gif()]).message;
    const p = await overlayPage('chat', { ...defaultConfig('chat'), gifs: true });
    await p.send('chat', line);
    assert.deepEqual(p.all('.sbo-line img').map((i) => [i.className, i.getAttribute('src'), i.getAttribute('alt')]), [['sbo-emote', '/o/img/tw-cheer/cheer/100', 'Cheer'], ['sbo-gif', GIF, '[Yay GIF by Maple]']]);
    assert.match(p.all('.sbo-line')[0].textContent, /Wren:150 $/);
    for (const i of p.all('.sbo-line img')) i.dispatchEvent(new p.window.Event('error'));
    assert.match(p.all('.sbo-line')[0].textContent, /Wren:Cheer150 \[Yay GIF by Maple\]$/);
    await p.send('chat_remove', { id: 'tw:m1' }); assert.equal(p.all('.sbo-line').length, 0);
    const off = await overlayPage('chat', defaultConfig('chat'));
    await off.send('chat', line);
    assert.deepEqual([off.all('.sbo-gif').length, /\[Yay GIF by Maple\]$/.test(off.all('.sbo-line')[0].textContent)], [0, true]);
});

test('GIFs are off until switched on, with a switch on the overlay\'s page', async () => {
    assert.deepEqual([defaultConfig('chat').gifs, validateConfig('chat', {}).value.gifs, validateConfig('chat', { gifs: true }).value.gifs], [false, false, true]);
    const { formFor } = await import('../dashboard/routes/stream-bot-overlays.js');
    const html = renderView('stream-bot/overlay-edit', { profile: { id: 7 }, overlay: { id: 3, type: 'chat', name: 'Chat' }, config: defaultConfig('chat'), state: {}, url: null, form: formFor(), media: [], sounds: [], voices: [], editData: '{}', looks: [], hub: null, codeExample: '', watchSummary: null, goalChoices: [], automationChoices: [], waveD: {} });
    assert.match(html, /<label class="cf-row-label" for="sbo-gifs">GIFs from Twitch chat<\/label>/);
    assert.match(html, /<input type="checkbox" id="sbo-gifs" data-cfg="gifs">/);
});
