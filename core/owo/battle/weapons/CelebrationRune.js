/*
 * CC-BY-NC-SA-4.0 derivative. Ported from upstream OwO Bot via
 * scripts/translate-owo-battle.mjs (2026-04-23).
 * Original: src/commands/commandList/battle/weapons/CelebrationRune.js
 * See /LICENSE-OWO-NOTICE.md.
 */
import WeaponInterface from '../WeaponInterface.js';
import Logs from '../util/logUtil.js';

export default class CRune extends WeaponInterface {
	init() {
		this.id = 18;
		this.disabled = true;
		this.name = 'Rune of Celebration';
		this.basicDesc =
			"This item was available to find on OwO Bot's 3 million server event.\nThis item will restore teammate's health and mana over time.";
		this.emojis = [
			'<:ccrune:1000000000037009922>',
			'<:ucrune:1000000000061906248>',
			'<:rcrune:1000000000099190139>',
			'<:ecrune:1000000000024683803>',
			'<:mcrune:1000000000004522984>',
			'<:lcrune:1000000000016837337>',
			'<:fcrune:1000000000069349087>',
		];
		this.pristineEmojis = [
			'<:pccrune:1000000000074127301>',
			'<:pucrune:1000000000087499945>',
			'<:prcrune:1000000000065422062>',
			'<:pecrune:1000000000058775642>',
			'<:pmcrune:1000000000088484939>',
			'<:plcrune:1000000000055697834>',
			'<:pfcrune:1000000000027482758>',
		];
		this.defaultEmoji = '<:crune:1000000000064888352>';
		this.statDesc = 'Apply **Celebration** to an ally with the lowest health for 3 turns.';
		this.availablePassives = 'all';
		this.passiveCount = 1;
		this.qualityList = [];
		this.manaRange = [200, 100];
		this.buffList = [10];
	}

	attackWeapon(me, team, enemy) {
		if (me.stats.hp[0] <= 0) return;

		/* No mana */
		if (me.stats.wp[0] < this.manaCost) return this.attackPhysical(me, team, enemy);

		let logs = new Logs();

		/* Grab lowest hp without buff*/
		let lowest = WeaponInterface.getLowestHp(team, { noBuff: this.buffList[0] });
		if (!lowest || WeaponInterface.isMaxHp(lowest)) return this.attackPhysical(me, team, enemy);

		/* Grab buff and bind it to our animal */
		let buff = this.getBuffs(me)[0];
		let buffLogs = buff.attemptBind(lowest, 3, {
			me: me,
			allies: team,
			enemies: enemy,
		});
		logs.push(`[CRUNE] ${me.nickname} applied Celebration to ${lowest.nickname}`);

		/* deplete weapon points*/
		let mana = WeaponInterface.useMana(me, this.manaCost, me, {
			me,
			allies: team,
			enemies: enemy,
		});
		let manaLogs = new Logs();
		manaLogs.push(`[CRUNE] ${me.nickname} used ${mana.amount} WP`, mana.logs);

		logs.addSubLogs(buffLogs);
		logs.addSubLogs(manaLogs);
		return logs;
	}
};
