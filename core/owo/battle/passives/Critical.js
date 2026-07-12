/*
 * CC-BY-NC-SA-4.0 derivative. Ported from upstream OwO Bot via
 * scripts/translate-owo-battle.mjs (2026-04-23).
 * Original: src/commands/commandList/battle/passives/Critical.js
 * See /LICENSE-OWO-NOTICE.md.
 */
import PassiveInterface from '../PassiveInterface.js';
import Log from '../util/logUtil.js';

export default class Critical extends PassiveInterface {
	init() {
		this.id = 12;
		this.name = 'Critical';
		this.basicDesc = '';
		this.emojis = [
			'<:ccritical:100000000002672814>',
			'<:ucritical:100000000063209782>',
			'<:rcritical:100000000003224197>',
			'<:ecritical:100000000083454873>',
			'<:mcritical:100000000075080636>',
			'<:lcritical:100000000059496055>',
			'<:fcritical:100000000090694458>',
		];
		this.statDesc =
			'Every attack has a **?%** chance to deal **?%** more damage. This can apply to heals.';
		this.qualityList = [
			[10, 30],
			[25, 50],
		];
	}

	attack(animal, attackee, damage, _type, _tags) {
		if (Math.random() * 100 > this.stats[0]) return;

		let logs = new Log();

		let extraDamage = (damage[0] * this.stats[1]) / 100;
		damage[1] += extraDamage;

		logs.push(`[CRIT] ${animal.nickname} dealt ${Math.round(extraDamage)} extra damage`);
		return logs;
	}

	heal(animal, healer, amount, _tag) {
		if (Math.random() * 100 > this.stats[0]) return;

		let logs = new Log();

		let extraHeal = (amount[0] * this.stats[1]) / 100;
		amount[1] += extraHeal;

		logs.push(`[CRIT] ${animal.nickname} healed ${Math.round(extraHeal)} extra health`);
		return logs;
	}
};
