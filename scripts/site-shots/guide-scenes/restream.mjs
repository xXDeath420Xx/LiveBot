// Screenshot for the restream guide: dashboard/views/stream.ejs, live with three destinations. The page's script fetches the
// destinations, the status and the sessions (dashboard/routes/stream.js); the answers here are invented, the keys are not keys.
import { ingestServer } from '../../../dashboard/routes/stream.js';
import { PLATFORMS } from '../../../dashboard/services/stream-platforms.js';

export default async function ({ page, ctx, demo }) {
    const key = 'cf_demo_key_not_a_real_one';
    const names = [['twitch', 'My Twitch'], ['youtube', 'My YouTube'], ['kick', 'My Kick']];
    const destinations = names.map(([platform, name], i) => ({ id: i + 1, platform, name, enabled: 1, resolution: 'static', dest_stream_key: '\u2022\u2022\u2022\u2022demo' }));
    const minutes = (n) => new Date(Date.now() - n * 60000).toISOString();
    ctx.stub(/^\/stream\/api\/destinations$/, () => ({ destinations }));
    ctx.stub(/^\/stream\/api\/status$/, () => ({ live: true, startedAt: Date.now() - 42 * 60000, destinations: names.map(([, name]) => ({ name, state: 'live' })) }));
    ctx.stub(/^\/stream\/api\/sessions$/, () => ({ sessions: [{ id: 1, startedAt: minutes(42), endedAt: null, durationSeconds: null, status: 'active', error: null, destinations: names.map(([platform, name]) => ({ platform, name, state: 'live', lastError: null })) }] }));
    page('restream-page', 'stream', () => ({
        user: demo.user, isGuest: false, ingestUrl: `${ingestServer({})}/${key}`, streamKey: key, destinations, platforms: PLATFORMS, messages: true,
        connections: [], connectable: [{ platform: 'twitch', label: 'Twitch' }, { platform: 'kick', label: 'Kick' }], notice: { ok: null, error: null, platform: null },
    }), {
        alt: 'The Restream page while live: the server URL and stream key for OBS, and Twitch, YouTube and Kick destinations that are all getting the stream.',
        guides: ['restream'], height: 1180,
    });
}
