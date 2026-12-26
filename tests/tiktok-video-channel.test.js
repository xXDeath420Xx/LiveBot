/*
 * TikTok video posts: which message text they carry. A subscription with its own video channel keeps its
 * custom message for the TikTok LIVE alert; one channel for both keeps it as the video text.
 */
import test from "node:test";
import assert from "node:assert/strict";
import { videoMessageTemplate } from "../jobs/tiktok-video-checker.js";

const LIVE = "{everyone} {streamer} is now live on TikTok playing {game}!";

test("separate video channel: the live alert message is not used on video posts", () => {
    assert.equal(videoMessageTemplate({ custom_message: LIVE, live_announcement_channel_id: "111", video_announcement_channel_id: "222" }), null);
});

test("same channel for both: the custom message stays the video text", () => {
    assert.equal(videoMessageTemplate({ custom_message: "New TikTok", live_announcement_channel_id: "111", video_announcement_channel_id: "111" }), "New TikTok");
});

test("no video channel set (falls back to the live channel): custom message kept", () => {
    assert.equal(videoMessageTemplate({ custom_message: "we did a tikky!", live_announcement_channel_id: "111", video_announcement_channel_id: "111" }), "we did a tikky!");
});

test("no custom message: null", () => {
    assert.equal(videoMessageTemplate({ custom_message: null, live_announcement_channel_id: "1", video_announcement_channel_id: "2" }), null);
    assert.equal(videoMessageTemplate(null), null);
});
