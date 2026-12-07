/*
 * Local speech-to-text for voice transcription (core/voice-transcription-manager.js).
 *
 * whisper.cpp built at ~/whisper.cpp. Three persistent servers so the model is loaded once rather
 * than per utterance (loading is most of a short clip's latency):
 *   whisper-fast      base.en   ~0.15x realtime on 4 threads — live captions
 *   whisper-accurate  small.en  ~0.5x realtime              — guilds that choose accuracy
 *   whisper-multi     small (multilingual), language auto-detect — translated captions (en/de/es)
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
        server('whisper-multi', 'small', 8180, 4, 'auto'),
    ],
};
