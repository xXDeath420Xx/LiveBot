'use strict';
/*
 * PC voice commands (0.2.31): the controller between the speech stretches and the PC actions. The Whisper pipeline
 * hands it every stretch BEFORE the stream-command matcher; null means "not a PC command, carry on as before".
 * Pure: every dependency is passed in and time comes from now(), so nothing here starts a timer or touches the PC.
 *
 *   createPcVoice({ getSettings, getLists, parse, run, isStreamWhole, streamFires, isListening, onFeedback, foreground, isLive, now, logger })
 *       getSettings()        config.voice; uses pc.enabled (off → null for everything), pc.leadWord ("computer") and
 *                            pc.whileLive (Task 12b: keep PC control on while streaming; default off)
 *       getLists()           the lists pc-match.js selects from (apps, windows, folders, monitors, programs), or a
 *                            promise of them (read only for a stretch that takes the PC path). While such a promise
 *                            is pending, a stretch that may answer that judgement (confirm / cancel words, the rest of
 *                            a held start, a lead-word command, the lead-word window) waits for it, other speech never
 *                            does; the confirm's PC_CONFIRM_MS and the held start's PC_JOIN_MS count from when it is
 *                            decided, "this window" is read before the wait, and PC control switched off or paused
 *                            during the wait decides nothing (fix round 1)
 *       parse(text, lists)   pc-match.js parse; called as parse(normaliseNumbers(rest), lists)
 *       run(intent[, opts])  Promise<{ ok, code?, error? }> carries out { action, safety, targets }; a confirmed
 *                            confirm-class intent is run as run(intent, { confirmed: true }), a safe one as run(intent)
 *       isStreamWhole(text[, { minScore }])  true when the text is a whole stream phrase (the tie rule: the stream
 *                            path handles it, so null). Asked about the whole transcript (a stream phrase that starts
 *                            with the lead word, "Computer lights on", stays the stream command's) and about the words
 *                            after the lead word ("Computer, red alert"). A throw counts as false (logged).
 *                            Ruling R46: both are asked BEFORE any PC state is touched, with or without a first-scan
 *                            wait: such a stretch never waits, and a pending confirm, a held start and the lead-word
 *                            window are kept (as for a whole-transcript match). The words joined to a held start or
 *                            said inside the lead-word window are asked again in the judgement.
 *                            Cleanup K1 (ruling R43): when the stretch is taken as said after the lead word (after it,
 *                            inside the lead-word window, or joined to a held start) and what PC control would judge
 *                            starts a PC command (pc-match isCommandStart: "turn the volume down", "switch to notat"),
 *                            both questions are asked with { minScore: PC_LEAD_STREAM_MIN }: only a near-exact stream
 *                            phrase takes it ("Computer, mute my microphone" said as the stream phrase), a loose one
 *                            ("Turn the game down", "Switch to GTA") does not and PC control decides (runs or refuses).
 *                            Any other rest ("computer, party mode") is asked without it (the normal thresholds). The
 *                            same rule decides during the first-scan wait, where strictness for a stretch without the
 *                            lead word comes only from a start actually held (not from a judgement that only may hold
 *                            one: fix round 1). main.js passes minScore on to voice-whisper
 *       streamFires(text)    final fix 4: true when the stretch, as the stream matcher reads it (main.js: voice-whisper
 *                            streamFires), matches a stream command that would fire now ("ok red alert now": contained
 *                            is enough). Asked only for a stretch without the lead word that would otherwise wait for a
 *                            judgement still waiting on the lists: it goes to the stream path at once instead. Synchronous;
 *                            a throw counts as false. Default () => false. Last notes (1): never asked for a stretch that a
 *                            held start or the lead-word window applies to, nor one said within PC_JOIN_MS of a judgement
 *                            that may become a held start: those keep exactly the behaviour without a wait (joined to the
 *                            start, or judged; given away only by the whole-phrase tie rule)
 *       peekLists()          last notes (1): the lists as they are now, without waiting for the first scan (main.js:
 *                            pcLists.lists()), or null. Used only to tell, while a judgement waits for the scan, whether
 *                            it may become a held start ("move the newest clip to"): parse(rest, peekLists()) answers
 *                            { incomplete }. null or a throw: it may (the safe answer). Default () => null
 *       isListening()        final fix 1: whether PC control can still hear (main.js pcListening(): voice commands and
 *                            PC control on, the microphone open, the Whisper engine, not paused). Read with the settings
 *                            (gate) at the start and after every wait: a command that waited for the first scan never
 *                            runs after voice commands or the microphone were turned off. A throw counts as false.
 *                            Default () => true
 *       precheck(intent)     Task 2.14: asked for a confirm-class intent BEFORE "confirm" is asked (main.js: pc-run
 *                            precheck). An answer { ok: false, code, error } refuses it now (pc-refused, refused sound,
 *                            nothing held for "confirm"): "Computer, quit CertiFried Studio" is refused as protected at
 *                            once, never after a "confirm". null (or a throw, logged) asks for "confirm" as before.
 *                            Default () => null
 *       onFeedback(kind)     'done' | 'confirm' | 'refused' (the sound); noise, a held start and a cancel make none
 *       foreground()         the id of the window in front now (main.js: win32.foreground()), or null. "this window"
 *                            is resolved to it when the command is understood, safe or confirm-class alike, and the
 *                            intent (the one run, or the one held for "confirm") carries that id: an alt-tab between
 *                            "close this" and "confirm" never moves the close to another window. Unresolved: refused
 *                            (result 'not_running'), nothing runs
 *       isLive()             true while Studio is live or cannot tell (main.js isLive(): OBS streams, or it runs and does
 *                            not answer; recording alone is not live). Read on every call; default () => false.
 *                            Owner's decision (2026-12-10): viewers'
 *                            text-to-speech played on stream can reach the mic and say "computer, mute my mic", so while
 *                            live and not pc.whileLive PC control is PAUSED: consider() returns null for everything (the
 *                            stretch goes down the stream path exactly as when PC control is off), and the pending
 *                            confirm, the held start and the lead-word window are dropped (a "confirm" said later never
 *                            runs a close asked before the stream). An isLive() that throws counts as live
 *   → { consider(seg), pending(), reset(), paused() }
 *
 *   consider({ text, startAt, endAt, onClaim }) → Promise<Result | null>, never throws
 *       onClaim()  follow-up (final fix wave): called once PC control has decided to run an action for this stretch,
 *                  just BEFORE run() starts (a safe command, or "confirm"): the stretch is the PC's. consider() itself
 *                  resolves only when the action has finished; voice-whisper stops holding back the stream commands said
 *                  after this stretch at onClaim, so stream voice never waits for a PC action (a large copy). A throw is
 *                  ignored. Every other outcome (confirm asked, held, refused, noise, null) is decided without an action,
 *                  so consider() resolves at once then
 *       Result = { outcome, heard, action?, safety?, result?, error? }
 *         heard    the raw text, and the only field that may hold a window title or a file name
 *         result   a short code: 'ok', run()'s code (or 'error'), 'ambiguous', 'no-match'
 *         error    run()'s message, when it gave one
 *       outcome
 *         pc-lead       the lead word alone: the next stretch that starts within PC_LEAD_WINDOW_MS after its end
 *                       counts as said after the lead word (once)
 *         pc-held       the start of a command ("move the newest clip to"): kept, no sound; the next stretch joins
 *                       it when it starts within PC_JOIN_MS after this one's end, otherwise it is dropped
 *         pc-confirm    a confirm-class action (anything not 'safe': close, move, copy): asked with the confirm sound
 *                       and held PC_CONFIRM_MS from now
 *         pc-done       run() said ok (done sound). A browser command's run answers { step, url } (which lookup step
 *                       answered and the address opened, §5.3): those two, and only those, are carried in the line as
 *                       step (a whole number) and url (a string), for the local voice log; voice-server-log empties PC
 *                       lines, so the server never gets them
 *         pc-refused    {ambiguous}, an attempt that fits no pattern (its first word starts a pattern), run() said
 *                       no, threw or rejected (refused sound)
 *         pc-cancelled  "cancel" / "no cancel" while a confirm is pending or a start is held (no sound)
 *         noise         the lead word, then words that are not an attempt at a command (no sound)
 *       The lead word must be the first word of the normalised transcript (fillers such as "um" are dropped by
 *       normalise; "my computer is ..." and "computer's ..." (→ "computers") are not it). The confirm words are the
 *       whole normalised transcript, exactly "confirm" or "do it" (cancel: "cancel", "no cancel"), with or without
 *       the lead word before them; "yes" / "yeah" never confirm. A lead word WITH a new command drops a pending
 *       confirm and a held start; the lead word ALONE (ruling R11, amended) keeps a pending confirm ("Computer, close
 *       Discord." "Computer." "Confirm." runs the close) and still opens the lead-word window.
 *   pending()   the confirm being asked { action, safety, until } (no targets: they may name a file), or null
 *   reset()     forgets the confirm, the held start and the lead-word window
 *   paused()    true when PC control is on but paused because Studio is live and pc.whileLive is off (voice-whisper
 *               leaves the PC words out of Whisper's prompt then); also true when getSettings throws (H13: the confirm,
 *               the held start and the lead-word window are forgotten, as consider() does)
 */

