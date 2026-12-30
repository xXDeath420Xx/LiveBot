import { EmbedBuilder, PermissionFlagsBits, ActionRowBuilder, ButtonBuilder, ButtonStyle, MessageFlags } from 'discord.js';
import shopManager from '../../core/shop-manager.js';
import economyManager from '../../core/economy-manager.js';
import logger from '../../utils/logger.js';
import { themeColor } from '../../core/guild-theme.js';
import { cannotGive, refuseReward } from '../../core/reward-roles.js';
import { inTurn } from '../../core/only-once.js';

const PACKAGE = '\ud83d\udce6';
const SHOP_PAGE = 8;
const BAG_PAGE = 12;
const cut = (text, max) => (String(text).length > max ? `${String(text).slice(0, max - 1)}\u2026` : String(text));

/** Lines grouped under a heading per item type, as one text; the lists come sorted by type. */
function byType(items, line) {
    let type = null;
    return items.map((item) => {
        const heading = item.item_type === type ? '' : `${type === null ? '' : '\n'}${shopManager.getTypeEmoji(item.item_type)} **${shopManager.getCategoryName(item.item_type)}**\n`;
        type = item.item_type;
        return heading + line(item);
    }).join('\n');
}

/** Previous and Next. Everything a page needs is in the button (eshop:<list>:<who asked>:<what>:<page>), so they work after a restart. */
function pageButtons(list, askerId, what, page, pages) {
    if (pages < 2) return [];
    const button = (to, label) => new ButtonBuilder().setCustomId(`eshop:${list}:${askerId}:${what}:${to}`).setLabel(label).setStyle(ButtonStyle.Secondary).setDisabled(to < 0 || to >= pages);
    return [new ActionRowBuilder().addComponents(button(page - 1, 'Previous'), button(page + 1, 'Next'))];
}
const onPage = (rows, page, size) => {
    const pages = Math.max(1, Math.ceil(rows.length / size));
    const at = Math.min(Math.max(0, page), pages - 1);
    return { pages, page: at, rows: rows.slice(at * size, (at + 1) * size) };
};
const pageText = (page, pages) => (pages > 1 ? `Page ${page + 1} of ${pages} \u2022 ` : '');

/** One page of the shop as a message, or null when there is nothing for sale. */
async function shopMessage(guildId, askerId, category, wantedPage) {
    const config = await economyManager.getEconomyConfig(guildId);
    const items = await shopManager.getShopItems(guildId, category);
    if (!items.length) return null;
    const { page, pages, rows } = onPage(items, wantedPage, SHOP_PAGE);
    const { wallet } = await economyManager.getBalance(guildId, askerId);

    const embed = new EmbedBuilder()
        .setColor(themeColor(guildId, 'primary'))
        .setTitle(`\ud83d\uded2 Shop - ${category === 'all' ? 'All Items' : shopManager.getCategoryName(category)}`)
        .setDescription(byType(rows, (item) => [
            `**ID: ${item.id}** ${item.item_emoji || PACKAGE} **${item.item_name}**`,
            cut(item.item_description || 'No description', 150).replace(/\s+/g, ' '),
            `Price: ${economyManager.formatMoney(item.price, config)} | Stock: ${item.stock === -1 ? 'Unlimited' : `${item.stock} left`}${item.max_per_user !== -1 ? ` [Max: ${item.max_per_user}]` : ''}`,
        ].join('\n')))
        .setFooter({ text: `${pageText(page, pages)}Buy with /economy shop buy item_id: \u2022 You have ${economyManager.formatMoney(wallet, config)} in your wallet` });
    return { embeds: [embed], components: pageButtons('shop', askerId, category, page, pages) };
}

/** One page of what a member owns, or null when that is nothing. */
async function bagMessage(guild, askerId, targetUser, wantedPage) {
    const config = await economyManager.getEconomyConfig(guild.id);
    const items = await shopManager.getUserInventory(guild.id, targetUser.id);
    if (!items.length) return null;
    const { page, pages, rows } = onPage(items, wantedPage, BAG_PAGE);

    const embed = new EmbedBuilder()
        .setColor(themeColor(guild.id, 'primary'))
        .setTitle(`${targetUser.username}'s Inventory`)
        .setThumbnail(targetUser.displayAvatarURL())
        .setDescription(byType(rows, (item) => `**ID: ${item.item_id}** ${item.item_emoji || PACKAGE} **${item.item_name}** x${item.quantity}${item.sellable && item.sell_value > 0 ? ` (Sell: ${economyManager.formatMoney(item.sell_value, config)})` : ''}`));
    if (pages > 1) embed.setFooter({ text: `${pageText(page, pages)}${items.length} items` });
    return { embeds: [embed], components: pageButtons('bag', askerId, targetUser.id, page, pages) };
}

