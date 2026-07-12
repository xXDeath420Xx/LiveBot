/*
 * CC-BY-NC-SA-4.0 derivative. Ported from upstream OwO Bot via
 * scripts/translate-owo-battle.mjs (2026-04-23).
 * Original: src/commands/commandList/battle/weapons/AbsorbWand.js
 * See /LICENSE-OWO-NOTICE.md.
 */
import WeaponInterface from '../WeaponInterface.js';
import Logs from '../util/logUtil.js';

export default class AbsorbWand extends WeaponInterface {
	init() {
		this.id = 9;
		this.name = 'Wand of Absorption';
		this.basicDesc = '';
		this.emojis = [
			'<:cawand:100000000003291926>',
			'<:uawand:100000000075244775>',
			'<:rawand:100000000049450208>',
			'<:eawand:100000000069354594>',
			'<:mawand:100000000081247276>',
			'<:lawand:100000000036800575>',
			'<:fawand:100000000075635157>',
		];
		this.pristineEmojis = [
			'<:pcawand:1000000000071987687>',
			'<:puawand:1000000000041028062>',
			'<:prawand:1000000000098542775>',
			'<:peawand:1000000000053435324>',
			'<:pmawand:1000000000009390319>',
			'<:plawand:1000000000064896123>',
			'<:pfawand:1000000000010239050>',
		];
		this.defaultEmoji = '<:awand:100000000024520976>';
		this.statDesc =
			'Deal **?%** of your ' +
			WeaponInterface.magEmoji +
			'MAG to a random enemy and transfer their ' +
			WeaponInterface.wpEmoji +
			'WP to an ally equal to **?%** of the damage done';
		this.availablePassives = 'all';
		this.passiveCount = 1;
		this.qualityList = [
			[80, 100],
			[20, 40],
		];
		this.manaRange = [250, 150];
	}

	attackWeapon(me, team, enemy) {
		if (me.stats.hp[0] <= 0) return;

		/* No mana */
		if (me.stats.wp[0] < this.manaCost) return this.attackPhysical(me, team, enemy);

		let logs = new Logs();

		/* deplete weapon points*/
		let mana = WeaponInterface.useMana(me, this.manaCost, me, {
			me,
			allies: team,
			enemies: enemy,
		});
		let manaLogs = new Logs();
		manaLogs.push(`[AWAND] ${me.nickname} used ${mana.amount} WP`, mana.logs);

		/* Grab an enemy that I'm attacking */
		let attacking = WeaponInterface.getAttacking(me, team, enemy);
		if (!attacking) return;

		/* Calculate damage */
		let damage = WeaponInterface.getDamage(me.stats.mag, this.stats[0] / 100);

		/* Deal damage */
		damage = WeaponInterface.inflictDamage(me, attacking, damage, WeaponInterface.MAGICAL, {
			me,
			allies: team,
			enemies: enemy,
		});

		/* Steal WP */
		let stole = (damage.amount * this.stats[1]) / 100;
		if (stole > attacking.stats.wp[0]) stole = attacking.stats.wp[0];
		attacking.stats.wp[0] -= stole;

		/* Give to lowest ally */
		let lowestWp = WeaponInterface.getLowestWp(team);
		let replenishLogs;
		if (lowestWp)
			replenishLogs = WeaponInterface.replenish(lowestWp, stole, me, {
				me,
				allies: team,
				enemies: enemy,
			});

		/* Add everything to logs */
		if (!lowestWp || !replenishLogs)
			logs.push(`[AWAND] ${me.nickname} damaged ${attacking.nickname} for ${damage.amount} HP`);
		else
			logs.push(
				`[AWAND] ${me.nickname} damaged ${attacking.nickname} for ${
					damage.amount
				} HP and transfered ${Math.round(stole)} WP to ${lowestWp.nickname}`
			);
		logs.addSubLogs(damage.logs);
		if (replenishLogs) logs.addSubLogs(replenishLogs.logs);
		logs.addSubLogs(manaLogs);

		return logs;
	}
};
