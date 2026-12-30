/**
 * Gemini Vision analysis over Twitch clip thumbnails. Produces a scene description, mood,
 * and suggested tags from the thumbnail image. Zero audio pipeline needed — Gemini accepts
 * image URLs directly.
 *
 * This is multi-modal clip analysis without the "download video → extract frames → feed
 * frames" complexity. The thumbnail is a representative frame Twitch itself picked.
 */
import axios from 'axios';
import pool from '../utils/db.js';
import logger from '../utils/logger.js';

const LOG = '[TwitchVision]';
const GEMINI_MODEL = process.env.GEMINI_VISION_MODEL || 'gemini-2.5-flash';

/** True only when the broadcaster turned on "Allow Google Gemini". No row, no column (before migration 500): false. */
export async function cloudConsent(broadcasterId) {
    try {
        const [[row]] = await pool.execute(
            `SELECT ai_enabled, ai_cloud_consent FROM twitch_analytics_alerts_config WHERE broadcaster_id = ? LIMIT 1`,
            [String(broadcasterId)]);
        return !!row && Number(row.ai_enabled) === 1 && Number(row.ai_cloud_consent) === 1;
    } catch {
        return false;
    }
}

/** True only when the channel switched "take personal details out of what the AI writes" off (ai_pii_redaction = 0). */
async function keepsDetails(broadcasterId) {
    const [[row]] = await pool.execute('SELECT ai_pii_redaction FROM twitch_analytics_alerts_config WHERE broadcaster_id = ? LIMIT 1', [String(broadcasterId)]).catch(() => [[]]);
    return !!row && Number(row.ai_pii_redaction) === 0;
}

/**
 * Analyze a clip thumbnail with Gemini vision. Caches result in twitch_clip_vision_analyses.
 */
export async function analyzeClipThumbnail(clipId) {
    const [[clip]] = await pool.execute(
        `SELECT clip_id, broadcaster_id, title, thumbnail_url, game_name
           FROM twitch_clips_catalog WHERE clip_id = ?`, [String(clipId)]);
    if (!clip) return { ok: false, error: 'clip not found' };
    if (!clip.thumbnail_url) return { ok: false, error: 'clip has no thumbnail' };

    const [[cached]] = await pool.execute(`SELECT * FROM twitch_clip_vision_analyses WHERE clip_id = ?`, [clip.clip_id]);
    if (cached?.scene_description) return { ok: true, cached: true, ...cached };

    // Gemini only with the broadcaster's explicit consent (twitch_analytics_alerts_config.ai_cloud_consent, off by
    // default): the same rule as core/twitch-ai.js. There is no local vision model, so without it nothing is analysed.
    if (!(await cloudConsent(clip.broadcaster_id))) {
        return { ok: false, error: 'Clip analysis uses Google Gemini. Turn on "Allow Google Gemini" in the AI settings first.' };
    }

    const { geminiModel, geminiConfigured } = await import('../utils/gemini-client.js');
    if (!geminiConfigured()) return { ok: false, error: 'no Google AI key configured' };

    try {
        // Download the thumbnail as a base64 inline image (Gemini accepts either URL or inline data).
        const imgRes = await axios.get(clip.thumbnail_url, { responseType: 'arraybuffer', timeout: 15_000 });
        const imageBase64 = Buffer.from(imgRes.data).toString('base64');
        const mimeType = imgRes.headers['content-type'] || 'image/jpeg';

        const schema = {
            type: 'object',
            properties: {
                scene_description: { type: 'string' },
                detected_mood: { type: 'string' },
                suggested_tags: { type: 'array', items: { type: 'string' } },
            },
            required: ['scene_description'],
        };
        const model = geminiModel({
            model: GEMINI_MODEL,
            generationConfig: { responseMimeType: 'application/json', responseSchema: schema },
        }, { feature: 'twitch_clip_vision' });

        const prompt = `Analyze this Twitch clip thumbnail. ` +
            `Clip title: "${clip.title || ''}". ` +
            `Game/category: ${clip.game_name || 'unknown'}. ` +
            `Describe the visible scene briefly, estimate the detected mood (hype/calm/intense/funny/sad/competitive), ` +
            `and suggest 3-5 tags for discoverability.`;

        const result = await model.generateContent([
            prompt,
            { inlineData: { data: imageBase64, mimeType } },
        ]);
        const { redactAnswer } = await import('./twitch-ai.js');
        const text = await keepsDetails(clip.broadcaster_id) ? result.response.text() : redactAnswer(result.response.text());
        let parsed = null; try { parsed = JSON.parse(text); } catch {}

        await pool.execute(
            `INSERT INTO twitch_clip_vision_analyses
             (clip_id, broadcaster_id, provider, model, scene_description, detected_mood, suggested_tags_json, thumb_url_analyzed)
             VALUES (?, ?, 'gemini', ?, ?, ?, ?, ?)
             ON DUPLICATE KEY UPDATE
                 scene_description = VALUES(scene_description),
                 detected_mood = VALUES(detected_mood),
                 suggested_tags_json = VALUES(suggested_tags_json),
                 analyzed_at = CURRENT_TIMESTAMP`,
            [clip.clip_id, clip.broadcaster_id, GEMINI_MODEL,
             parsed?.scene_description || text.slice(0, 1000),
             parsed?.detected_mood || null,
             parsed?.suggested_tags ? JSON.stringify(parsed.suggested_tags) : null,
             clip.thumbnail_url]);

        return { ok: true, ...parsed, provider: 'gemini', model: GEMINI_MODEL };
    } catch (e) {
        logger.error(`${LOG} vision analysis failed for ${clipId}: ${e.message}`);
        return { ok: false, error: e.message };
    }
}
