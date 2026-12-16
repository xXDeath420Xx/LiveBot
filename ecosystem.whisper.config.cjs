/*
 * Local speech-to-text for voice transcription (core/voice-transcription-manager.js).
 *
 * whisper.cpp built at ~/whisper.cpp. Three persistent servers so the model is loaded once rather
 * than per utterance (loading is most of a short clip's latency):
 *   whisper-fast      base.en   ~0.15x realtime on 4 threads — live captions
 *   whisper-accurate  small.en  ~0.5x realtime              — guilds that choose accuracy
 *   whisper-multi     small (multilingual) quantized to q8_0, language auto-detect — translated captions and
 *                     members who saved a non-English language. q8_0 is ~2.5x faster than the full model on
 *                     the same 4 threads with the same text (2026-12-16, 5 s of German: ~4 s pinned, ~8 s auto,
 *                     against 10-15 s and ~18 s). Made from ggml-small.bin, nothing downloaded:
 *                       ~/whisper.cpp/build/bin/whisper-quantize models/ggml-small.bin models/ggml-small-q8_0.bin q8_0
 *   parakeet          Parakeet TDT 0.6B v3 (q4_k), 25 European languages, ~1 s for 5 s of speech on 4 threads
 *                     (2026-12-16), the language detected by the model. services/parakeet-server: build with its
 *                     build.sh; the model is ggml-org/parakeet-GGUF ggml-parakeet-tdt-0.6b-v3-q4_k.bin in models/parakeet/.
 * All bind to 127.0.0.1 only. Start with: cf-pm2 start ecosystem.whisper.config.cjs && cf-pm2 save (cf-pm2 runs pm2 as user certifried)
 */
const WHISPER = '/home/death/whisper.cpp';

const server = (name, model, port, threads, lang = 'en') => ({
    name,
    script: `${WHISPER}/build/bin/whisper-server`,
    interpreter: 'none',
    args: ['-m', `${WHISPER}/models/ggml-${model}.bin`, '--host', '127.0.0.1', '--port', String(port),
        '-t', String(threads), '-l', lang, '-nt'],
    cwd: WHISPER,
    autorestart: true,
    max_restarts: 10,
    restart_delay: 5000,
    max_memory_restart: '1500M',
});

module.exports = {
    apps: [
        server('whisper-fast', 'base.en', 8178, 4),
        server('whisper-accurate', 'small.en', 8179, 4),
        server('whisper-multi', 'small-q8_0', 8180, 4, 'auto'),
        {
            ...server('parakeet', 'unused', 8181, 4),
            script: `${WHISPER}/build/bin/parakeet-server`,
            // Two workers: two people finishing a sentence together are heard at the same time (PARAKEET_CONCURRENCY).
            args: ['-m', `${WHISPER}/models/parakeet/ggml-parakeet-tdt-0.6b-v3-q4_k.bin`, '--host', '127.0.0.1', '--port', '8181', '-t', '4', '-c', '2'],
            max_memory_restart: '2500M',
        },
    ],
};