const { normalise } = require('./voice-match');
const { normaliseNumbers, isCommandStart } = require('./pc-match');

const PC_LEAD_WINDOW_MS = 6000;    // the same as voice-whisper's WAKE_WINDOW_MS
const PC_JOIN_MS = 1500;
const PC_CONFIRM_MS = 6000;
// Cleanup K1 (R43): after the lead word, when the rest starts a PC command, a stream phrase takes the stretch only at this
// score or above (the lead word is explicit addressing; a loose match fired "Switch to GTA" for "switch to notat")
const PC_LEAD_STREAM_MIN = 0.95;
const DEFAULT_LEAD = 'computer';
const CONFIRM_WORDS = new Set(['confirm', 'do it']);
const CANCEL_WORDS = new Set(['cancel', 'no cancel']);
// the characters normalise() turns into a space (a word boundary); apostrophes are dropped instead, so not these
const SEPARATOR = /[^\p{L}\p{N}‘’ʼ'`]/u;

/** The raw text after the lead word, or null when the transcript does not start with it (as its first normalised word). */
function afterLead(raw, lead) {
    const words = normalise(raw);
    if (!lead || (words !== lead && !words.startsWith(`${lead} `))) return null;
    for (let i = 1; i <= raw.length; i += 1) {
        if (i < raw.length && !SEPARATOR.test(raw[i])) continue;
        if (normalise(raw.slice(0, i)) === lead) return raw.slice(i);
    }
    return null;
}

// K4 (R47): Whisper writes "Computer, close the X window" as "Computer closed the X window". Right after the lead word
// (or in the lead-word window), and only as the first word there, "closed" is read as "close" ("Computer, the door
// closed" stays as heard). Used for the PC side only: the stream comparison keeps the raw words ("closed captions on").
function closedToClose(rest) {
    return rest.replace(/^([^\p{L}\p{N}]*)closed(?![\p{L}\p{N}'\u2018\u2019\u02bc`])/iu, '$1close');
}

function createPcVoice({ getSettings = () => ({}), getLists = () => ({}), parse, run, isStreamWhole = () => false,
    streamFires = () => false, isListening = () => true, peekLists = () => null,
    onFeedback = () => {}, foreground = () => null, isLive = () => false, now = () => Date.now(), logger = null,
    precheck = () => null } = {}) {
    let confirm = null;         // { intent, until }
    let held = null;            // { rest, endAt }
    let leadUntil = 0;

    const log = (lvl, m, meta) => { try { logger?.[lvl]?.(`[pc-voice] ${m}`, meta); } catch { /* ignore */ } };
    const sound = (kind) => { try { onFeedback(kind); } catch (e) { log('warn', 'feedback sound failed', { kind, error: e?.message }); } };

    function reset() { confirm = null; held = null; leadUntil = 0; }

    // fix round 1 (6): unreadable settings are logged once per streak (paused() is asked on every prompt and OBS change)
    let settingsFailing = false;
    function readSettings(what) {
        try {
            const s = getSettings() || {};
            settingsFailing = false;
            return s;
        } catch (e) {
            if (!settingsFailing) log('warn', what, { error: e?.message });
            settingsFailing = true;
            return null;
        }
    }

    // fix round 1 (1): a judgement waiting for getLists() (main.js H15: the first Start-menu scan). A stretch that may answer
    // it ("confirm", "cancel", the rest of a held start, a new lead-word command) waits until it has decided, so it sees the
    // confirm or held start that judgement leaves; other speech never waits.
    let deciding = null;        // { endAt, done: Promise }

    /** Task 12b: on, but paused because Studio is live and the streamer did not opt in (settings = config.voice). */
    let liveFailing = false;   // fix round 2: logged once per streak of isLive() errors
    function pausedFor(settings) {
        if (!settings?.pc?.enabled || settings.pc.whileLive === true) return false;
        try {
            const live = !!isLive();
            liveFailing = false;
            return live;
        } catch (e) {
            if (!liveFailing) log('warn', 'could not tell whether Studio is live; paused', { error: e?.message });
            liveFailing = true;
            return true;
        }
    }

    // B2: every look at paused() (the prompt, the help, an OBS state change in main.js, pending(), consider()) samples the
    // state; the moment it turns true everything asked or heard before is dropped, so speech from before a stream that
    // started and ended in silence cannot fire after it
    let wasPaused = false;
    function sample(settings) {
        const p = pausedFor(settings);
        if (p && !wasPaused) reset();
        wasPaused = p;
        return p;
    }

    function paused() {
        const settings = readSettings('could not read the settings; paused');
        if (!settings) {
            // H13: settings that cannot be read count as paused, and what was pending is forgotten (as in consider())
            reset();
            wasPaused = true;
            return true;
        }
        return sample(settings);
    }

    async function execute(intent, heard, confirmed = false, onClaim = null) {
        const what = { heard, action: intent.action, safety: intent.safety };
        // follow-up: decided; the action may take long (a copy): the stream path is told now, before it runs
        if (typeof onClaim === 'function') { try { onClaim(); } catch (e) { log('warn', 'onClaim failed', { error: e?.message }); } }
        let res;
        try {
            // the runner checks confirmation again itself; it is told only when the confirm word was said
            res = await (confirmed ? run(intent, { confirmed: true }) : run(intent));
        } catch (e) {
            res = { ok: false, code: e?.code, error: e?.message || String(e) };
        }
        if (res?.ok) {
            sound('done');
            log('info', 'done', { action: intent.action });
            // the browser commands' step and address (§5.3: the local voice log records both); nothing else from the run
            const web = {
                ...(Number.isInteger(res.step) ? { step: res.step } : {}),
                ...(typeof res.url === 'string' && res.url ? { url: res.url } : {}),
            };
            return { outcome: 'pc-done', ...what, result: 'ok', ...web };
        }
        sound('refused');
        const code = (res && typeof res.code === 'string' && res.code) || 'error';
        log('info', 'refused', { action: intent.action, code });
        return { outcome: 'pc-refused', ...what, result: code, ...(res?.error ? { error: String(res.error) } : {}) };
    }

    /**
     * The tie rule: isStreamWhole(text), a throw counted as no (logged). strict (R43): the stretch is a lead-word one whose
     * PC rest starts a PC command, so only a near-exact stream phrase (PC_LEAD_STREAM_MIN) takes it.
     */
    function streamWhole(text, strict = false) {
        try {
            return !!(strict ? isStreamWhole(text, { minScore: PC_LEAD_STREAM_MIN }) : isStreamWhole(text));
        } catch (e) { log('warn', 'could not compare with the stream phrases', { error: e?.message }); return false; }
    }
    /**
     * R46: whether the stream path takes this stretch: the whole transcript, or the words after the lead word (when there
     * are any), each by the tie rule (strict: R43). Asked before any PC state is touched.
     */
    function streamTakes(heard, afterWord, strict) {
        if (streamWhole(heard, strict)) return true;
        return afterWord !== null && !!normalise(afterWord) && streamWhole(afterWord, strict);
    }
    function streamFiresNow(text) {
        try { return !!streamFires(text); } catch (e) { log('warn', 'could not match the stream commands', { error: e?.message }); return false; }
    }

    const UNREAD = Symbol('unread');
    const readFront = () => { try { return foreground(); } catch (e) { return e instanceof Error ? e : new Error(String(e)); } };

    /** What was said after the lead word (or joined to a held start, or said inside the lead-word window). */
    /** Last notes (1): whether this judgement may leave a held start (decided without waiting for the first scan). */
    function mayHold(rest) {
        let lists = null;
        try { lists = peekLists(); } catch { lists = null; }
        if (!lists || typeof lists !== 'object') return true;
        try { return !!parse(normaliseNumbers(rest), lists)?.incomplete; } catch { return true; }
    }

    async function judge(rest, heard, endAt, onClaim, rawRest = rest) {
        // final fix 5: a throw is "no", never a refusal; R43: a rest that starts a PC command needs a near-exact phrase
        if (streamWhole(rawRest, isCommandStart(rest))) return null;   // R47: the stream side compares the words as heard
        // getLists may answer with a promise (main.js H15: the first Start-menu scan is waited for, briefly). The time
        // spent waiting is not taken from the streamer: a confirm's 6 s and a held start's join window count from when
        // the judgement is made (fix round 1)
        const t0 = now();
        let front = UNREAD;
        let lists = getLists();
        let decided = () => {};
        if (lists && typeof lists.then === 'function') {
            // "this window" is the one in front when it was said: read before the wait (C1); without a wait it is read
            // only for a command that names it
            front = readFront();
            let done;
            const me = { endAt, mayHold: mayHold(rest), done: new Promise((res) => { done = res; }) };
            deciding = me;
            decided = () => { if (deciding === me) deciding = null; done(); };
            try { lists = await lists; } catch (e) { decided(); throw e; }
            // switched off or paused for the stream while waiting: nothing is decided (as for a stretch said then)
            if (!gate()) { decided(); return null; }
        }
        try {
            return decide(rest, heard, endAt + Math.max(0, now() - t0), now(), lists, front, onClaim);
        } finally { decided(); }
    }

    function decide(rest, heard, endAt, t, lists, front, onClaim) {
        const r = parse(normaliseNumbers(rest), lists);
        if (r?.incomplete) {
            held = { rest, endAt };
            return { outcome: 'pc-held', heard };
        }
        if (r?.ambiguous) {
            sound('refused');
            return { outcome: 'pc-refused', heard, result: 'ambiguous' };
        }
        if (!r?.action) {
            if (isCommandStart(rest)) { sound('refused'); return { outcome: 'pc-refused', heard, result: 'no-match' }; }
            return { outcome: 'noise', heard };
        }
        let targets = r.targets;
        if (targets && targets.window === 'foreground') {
            // "this window" is the one in front NOW, when it was said (not after an alt-tab before "confirm")
            let id = front === UNREAD ? readFront() : front;
            if (id instanceof Error) { log('warn', 'could not read the foreground window', { error: id.message }); id = null; }
            if (id == null || id === '') {
                sound('refused');
                return { outcome: 'pc-refused', heard, action: r.action, safety: r.safety, result: 'not_running' };
            }
            targets = { ...targets, window: String(id) };
        }
        const intent = { action: r.action, safety: r.safety, targets };
        if (r.safety !== 'safe') {
            // Task 2.14: a command the run would refuse anyway (protected) is refused now, without asking for "confirm"
            let no = null;
            try { no = precheck(intent); } catch (e) { log('warn', 'precheck failed', { action: r.action, error: e?.message }); no = null; }
            if (no && no.ok === false) {
                const code = (typeof no.code === 'string' && no.code) || 'refused';
                sound('refused');
                log('info', 'refused before confirm', { action: r.action, code });
                return { outcome: 'pc-refused', heard, action: r.action, safety: r.safety, result: code, ...(no.error ? { error: String(no.error) } : {}) };
            }
            confirm = { intent, until: t + PC_CONFIRM_MS };
            sound('confirm');
            return { outcome: 'pc-confirm', heard, action: r.action, safety: r.safety };
        }
        return execute(intent, heard, false, onClaim);
    }

    /** The settings when PC control may act on this stretch, else null (off, paused, unreadable: everything pending goes). */
    function gate() {
        const settings = readSettings('could not read the settings');
        if (!settings) { reset(); return null; }
        if (!settings.pc?.enabled) { reset(); wasPaused = false; return null; }
        // Task 12b: live and not opted in: the same as off, and nothing asked before the stream is kept
        if (sample(settings)) { reset(); return null; }
        // final fix 1: voice commands or the microphone turned off (also while a stretch waited for the first scan)
        if (!listening()) { reset(); return null; }
        return settings;
    }
    let listenFailing = false;
    function listening() {
        try { const on = !!isListening(); listenFailing = false; return on; } catch (e) {
            if (!listenFailing) log('warn', 'could not tell whether PC control can hear; treated as not', { error: e?.message });
            listenFailing = true;
            return false;
        }
    }

    async function consider(seg) {
        let settings = gate();
        if (!settings) return null;
        let t = now();
        const heard = String(seg?.text ?? '');
        const startAt = Number.isFinite(seg?.startAt) ? seg.startAt : t;
        const endAt = Number.isFinite(seg?.endAt) ? seg.endAt : t;
        let lead = normalise(settings.pc.leadWord) || DEFAULT_LEAD;
        let afterWord = afterLead(heard, lead);          // as heard: for the stream comparison and the confirm words
        let afterPc = afterWord === null ? null : closedToClose(afterWord);   // R47: for the PC side
        let words = normalise(afterWord ?? heard);
        // fix round 1 (1): a judgement still waiting for the lists decides first when this stretch may answer it
        const w = deciding;
        if (w && (afterWord !== null || CONFIRM_WORDS.has(words) || CANCEL_WORDS.has(words) || startAt - w.endAt <= PC_JOIN_MS
            || (leadUntil > 0 && startAt <= leadUntil))) {
            // Last notes (1): the rest of a held start (one held now, or the judgement being made may hold one) and a
            // stretch inside the lead-word window join or are judged as without a wait (whole-phrase tie rule only).
            // K fix round 1: one exception: when the judgement only MAY hold (no start held yet), a stream phrase is
            // checked at its normal threshold before the wait, so it is not kept waiting for nothing; without a wait the
            // same stretch would join the held start and be checked strictly (R43).
            const joinsNow = (!!held && startAt - held.endAt <= PC_JOIN_MS) || (startAt - w.endAt <= PC_JOIN_MS && w.mayHold);
            const windowNow = leadUntil > 0 && startAt <= leadUntil;
            const holdApplies = joinsNow || windowNow;
            // R43: the same strictness as without a wait (below): a lead-word stretch whose PC rest starts a PC command is
            // the stream's only on a near-exact match, otherwise it waits and is decided after the judgement before it.
            // Fix round 1: without the lead word, only a start actually held makes it strict; one the judgement only may
            // hold does not (if nothing holds, the stretch would have waited for nothing)
            const heldJoins = !!held && startAt - held.endAt <= PC_JOIN_MS;
            const strict = afterPc !== null ? isCommandStart(afterPc) : heldJoins || (windowNow && isCommandStart(closedToClose(heard)));
            // fix round 2 / R46: a stream phrase never waits for PC work: the tie rule gives it to the stream path now
            // ("Computer, lights on", "Computer, red alert", or a stream phrase said just after a held start), the whole
            // transcript and the words after the lead word alike. The confirm / cancel words keep their place before the
            // tie rule, as without a wait.
            if (!CONFIRM_WORDS.has(words) && !CANCEL_WORDS.has(words) && streamTakes(heard, afterWord, strict)) return null;
            // final fix 4: nor does speech without the lead word that already is a stream command that would fire (a
            // phrase inside a sentence: "ok red alert now"), said just after the stretch being judged; never for a
            // stretch that a held start or the lead-word window applies to
            if (afterWord === null && !holdApplies && !CONFIRM_WORDS.has(words) && !CANCEL_WORDS.has(words) && streamFiresNow(heard)) return null;
            await w.done;
            settings = gate();
            if (!settings) return null;
            t = now();
            lead = normalise(settings.pc.leadWord) || DEFAULT_LEAD;
            afterWord = afterLead(heard, lead);
            afterPc = afterWord === null ? null : closedToClose(afterWord);
            words = normalise(afterWord ?? heard);
        }
        if (confirm && t > confirm.until) confirm = null;

        // the answer to a confirm being asked: the whole transcript, with or without the lead word
        if (confirm && CONFIRM_WORDS.has(words)) {
            const { intent } = confirm;
            confirm = null;
            return execute(intent, heard, true, seg?.onClaim);
        }
        if (confirm && CANCEL_WORDS.has(words)) {
            confirm = null;
            return { outcome: 'pc-cancelled', heard };
        }

        // the tie rule on the whole transcript: a stream phrase that itself starts with the lead word ("Computer, red
        // alert") is the stream command's. Asked only when the stretch would take the PC path.
        const joins = !!held && startAt - held.endAt <= PC_JOIN_MS;
        const inLeadWindow = leadUntil > 0 && startAt <= leadUntil;
        // R43: what PC control would judge (after the lead word, joined to the held start, or inside the window); when it
        // starts a PC command only a near-exact stream phrase takes the stretch. The lead word alone ('') never does.
        const pcRest = afterPc !== null ? afterPc : joins ? `${held.rest} ${heard}` : inLeadWindow ? closedToClose(heard) : null;
        // R46: decided here, before the confirm, the held start or the lead-word window is touched
        if (pcRest !== null && streamTakes(heard, afterWord, isCommandStart(pcRest))) return null;

        let rest;
        let replaces = false;           // a command said in the lead-word window replaces a pending confirm too
        if (afterWord !== null) {
            held = null; leadUntil = 0;
            if (!normalise(afterWord)) {
                // R11 (amended): the lead word alone keeps a confirm being asked; "confirm" after it still runs it
                leadUntil = endAt + PC_LEAD_WINDOW_MS;
                return { outcome: 'pc-lead', heard };
            }
            confirm = null;             // a new command replaces the one waiting for "confirm"
            rest = afterPc;
        } else if (held && startAt - held.endAt <= PC_JOIN_MS) {
            if (CANCEL_WORDS.has(words)) { held = null; return { outcome: 'pc-cancelled', heard }; }
            rest = `${held.rest} ${heard}`;
            held = null; leadUntil = 0;
        } else {
            held = null;
            const inWindow = leadUntil > 0 && startAt <= leadUntil;
            leadUntil = 0;
            if (!inWindow) return null;
            rest = closedToClose(heard);
            replaces = !!confirm;
        }
        try {
            const before = confirm;
            const res = await judge(rest, heard, endAt, seg?.onClaim, afterWord !== null ? afterWord : rest === closedToClose(heard) ? heard : rest);
            // "Computer." then a new command (not chatter): the same as "Computer, <command>", the old confirm goes
            if (replaces && res && res.outcome !== 'noise' && confirm === before) confirm = null;
            return res;
        } catch (e) {
            log('warn', 'could not judge a PC command', { error: e?.message });
            sound('refused');
            return { outcome: 'pc-refused', heard, result: 'error', error: e?.message || String(e) };
        }
    }

    function pending() {
        if (paused() || !confirm || now() > confirm.until) return null;
        return { action: confirm.intent.action, safety: confirm.intent.safety, until: confirm.until };
    }

    return { consider, pending, reset, paused };
}

module.exports = { createPcVoice, PC_JOIN_MS, PC_CONFIRM_MS, PC_LEAD_WINDOW_MS, PC_LEAD_STREAM_MIN };
