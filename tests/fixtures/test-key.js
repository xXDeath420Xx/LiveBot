// utils/encryption.js refuses to load without a key; a throwaway one, set before the code under test is imported.
process.env.BOT_ENCRYPTION_KEY ||= '11'.repeat(32);
