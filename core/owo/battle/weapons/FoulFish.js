/*
 * CC-BY-NC-SA-4.0 derivative. Ported from upstream OwO Bot via
 * scripts/translate-owo-battle.mjs (2026-04-23).
 * Original: src/commands/commandList/battle/weapons/FoulFish.js
 * See /LICENSE-OWO-NOTICE.md.
 */
import WeaponInterface from '../WeaponInterface.js';
import Logs from '../util/logUtil.js';

export default class FoulFish extends WeaponInterface {
	init() {
		this.id = 21;
		this.name = 'Foul Fish';
		this.basicDesc = '';
		this.emojis = [
			'<:cffish:1000000000020407131>',
			'<:uffish:1000000000004966236>',
			'<:rffish:1000000000083464081>',
			'<:effish:1000000000026431482>',
			'<:mffish:1000000000003016662>',
			'<:lffish:1000000000042631709>',
			'<:fffish:1000000000019999421>',
		];
		this.pristineEmojis = [
			'<:pcffish:1000000000035489836>',
			'<:puffish:1000000000006903205>',
			'<:prffish:1000000000028878514>',
			'<:peffish:1000000000057607048>',
			'<:pmffish:1000000000063566109>',
			'<:plffish:1000000000050904120>',
			'<:pfffish:1000000000030856941>',
		];
		this.defaultEmoji = '<:ffish:1000000000055251651>';
		this.statDesc = `Deal **?%** of your ${WeaponInterface.strEmoji}STR to a random enemy and apply **Stinky** for 2 turns.`;
		this.availablePassives = 'all';
		this.passiveCount = 1;
		this.qualityList = [[50, 80]];
		this.manaRange = [280, 180];
		this.buffList = [12];
	}

	attackWeapon(me, team, enemy) {
		if (me.stats.hp[0] <= 0) return;
		/* No mana */
		if (me.stats.wp[0] < this.manaCost) return this.attackPhysical(me, team, enemy);

		let logs = new Logs();

		/* Grab an enemy that I'm attacking */
		let attacking = WeaponInterface.getAttacking(me, team, enemy);
		if (!attacking) return;

		/* deplete weapon points*/
		let mana = WeaponInterface.useMana(me, this.manaCost, me, {
			me,
			allies: team,
			enemies: enemy,
		});
		let manaLogs = new Logs();
		manaLogs.push(`[FFISH] ${me.nickname} used ${mana.amount} WP`, mana.logs);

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
			`[FFISH] ${me.nickname} damaged ${attacking.nickname} for ${damage.amount} HP and applied Stinky`,
			damage.logs
		);
		logs.addSubLogs(buffLogs);

		logs.addSubLogs(manaLogs);

		return logs;
	}
};
