/*
 * CC-BY-NC-SA-4.0 derivative. Ported from upstream OwO Bot via
 * scripts/translate-owo-battle.mjs (2026-04-23).
 * Original: src/commands/commandList/battle/passives/WeaponPoint.js
 * See /LICENSE-OWO-NOTICE.md.
 */
import PassiveInterface from '../PassiveInterface.js';
import WeaponInterface from '../WeaponInterface.js';

/* +[5~20%] increase in wp*/

export default class WeaponPoint extends PassiveInterface {
	init() {
		this.id = 4;
		this.name = 'Weapon Point';
		this.basicDesc = 'Increases your Weapon Points';
		this.emojis = [
			'<:cwp:100000000093164185>',
			'<:uwp:100000000009509778>',
			'<:rwp:100000000059870637>',
			'<:ewp:100000000099234706>',
			'<:mwp:100000000026231122>',
			'<:lwp:100000000047127401>',
			'<:fwp:100000000003854118>',
		];
		this.statDesc = `Increases your ${WeaponInterface.wpEmoji}WP by **?%**`;
		this.qualityList = [[10, 30]];
	}

	alterStats(stats) {
		let bonus = stats.wp[1] * (this.stats[0] / 100);
		stats.wp[3] += bonus;
	}
};
