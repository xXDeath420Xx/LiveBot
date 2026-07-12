/*
 * CC-BY-NC-SA-4.0 derivative. Ported from upstream OwO Bot via
 * scripts/translate-owo-battle.mjs (2026-04-23).
 * Original: src/commands/commandList/battle/passives/Manatap.js
 * See /LICENSE-OWO-NOTICE.md.
 */
import PassiveInterface from '../PassiveInterface.js';
import WeaponInterface from '../WeaponInterface.js';
import Log from '../util/logUtil.js';

export default class ManaTap extends PassiveInterface {
	init() {
		this.id = 9;
		this.name = 'Mana Tap';
		this.basicDesc = '';
		this.emojis = [
			'<:cmanatap:100000000037731138>',
			'<:umanatap:100000000061599376>',
			'<:rmanatap:100000000045090203>',
			'<:emanatap:100000000031347513>',
			'<:mmanatap:100000000073281798>',
			'<:lmanatap:100000000093120397>',
			'<:fmanatap:100000000076130673>',
		];
		this.statDesc =
			'All damage you deal replenishes your ' +
			WeaponInterface.wpEmoji +
			'WP for **?%** of the damage dealt!';
		this.qualityList = [[15, 30]];
	}

	postAttack(animal, attackee, totalDamage, type, tags) {
		let logs = new Log();

		let mana = (totalDamage * this.stats[0]) / 100;
		mana = WeaponInterface.replenish(animal, mana, animal, tags);

		logs.push(`[MTAP] ${animal.nickname} replenished ${mana.amount} WP`, mana.logs);
		return logs;
	}
};
