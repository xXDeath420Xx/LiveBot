/*
 * CC-BY-NC-SA-4.0 derivative. Ported from upstream OwO Bot via
 * scripts/translate-owo-battle.mjs (2026-04-23).
 * Original: src/commands/commandList/battle/passives/Knowledge.js
 * See /LICENSE-OWO-NOTICE.md.
 */
import PassiveInterface from '../PassiveInterface.js';

export default class Snail extends PassiveInterface {
	init() {
		this.id = 21;
		this.name = 'Knowledge';
		this.basicDesc = '';
		this.emojis = [
			'<:ckno:1000000000068901190>',
			'<:ukno:1000000000021434670>',
			'<:rkno:1000000000098297818>',
			'<:ekno:1000000000029612479>',
			'<:mkno:1000000000015040525>',
			'<:lkno:1000000000094686326>',
			'<:fkno:1000000000009050117>',
		];
		this.statDesc =
			'This passive does not do anything in battle. However, it will give this animal **?%** extra xp after each battle.';
		this.qualityList = [[5, 15]];
	}
};
