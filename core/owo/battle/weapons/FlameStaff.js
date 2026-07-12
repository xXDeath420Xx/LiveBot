/*
 * CC-BY-NC-SA-4.0 derivative. Ported from upstream OwO Bot via
 * scripts/translate-owo-battle.mjs (2026-04-23).
 * Original: src/commands/commandList/battle/weapons/FlameStaff.js
 * See /LICENSE-OWO-NOTICE.md.
 */
import WeaponInterface from '../WeaponInterface.js';
import Logs from '../util/logUtil.js';

export default class FStaff extends WeaponInterface {
	init() {
		this.id = 10;
		this.name = 'Flame Staff';
		this.basicDesc = '';
		this.emojis = [
			'<:cfstaff:100000000006136683>',
			'<:ufstaff:100000000070871486>',
			'<:rfstaff:100000000038587023>',
			'<:efstaff:100000000058850969>',
			'<:mfstaff:100000000032301947>',
			'<:lfstaff:100000000057370884>',
			'<:ffstaff:100000000040741763>',
		];
		this.pristineEmojis = [
			'<:pcfstaff:1000000000083051049>',
			'<:pufstaff:1000000000037948382>',
			'<:prfstaff:1000000000060563815>',
			'<:pefstaff:1000000000084366943>',
			'<:pmfstaff:1000000000008873787>',
			'<:plfstaff:1000000000014902244>',
			'<:pffstaff:1000000000010146462>',
		];
		this.defaultEmoji = '<:fstaff:100000000055764090>';
		this.statDesc =
			'Deals **?%** of your ' +
			WeaponInterface.magEmoji +
			' MAG to a random enemy and applies **flame** for 3 turns';
		this.availablePassives = 'all';
		this.passiveCount = 1;
		this.qualityList = [[75, 95]];
		this.manaRange = [200, 100];
		this.buffList = [3];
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
		manaLogs.push(`[FSTAFF] ${me.nickname} used ${mana.amount} WP`, mana.logs);

		/* Calculate damage */
		let damage = WeaponInterface.getDamage(me.stats.mag, this.stats[0] / 100);

		/* Deal damage */
		damage = WeaponInterface.inflictDamage(me, attacking, damage, WeaponInterface.MAGICAL, {
			me,
			allies: team,
			enemies: enemy,
		});
		let buff = this.getBuffs(me)[0];
		let buffLogs = buff.attemptBind(attacking, 3, {
			me,
			allies: team,
			enemies: enemy,
		});
		logs.push(
			`[FSTAFF] ${me.nickname} damaged ${attacking.nickname} for ${damage.amount} HP and applied flame`,
			damage.logs
		);
		logs.addSubLogs(buffLogs);

		logs.addSubLogs(manaLogs);

		return logs;
	}
};
