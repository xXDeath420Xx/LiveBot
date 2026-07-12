/*
 * CC-BY-NC-SA-4.0 derivative. Ported from upstream OwO Bot via
 * scripts/translate-owo-battle.mjs (2026-04-23).
 * Original: src/commands/commandList/battle/weapons/ResurrectionStaff.js
 * See /LICENSE-OWO-NOTICE.md.
 */
import WeaponInterface from '../WeaponInterface.js';
import Logs from '../util/logUtil.js';

export default class ResurrectionStaff extends WeaponInterface {
	init() {
		this.id = 14;
		this.name = 'Resurrection Staff';
		this.basicDesc = '';
		this.emojis = [
			'<:crstaff:100000000049599627>',
			'<:urstaff:100000000001261321>',
			'<:rrstaff:100000000091584090>',
			'<:erstaff:100000000038956907>',
			'<:mrstaff:100000000004716525>',
			'<:lrstaff:100000000059237260>',
			'<:frstaff:100000000072316103>',
		];
		this.pristineEmojis = [
			'<:pcrstaff:1000000000008963244>',
			'<:purstaff:1000000000071629416>',
			'<:prrstaff:1000000000072914113>',
			'<:perstaff:1000000000097710484>',
			'<:pmrstaff:1000000000078157306>',
			'<:plrstaff:1000000000075892194>',
			'<:pfrstaff:1000000000069464748>',
		];
		this.defaultEmoji = '<:rstaff:100000000006193292>';
		this.statDesc =
			'Revive a dead ally and heal them for **?%** of your ' + WeaponInterface.magEmoji + 'MAG';
		this.availablePassives = 'all';
		this.passiveCount = 1;
		this.qualityList = [[50, 80]];
		this.manaRange = [400, 300];
	}

	attackWeapon(me, team, enemy) {
		if (me.stats.hp[0] <= 0) return;

		/* No mana */
		if (me.stats.wp[0] < this.manaCost) return this.attackPhysical(me, team, enemy);

		let logs = new Logs();

		/* Grab lowest wp */
		let dead = WeaponInterface.getDead(team);
		if (!dead) return this.attackPhysical(me, team, enemy);

		/* Calculate heal */
		let heal = WeaponInterface.getDamage(me.stats.mag, this.stats[0] / 100);

		/* deplete weapon points*/
		let mana = WeaponInterface.useMana(me, this.manaCost, me, {
			me,
			allies: team,
			enemies: enemy,
		});
		let manaLogs = new Logs();
		manaLogs.push(`[RSTAFF] ${me.nickname} used ${mana.amount} WP`, mana.logs);

		/* revive ally */
		dead.stats.hp[0] = 0;
		heal = WeaponInterface.heal(dead, heal, me, {
			me,
			allies: team,
			enemies: enemy,
		});
		logs.push(`[RSTAFF] ${me.nickname} revived ${dead.nickname} with ${heal.amount} HP`, heal.logs);

		logs.addSubLogs(manaLogs);

		return logs;
	}
};
