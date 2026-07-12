/*
 * CC-BY-NC-SA-4.0 derivative. Ported from upstream OwO Bot via
 * scripts/translate-owo-battle.mjs (2026-04-23).
 * Original: src/commands/commandList/battle/passives/Sprout.js
 * See /LICENSE-OWO-NOTICE.md.
 */
import PassiveInterface from '../PassiveInterface.js';
import Log from '../util/logUtil.js';

export default class Sprout extends PassiveInterface {
	init() {
		this.id = 17;
		this.name = 'Sprout';
		this.basicDesc = '';
		this.emojis = [
			'<:csprout:100000000056693443>',
			'<:usprout:100000000045210879>',
			'<:rsprout:100000000040805154>',
			'<:esprout:100000000064564725>',
			'<:msprout:100000000074793567>',
			'<:lsprout:100000000047584608>',
			'<:fsprout:100000000007638812>',
		];
		this.statDesc = 'Increase all incoming healing by **?%**';
		this.qualityList = [[20, 40]];
	}

	healed(animal, healer, amount, _tag) {
		let logs = new Log();

		// Bonus heals
		let bonus = amount[0] * (this.stats[0] / 100);
		amount[1] += bonus;

		logs.push(`[SPRT] ${animal.nickname} gained an additional ${Math.round(bonus)} HP`);

		return logs;
	}
};
