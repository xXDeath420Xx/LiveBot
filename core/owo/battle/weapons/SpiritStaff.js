/*
 * CC-BY-NC-SA-4.0 derivative. Ported from upstream OwO Bot via
 * scripts/translate-owo-battle.mjs (2026-04-23).
 * Original: src/commands/commandList/battle/weapons/SpiritStaff.js
 * See /LICENSE-OWO-NOTICE.md.
 */
import WeaponInterface from '../WeaponInterface.js';
import Logs from '../util/logUtil.js';

export default class SpiritStaff extends WeaponInterface {
	init() {
		this.id = 12;
		this.name = 'Spirit Staff';
		this.basicDesc = '';
		this.emojis = [
			'<:csstaff:100000000070687019>',
			'<:usstaff:100000000074291890>',
			'<:rsstaff:100000000050115025>',
			'<:esstaff:100000000005534189>',
			'<:msstaff:100000000020173455>',
			'<:lsstaff:100000000079710229>',
			'<:fsstaff:100000000004093722>',
		];
		this.pristineEmojis = [
			'<:pcsstaff:1000000000041857028>',
			'<:pusstaff:1000000000096955175>',
			'<:prsstaff:1000000000070817208>',
			'<:pesstaff:1000000000082816390>',
			'<:pmsstaff:1000000000072781817>',
			'<:plsstaff:1000000000034784846>',
			'<:pfsstaff:1000000000035363858>',
		];
		this.defaultEmoji = '<:sstaff:100000000023014093>';
		this.statDesc =
			'Heal all allies for **?%** of your ' +
			WeaponInterface.magEmoji +
			'MAG and applies **Defense Up** for 2 turns';
		this.availablePassives = 'all';
		this.passiveCount = 1;
		this.qualityList = [[30, 50]];
		this.manaRange = [225, 125];
		this.buffList = [4];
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
		manaLogs.push(`[SSTAFF] ${me.nickname} used ${mana.amount} WP`, mana.logs);

		/* Heal all allies */
		let subLogs = new Logs();
		let heal = WeaponInterface.getDamage(me.stats.mag, this.stats[0] / 100);
		for (let i = 0; i < team.length; i++) {
			if (team[i].stats.hp[0] > 0) {
				// Heal
				let hl = WeaponInterface.heal(team[i], heal, me, {
					me,
					allies: team,
					enemies: enemy,
				});
				subLogs.push(hl.logs);
				// Apply buff
				let buff = this.getBuffs(me)[0];
				let buffLogs = buff.attemptBind(team[i], 2, {
					me: team[i],
					allies: team,
					enemies: enemy,
				});
				subLogs.push(buffLogs);
			}
		}

		let logText = `[SSTAFF] ${me.nickname} healed allies for ${heal} HP and applied Defense Up`;

		logs.push(logText, subLogs);
		logs.addSubLogs(manaLogs);

		return logs;
	}
};
