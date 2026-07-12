/*
 * CC-BY-NC-SA-4.0 derivative. Ported from upstream OwO Bot via
 * scripts/translate-owo-battle.mjs (2026-04-23).
 * Original: src/commands/commandList/battle/passives/Snail.js
 * See /LICENSE-OWO-NOTICE.md.
 */
import PassiveInterface from '../PassiveInterface.js';
import WeaponInterface from '../WeaponInterface.js';
import Log from '../util/logUtil.js';

export default class Snail extends PassiveInterface {
	init() {
		this.id = 20;
		this.name = 'Snail';
		this.basicDesc = '';
		this.emojis = [
			'<:csnail:1000000000009823385>',
			'<:usnail:1000000000015517433>',
			'<:rsnail:1000000000010042840>',
			'<:esnail:1000000000058288609>',
			'<:msnail:1000000000007039850>',
			'<:lsnail:1000000000075185913>',
			'<:fsnail:1000000000035469639>',
		];
		this.statDesc =
			'Your pet snail fights with you. Whenever you attack an animal, snail will slap a random enemy for **?%** of the damage dealt.';
		this.qualityList = [[5, 15]];
	}

	postAttack(animal, _attackee, damage, type, tags) {
		if (tags.has('snail', animal)) return;
		let logs = new Log();

		let snailDamage = (damage * this.stats[0]) / 100;

		/* Grab an enemy that I'm attacking */
		const allies = tags.getAnimalAllies(animal);
		const enemies = tags.getAnimalEnemies(animal);
		let attacking = WeaponInterface.getAttacking(animal, allies, enemies, { ignoreChoose: true });
		if (!attacking) return;

		const copyTags = tags.copyAdd('snail', animal, {
			me: animal,
			allies: tags.allies,
			enemies: tags.enemies,
		});
		// damage variable already has res applied, no need to recalculate res twice.
		snailDamage = WeaponInterface.inflictDamage(animal, attacking, snailDamage, type, copyTags, {
			bypassRes: true,
		});
		logs.push(
			`[SNAIL] ${animal.nickname}'s pet snail slapped ${attacking.nickname} for ${snailDamage.amount} HP`,
			snailDamage.logs
		);

		return logs;
	}
};
