/*
 * CC-BY-NC-SA-4.0 derivative. Ported from upstream OwO Bot via
 * scripts/translate-owo-battle.mjs (2026-04-23).
 * Original: src/commands/commandList/battle/passives/MagicResist.js
 * See /LICENSE-OWO-NOTICE.md.
 */
import PassiveInterface from '../PassiveInterface.js';
import WeaponInterface from '../WeaponInterface.js';

/* +[5~20%] increase in magical resistance*/

export default class MagicalResistance extends PassiveInterface {
	init() {
		this.id = 6;
		this.name = 'Magical Resistance';
		this.basicDesc = 'Increases your Magical Resistance';
		this.emojis = [
			'<:cmr:100000000074496689>',
			'<:umr:100000000084530290>',
			'<:rmr:100000000010055533>',
			'<:emr:100000000057140365>',
			'<:mmr:100000000026635657>',
			'<:lmr:100000000030937839>',
			'<:fmr:100000000066754850>',
		];
		this.statDesc = `Increases your ${WeaponInterface.mrEmoji}MR by **?%**`;
		this.qualityList = [[15, 35]];
	}

	alterStats(stats) {
		let bonus = stats.mr[0] * (this.stats[0] / 100);
		stats.mr[1] += bonus;
	}
};
