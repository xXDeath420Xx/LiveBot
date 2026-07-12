/*
 * CC-BY-NC-SA-4.0 derivative. Ported from upstream OwO Bot via
 * scripts/translate-owo-battle.mjs (2026-04-23).
 * Original: src/commands/commandList/battle/weapons/Orb.js
 * See /LICENSE-OWO-NOTICE.md.
 */
import WeaponInterface from '../WeaponInterface.js';

export default class Orb extends WeaponInterface {
	init() {
		this.id = 6;
		this.name = 'Orb of Potency';
		this.basicDesc = '';
		this.emojis = [
			'<:corb:100000000090378195>',
			'<:uorb:100000000017312008>',
			'<:rorb:100000000037978046>',
			'<:eorb:100000000074507840>',
			'<:morb:100000000031349497>',
			'<:lorb:100000000067220431>',
			'<:forb:100000000034523214>',
		];
		this.pristineEmojis = [
			'<:pcorb:1000000000070970254>',
			'<:puorb:1000000000081090721>',
			'<:prorb:1000000000024717834>',
			'<:peorb:1000000000032284145>',
			'<:pmorb:1000000000016194377>',
			'<:plorb:1000000000089997819>',
			'<:pforb:1000000000078021262>',
		];
		this.defaultEmoji = '<:orb:100000000001569185>';
		this.statDesc = 'This weapon has no active ability, but comes with two passives!';
		this.availablePassives = 'all';
		this.passiveCount = 2;
		this.qualityList = [];
	}
};
