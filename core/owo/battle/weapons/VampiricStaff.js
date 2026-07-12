/*
 * CC-BY-NC-SA-4.0 derivative. Ported from upstream OwO Bot via
 * scripts/translate-owo-battle.mjs (2026-04-23).
 * Original: src/commands/commandList/battle/weapons/VampiricStaff.js
 * See /LICENSE-OWO-NOTICE.md.
 */
import WeaponInterface from '../WeaponInterface.js';
import Logs from '../util/logUtil.js';

export default class VampStaff extends WeaponInterface {
	init() {
		this.id = 7;
		this.name = 'Vampiric Staff';
		this.basicDesc = '';
		this.emojis = [
			'<:cvampstaff:100000000006841873>',
			'<:uvampstaff:100000000085222510>',
			'<:rvampstaff:100000000076374176>',
			'<:evampstaff:100000000061436250>',
			'<:mvampstaff:100000000056653624>',
			'<:lvampstaff:100000000008329792>',
			'<:fvampstaff:100000000044994673>',
		];
		this.pristineEmojis = [
			'<:pcvstaff:1000000000086873429>',
			'<:puvstaff:1000000000037258180>',
			'<:prvstaff:1000000000096767775>',
			'<:pevstaff:1000000000063547351>',
			'<:pmvstaff:1000000000087124514>',
			'<:plvstaff:1000000000075530104>',
			'<:pfvstaff:1000000000076119213>',
		];
		this.defaultEmoji = '<:vampstaff:100000000059351842>';
		this.statDesc =
			'Deal **?%** of your ' +
			WeaponInterface.magEmoji +
			'MAG to ALL enemies and heal ALL allies by the damage dealt';
		this.availablePassives = 'all';
		this.passiveCount = 1;
		this.qualityList = [[25, 45]];
		this.manaRange = [200, 100];
	}

	attackWeapon(me, team, enemy) {
		if (me.stats.hp[0] <= 0) return;

		/* No mana */
		if (me.stats.wp[0] < this.manaCost) return this.attackPhysical(me, team, enemy);

		let logs = new Logs();

		/* Calculate damage */
		let damage = WeaponInterface.getDamage(me.stats.mag, this.stats[0] / 100);

		/* deplete weapon points*/
		let mana = WeaponInterface.useMana(me, this.manaCost, me, {
			me,
			allies: team,
			enemies: enemy,
		});
		let manaLogs = new Logs();
		manaLogs.push(`[VSTAFF] ${me.nickname} used ${mana.amount} WP`, mana.logs);

		/* Deal damage to all opponents*/
		let dealt = 0;
		let logText = `[VSTAFF] ${me.nickname} damaged `;
		let subLogs = new Logs();
		for (let i = 0; i < enemy.length; i++) {
			if (enemy[i].stats.hp[0] > 0) {
				let dmg = WeaponInterface.inflictDamage(me, enemy[i], damage, WeaponInterface.MAGICAL, {
					me,
					allies: team,
					enemies: enemy,
				});
				dealt += dmg.amount;
				logText += `${enemy[i].nickname} -${dmg.amount} | `;
				subLogs.push(dmg.logs);
			}
		}
		logText = logText.slice(0, -2) + 'HP';
		logs.push(logText, subLogs);

		/* Heal all allies */
		let alive = WeaponInterface.getAlive(team);
		alive = alive.length > 1 ? alive.length : 1;
		let heal = dealt / alive;
		logText = `[VSTAFF] ${me.nickname} healed `;
		subLogs = new Logs();
		for (let i = 0; i < team.length; i++) {
			if (team[i].stats.hp[0] > 0) {
				let hl = WeaponInterface.heal(team[i], heal, me, {
					me,
					allies: team,
					enemies: enemy,
				});
				logText += `${team[i].nickname} ${hl.amount} | `;
				subLogs.push(hl.logs);
			}
		}
		logText = logText.slice(0, -2) + 'HP';
		let healLogs = new Logs();
		healLogs.push(logText, subLogs);
		logs.addSubLogs(healLogs);

		logs.addSubLogs(manaLogs);

		return logs;
	}
};
