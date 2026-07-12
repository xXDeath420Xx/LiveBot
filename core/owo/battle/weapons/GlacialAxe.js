/*
 * CC-BY-NC-SA-4.0 derivative. Ported from upstream OwO Bot via
 * scripts/translate-owo-battle.mjs (2026-04-23).
 * Original: src/commands/commandList/battle/weapons/GlacialAxe.js
 * See /LICENSE-OWO-NOTICE.md.
 */
import WeaponInterface from '../WeaponInterface.js';
import Logs from '../util/logUtil.js';

export default class GlacialAxe extends WeaponInterface {
	init() {
		this.id = 15;
		this.name = 'Glacial Axe';
		this.basicDesc = '';
		this.emojis = [
			'<:cgaxe:100000000018684410>',
			'<:ugaxe:100000000032922689>',
			'<:rgaxe:100000000000093581>',
			'<:egaxe:100000000058807019>',
			'<:mgaxe:100000000025669887>',
			'<:lgaxe:100000000079225027>',
			'<:fgaxe:100000000090111796>',
		];
		this.pristineEmojis = [
			'<:pcgaxe:1000000000057096102>',
			'<:pugaxe:1000000000069529974>',
			'<:prgaxe:1000000000065204235>',
			'<:pegaxe:1000000000055803445>',
			'<:pmgaxe:1000000000045949555>',
			'<:plgaxe:1000000000027813362>',
			'<:pfgaxe:1000000000023240375>',
		];
		this.defaultEmoji = '<:gaxe:100000000051407592>';
		this.statDesc =
			'Deals **?%** of your ' +
			WeaponInterface.strEmoji +
			'STR to a random opponent and apply **Freeze** for 2 turns';
		this.availablePassives = 'all';
		this.passiveCount = 1;
		this.qualityList = [[20, 40]];
		this.manaRange = [280, 180];
		this.buffList = [5];
	}

	attackWeapon(me, team, enemy) {
		if (me.stats.hp[0] <= 0) return;

		/* No mana */
		if (me.stats.wp[0] < this.manaCost) return this.attackPhysical(me, team, enemy);

		/* Grab an enemy that I'm attacking */
		let attacking = WeaponInterface.getAttacking(me, team, enemy, {
			excludeBuff: [this.buffList[0]],
		});
		if (!attacking) return;

		if (attacking.buffs.findIndex((buff) => buff.id === this.buffList[0]) >= 0)
			return this.attackPhysical(me, team, enemy);

		let logs = new Logs();

		/* deplete weapon points*/
		let mana = WeaponInterface.useMana(me, this.manaCost, me, {
			me,
			allies: team,
			enemies: enemy,
		});
		let manaLogs = new Logs();
		manaLogs.push(`[GAXE] ${me.nickname} used ${mana.amount} WP`, mana.logs);

		/* Calculate damage */
		let damage = WeaponInterface.getDamage(me.stats.att, this.stats[0] / 100);

		/* Deal damage and freeze*/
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
			`[GAXE] ${me.nickname} damaged ${attacking.nickname} for ${damage.amount} HP and applied freeze`,
			damage.logs
		);
		logs.addSubLogs(buffLogs);

		logs.addSubLogs(manaLogs);

		return logs;
	}
};
