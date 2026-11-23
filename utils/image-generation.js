/*
 * One way to ask for a picture.
 *
 * Three features had grown their own image-generation code — /imagine, birthday
 * card covers, and schedule backdrops — each against a different provider, each
 * breaking on its own schedule. hf-inference started answering 410 for the
 * models /imagine names; the card covers point at a Google key whose daily image
 * quota is spent; the schedule art works but only through one host.
 *
 * So: one call, several providers, tried in order until one answers.
 *
 * Google first, for a reason beyond price. Gemini's image models accept an
 * INPUT image, which is the only honest way to serve what people actually
 * upload. Owners do not have blank backgrounds lying around — they have last
 * month's finished poster with the dates still on it. Handing that to Gemini and
 * asking for the same artwork with no lettering gives back the real thing.
 * Everything else can only be told ABOUT the picture, in words, second-hand.
 */
import fs from 'fs/promises';
import path from 'path';
import { fileURLToPath } from 'url';
import logger from './logger.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const UPLOAD_DIR = path.join(__dirname, '..', 'dashboard', 'public', 'uploads');

/* The Google keys and their order (free key first, the paid key only after a
   quota error, a monthly cap on the paid key) live in utils/gemini-client.js.
   Image models have no free tier, so in practice images come from the paid key
   while its monthly budget lasts, then from fal-ai. */
import { geminiGenerate, geminiConfigured } from './gemini-client.js';
const GOOGLE_MODELS = ['gemini-3.1-flash-image', 'gemini-2.5-flash-image'];
const FAL_URL = 'https://router.huggingface.co/fal-ai/fal-ai/flux/schnell';

const MAX_BYTES = 8 * 1024 * 1024;
const DEFAULT_TIMEOUT = 120_000;

/** Aspect ratios Gemini accepts, keyed by what callers actually think in. */
const ASPECT = {
    landscape: '16:9',
    portrait: '3:4',
    square: '1:1',
};

/** Words that reduce — never eliminate — invented lettering. */
function noLettering(prompt) {
    return `${prompt}. No text, no words, no letters, no writing, no logos, no watermark.`;
}

/**
 * Google. Takes a reference image; answers with the bytes inline.
 * Returns null (rather than throwing) when a key is simply out of quota, so the
 * next key and then the next provider get their turn.
 */
async function viaGoogle({ prompt, reference, aspect, timeout }) {
    if (!geminiConfigured()) return null;

    const parts = [];
    if (reference?.buffer) {
        parts.push({
            inlineData: {
                mimeType: reference.contentType || 'image/png',
                data: reference.buffer.toString('base64'),
            },
        });
    }
    parts.push({ text: noLettering(prompt) });

    const body = {
        contents: [{ parts }],
        generationConfig: {
            responseModalities: ['TEXT', 'IMAGE'],
            imageConfig: { aspectRatio: ASPECT[aspect] || ASPECT.landscape },
        },
    };
    const imageOf = (data) => data?.candidates?.[0]?.content?.parts
        ?.find((p) => p.inlineData?.mimeType?.startsWith('image/'));

    let lastNote = '';
    try {
        // Both models on the free key, then (quota errors only) on the paid key.
        const r = await geminiGenerate({ models: GOOGLE_MODELS, body, feature: 'image_generation', timeoutMs: timeout, accept: (d) => !!imageOf(d) });
        const image = imageOf(r.json);
        if (image) {
            return {
                buffer: Buffer.from(image.inlineData.data, 'base64'),
                contentType: image.inlineData.mimeType,
                provider: 'google',
                model: r.model,
            };
        }
        /* A refusal comes back as a 200 carrying only text. Say what it
           said, because "no image" on its own is undebuggable. */
        const said = r.json?.candidates?.[0]?.content?.parts?.find((p) => p.text)?.text;
        lastNote = `${r.model}: no image${said ? ` — ${said.slice(0, 120)}` : ''}`;
    } catch (e) {
        lastNote = e.message.slice(0, 200);
    }
    if (lastNote) logger.info(`[ImageGen] Google unavailable (${lastNote})`, { category: 'ai' });
    return null;
}

/**
 * fal-ai through the Hugging Face router. Text only — it cannot be shown a
 * reference image, so a caller relying on one has to settle for the description.
 */
async function viaFal({ prompt, aspect, timeout }) {
    const token = process.env.HF_API_TOKEN;
    if (!token) return null;
    try {
        const res = await fetch(FAL_URL, {
            method: 'POST',
            headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
            body: JSON.stringify({
                prompt: noLettering(prompt),
                image_size: aspect === 'portrait' ? 'portrait_4_3'
                    : aspect === 'square' ? 'square' : 'landscape_16_9',
            }),
            signal: AbortSignal.timeout(timeout),
        });
        if (!res.ok) {
            logger.info(`[ImageGen] fal-ai returned HTTP ${res.status}`, { category: 'ai' });
            return null;
        }
        const image = (await res.json().catch(() => null))?.images?.[0];
        if (!image?.url) return null;
        const file = await fetch(image.url, { signal: AbortSignal.timeout(60_000) });
        if (!file.ok) return null;
        const buffer = Buffer.from(await file.arrayBuffer());
        if (buffer.length > MAX_BYTES) return null;
        return {
            buffer,
            contentType: image.content_type || file.headers.get('content-type') || 'image/jpeg',
            provider: 'fal-ai',
            model: 'flux-schnell',
        };
    } catch (e) {
        logger.info(`[ImageGen] fal-ai unavailable (${e.message})`, { category: 'ai' });
        return null;
    }
}

/**
 * Make a picture.
 *
 * `reference` — { buffer, contentType } — is an image to work FROM rather than a
 * description of one. Only Google can use it; if every Google key is spent the
 * call still succeeds through fal-ai, working from `prompt` alone, and the
 * result says which provider answered so the caller can tell the difference.
 *
 * Throws only when nothing at all could produce an image.
 */
export async function generateImage({
    prompt,
    reference = null,
    aspect = 'landscape',
    timeout = DEFAULT_TIMEOUT,
} = {}) {
    if (!prompt?.trim()) throw new Error('an image needs a prompt');

    const got = await viaGoogle({ prompt, reference, aspect, timeout })
        || await viaFal({ prompt, aspect, timeout });

    if (!got) throw new Error('no image provider could be reached');
    return got;
}

/**
 * Put generated bytes somewhere with a URL.
 *
 * Google hands back the image itself, not a link, and every caller here needs a
 * link: the schedule cache, the card editor and the dashboard all store one. The
 * static uploads directory is what the rest of the dashboard already uses.
 */
export async function persistImage(buffer, { prefix = 'ai', contentType = 'image/png' } = {}) {
    const ext = contentType.includes('jpeg') || contentType.includes('jpg') ? 'jpg'
        : contentType.includes('webp') ? 'webp' : 'png';
    const filename = `${prefix}_${Date.now()}_${Math.random().toString(36).slice(2, 8)}.${ext}`;
    await fs.mkdir(UPLOAD_DIR, { recursive: true });
    await fs.writeFile(path.join(UPLOAD_DIR, filename), buffer);
    const base = (process.env.DASHBOARD_URL || '').replace(/\/$/, '');
    return { url: `${base}/uploads/${filename}`, filename };
}

export default { generateImage, persistImage };
