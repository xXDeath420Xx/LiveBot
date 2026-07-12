/*
 * CC-BY-NC-SA-4.0 derivative. Ported from upstream OwO Bot via
 * scripts/translate-owo-battle.mjs (2026-04-23).
 * Original: src/commands/commandList/battle/weapons/EnergyStaff.js
 * See /LICENSE-OWO-NOTICE.md.
 */
import WeaponInterface from '../WeaponInterface.js';
import Logs from '../util/logUtil.js';

export default class EnergyStaff extends WeaponInterface {
	init() {
		this.id = 11;
		this.name = 'Energy Staff';
		this.basicDesc = '';
		this.emojis = [
			'<:cestaff:100000000007200502>',
			'<:uestaff:100000000046822413>',
			'<:restaff:100000000064453497>',
			'<:eestaff:100000000070029677>',
			'<:mestaff:100000000070871529>',
			'<:lestaff:100000000048042502>',
			'<:festaff:100000000071392382>',
		];
		this.pristineEmojis = [
			'<:pcestaff:1000000000096456886>',
			'<:puestaff:1000000000070148748>',
			'<:prestaff:1000000000072152472>',
			'<:peestaff:1000000000068716175>',
			'<:pmestaff:1000000000057863165>',
			'<:plestaff:1000000000059378053>',
			'<:pfestaff:1000000000040363434>',
		];
		this.defaultEmoji = '<:estaff:100000000090706840>';
		this.statDesc =
			'Sends a wave of energy and deals **?%** of your ' +
			WeaponInterface.magEmoji +
			'MAG to all opponents';
		this.availablePassives = 'all';
		this.passiveCount = 1;
		this.qualityList = [[35, 65]];
		this.manaRange = [200, 100];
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
		manaLogs.push(`[ESTAFF] ${me.nickname} used ${mana.amount} WP`, mana.logs);

		/* Calculate damage */
		let damage = WeaponInterface.getDamage(me.stats.mag, this.stats[0] / 100);

		/* Deal damage to all opponents*/
		let logText = `[ESTAFF] ${me.nickname} damaged `;
		let subLogs = new Logs();
		for (let i = 0; i < enemy.length; i++) {
			if (enemy[i].stats.hp[0] > 0) {
				let dmg = WeaponInterface.inflictDamage(me, enemy[i], damage, WeaponInterface.MAGICAL, {
					me,
					allies: team,
					enemies: enemy,
				});
				logText += `${enemy[i].nickname} -${dmg.amount} | `;
				subLogs.push(dmg.logs);
			}
		}
		logText = logText.slice(0, -2) + 'HP';

		logs.push(logText, subLogs);
		logs.addSubLogs(manaLogs);

		return logs;
	}
};
