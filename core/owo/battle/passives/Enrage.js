/*
 * CC-BY-NC-SA-4.0 derivative. Ported from upstream OwO Bot via
 * scripts/translate-owo-battle.mjs (2026-04-23).
 * Original: src/commands/commandList/battle/passives/Enrage.js
 * See /LICENSE-OWO-NOTICE.md.
 */
import PassiveInterface from '../PassiveInterface.js';
import Log from '../util/logUtil.js';

export default class Enrage extends PassiveInterface {
	init() {
		this.id = 18;
		this.name = 'Enrage';
		this.basicDesc = '';
		this.emojis = [
			'<:cenrage:100000000096729789>',
			'<:uenrage:100000000007549704>',
			'<:renrage:100000000093028232>',
			'<:eenrage:100000000024396230>',
			'<:menrage:100000000075410357>',
			'<:lenrage:100000000091550173>',
			'<:fenrage:100000000009769912>',
		];
		this.statDesc = 'Every 10% of missing health gives +**?%** damage';
		this.qualityList = [[1, 4]];
	}

	attack(animal, attackee, damage, _type, _tags) {
		let maxHP = animal.stats.hp[1] + animal.stats.hp[3];
		let currentHP = animal.stats.hp[0];
		if (currentHP >= maxHP) return;

		let logs = new Log();

		let percentMissing = (1 - currentHP / maxHP) * (100 / 10);
		let extraDamage = damage[0] * (this.stats[0] / 100) * percentMissing;
		if (Math.floor(extraDamage) <= 0) return;
		damage[1] += extraDamage;

		logs.push(`[ENRA] ${animal.nickname} dealt ${Math.round(extraDamage)} extra damage`);
		return logs;
	}
};
