/**
 * Ability score setup for /rpg characters, the D&D 5E way (H-876).
 *
 * Used by /rpg character create (unless `stats: class defaults` is picked) and by /rpg character rollstats,
 * the one-time choice for characters made before stat rolling existed. The player picks a method (roll
 * 4d6 drop lowest, standard array, point buy), places the scores one ability at a time (or spends 27
 * points), sees racial bonuses, HP and AC in a preview, and confirms.
 *
 * Setup state lives in this process for 15 minutes; a custom bot's clicks reach the same worker that sent
 * its message. A restart drops the setup, never the roll: rolls are stored (getStatRoll), so running the
 * command again shows the same dice.
 */
import { ActionRowBuilder, ButtonBuilder, ButtonStyle, EmbedBuilder, StringSelectMenuBuilder } from 'discord.js';
import crypto from 'node:crypto';
import logger from '../../../../utils/logger.js';
import { themeColor } from '../../../../core/guild-theme.js';
import * as G from '../../../../core/rpg-stat-gen.js';

export const STATS_PREFIX = 'rpgstats';
const TTL_MS = 15 * 60 * 1000;
const sessions = new Map(); // token -> setup state
export const _sessions = sessions; // for tests

const METHOD_LABEL = { roll: 'Roll 4d6, drop lowest', standard: 'Standard array', pointbuy: 'Point buy', class: 'Class defaults' };
const short = a => a.toUpperCase();
const sign = n => (n >= 0 ? `+${n}` : String(n));

function sweep(now = Date.now()) {
    for (const [k, s] of sessions) if (s.expires <= now) sessions.delete(k);
}

const cid = (s, action, arg) => `${STATS_PREFIX}:${s.token}:${action}${arg === undefined ? '' : `:${arg}`}`;

/**
 * Open a setup. opts: { mode: 'create'|'existing', method?, species, classInfo? (create), character? (existing),
 * finish(componentInteraction, { baseStats, method }) }.
 */
export async function startStatSetup(interaction, characterManager, opts) {
    sweep();
    const s = {
        token: crypto.randomBytes(6).toString('hex'),
        userId: interaction.user.id,
        guildId: interaction.guild.id,
        mode: opts.mode,
        species: opts.species || 'human',
        classInfo: opts.classInfo || null,
        character: opts.character || null,
        finish: opts.finish,
        manager: characterManager,
        method: null, pool: null, details: null, reused: false, picks: {}, pb: null, preview: false,
        expires: Date.now() + TTL_MS,
    };
    sessions.set(s.token, s);
    if (opts.method && opts.method !== 'class') await chooseMethod(s, opts.method);
    await interaction.reply({ ...render(s), ephemeral: true });
}

async function chooseMethod(s, method) {
    s.method = method; s.picks = {}; s.preview = false; s.pool = null; s.details = null; s.pb = null;
    if (method === 'roll') {
        const r = await s.manager.getStatRoll(s.userId, s.guildId);
        s.pool = r.scores; s.details = r.details; s.reused = r.reused;
    } else if (method === 'standard') {
        s.pool = [...G.STANDARD_ARRAY];
    } else if (method === 'pointbuy') {
        s.pb = G.newPointBuy();
    } else {
        s.method = null;
    }
}

function baseOf(s) {
    if (s.method === 'pointbuy') return s.preview ? { ...s.pb } : null;
    return s.pool ? G.baseStatsFromPicks(s.pool, s.picks) : null;
}

// ── views ────────────────────────────────────────────────────────────────────────────────────────

export function render(s) {
    if (!s.method) return methodView(s);
    if (s.method === 'pointbuy' && !s.preview) return pointBuyView(s);
    if (s.pool && G.nextAbility(s.picks)) return assignView(s);
    return previewView(s);
}

function frame(s, title) {
    return new EmbedBuilder().setColor(themeColor(s.guildId, 'primary')).setTitle(title)
        .setFooter({ text: s.mode === 'create' ? 'Character creation • D&D 5E ability scores' : 'One-time stat choice • D&D 5E ability scores' });
}

