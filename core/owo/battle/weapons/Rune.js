/*
 * CC-BY-NC-SA-4.0 derivative. Ported from upstream OwO Bot via
 * scripts/translate-owo-battle.mjs (2026-04-23).
 * Original: src/commands/commandList/battle/weapons/Rune.js
 * See /LICENSE-OWO-NOTICE.md.
 */
import WeaponInterface from '../WeaponInterface.js';
import Logs from '../util/logUtil.js';

export default class Rune extends WeaponInterface {
	init() {
		this.id = 4;
		this.disabled = true;
		this.name = 'Rune of the Forgotten';
		this.basicDesc =
			'This item is rewarded to those who played owo bot before the new battle update!\nThis item will increase all stats.';
		this.emojis = [
			'<:crune:100000000063672658>',
			'<:urune:100000000032406143>',
			'<:rrune:100000000032945285>',
			'<:erune:100000000051542309>',
			'<:mrune:100000000071143379>',
			'<:lrune:100000000054494925>',
			'<:frune:100000000093175802>',
		];
		this.pristineEmojis = [
			'<:pcrune:1000000000001680997>',
			'<:purune:1000000000058591314>',
			'<:prrune:1000000000000811487>',
			'<:perune:1000000000054954317>',
			'<:pmrune:1000000000023330548>',
			'<:plrune:1000000000074324651>',
			'<:pfrune:1000000000084993291>',
		];
		this.defaultEmoji = '<:rune:100000000032026271>';
		this.statDesc =
			'Increase ALL stats by ?%, and changes your physical attacks to do 65% STR and 65% MAG as TRUE damage. This weapon does not have an active ability.';
		this.availablePassives = [];
		this.passiveCount = 0;
		this.qualityList = [[5, 15]];
		this.unsellable = true;
		this.disableRR = true;
	}

	alterStats(stats) {
		super.alterStats(stats);
		let bonus = stats.hp[1] * (this.stats[0] / 100);
		stats.hp[3] += bonus;
		bonus = stats.att[0] * (this.stats[0] / 100);
		stats.att[1] += bonus;
		bonus = stats.pr[0] * (this.stats[0] / 100);
		stats.pr[1] += bonus;
		bonus = stats.wp[1] * (this.stats[0] / 100);
		stats.wp[3] += bonus;
		bonus = stats.mag[0] * (this.stats[0] / 100);
		stats.mag[1] += bonus;
		bonus = stats.mr[0] * (this.stats[0] / 100);
		stats.mr[1] += bonus;
	}

	attackPhysical(me, team, enemy) {
		if (me.stats.hp[0] <= 0) return;

		/* Grab an enemy that I'm attacking */
		let attacking = WeaponInterface.getAttacking(me, team, enemy);
		if (!attacking) return;

		let logs = new Logs();

		/* Calculate damage */
		let damage = WeaponInterface.getMixedDamage(me.stats.att, 0.65, me.stats.mag, 0.65);

		/* Deal damage */
		damage = WeaponInterface.inflictDamage(me, attacking, damage, WeaponInterface.TRUE, {
			me,
			allies: team,
			enemies: enemy,
		});

		logs.push(
			`[RUNE] ${me.nickname} damaged ${attacking.nickname} for ${damage.amount} HP`,
			damage.logs
		);
		return logs;
	}
};
