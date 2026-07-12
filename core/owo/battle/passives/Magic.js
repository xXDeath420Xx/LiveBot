/*
 * CC-BY-NC-SA-4.0 derivative. Ported from upstream OwO Bot via
 * scripts/translate-owo-battle.mjs (2026-04-23).
 * Original: src/commands/commandList/battle/passives/Magic.js
 * See /LICENSE-OWO-NOTICE.md.
 */
import PassiveInterface from '../PassiveInterface.js';
import WeaponInterface from '../WeaponInterface.js';

/* +[5~20%] increase in magic*/

export default class Magic extends PassiveInterface {
	init() {
		this.id = 2;
		this.name = 'Magic';
		this.basicDesc = 'Increases your Magic';
		this.emojis = [
			'<:cmag:100000000069400432>',
			'<:umag:100000000075822456>',
			'<:rmag:100000000053860770>',
			'<:emag:100000000042801711>',
			'<:mmag:100000000088274123>',
			'<:lmag:100000000099154265>',
			'<:fmag:100000000044563413>',
		];
		this.statDesc = `Increases your ${WeaponInterface.magEmoji}MAG by **?%**`;
		this.qualityList = [[5, 20]];
	}

	alterStats(stats) {
		let bonus = stats.mag[0] * (this.stats[0] / 100);
		stats.mag[1] += bonus;
	}
};
