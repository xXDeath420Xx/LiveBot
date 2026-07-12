/*
 * CC-BY-NC-SA-4.0 derivative. Ported from upstream OwO Bot via
 * scripts/translate-owo-battle.mjs (2026-04-23).
 * Original: src/commands/commandList/battle/weapons/Shield.js
 * See /LICENSE-OWO-NOTICE.md.
 */
import WeaponInterface from '../WeaponInterface.js';
import battleUtil from '../util/battleUtil.js';
import Logs from '../util/logUtil.js';

export default class Shield extends WeaponInterface {
	init() {
		this.id = 5;
		this.name = "Defender's Aegis";
		this.basicDesc = '';
		this.emojis = [
			'<:cshield:100000000028013649>',
			'<:ushield:100000000040162765>',
			'<:rshield:100000000028932968>',
			'<:eshield:100000000002915631>',
			'<:mshield:100000000078545940>',
			'<:lshield:100000000020773672>',
			'<:fshield:100000000096639789>',
		];
		this.pristineEmojis = [
			'<:pcshield:1000000000022658058>',
			'<:pushield:1000000000097617213>',
			'<:prshield:1000000000020354312>',
			'<:peshield:1000000000073421741>',
			'<:pmshield:1000000000003409216>',
			'<:plshield:1000000000090286443>',
			'<:pfshield:1000000000057923865>',
		];
		this.defaultEmoji = '<:shield:100000000044815684>';
		this.statDesc = 'Adds a **taunt** buff to your animal for 2 turns';
		this.availablePassives = 'all';
		this.passiveCount = 1;
		this.qualityList = [];
		this.manaRange = [250, 150];
		this.buffList = [1];
	}

	preTurn(animal, ally, enemy, action) {
		if (action != battleUtil.weapon) return;

		if (animal.disabled && !animal.disabled.canAttack) return;

		/* If dead */
		if (animal.stats.hp[0] <= 0) return;

		/* No mana */
		if (animal.stats.wp[0] < this.manaCost) return;

		/* check if we already have the buff or not */
		for (let i in animal.buffs) if (animal.buffs[i].id == this.buffList[0]) return;

		let logs = new Logs();

		/* Grab buff and bind it to our animal */
		let buff = this.getBuffs(animal)[0];
		let buffLogs = buff.attemptBind(animal, 2, {
			me: animal,
			allies: ally,
			enemies: enemy,
		});
		logs.push(`[AEGIS] ${animal.nickname} used taunt`);

		/* deplete weapon points*/
		let mana = WeaponInterface.useMana(animal, this.manaCost, animal, {
			me: animal,
			allies: ally,
			enemies: enemy,
		});
		let manaLogs = new Logs();
		manaLogs.push(`[AEGIS] ${animal.nickname} used ${mana.amount} WP`, mana.logs);

		logs.addSubLogs(buffLogs);
		logs.addSubLogs(manaLogs);

		return logs;
	}

	attackWeapon(me, team, enemy) {
		/* Don't attack if we used an ability */
		for (let i in me.buffs)
			if (me.buffs[i].id == this.buffList[0] && me.buffs[i].justCreated) return;
		return this.attackPhysical(me, team, enemy);
	}
};
