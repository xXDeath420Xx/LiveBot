// The Twitch panel with CertiFried text to speech (Wave F, gap #70): built only with `build.mjs --panel --with-tts`.
// tts-panel.js goes first so it sees the extension token the game asks Twitch for; then the game itself (main.js).
import './tts-panel.js';
import './main.js';
