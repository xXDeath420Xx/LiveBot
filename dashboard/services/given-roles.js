/**
 * core/given-roles.js for a request of the dashboard: may the person who asks save these roles, post this panel, save this rule? null, or
 * the sentence that says why not. Only who asks and in which server is taken from the request; the route passes the values it is about to
 * write, right before it writes them.
 */
import * as given from '../../core/given-roles.js';

const by = (req) => ({ guild: req.guildObject ?? null, guildId: String(req.params.guildId), userId: req.user?.id ?? null });

export const refuseGiven = (req, setting, writes, more) => given.refuseRoles(by(req), setting, writes, more);
export const refuseSwitchOn = (req, feature, more) => given.refuseSwitchOn(by(req), feature, more);
export const refusePanel = (req, panelId) => given.refusePanel(by(req), panelId);
export const refuseAutoTrack = (req, was, now) => given.refuseAutoTrack(by(req), was, now);

export default { refuseAutoTrack, refuseGiven, refusePanel, refuseSwitchOn };
