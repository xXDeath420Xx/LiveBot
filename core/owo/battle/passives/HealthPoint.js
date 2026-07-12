/*
 * CC-BY-NC-SA-4.0 derivative. Ported from upstream OwO Bot via
 * scripts/translate-owo-battle.mjs (2026-04-23).
 * Original: src/commands/commandList/battle/passives/HealthPoint.js
 * See /LICENSE-OWO-NOTICE.md.
 */
import PassiveInterface from '../PassiveInterface.js';
import WeaponInterface from '../WeaponInterface.js';

/* +[5~20%] increase in hp*/

export default class HealthPoint extends PassiveInterface {
	init() {
		this.id = 3;
		this.name = 'Health Point';
		this.basicDesc = 'Increases your Health Points';
		this.emojis = [
			'<:chp:100000000075488632>',
			'<:uhp:100000000045402043>',
			'<:rhp:100000000015868291>',
			'<:ehp:100000000006448426>',
			'<:mhp:100000000095226493>',
			'<:lhp:100000000093538522>',
			'<:fhp:100000000011307251>',
		];
		this.statDesc = `Increases your ${WeaponInterface.hpEmoji}HP by **?%**`;
		this.qualityList = [[5, 20]];
	}

	alterStats(stats) {
		let bonus = stats.hp[1] * (this.stats[0] / 100);
		stats.hp[3] += bonus;
	}
};