export async function handleBrowse(interaction) {
    const message = await shopMessage(interaction.guild.id, interaction.user.id, interaction.options.getString('category') || 'all', 0);
    await interaction.reply(message || { content: '\ud83d\uded2 The shop is currently empty. Check back later!', ephemeral: true });
}

/** Previous and Next under the shop and an inventory (interactions/handlerRegistry.js `eshop:`). */
export async function handleShopPage(interaction) {
    const [, list, askerId, what, page] = interaction.customId.split(':');
    if (interaction.user.id !== askerId) {
        return interaction.reply({ content: `Open your own with \`/economy shop ${list === 'bag' ? 'inventory' : 'browse'}\`.`, flags: MessageFlags.Ephemeral });
    }
    const message = list === 'bag'
        ? await bagMessage(interaction.guild, askerId, await interaction.client.users.fetch(what), Number(page))
        : await shopMessage(interaction.guild.id, askerId, what, Number(page));
    return interaction.update(message || { content: 'Nothing is left here.', embeds: [], components: [] });
}

/** The role behind a role item and the member who buys or sells it, asked of Discord: the bot hears of a role it has just given a moment later. */
async function roleAndMember(interaction, item) {
    return {
        role: interaction.guild.roles.cache.get(String(item.role_id)),
        member: await interaction.guild.members.fetch({ user: interaction.user.id, force: true }),
    };
}

export async function handleBuy(interaction) {
    await interaction.deferReply();
    // One after the other: of two purchases in the same moment the second sees what the first has bought, the role included.
    return inTurn(`shop:${interaction.guild.id}:${interaction.user.id}`, () => buy(interaction));
}

async function buy(interaction) {

    const itemId = interaction.options.getInteger('item_id');
    let quantity = interaction.options.getInteger('quantity') || 1;
    const config = await economyManager.getEconomyConfig(interaction.guild.id);

    // A role item is only sold while the bot can give its role, and never a role with staff power (core/reward-roles.js).
    // The role is part of the purchase: when Discord refuses it, the coins come back.
    const wanted = await shopManager.getShopItem(itemId, interaction.guild.id);
    let deliver = null, granted = null;
    if (wanted?.item_type === 'role') {
        const { role, member } = await roleAndMember(interaction, wanted);
        const no = cannotGive(role, { noStaff: true }) || (member.roles.cache.has(role.id) ? `You already have the "${role.name}" role.` : null);
        if (no) return interaction.editReply({ content: `${no} Nothing was charged.`, allowedMentions: { parse: [] } });
        quantity = 1;
        deliver = async () => { await member.roles.add(role, 'Bought in the server shop'); granted = role; };
    }

    const result = await shopManager.purchaseItem(interaction.guild.id, interaction.user.id, itemId, quantity, { deliver });

    const embed = new EmbedBuilder()
        .setColor(themeColor(interaction.guildId, 'success'))
        .setTitle('\u2705 Purchase Successful!')
        .setDescription(`You purchased **${quantity}x ${result.item.item_emoji || PACKAGE} ${result.item.item_name}**`)
        .addFields(
            { name: 'Total Cost', value: economyManager.formatMoney(result.totalCost, config), inline: true },
            { name: 'Remaining Balance', value: economyManager.formatMoney(result.newBalance, config), inline: true }
        )
        .setTimestamp();

    if (granted) {
        embed.addFields({ name: '\ud83d\udc51 Role Granted', value: `You now have <@&${granted.id}>.`, inline: false });
    } else if (result.item.usable) {
        embed.addFields({ name: 'Use it', value: `\`/economy shop use item_id:${result.item.id}\``, inline: false });
    }

    await interaction.editReply({ embeds: [embed] });
}

