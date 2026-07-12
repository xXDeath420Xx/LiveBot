/*
 * CC-BY-NC-SA-4.0 derivative. Ported from upstream OwO Bot via
 * scripts/translate-owo-battle.mjs (2026-04-23).
 * Original: src/commands/commandList/battle/weapons/Greatsword.js
 * See /LICENSE-OWO-NOTICE.md.
 */
import WeaponInterface from '../WeaponInterface.js';
import Logs from '../util/logUtil.js';

export default class GreatSword extends WeaponInterface {
	init() {
		this.id = 1;
		this.name = 'Great Sword';
		this.basicDesc = 'A great sword that can slash a wide range of opponents';
		this.emojis = [
			'<:cgreatsword:100000000063055049>',
			'<:ugreatsword:100000000090022160>',
			'<:rgreatsword:100000000011167341>',
			'<:egreatsword:100000000032914610>',
			'<:mgreatsword:100000000037761008>',
			'<:lgreatsword:100000000009242090>',
			'<:fgreatsword:100000000002080844>',
		];
		this.pristineEmojis = [
			'<:pcsword:1000000000080321223>',
			'<:pusword:1000000000097459886>',
			'<:prsword:1000000000062859363>',
			'<:pesword:1000000000027686428>',
			'<:pmsword:1000000000012665694>',
			'<:plsword:1000000000026426115>',
			'<:pfsword:1000000000075530835>',
		];
		this.defaultEmoji = '<:greatsword:100000000023446977>';
		this.statDesc = 'Deals **?%** of your ' + WeaponInterface.strEmoji + 'STR to all opponents';
		this.availablePassives = 'all';
		this.passiveCount = 1;
		this.qualityList = [[35, 55]];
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
		manaLogs.push(`[GSWORD] ${me.nickname} used ${mana.amount} WP`, mana.logs);

		/* Calculate damage */
		let damage = WeaponInterface.getDamage(me.stats.att, this.stats[0] / 100);

		/* Deal damage to all opponents*/
		let logText = `[GSWORD] ${me.nickname} damaged `;
		let subLogs = new Logs();
		for (let i = 0; i < enemy.length; i++) {
			if (enemy[i].stats.hp[0] > 0) {
				let dmg = WeaponInterface.inflictDamage(me, enemy[i], damage, WeaponInterface.PHYSICAL, {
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
