// The Twitch panel with both CertiFried extras (Wave F text to speech, gap #70, and Wave H leaderboard, gap #60): built only with
// `build.mjs --panel --with-tts --with-board`. Each extra wraps the extension token callback before the game (main.js) asks for it.
import './tts-panel.js';
import './board-panel.js';
import './main.js';
