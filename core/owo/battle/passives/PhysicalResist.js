/*
 * CC-BY-NC-SA-4.0 derivative. Ported from upstream OwO Bot via
 * scripts/translate-owo-battle.mjs (2026-04-23).
 * Original: src/commands/commandList/battle/passives/PhysicalResist.js
 * See /LICENSE-OWO-NOTICE.md.
 */
import PassiveInterface from '../PassiveInterface.js';
import WeaponInterface from '../WeaponInterface.js';

/* +[5~20%] increase in physical resistance*/

export default class PhysicalResistance extends PassiveInterface {
	init() {
		this.id = 5;
		this.name = 'Physical Resistance';
		this.basicDesc = 'Increases your Physical Resistance';
		this.emojis = [
			'<:cpr:100000000063219965>',
			'<:upr:100000000080845178>',
			'<:rpr:100000000083658738>',
			'<:epr:100000000045728317>',
			'<:mpr:100000000099073538>',
			'<:lpr:100000000053408948>',
			'<:fpr:100000000004844429>',
		];
		this.statDesc = `Increases your ${WeaponInterface.prEmoji}PR by **?%**`;
		this.qualityList = [[15, 35]];
	}

	alterStats(stats) {
		let bonus = stats.pr[0] * (this.stats[0] / 100);
		stats.pr[1] += bonus;
	}
};
