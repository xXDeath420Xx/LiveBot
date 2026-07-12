/*
 * CC-BY-NC-SA-4.0 derivative. Ported from upstream OwO Bot via
 * scripts/translate-owo-battle.mjs (2026-04-23).
 * Original: src/commands/commandList/battle/weapons/PurityStaff.js
 * See /LICENSE-OWO-NOTICE.md.
 */
import WeaponInterface from '../WeaponInterface.js';
import Logs from '../util/logUtil.js';

export default class PStaff extends WeaponInterface {
	init() {
		this.id = 19;
		this.name = 'Staff of Purity';
		this.basicDesc = '';
		this.emojis = [
			'<:cpstaff:1000000000030637121>',
			'<:upstaff:1000000000018621324>',
			'<:rpstaff:1000000000081353775>',
			'<:epstaff:1000000000027012459>',
			'<:mpstaff:1000000000029245650>',
			'<:lpstaff:1000000000069685368>',
			'<:fpstaff:1000000000036937830>',
		];
		this.pristineEmojis = [
			'<:pcpstaff:1000000000084783095>',
			'<:pupstaff:1000000000058649736>',
			'<:prpstaff:1000000000076499912>',
			'<:pepstaff:1000000000083584981>',
			'<:pmpstaff:1000000000043769622>',
			'<:plpstaff:1000000000046749666>',
			'<:pfpstaff:1000000000051486582>',
		];
		this.defaultEmoji = '<:pstaff:1000000000033241671>';
		this.statDesc = `Remove a buff from an enemy. If successful, deal **?%** of your ${WeaponInterface.magEmoji}MAG to them. Remove a debuff from an ally. If successful, heal **?%** of your ${WeaponInterface.strEmoji}STR to them.`;
		this.availablePassives = 'all';
		this.passiveCount = 1;
		this.qualityList = [
			[50, 100],
			[50, 100],
		];
		this.manaRange = [200, 125];
	}

	attackWeapon(me, team, enemy) {
		if (me.stats.hp[0] <= 0) return;

		/* No mana */
		if (me.stats.wp[0] < this.manaCost) return this.attackPhysical(me, team, enemy);

		/* Grab enemy with buff and ally with debuff */
		let attacking = WeaponInterface.getAttacking(me, team, enemy, { hasBuff: true });
		let ally = WeaponInterface.getRandomAnimal(team, { hasDebuff: true, isAlive: true });
		if (!attacking && !ally) return this.attackPhysical(me, team, enemy);

		let logs = new Logs();

		/* deplete weapon points*/
		let mana = WeaponInterface.useMana(me, this.manaCost, me, {
			me,
			allies: team,
			enemies: enemy,
		});
		let manaLogs = new Logs();
		manaLogs.push(`[PSTAFF] ${me.nickname} used ${mana.amount} WP`, mana.logs);

		logs.addSubLogs(manaLogs);

		/* Remove a buff from an enemy */
		if (attacking) {
			/* Remove buff */
			let buffToRemove, buffFound;
			for (let i in attacking.buffs) {
				if (buffFound) break;
				let buff = attacking.buffs[i];
				if (!buff.debuff) {
					buffFound = true;
					buffToRemove = i;
				}
			}
			let removedBuff = attacking.buffs.splice(buffToRemove, 1);

			/* Calculate damage */
			let damage = WeaponInterface.getDamage(me.stats.mag, this.stats[0] / 100);

			/* Deal damage and freeze*/
			damage = WeaponInterface.inflictDamage(me, attacking, damage, WeaponInterface.MAGICAL, {
				me,
				allies: team,
				enemies: enemy,
			});

			logs.push(
				`[PSTAFF] ${me.nickname} removed ${removedBuff[0].name} from ${attacking.nickname} and damaged for ${damage.amount} HP`,
				damage.logs
			);
		}

		/* Remove a debuff from an ally */
		if (ally) {
			/* Remove debuff */
			let buffToRemove, buffFound;
			for (let i in ally.buffs) {
				if (buffFound) break;
				let buff = ally.buffs[i];
				if (buff.debuff) {
					buffFound = true;
					buffToRemove = i;
				}
			}
			let removedBuff = ally.buffs.splice(buffToRemove, 1);

			/* Calculate heal */
			let heal = WeaponInterface.getDamage(me.stats.att, this.stats[1] / 100);

			/* Heal ally */
			heal = WeaponInterface.heal(ally, heal, me, {
				me,
				allies: team,
				enemies: enemy,
			});

			logs.push(
				`[PSTAFF] ${me.nickname} removed ${removedBuff[0].name} from ${ally.nickname} and healed for ${heal.amount} HP`,
				heal.logs
			);
		}

		return logs;
	}
};
