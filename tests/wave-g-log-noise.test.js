import './fixtures/test-log-dir.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { onWarnError } from '../utils/logger.js';
import { warnMissingPermission, _reset } from '../core/invite-cache.js';
import { inviteFields } from '../core/join-log-details.js';

/*
 * Owner ruling 2026-11-23: a server's own missing permission or deleted channel is its admins' to fix. Those notes are DEBUG (or INFO
 * where we changed something), never WARN, so they no longer feed the health digest or jobs/new-error-alert.js ([NewError] once per
 * guild name). What servers see does not change: the join log still says "Invite: Unknown, <bot> lacks Manage Server".
 */
test('missing Manage Server: no WARN (so no [NewError]), still once a day per server, and the join-log field stays', () => {
    _reset?.();
    const seen = [];
    onWarnError((level, message) => { if (/InviteCache/.test(message)) seen.push([level, message]); });
    const guild = { id: '999000111', name: 'Anarky\'s Place', client: { user: { tag: 'CertiFried Utility#5565' } } };
    assert.equal(warnMissingPermission(guild), true, 'noted the first time');
    assert.equal(warnMissingPermission(guild), false, 'once per server per day');
    assert.deepEqual(seen, [], 'nothing reached the warning listeners');
    const f = inviteFields(null, { forbiddenBot: 'CertiFried Utility' });
    assert.equal(f[0].name, 'Invite');
    assert.match(f[0].value, /Unknown/);
    assert.match(f[0].value, /CertiFried Utility lacks \*\*Manage Server\*\*/);
});

/** [file, the start of the message]: per-server setup notes that must not be logged at WARN any more. */
const QUIETED = [
    ['core/invite-cache.js', '[InviteCache] ${bot} lacks'],
    ['utils/announcer.js', '[Announcer] Announcement channel ${channelId} was deleted'],
    ['utils/announcer.js', '[Announcer] Cleared deleted announcement channel'],
    ['core/perm-drift.js', '[PermDrift] ${fresh.length} new permission problem'],
    ['core/greeting-manager.js', '[GreetingManager] Welcome channel'],
    ['core/qotd-poster.js', '[QOTD] Channel not found'],
    ['core/log-manager.js', '[sendLogEmbed] Channel ${targetChannelId} not found'],
    ['core/event-reminder-manager.js', '[EventReminders] Missing permissions to announce'],
    ['core/event-reminder-manager.js', '[EventReminders] Announcement channel'],
    ['core/modmail-manager.js', '[Modmail] Log channel missing'],
    ['core/mod-log-notes.js', '[ModLogNotes] Mod log channel missing'],
    ['core/moderation-manager.js', '[ModerationManager] Mod log channel not found'],
    ['core/escalation-manager.js', '[EscalationManager] Mod log channel not found'],
    ['core/evidence-capture.js', '[Evidence] Evidence channel missing'],
    ['core/schedule-manager.js', '[ScheduleManager] Announcement channel missing'],
    ['core/auto-meme-manager.js', '[AutoMemeManager] Channel ${config.channel_id} not found'],
    ['core/game-patch-watcher-manager.js', '[GamePatchWatcher] channel ${row.channel_id} missing'],
    ['core/buymeacoffee-manager.js', 'Channel ${target.channel_id} not found for guild'],
    ['core/staff-live-forward.js', '[StaffLiveForward] destination channel missing'],
    ['core/voice-camp-manager.js', '[VoiceCamp] Camp channel'],
    ['core/scheduled-announcements-manager.js', '[ScheduledAnnouncementsManager] Channel ${announcement.channel_id} not found, disabling'],
    ['core/free-games-manager.js', '[FreeGamesManager] Channel ${subscription.discord_channel_id} is gone'],
    ['core/channel-access-manager.js', '[ChannelAccess] Watch on #${channel.name} points at deleted role'],
    ['core/catbot/spawn-manager.js', '[CatBot] channel ${channelId} no longer exists'],
    ['core/catbot/spawn-manager.js', '[CatBot] ${channel.id} missing:'],
];

test('per-server setup notes across core/ are DEBUG or INFO, never WARN or ERROR', () => {
    for (const [file, start] of QUIETED) {
        const src = fs.readFileSync(new URL(`../${file}`, import.meta.url), 'utf8');
        const i = src.indexOf(start);
        assert.ok(i > 0, `${file}: "${start}" is still there`);
        const call = src.slice(Math.max(0, src.lastIndexOf('logger.', i)), i);
        assert.match(call, /^logger\.(debug|info)\(/, `${file}: "${start}" is logged with ${call.slice(0, 14)}`);
    }
});

test('real faults stay loud: a failed join-log edit and a failed announcement-channel cleanup are still WARN/ERROR', () => {
    const lm = fs.readFileSync(new URL('../core/log-manager.js', import.meta.url), 'utf8');
    assert.match(lm, /logger\.warn\(`\[editLogEmbed\] could not edit log/);
    const an = fs.readFileSync(new URL('../utils/announcer.js', import.meta.url), 'utf8');
    assert.match(an, /logger\.error\('\[Announcer\] Failed to clear deleted announcement channel'/);
    assert.match(an, /logger\.warn\(`\[Announcer\] Channel \$\{targetChannelId\} not reachable for bot-direct send/, 'a temporary outage (not the server\'s setup) still warns');
});
