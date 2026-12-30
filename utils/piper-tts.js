import { createRequire } from 'module';
const require = createRequire(import.meta.url);

const piperTTS = require('./piper-tts.cjs');

export const {
    synthesize,
    synthesizeDetailed,
    admitVoice,
    modelOwnerId,
    getVoiceOptions,
    isKokoroInstalled,
    logFallback,
    getPiperInstalledVoices,
    getAvailableVoices,
    getVoicesByLanguage,
    getVoiceInfo,
    getModelPath,
    getInstalledVoices,
    cleanupTempFiles,
    getAllVoicesPaths,
    AVAILABLE_VOICES,
    _setModelsDirForTests
} = piperTTS;
