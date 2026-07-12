/*
 * CC-BY-NC-SA-4.0 derivative. Ported from upstream OwO Bot via
 * scripts/translate-owo-battle.mjs (2026-04-23).
 * Original: src/commands/commandList/battle/passives/Strength.js
 * See /LICENSE-OWO-NOTICE.md.
 */
import PassiveInterface from '../PassiveInterface.js';
import WeaponInterface from '../WeaponInterface.js';

/* +[5~20%] increase in strength */

export default class Strength extends PassiveInterface {
	init() {
		this.id = 1;
		this.name = 'Strength';
		this.basicDesc = 'Increases your Strength';
		this.emojis = [
			'<:catt:100000000001314394>',
			'<:uatt:100000000008725746>',
			'<:ratt:100000000042010179>',
			'<:eatt:100000000013873744>',
			'<:matt:100000000021842433>',
			'<:latt:100000000043622112>',
			'<:fatt:100000000029056226>',
		];
		this.statDesc = `Increases your ${WeaponInterface.strEmoji}STR by **?%**`;
		this.qualityList = [[5, 20]];
	}

	alterStats(stats) {
		let bonus = stats.att[0] * (this.stats[0] / 100);
		stats.att[1] += bonus;
	}
};
