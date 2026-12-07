/*
 * Shared privacy gate for every automatic translation path (flag reactions, auto channels).
 * A member is protected when they opted out of translation OR of voice transcription. When either
 * preference cannot be read the member stays protected (fail closed); the default voice check is
 * isOptedOutStrict, which also says "opted out" while the opt-out list has never loaded. Dependencies are injected
 * (`prefsOf`, `isVoiceOptedOut`) so this module never loads the database.
 */
export async function isAuthorOptedOut(userId, d) {
    try {
        const prefs = await d.prefsOf(userId);
        return !!prefs?.opted_out || !!(await d.isVoiceOptedOut(userId));
    } catch {
        return true;
    }
}
