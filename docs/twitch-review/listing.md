# Greenhouse Tycoon: Twitch listing text

The text of the extension's page on Twitch, for version 1.1.0. Twitch's limits (dev.twitch.tv/docs/extensions/managing/
managing-versions, read 2026-12-29): summary and viewer summary 140 characters, description 1,024, author name 40. The
description must name everything the extension does (rule 4.2) and should speak to the streamer. Counts are in brackets after
each heading and are not part of the text.

Only the description changed since 1.0.0. Every claim was checked against `services/cfx/`, `frontend/greenhouse/src/` and
`core/stream-bot/` on 2026-12-29.

## Name

Greenhouse Tycoon

## Summary (133 characters)

A plant-growing panel game. Each viewer keeps their own greenhouse: grow and harvest plants, fill buyer orders and breed new hybrids.

## Viewer summary (118 characters)

Grow plants, sell to local buyers and cross plants into new hybrids in your own greenhouse, right in the stream panel.

## Description (966 characters)

Give every viewer their own greenhouse in a panel under your stream.

- Grow: plant, water and harvest, and hire staff who keep working while a viewer is away.
- Trade: sell at a market whose prices change every day, or fill orders for local buyers.
- Breed: cross two plants to discover new hybrids.
- Compete: quests, achievements and 30-day seasons with a ranking.

The game needs no setup. Viewers who share their Twitch identity can open the same greenhouse on the CertiFried website and in Discord.

Two more parts are off until you switch them on in the settings. Both use the free CertiFried stream bot, linked to your channel:

- Leaderboard: who has the most loyalty points and watch time on your channel, and a card for each viewer.
- Text to speech: viewers spend loyalty points to have a message read aloud on your stream, with their name. You can approve, reject and remove messages. The sound plays through a browser source in your broadcast software.

## Categories

- General category: **Games in Extensions** (the game is played inside the panel). Second choice if Twitch
  prefers it: Viewer Engagement.
- Game category: none. The panel does not depend on the game being streamed, so leave it unset (it is only
  required for game-integrated extensions).

## Images in this folder

| File | Size | Use |
|---|---|---|
| `logo-100.png` | 100 x 100 | Logo |
| `discovery-300x200.png` | 300 x 200 | Discovery image |
| `screenshot-1-grow.png` | 1024 x 768 | Screenshot: "Grow plants on your benches" |
| `screenshot-2-market.png` | 1024 x 768 | Screenshot: "Sell to local buyers" |
| `screenshot-3-breed.png` | 1024 x 768 | Screenshot: "Cross plants into new hybrids" |
| `screenshot-4-leaderboard.png` | 1024 x 768 | Screenshot (1.1.0): "See who watches most" |
| `screenshot-5-text-to-speech.png` | 1024 x 768 | Screenshot (1.1.0): "Send a message to the stream" |

Made by `make-assets.mjs` (run from the repo root: `node docs/twitch-review/make-assets.mjs`). It runs the real
panel build on the test harness (`tests/cfx/v2/_frontend-harness.js`, throwaway `ghtest_` tables that it drops),
with a panel viewer's save filled from the review save's mid-game data.

Screenshots 4 and 5 are the real 1.1.0 package with made-up names, from
`node scripts/twitch-host/check.mjs --listing=docs/twitch-review` (no database, no Twitch). The pictures are not in git.
