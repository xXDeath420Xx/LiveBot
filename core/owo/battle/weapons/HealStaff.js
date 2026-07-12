/*
 * CC-BY-NC-SA-4.0 derivative. Ported from upstream OwO Bot via
 * scripts/translate-owo-battle.mjs (2026-04-23).
 * Original: src/commands/commandList/battle/weapons/HealStaff.js
 * See /LICENSE-OWO-NOTICE.md.
 */
import WeaponInterface from '../WeaponInterface.js';
import Logs from '../util/logUtil.js';

export default class HealStaff extends WeaponInterface {
	init() {
		this.id = 2;
		this.name = 'Healing Staff';
		this.basicDesc = 'A staff that can heal allies!';
		this.emojis = [
			'<:chealstaff:100000000025359667>',
			'<:uhealstaff:100000000044684611>',
			'<:rhealstaff:100000000070649846>',
			'<:ehealstaff:100000000054374352>',
			'<:mhealstaff:100000000031625198>',
			'<:lhealstaff:100000000038061561>',
			'<:fhealstaff:100000000029788264>',
		];
		this.pristineEmojis = [
			'<:pchstaff:1000000000070911846>',
			'<:puhstaff:1000000000051477897>',
			'<:prhstaff:1000000000084987337>',
			'<:pehstaff:1000000000009116155>',
			'<:pmhstaff:1000000000025948272>',
			'<:plhstaff:1000000000066976593>',
			'<:pfhstaff:1000000000018817986>',
		];
		this.defaultEmoji = '<:healstaff:100000000007773022>';
		this.statDesc = `Heals **?%** of your ${WeaponInterface.magEmoji}MAG to the lowest health ally. This weapon can overheal up to 50% of max ${WeaponInterface.hpEmoji}HP.`;
		this.availablePassives = 'all';
		this.passiveCount = 1;
		this.qualityList = [[100, 150]];
		this.manaRange = [225, 150];
	}

	attackWeapon(me, team, enemy) {
		if (me.stats.hp[0] <= 0) return;

		/* No mana */
		if (me.stats.wp[0] < this.manaCost) return this.attackPhysical(me, team, enemy);

		let logs = new Logs();

		/* Grab lowest hp */
		let lowest = WeaponInterface.getLowestHp(team);
		if (!lowest || WeaponInterface.isMaxHp(lowest, { overheal: true }))
			return this.attackPhysical(me, team, enemy);

		/* Calculate heal */
		let heal = WeaponInterface.getDamage(me.stats.mag, this.stats[0] / 100);

		/* deplete weapon points*/
		let mana = WeaponInterface.useMana(me, this.manaCost, me, {
			me,
			allies: team,
			enemies: enemy,
		});
		let manaLogs = new Logs();
		manaLogs.push(`[HSTAFF] ${me.nickname} used ${mana.amount} WP`, mana.logs);

		/* Heal ally */
		heal = WeaponInterface.heal(
			lowest,
			heal,
			me,
			{
				me,
				allies: team,
				enemies: enemy,
			},
			{ overheal: true }
		);
		logs.push(`[HSTAFF] ${me.nickname} healed ${lowest.nickname} for ${heal.amount} HP`, heal.logs);

		logs.addSubLogs(manaLogs);

		return logs;
	}
};
