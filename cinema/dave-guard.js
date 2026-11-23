// cinema/dave-guard.js
// Runtime guard for the @dank074/discord-video-stream DAVE crash (memory: cinema-dave-crash, 2026-08-25).
//
// v6.0.0's BaseMediaConnection.handleBinaryMessages calls this._daveSession.processProposals(...) for an
// MLS_PROPOSALS message WITHOUT a null check (every other DAVE case uses ?.). When Discord sends one to a
// connection with no DAVE session (typically at end of stream) it throws, corrupts the voice connection,
// and the next episode never plays. The first fix patched the file inside cinema/node_modules, which any
// `npm install` in cinema/ reverts (it had been reverted when this was written, 2026-11-22). This wraps the
// method at load time instead, so it survives reinstalls: a TypeError from a message that arrived while
// there is no DAVE session is dropped (there is no session to apply it to), everything else is unchanged.

/** Wrap Cls.prototype.handleBinaryMessages once. Returns true when the guard is in place. */
export function installDaveGuard(Cls, log = console) {
    const proto = Cls?.prototype;
    const orig = proto?.handleBinaryMessages;
    if (typeof orig !== 'function') return false;
    if (orig.__daveGuard) return true;
    const guarded = function handleBinaryMessages(msg) {
        if (this._daveSession) return orig.call(this, msg);
        try {
            return orig.call(this, msg);
        } catch (err) {
            if (!(err instanceof TypeError)) throw err;
            log.warn?.(`[cinema] dropped a DAVE voice message with no DAVE session (${err.message})`);
            return undefined;
        }
    };
    guarded.__daveGuard = true;
    proto.handleBinaryMessages = guarded;
    return true;
}
