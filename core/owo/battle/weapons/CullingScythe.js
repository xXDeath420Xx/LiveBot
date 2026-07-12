/*
 * CC-BY-NC-SA-4.0 derivative. Ported from upstream OwO Bot via
 * scripts/translate-owo-battle.mjs (2026-04-23).
 * Original: src/commands/commandList/battle/weapons/CullingScythe.js
 * See /LICENSE-OWO-NOTICE.md.
 */
import WeaponInterface from '../WeaponInterface.js';
import Logs from '../util/logUtil.js';

export default class CullingScythe extends WeaponInterface {
	init() {
		this.id = 17;
		this.name = 'Culling Scythe';
		this.basicDesc = '';
		this.emojis = [
			'<:csythe:100000000065879717>',
			'<:usythe:100000000099588792>',
			'<:rsythe:100000000008000763>',
			'<:esythe:100000000033734591>',
			'<:msythe:100000000022247013>',
			'<:lsythe:100000000024218495>',
			'<:fsythe:100000000080476831>',
		];
		this.pristineEmojis = [
			'<:pcsythe:1000000000021716144>',
			'<:pusythe:1000000000082418553>',
			'<:prsythe:1000000000015834802>',
			'<:pesythe:1000000000049787378>',
			'<:pmsythe:1000000000090338705>',
			'<:plsythe:1000000000005093417>',
			'<:pfsythe:1000000000082206558>',
		];
		this.defaultEmoji = '<:sythe:100000000084004959>';
		this.statDesc =
			'Deals **?%** of your ' +
			WeaponInterface.strEmoji +
			' STR to a random enemy and applies **Mortality** for 2 turns';
		this.availablePassives = 'all';
		this.passiveCount = 1;
		this.qualityList = [[70, 100]];
		this.manaRange = [200, 100];
		this.buffList = [9];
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
		manaLogs.push(`[CSYTH] ${me.nickname} used ${mana.amount} WP`, mana.logs);

		/* Calculate damage */
		let damage = WeaponInterface.getDamage(me.stats.att, this.stats[0] / 100);

		/* Deal damage */
		damage = WeaponInterface.inflictDamage(me, attacking, damage, WeaponInterface.PHYSICAL, {
			me,
			allies: team,
			enemies: enemy,
		});
		let buff = this.getBuffs(me)[0];
		let buffLogs = buff.attemptBind(attacking, 2, {
			me,
			allies: team,
			enemies: enemy,
		});
		logs.push(
			`[CSYTH] ${me.nickname} damaged ${attacking.nickname} for ${damage.amount} HP and applied Mortality`,
			damage.logs
		);
		logs.addSubLogs(buffLogs);

		logs.addSubLogs(manaLogs);

		return logs;
	}
};
