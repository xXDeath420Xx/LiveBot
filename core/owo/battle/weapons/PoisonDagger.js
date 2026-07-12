/*
 * CC-BY-NC-SA-4.0 derivative. Ported from upstream OwO Bot via
 * scripts/translate-owo-battle.mjs (2026-04-23).
 * Original: src/commands/commandList/battle/weapons/PoisonDagger.js
 * See /LICENSE-OWO-NOTICE.md.
 */
import WeaponInterface from '../WeaponInterface.js';
import Logs from '../util/logUtil.js';

export default class PDagger extends WeaponInterface {
	init() {
		this.id = 8;
		this.name = 'Poison Dagger';
		this.basicDesc = '';
		this.emojis = [
			'<:cpdagger:100000000056796978>',
			'<:updagger:100000000095659090>',
			'<:rpdagger:100000000045765488>',
			'<:epdagger:100000000025229935>',
			'<:mpdagger:100000000081232137>',
			'<:lpdagger:100000000066660829>',
			'<:fpdagger:100000000003682949>',
		];
		this.pristineEmojis = [
			'<:pcpdag:1000000000069264212>',
			'<:pupdag:1000000000035279189>',
			'<:prpdag:1000000000008772781>',
			'<:pepdag:1000000000037661304>',
			'<:pmpdag:1000000000081086577>',
			'<:plpdag:1000000000065988344>',
			'<:pfpdag:1000000000085953738>',
		];
		this.defaultEmoji = '<:pdagger:100000000090327404>';
		this.statDesc =
			'Deals **?%** of your ' +
			WeaponInterface.strEmoji +
			' STR to a random enemy and applies **poison** for 3 turns';
		this.availablePassives = 'all';
		this.passiveCount = 1;
		this.qualityList = [[70, 100]];
		this.manaRange = [200, 100];
		this.buffList = [2];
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
		manaLogs.push(`[PDAG] ${me.nickname} used ${mana.amount} WP`, mana.logs);

		/* Calculate damage */
		let damage = WeaponInterface.getDamage(me.stats.att, this.stats[0] / 100);

		/* Deal damage */
		damage = WeaponInterface.inflictDamage(me, attacking, damage, WeaponInterface.PHYSICAL, {
			me,
			allies: team,
			enemies: enemy,
		});
		let buff = this.getBuffs(me)[0];
		buff.attemptBind(attacking, 3, { me, allies: team, enemies: enemy });
		logs.push(
			`[PDAG] ${me.nickname} damaged ${attacking.nickname} for ${damage.amount} HP and applied poison`,
			damage.logs
		);

		logs.addSubLogs(manaLogs);

		return logs;
	}
};