function cancelButton(s) {
    return new ButtonBuilder().setCustomId(cid(s, 'x')).setLabel('Cancel').setStyle(ButtonStyle.Danger);
}

function methodView(s) {
    const lines = [
        '**🎲 Roll:** roll 4d6 six times and drop the lowest die each time, then place the six totals.',
        '**📊 Standard array:** place 15, 14, 13, 12, 10 and 8.',
        `**🧮 Point buy:** every score starts at 8; spend ${G.POINT_BUY_BUDGET} points (scores up to 15).`,
    ];
    if (s.mode === 'create') lines.push('**⚡ Class defaults:** skip this and use your class\'s recommended scores.');
    if (s.mode === 'existing') lines.unshift('Your character was made before stat rolling existed, so you get **one** chance to set its scores. Racial bonuses are applied after, and HP and AC update to match.\n');
    lines.push('\nRolls are kept for 24 hours: starting over or cancelling shows the same dice.');
    const row = new ActionRowBuilder().addComponents(
        new ButtonBuilder().setCustomId(cid(s, 'm', 'roll')).setLabel('Roll 4d6').setEmoji('🎲').setStyle(ButtonStyle.Primary),
        new ButtonBuilder().setCustomId(cid(s, 'm', 'standard')).setLabel('Standard array').setEmoji('📊').setStyle(ButtonStyle.Secondary),
        new ButtonBuilder().setCustomId(cid(s, 'm', 'pointbuy')).setLabel('Point buy').setEmoji('🧮').setStyle(ButtonStyle.Secondary),
    );
    if (s.mode === 'create') {
        row.addComponents(new ButtonBuilder().setCustomId(cid(s, 'm', 'class')).setLabel('Class defaults').setEmoji('⚡').setStyle(ButtonStyle.Secondary));
    }
    row.addComponents(cancelButton(s));
    return { content: '', embeds: [frame(s, 'How do you want to set your ability scores?').setDescription(lines.join('\n'))], components: [row] };
}

function soFar(s) {
    return G.ABILITIES.map(a => {
        const i = s.picks[a];
        return `**${short(a)}** ${Number.isInteger(i) ? `**${s.pool[i]}**` : '—'}`;
    }).join(' · ');
}

function assignView(s) {
    const next = G.nextAbility(s.picks);
    const e = frame(s, `Place your scores: ${G.ABILITY_NAMES[next]}`);
    const desc = [];
    if (s.method === 'roll') {
        desc.push(s.reused ? '*Your roll from earlier today (rolls are kept for 24 hours):*' : '*You rolled:*');
        s.details.forEach((d, i) => desc.push(`Roll ${i + 1}: [${d.rolls.join(', ')}] dropped ${d.dropped} → **${d.total}**`));
        desc.push('');
    } else {
        desc.push('*Standard array: 15, 14, 13, 12, 10, 8.*\n');
    }
    desc.push(`Choose the score for **${G.ABILITY_NAMES[next]}**.`, '', soFar(s));
    e.setDescription(desc.join('\n'));
    const menu = new StringSelectMenuBuilder().setCustomId(cid(s, 'a')).setPlaceholder(`Score for ${G.ABILITY_NAMES[next]}`)
        .addOptions(G.remainingIndexes(s.pool, s.picks).map(i => ({
            label: `${s.pool[i]} (${sign(G.modifier(s.pool[i]))})`,
            value: String(i),
            description: s.method === 'roll' ? `Roll ${i + 1}: ${s.details[i].rolls.join(', ')} (dropped ${s.details[i].dropped})` : undefined,
        })));
    const placed = G.ABILITIES.some(a => Number.isInteger(s.picks[a]));
    const buttons = new ActionRowBuilder().addComponents(
        new ButtonBuilder().setCustomId(cid(s, 'back')).setLabel('Back').setStyle(ButtonStyle.Secondary).setDisabled(!placed),
        new ButtonBuilder().setCustomId(cid(s, 'reset')).setLabel('Change method').setStyle(ButtonStyle.Secondary),
        cancelButton(s),
    );
    return { content: '', embeds: [e], components: [new ActionRowBuilder().addComponents(menu), buttons] };
}

