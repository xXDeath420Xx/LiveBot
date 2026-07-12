/*
 * CC-BY-NC-SA-4.0 derivative. Ported from upstream OwO Bot via
 * scripts/translate-owo-battle.mjs (2026-04-23).
 * Original: src/commands/commandList/battle/passives/Regeneration.js
 * See /LICENSE-OWO-NOTICE.md.
 */
import PassiveInterface from '../PassiveInterface.js';
import WeaponInterface from '../WeaponInterface.js';
import Log from '../util/logUtil.js';

export default class Regeneration extends PassiveInterface {
	init() {
		this.id = 15;
		this.name = 'Regeneration';
		this.basicDesc = '';
		this.emojis = [
			'<:chgen:100000000010020198>',
			'<:uhgen:100000000043337700>',
			'<:rhgen:100000000064518261>',
			'<:ehgen:100000000084707922>',
			'<:mhgen:100000000015435624>',
			'<:lhgen:100000000052963290>',
			'<:fhgen:100000000045136006>',
		];
		this.statDesc = 'Heal **?%** of your max ' + WeaponInterface.hpEmoji + 'HP after every turn';
		this.qualityList = [[5, 10]];
	}

	postTurn(animal, ally, enemy, _action) {
		if (animal.stats.hp[0] <= 0) return;

		let logs = new Log();
		let heal = (animal.stats.hp[1] + animal.stats.hp[3]) * (this.stats[0] / 100);
		heal = WeaponInterface.heal(animal, heal, animal, {
			me: animal,
			allies: ally,
			enemies: enemy,
		});
		logs.push(`[REGEN] ${animal.nickname} heals for ${heal.amount} HP`, heal.logs);

		return logs;
	}
};
