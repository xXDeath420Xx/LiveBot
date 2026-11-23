// Test fixture for tests/delete-attribution.test.js: stands in for core/stream-manager.js's stale cleanup, so the
// async stack walk (awaited call -> utils helper -> REST) can be checked end to end.
import { deleteAnnouncement } from '../utils/announcer.js';

export async function cleanupStaleAnnouncementsByAge(rest, channelId, messageId) {
    await new Promise((resolve) => setImmediate(resolve));   // the real one awaits DB reads first
    return await deleteAnnouncement(rest, channelId, messageId);
}
