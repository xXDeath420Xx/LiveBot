import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseStreamLink, sameHandle, ownTrackedStream } from '../core/staff-live-forward.js';

test('parseStreamLink: channel handles and video ids, share tokens ignored', () => {
    assert.deepEqual(parseStreamLink('live! https://www.youtube.com/live/W29T7m7E_jA?is=bQKIyJ2Z0qKZPXei'), { platform: 'youtube', videoId: 'W29T7m7E_jA' });
    assert.deepEqual(parseStreamLink('https://youtu.be/cADLBV3ic1k?si=x'), { platform: 'youtube', videoId: 'cADLBV3ic1k' });
    assert.deepEqual(parseStreamLink('https://m.youtube.com/watch?v=abcdefghijk'), { platform: 'youtube', videoId: 'abcdefghijk' });
    assert.deepEqual(parseStreamLink('https://www.youtube.com/@member-12/live'), { platform: 'youtube', handle: 'member-12' });
    assert.deepEqual(parseStreamLink('come hang https://twitch.tv/member43'), { platform: 'twitch', handle: 'member43' });
    assert.deepEqual(parseStreamLink('https://kick.com/inked-member53'), { platform: 'kick', handle: 'inked-member53' });
    assert.equal(parseStreamLink('no link'), null);
});

test('sameHandle: platform and handle (username or stored id), case-insensitive', () => {
    const row = { platform: 'youtube', username: 'member-12', platform_user_id: 'member-12' };
    assert.ok(sameHandle({ platform: 'youtube', handle: 'member-12' }, row));
    assert.ok(!sameHandle({ platform: 'twitch', handle: 'member-12' }, row));
    assert.ok(!sameHandle({ platform: 'youtube', videoId: 'x' }, row));
});

test('ownTrackedStream: only the poster\'s own tracked channel counts; someone else\'s show is not theirs', async () => {
    const rows = [
        { platform: 'twitch', username: 'member43', platform_user_id: '1', announcement_channel_id: 'mod-live' },
        { platform: 'youtube', username: 'member-12', platform_user_id: 'member-12', announcement_channel_id: 'mod-live' },
    ];
    const videoChannel = async (v) => ({ ownVid: 'UCscars0000000000000000', otherVid: 'UCjersey000000000000000' }[v] || null);
    const handleChannel = async (h) => (h === 'member-12' ? 'UCscars0000000000000000' : null);
    const opts = { videoChannel, handleChannel };
    assert.equal((await ownTrackedStream(parseStreamLink('https://twitch.tv/member43'), rows, opts))?.username, 'member43');
    assert.equal((await ownTrackedStream(parseStreamLink('https://youtu.be/ownVid'), rows, opts))?.username, 'member-12');
    assert.equal(await ownTrackedStream(parseStreamLink('https://youtu.be/otherVid'), rows, opts), null, 'another channel\'s stream');
    assert.equal(await ownTrackedStream(parseStreamLink('https://twitch.tv/someoneelse'), rows, opts), null);
    // member41: no tracked streams, so no lookup is made and nothing is theirs.
    let calls = 0;
    const counting = { videoChannel: async () => { calls++; return 'UCx'; }, handleChannel: async () => { calls++; return 'UCx'; } };
    assert.equal(await ownTrackedStream(parseStreamLink('https://www.youtube.com/live/W29T7m7E_jA'), [], counting), null);
    assert.equal(calls, 0, 'no API quota spent for someone with nothing tracked');
    assert.equal(await ownTrackedStream(parseStreamLink('https://youtu.be/ownVid'), rows, { videoChannel: async () => { throw new Error('quota'); }, handleChannel }), null, 'a failed lookup leaves the link alone');
});
