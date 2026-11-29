// The Twitch panel with the CertiFried leaderboard and "My card" (Wave H, gap #60): built only with `build.mjs --panel --with-board`.
// board-panel.js goes first so it sees the extension token the game asks Twitch for; then the game itself (main.js).
import './board-panel.js';
import './main.js';
