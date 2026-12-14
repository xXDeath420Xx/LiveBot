/*
 * Game watcher (2026-12-13): a picture → a 512-number fingerprint (unit length), with a small open model run on this server's CPU
 * (CLIP ViT-B/32 image half, 8-bit, onnx/vision_model_quantized.onnx, 89 MB; owner approved the download 2026-12-14). About 80 ms a
 * picture. The model is read from disk only (allowRemoteModels false), from <STREAM_BOT_MEDIA_DIR>/_models/ (left out of the
 * backups like the rest of that folder). The whole picture is squashed to 224 × 224 (the model's own centre crop would cut off the
 * sides of a 16:9 game).
 *
 *   createEmbedder({ modelRoot?, modelId? }) → { embed(buffer) → Float32Array, ready() }   loads the model on first use
 *   cosine(a, b)   for unit-length fingerprints, the dot product
 */
import path from 'node:path';
import { mediaDir } from '../overlays/media.js';

export const MODEL_ID = 'Xenova/clip-vit-base-patch32';
const MEAN = [0.48145466, 0.4578275, 0.40821073];
const STD = [0.26862954, 0.26130258, 0.27577711];
const SIZE = 224;

export function cosine(a, b) { let s = 0; for (let i = 0; i < a.length; i++) s += a[i] * b[i]; return s; }

export function createEmbedder({ modelRoot = null, modelId = MODEL_ID } = {}) {
    let loading = null;
    async function load() {
        const [hf, sharpMod] = await Promise.all([import('@huggingface/transformers'), import('sharp')]);
        hf.env.allowRemoteModels = false;
        hf.env.localModelPath = path.join(modelRoot || path.join(mediaDir(), '_models')) + path.sep;
        const model = await hf.CLIPVisionModelWithProjection.from_pretrained(modelId, { dtype: 'q8', device: 'cpu' });
        return { hf, sharp: sharpMod.default, model };
    }
    const ready = () => (loading ||= load().catch((err) => { loading = null; throw err; }));
    return {
        ready,
        async embed(buf) {
            const { hf, sharp, model } = await ready();
            const { data } = await sharp(buf).resize(SIZE, SIZE, { fit: 'fill' }).removeAlpha().raw().toBuffer({ resolveWithObject: true });
            const px = new Float32Array(3 * SIZE * SIZE);
            for (let i = 0; i < SIZE * SIZE; i++) for (let c = 0; c < 3; c++) px[c * SIZE * SIZE + i] = (data[i * 3 + c] / 255 - MEAN[c]) / STD[c];
            const out = await model({ pixel_values: new hf.Tensor('float32', px, [1, 3, SIZE, SIZE]) });
            const v = out.image_embeds.data;
            let n = 0;
            for (const x of v) n += x * x;
            n = Math.sqrt(n) || 1;
            return Float32Array.from(v, (x) => x / n);
        },
    };
}