function pointBuyView(s) {
    const spent = G.pointBuySpent(s.pb);
    const e = frame(s, 'Point buy').setDescription([
        `Every score starts at 8 and can go up to 15. Costs: 9=1, 10=2, 11=3, 12=4, 13=5, 14=7, 15=9.`,
        '',
        ...G.ABILITIES.map(a => `**${short(a)}** ${s.pb[a]} (${sign(G.modifier(s.pb[a]))}) · cost ${G.POINT_BUY_COST[s.pb[a]]}`),
        '',
        `**Points:** ${spent} / ${G.POINT_BUY_BUDGET} spent, **${G.POINT_BUY_BUDGET - spent}** left`,
    ].join('\n'));
    const rows = [];
    for (let r = 0; r < 3; r++) {
        const row = new ActionRowBuilder();
        for (const a of G.ABILITIES.slice(r * 2, r * 2 + 2)) {
            row.addComponents(
                new ButtonBuilder().setCustomId(cid(s, 'pb', `${a}-`)).setLabel(`${short(a)} −`).setStyle(ButtonStyle.Secondary)
                    .setDisabled(!G.adjustPointBuy(s.pb, a, -1)),
                new ButtonBuilder().setCustomId(cid(s, 'pb', `${a}+`)).setLabel(`${short(a)} +`).setStyle(ButtonStyle.Primary)
                    .setDisabled(!G.adjustPointBuy(s.pb, a, 1)),
            );
        }
        rows.push(row);
    }
    rows.push(new ActionRowBuilder().addComponents(
        new ButtonBuilder().setCustomId(cid(s, 'review')).setLabel('Review').setStyle(ButtonStyle.Success),
        new ButtonBuilder().setCustomId(cid(s, 'pbreset')).setLabel('All back to 8').setStyle(ButtonStyle.Secondary),
        new ButtonBuilder().setCustomId(cid(s, 'reset')).setLabel('Change method').setStyle(ButtonStyle.Secondary),
        cancelButton(s),
    ));
    return { content: '', embeds: [e], components: rows };
}

/** Final scores, HP and AC for the preview (and what confirm will save). */
export function previewNumbers(s, base) {
    const race = s.manager.applyRacialBonuses({ ...base }, s.species);
    const final = race.stats;
    if (s.mode === 'existing') {
        const d = G.rebaseDerived(s.character, final);
        return { final, bonuses: race.bonusesApplied || {}, maxHealth: d.maxHealth, armorClass: d.armorClass };
    }
    const hitDieMax = parseInt(String(s.classInfo?.hitDie || 'd8').slice(1), 10) || 8;
    return {
        final, bonuses: race.bonusesApplied || {},
        maxHealth: Math.max(1, hitDieMax + G.modifier(final.con) + (race.hpBonus || 0)),
        armorClass: 10 + G.modifier(final.dex),
    };
}

