/*
 * CC-BY-NC-SA-4.0 derivative. Ported from upstream OwO Bot via
 * scripts/translate-owo-battle.mjs (2026-04-23).
 * Original: src/commands/commandList/battle/passives/Energize.js
 * See /LICENSE-OWO-NOTICE.md.
 */
import PassiveInterface from '../PassiveInterface.js';
import WeaponInterface from '../WeaponInterface.js';
import Log from '../util/logUtil.js';

export default class Energize extends PassiveInterface {
	init() {
		this.id = 16;
		this.name = 'Energize';
		this.basicDesc = '';
		this.emojis = [
			'<:cwgen:100000000036050349>',
			'<:uwgen:100000000078040844>',
			'<:rwgen:100000000001600675>',
			'<:ewgen:100000000075840475>',
			'<:mwgen:100000000020252215>',
			'<:lwgen:100000000033066277>',
			'<:fwgen:100000000095441702>',
		];
		this.statDesc = `Replenish **?** ${WeaponInterface.wpEmoji}WP after every turn`;
		this.qualityList = [[20, 40]];
	}

	postTurn(animal, ally, enemy, _action) {
		if (animal.stats.hp[0] <= 0) return;

		if (animal.stats.wp[0] >= animal.stats.wp[1] + animal.stats.wp[3]) return;

		let logs = new Log();
		let replenish = this.stats[0];
		replenish = WeaponInterface.replenish(animal, replenish, animal, {
			me: animal,
			allies: ally,
			enemies: enemy,
		});
		logs.push(`[ENERG] ${animal.nickname} replenished ${replenish.amount} WP`, replenish.logs);

		return logs;
	}
};
