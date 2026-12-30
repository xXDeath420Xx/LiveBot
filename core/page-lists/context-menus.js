/* Context menus page: the switch and the role limit of each menu, by its name (core/context-menu-config.js, H-703). The rows are always open. */
import { updateMenu } from '../context-menu-config.js';
import { yes } from './words.js';

export default {
    rowId: /^[\p{L}\p{N} _'.-]{1,100}$/u,
    async edit({ guildId }, menuName, values) {
        const r = await updateMenu(guildId, menuName, values);
        return r.ok ? yes('Saved', `Changed the menu "${menuName}"`) : r;
    },
};
