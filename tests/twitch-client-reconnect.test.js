// TwitchBot.isConnected must follow tmi.js's own reconnects. Before 2026-11-24 only connect() set it to true,
// so after Twitch's first routine disconnect every say() and stream-bot chat reply was silently refused.
import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { TwitchBot } from '../services/certifried-bot/twitch-client.js';

function botWithFakeClient() {
    const bot = new TwitchBot();
    bot.client = new EventEmitter();
    bot.setupEventHandlers();
    return bot;
}

test('a disconnect marks the bot as not connected', () => {
    const bot = botWithFakeClient();
    bot.isConnected = true;
    bot.client.emit('disconnected', 'Connection closed.');
    assert.equal(bot.isConnected, false);
});

test('tmi.js reconnecting on its own marks the bot as connected again', () => {
    const bot = botWithFakeClient();
    bot.isConnected = true;
    bot.client.emit('disconnected', 'Connection closed.');
    bot.client.emit('reconnect');
    bot.client.emit('connected', 'irc-ws.chat.twitch.tv', 443);
    assert.equal(bot.isConnected, true);
});
