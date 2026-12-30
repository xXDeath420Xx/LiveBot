/*
 * Does Last.fm work for us? It answers every request of CertiFried's key with error 33, "Pro Required" (checked 2026-12-01,
 * core/stream-bot/music/radio.js), and a paid plan is not wanted. While that is so, nothing that needs it is offered: the
 * /music lastfm commands, the achievements Music Lover and Dedicated Scrobbler (migration 584), {{lastfm}} in the stream
 * bot's lists, and Last.fm in the takeover plan. The code stays, and so does `/lastfm unlink`, typed as a message: a link
 * somebody made before is theirs to remove.
 *
 * To bring it back: LASTFM_WORKS = true, and the down() of migration 584.
 */
export const LASTFM_WORKS = false;
export const LASTFM_OFF_TEXT = 'The Last.fm commands are switched off: Last.fm no longer answers CertiFried without a paid plan. If you linked your account before, send `/lastfm unlink` as a message to remove the link.';
