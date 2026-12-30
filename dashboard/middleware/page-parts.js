/**
 * /manage/:guildId?page=<feature>, for a feature that is a part of another page (core/feature-config-spec.js `onPage`):
 * go to that page, at its section (id="cfk-<feature>"). The catalog, the change history and old links name the feature.
 */
import { FEATURE_SPECS } from '../../core/feature-config-spec.js';

export function pageParts(specs = FEATURE_SPECS) {
    return (req, res, next) => {
        const part = String(req.query.page || '');
        const page = Object.hasOwn(specs, part) ? specs[part].onPage : null;
        if (!page) return next();
        const rest = new URLSearchParams(req.originalUrl.split('?')[1] || '');
        rest.set('page', page);
        res.redirect(302, `/manage/${req.params.guildId}?${rest}#cfk-${part}`);
    };
}