function previewView(s) {
    const base = baseOf(s);
    const p = previewNumbers(s, base);
    const e = frame(s, 'Your ability scores');
    const old = s.character;
    const oldOf = { str: old?.strength, dex: old?.dexterity, con: old?.constitution, int: old?.intelligence, wis: old?.wisdom, cha: old?.charisma };
    for (const a of G.ABILITIES) {
        const bonus = p.final[a] - base[a];
        let value = `**${p.final[a]}** (${sign(G.modifier(p.final[a]))})`;
        if (bonus) value += `\n${base[a]} ${sign(bonus)} race`;
        if (old) value += `\nwas ${oldOf[a]}`;
        e.addFields({ name: G.ABILITY_NAMES[a], value, inline: true });
    }
    e.addFields(
        { name: 'Max HP', value: old ? `${old.max_health} → **${p.maxHealth}**` : `**${p.maxHealth}**`, inline: true },
        { name: 'Armor Class', value: `**${p.armorClass}**`, inline: true },
        { name: 'Method', value: METHOD_LABEL[s.method], inline: true },
    );
    e.setDescription(old
        ? 'Confirm to save these scores. **This is your one chance**, so check them first.'
        : 'Confirm to create your character with these scores.');
    const row = new ActionRowBuilder().addComponents(
        new ButtonBuilder().setCustomId(cid(s, 'ok')).setLabel(old ? 'Save scores' : 'Create character').setStyle(ButtonStyle.Success),
        new ButtonBuilder().setCustomId(cid(s, s.method === 'pointbuy' ? 'edit' : 'back')).setLabel(s.method === 'pointbuy' ? 'Adjust points' : 'Back').setStyle(ButtonStyle.Secondary),
        new ButtonBuilder().setCustomId(cid(s, 'reset')).setLabel('Change method').setStyle(ButtonStyle.Secondary),
        cancelButton(s),
    );
    return { content: '', embeds: [e], components: [row] };
}

// ── clicks ───────────────────────────────────────────────────────────────────────────────────────

/** Buttons and the select menu whose customId starts with `rpgstats:` (routed from events/interactionCreate.js). */
export async function handleStatsComponent(interaction) {
    const [, token, action, arg] = interaction.customId.split(':');
    const s = sessions.get(token);
    if (!s || s.expires <= Date.now()) {
        sessions.delete(token);
        await interaction.reply({
            content: 'This stat setup has expired. Run the command again; rolls are kept for 24 hours, so you will see the same dice.',
            ephemeral: true,
        });
        return;
    }
    if (interaction.user.id !== s.userId) {
        await interaction.reply({ content: 'This stat setup belongs to someone else.', ephemeral: true });
        return;
    }
    s.expires = Date.now() + TTL_MS;

    switch (action) {
        case 'm':
            if (arg === 'class') {
                if (s.mode !== 'create') break;
                return finishSetup(interaction, s, null, 'class');
            }
            if (['roll', 'standard', 'pointbuy'].includes(arg)) await chooseMethod(s, arg);
            break;
        case 'a': {
            const next = s.pool ? G.pickScore(s.pool, s.picks, interaction.values?.[0]) : null;
            if (next) s.picks = next;
            break;
        }
        case 'back':
            s.picks = G.unpickLast(s.picks);
            break;
        case 'reset':
            s.method = null; s.pool = null; s.details = null; s.picks = {}; s.pb = null; s.preview = false;
            break;
        case 'pb': {
            const next = s.pb ? G.adjustPointBuy(s.pb, String(arg).slice(0, 3), String(arg).endsWith('+') ? 1 : -1) : null;
            if (next) s.pb = next;
            break;
        }
        case 'pbreset':
            if (s.pb) s.pb = G.newPointBuy();
            break;
        case 'review':
            if (s.pb) s.preview = true;
            break;
        case 'edit':
            s.preview = false;
            break;
        case 'ok': {
            const base = baseOf(s);
            if (base) return finishSetup(interaction, s, base, s.method);
            break;
        }
        case 'x':
            sessions.delete(token);
            await interaction.update({
                content: s.method === 'roll' ? 'Stat setup cancelled. Your roll is kept for 24 hours.' : 'Stat setup cancelled.',
                embeds: [], components: [],
            });
            return;
        default:
            break;
    }
    await interaction.update(render(s));
}

async function finishSetup(interaction, s, baseStats, method) {
    sessions.delete(s.token);
    try {
        await s.finish(interaction, { baseStats, method });
    } catch (err) {
        logger.error('[RPG] Stat setup could not be saved', { userId: s.userId, guildId: s.guildId, mode: s.mode, error: err.message });
        const payload = { content: 'Something went wrong saving your stats. Nothing was changed; please run the command again.', embeds: [], components: [] };
        if (interaction.replied || interaction.deferred) await interaction.editReply(payload).catch(() => {});
        else await interaction.update(payload).catch(() => {});
    }
}
