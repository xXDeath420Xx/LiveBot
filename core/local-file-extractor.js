/**
 * Audio files from this server's disk in the music player: what the AI DJ says between the songs (core/dj-manager.cjs and the DJ in
 * events/interactionCreate.js), and nothing else.
 *
 * Our own code names this extractor: player.search(file, { searchEngine: LOCAL_FILE }). discord-player asks every extractor about what a
 * member typed too, and that is never a way to a file: a path typed into /music play used to reach any audio below the bot's folder, a
 * recording that was still running included. The name comes along as the type of the search and stays with the track until it plays.
 */
import fs from 'node:fs';
import path from 'node:path';
import { BaseExtractor, Track } from 'discord-player';

const IDENTIFIER = 'com.certifried.local-file';
export const LOCAL_FILE = `ext:${IDENTIFIER}`;
const isOurs = (file, type) => type === LOCAL_FILE && path.isAbsolute(file) && fs.existsSync(file);

export class LocalFileExtractor extends BaseExtractor {
    static identifier = IDENTIFIER;

    async validate(file, type) { return isOurs(file, type); }

    async handle(file, { type, requestedBy, metadata } = {}) {
        if (!isOurs(file, type)) return this.createResponse();
        const track = new Track(this.context.player, {
            title: path.basename(file), description: 'Local file', author: 'Local', url: file, thumbnail: null, duration: '0:00',
            source: IDENTIFIER, queryType: LOCAL_FILE, requestedBy, metadata,
        });
        track.extractor = this;
        return this.createResponse(null, [track]);
    }

    /** The file as it is: discord-player has ffmpeg turn it into sound. */
    async stream({ url, queryType }) {
        if (!isOurs(url, queryType)) throw new Error(`File not found: ${url}`);
        return fs.createReadStream(url);
    }
}
