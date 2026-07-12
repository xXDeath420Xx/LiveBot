/*
 * CC-BY-NC-SA-4.0 derivative. Ported from upstream OwO Bot via
 * scripts/translate-owo-battle.mjs (2026-04-23).
 * Original: src/commands/commandList/battle/passives/Lifesteal.js
 * See /LICENSE-OWO-NOTICE.md.
 */
import PassiveInterface from '../PassiveInterface.js';
import WeaponInterface from '../WeaponInterface.js';
import Log from '../util/logUtil.js';

/* +[10~25%] lifesteal*/

export default class Lifesteal extends PassiveInterface {
	init() {
		this.id = 7;
		this.name = 'Lifesteal';
		this.basicDesc = 'All attacks heal you!';
		this.emojis = [
			'<:clifesteal:100000000050817185>',
			'<:ulifesteal:100000000003415766>',
			'<:rlifesteal:100000000013283020>',
			'<:elifesteal:100000000037800778>',
			'<:mlifesteal:100000000073467777>',
			'<:llifesteal:100000000037143928>',
			'<:flifesteal:100000000053183807>',
		];
		this.statDesc = 'All damage you deal heals you for **?%** of the damage dealt!';
		this.qualityList = [[15, 35]];
	}

	postAttack(animal, attackee, totalDamage, type, tags) {
		if (tags.has('lifesteal', animal) || tags.has('kamikaze', animal) || animal.stats.hp[0] <= 0)
			return;

		let logs = new Log();
		let heal = (totalDamage * this.stats[0]) / 100;
		const tagsCopy = tags.copyAdd('lifesteal', animal);
		heal = WeaponInterface.heal(animal, heal, animal, tagsCopy);

		logs.push(`[LIFESTEAL] ${animal.nickname} heals for ${heal.amount} HP`, heal.logs);
		return logs;
	}
};
