/*
 * For a feature whose posting function takes the channel and does nothing but send to it: what it would send. It gets a channel that keeps the
 * messages instead of posting them, so the preview runs the real function.
 */
export async function caught(post) {
    const messages = [];
    await post({ send: async (message) => { messages.push(typeof message === 'string' ? { content: message } : message); return { id: null }; } });
    return messages;
}