export async function handleSell(interaction) {
    await interaction.deferReply();

    const itemId = interaction.options.getInteger('item_id');
    const quantity = interaction.options.getInteger('quantity') || 1;
    const config = await economyManager.getEconomyConfig(interaction.guild.id);

    // The role goes back with the last copy of its item: first the role, then the coins.
    let returned = null;
    const collect = async (item, left) => {
        if (item.item_type !== 'role' || !item.role_id || left > 0) return null;
        const { role, member } = await roleAndMember(interaction, item);
        if (!role || !member.roles.cache.has(role.id)) return null;
        try {
            await member.roles.remove(role, 'Sold back to the server shop');
        } catch (error) {
            logger.warn('[Shop] Could not take a sold role back', { guildId: interaction.guild.id, roleId: role.id, error: error.message });
            throw new Error(`The bot could not take the "${role.name}" role back, so nothing was sold. Staff can check that the bot's own role is above it.`);
        }
        returned = role;
        return () => member.roles.add(role, 'The sale to the server shop did not go through').catch(() => {});
    };
    const result = await shopManager.sellItem(interaction.guild.id, interaction.user.id, itemId, quantity, { collect });

    const embed = new EmbedBuilder()
        .setColor(themeColor(interaction.guildId, 'success'))
        .setTitle('\u2705 Sale Successful!')
        .setDescription(`You sold **${quantity}x ${result.item.item_emoji || PACKAGE} ${result.item.item_name}**`)
        .addFields(
            { name: 'Total Value', value: economyManager.formatMoney(result.totalValue, config), inline: true },
            { name: 'New Balance', value: economyManager.formatMoney(result.newBalance, config), inline: true }
        )
        .setTimestamp();
    if (returned) embed.addFields({ name: 'Role', value: `<@&${returned.id}> went back with it.`, inline: false });

    await interaction.editReply({ embeds: [embed] });
}

export async function handleInventory(interaction) {
    const targetUser = interaction.options.getUser('user') || interaction.user;
    const message = await bagMessage(interaction.guild, interaction.user.id, targetUser, 0);
    await interaction.reply(message || {
        content: `${targetUser.id === interaction.user.id ? 'Your' : `${targetUser.username}'s`} inventory is empty!`,
        ephemeral: true
    });
}

export async function handleInfo(interaction) {
    const itemId = interaction.options.getInteger('item_id');
    const config = await economyManager.getEconomyConfig(interaction.guild.id);
    const item = await shopManager.getShopItem(itemId, interaction.guild.id);

    if (!item) {
        await interaction.reply({
            content: '\u274c Item not found.',
            ephemeral: true
        });
        return;
    }

    const userQuantity = await shopManager.getUserItemQuantity(interaction.guild.id, interaction.user.id, itemId);

    const embed = new EmbedBuilder()
        .setColor('#00D9FF')
        .setTitle(`${item.item_emoji || '\ud83d\udce6'} ${item.item_name}`)
        .setDescription(cut(item.item_description || 'No description available.', 4000))
        .addFields(
            { name: '\ud83d\udcb0 Price', value: economyManager.formatMoney(item.price, config), inline: true },
            { name: '\ud83d\udce6 Type', value: shopManager.getCategoryName(item.item_type), inline: true },
            { name: '\ud83d\udcca Stock', value: item.stock === -1 ? 'Unlimited' : `${item.stock} remaining`, inline: true }
        );

    if (item.sell_value > 0 && item.sellable) {
        embed.addFields({ name: '\ud83d\udcb5 Sell Value', value: economyManager.formatMoney(item.sell_value, config), inline: true });
    }

    if (item.max_per_user !== -1) {
        embed.addFields({ name: '\u26a0\ufe0f Max Per User', value: `${item.max_per_user}`, inline: true });
    }

    if (item.required_level > 0) {
        embed.addFields({ name: '\ud83c\udf96\ufe0f Required Level', value: `Level ${item.required_level}`, inline: true });
    }

    if (userQuantity > 0) {
        embed.addFields({ name: '\u2705 You Own', value: `${userQuantity}`, inline: true });
    }

    embed.addFields({ name: '\ud83c\udf0d Total Owned (Server)', value: `${item.total_owned || 0}`, inline: true });

    const properties = [];
    if (item.usable) properties.push('\ud83d\udd27 Usable');
    if (item.tradeable) properties.push('\ud83d\udd04 Tradeable');
    if (item.sellable) properties.push('\ud83d\udcb5 Sellable');
    if (properties.length > 0) {
        embed.addFields({ name: 'Properties', value: properties.join(' \u2022 '), inline: false });
    }

    if (item.item_type === 'role' && item.role_id) {
        embed.addFields({ name: '\ud83d\udc51 Role Reward', value: `Gives <@&${item.role_id}> when bought; sold back, the role goes back too`, inline: false });
    }

    embed.setFooter({ text: `Item ID: ${item.id} \u2022 Use /economy shop buy ${item.id} to purchase` });

    await interaction.reply({ embeds: [embed] });
}

