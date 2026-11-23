// Test fixture for tests/delete-attribution.test.js: stands in for utils/announcer.js#deleteAnnouncement (a utils/
// helper the stack walk must skip in favour of the core/ caller).
export async function deleteAnnouncement(rest, channelId, messageId) {
    await Promise.resolve();   // like the real one: an awaited fetch before the delete
    return rest.resolveRequest({ method: 'DELETE', fullRoute: `/channels/${channelId}/messages/${messageId}`, reason: 'stale announcement' });
}
