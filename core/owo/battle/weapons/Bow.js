/*
 * CC-BY-NC-SA-4.0 derivative. Ported from upstream OwO Bot via
 * scripts/translate-owo-battle.mjs (2026-04-23).
 * Original: src/commands/commandList/battle/weapons/Bow.js
 * See /LICENSE-OWO-NOTICE.md.
 */
import WeaponInterface from '../WeaponInterface.js';
import Logs from '../util/logUtil.js';

export default class Bow extends WeaponInterface {
	init() {
		this.id = 3;
		this.name = 'Bow';
		this.basicDesc = 'An accurate bow that will deal alot of damage to a single opponent';
		this.emojis = [
			'<:cbow:100000000068849232>',
			'<:ubow:100000000094070930>',
			'<:rbow:100000000085193766>',
			'<:ebow:100000000064665266>',
			'<:mbow:100000000053276340>',
			'<:lbow:100000000054969380>',
			'<:fbow:100000000043027391>',
		];
		this.pristineEmojis = [
			'<:pcbow:1000000000026724536>',
			'<:pubow:1000000000064311218>',
			'<:prbow:1000000000059486024>',
			'<:pebow:1000000000096519167>',
			'<:pmbow:1000000000033689604>',
			'<:plbow:1000000000026094871>',
			'<:pfbow:1000000000031807455>',
		];
		this.defaultEmoji = '<:bow:100000000040092448>';
		this.statDesc = 'Deals **?%** of your ' + WeaponInterface.strEmoji + 'STR to a random opponent';
		this.availablePassives = 'all';
		this.passiveCount = 1;
		this.qualityList = [[110, 160]];
		this.manaRange = [220, 120];
	}

	attackWeapon(me, team, enemy) {
		if (me.stats.hp[0] <= 0) return;

		/* No mana */
		if (me.stats.wp[0] < this.manaCost) return this.attackPhysical(me, team, enemy);

		/* Grab an enemy that I'm attacking */
		let attacking = WeaponInterface.getAttacking(me, team, enemy);
		if (!attacking) return;

		let logs = new Logs();

		/* deplete weapon points*/
		let mana = WeaponInterface.useMana(me, this.manaCost, me, {
			me,
			allies: team,
			enemies: enemy,
		});
		let manaLogs = new Logs();
		manaLogs.push(`[BOW] ${me.nickname} used ${mana.amount} WP`, mana.logs);

		/* Calculate damage */
		let damage = WeaponInterface.getDamage(me.stats.att, this.stats[0] / 100);

		/* Deal damage */
		damage = WeaponInterface.inflictDamage(me, attacking, damage, WeaponInterface.PHYSICAL, {
			me,
			allies: team,
			enemies: enemy,
		});
		logs.push(
			`[BOW] ${me.nickname} damaged ${attacking.nickname} for ${damage.amount} HP`,
			damage.logs
		);

		logs.addSubLogs(manaLogs);

		return logs;
	}
};