export async function handleUse(interaction) {
    const itemId = interaction.options.getInteger('item_id');
    const result = await shopManager.useItem(interaction.guild.id, interaction.user.id, itemId);

    const embed = new EmbedBuilder()
        .setColor(themeColor(interaction.guildId, 'success'))
        .setTitle('\u2705 Item Used!')
        .setDescription(`You used **${result.item.item_emoji || '\ud83d\udce6'} ${result.item.item_name}**`)
        .addFields(
            { name: 'Remaining', value: `${result.remainingQuantity}`, inline: true }
        );

    if (result.item.item_type === 'consumable') {
        embed.addFields({ name: 'Effect', value: 'The item has been consumed!', inline: false });
    }

    await interaction.reply({ embeds: [embed] });
}

export async function handleCreate(interaction) {
    if (!interaction.member.permissions.has(PermissionFlagsBits.Administrator)) {
        await interaction.reply({
            content: '\u274c You need Administrator permission to use this command!',
            ephemeral: true
        });
        return;
    }

    const name = interaction.options.getString('name');
    const price = interaction.options.getInteger('price');
    const type = interaction.options.getString('type');
    const description = interaction.options.getString('description') || 'No description';
    const emoji = interaction.options.getString('emoji') || '\ud83d\udce6';
    const stock = interaction.options.getInteger('stock') ?? -1;
    const role = interaction.options.getRole('role');

    if (type === 'role') {
        const no = role ? await refuseReward(interaction.guild, interaction.user.id, role.id, { noStaff: true }) : 'A role item needs the role it gives: fill in "role" too.';
        if (no) return interaction.reply({ content: no, ephemeral: true, allowedMentions: { parse: [] } });
    }

    const itemData = {
        name,
        description,
        emoji,
        type,
        price,
        sellValue: Math.floor(price * 0.5),
        stock,
        roleId: role ? role.id : null,
        // Consumables exist to be used; without this no command-created item could ever be /economy shop use'd.
        usable: type === 'consumable'
    };

    const item = await shopManager.createShopItem(interaction.guild.id, itemData);
    const config = await economyManager.getEconomyConfig(interaction.guild.id);

    const embed = new EmbedBuilder()
        .setColor(themeColor(interaction.guildId, 'success'))
        .setTitle('\u2705 Shop Item Created!')
        .setDescription(`**${item.item_emoji} ${item.item_name}** has been added to the shop!`)
        .addFields(
            { name: 'Item ID', value: `${item.id}`, inline: true },
            { name: 'Price', value: economyManager.formatMoney(item.price, config), inline: true },
            { name: 'Type', value: shopManager.getCategoryName(item.item_type), inline: true }
        );

    await interaction.reply({ embeds: [embed] });
}

export async function handleDelete(interaction) {
    if (!interaction.member.permissions.has(PermissionFlagsBits.Administrator)) {
        await interaction.reply({
            content: '\u274c You need Administrator permission to use this command!',
            ephemeral: true
        });
        return;
    }

    const itemId = interaction.options.getInteger('item_id');
    await shopManager.deleteShopItem(itemId, interaction.guild.id);

    const embed = new EmbedBuilder()
        .setColor(themeColor(interaction.guildId, 'danger'))
        .setTitle('\u2705 Shop Item Deleted!')
        .setDescription(`Item ID ${itemId} has been removed from the shop.`);

    await interaction.reply({ embeds: [embed] });
}

export async function handleEdit(interaction) {
    if (!interaction.member.permissions.has(PermissionFlagsBits.Administrator)) {
        await interaction.reply({
            content: '\u274c You need Administrator permission to use this command!',
            ephemeral: true
        });
        return;
    }

    const itemId = interaction.options.getInteger('item_id');
    const updates = {};

    const price = interaction.options.getInteger('price');
    const stock = interaction.options.getInteger('stock');
    const description = interaction.options.getString('description');

    if (price !== null) updates.price = price;
    if (stock !== null) updates.stock = stock;
    if (description !== null) updates.item_description = description;

    if (Object.keys(updates).length === 0) {
        await interaction.reply({
            content: '\u274c No changes specified!',
            ephemeral: true
        });
        return;
    }

    await shopManager.updateShopItem(itemId, interaction.guild.id, updates);
    const config = await economyManager.getEconomyConfig(interaction.guild.id);

    const embed = new EmbedBuilder()
        .setColor(themeColor(interaction.guildId, 'success'))
        .setTitle('\u2705 Shop Item Updated!')
        .setDescription(`Item ID ${itemId} has been updated.`);

    if (price !== null) {
        embed.addFields({ name: 'New Price', value: economyManager.formatMoney(price, config), inline: true });
    }
    if (stock !== null) {
        embed.addFields({ name: 'New Stock', value: stock === -1 ? 'Unlimited' : `${stock}`, inline: true });
    }

    await interaction.reply({ embeds: [embed] });
}
