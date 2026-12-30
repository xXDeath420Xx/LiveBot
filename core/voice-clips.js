/*
 * Which tracks of the music player are short sounds and not songs: a soundboard clip, a VC sound drop, spoken text
 * (/tools tts speak). /soundboard stop ends those and never a song, and autoplay does not go on from them. Kept per track: a
 * queue that was there already (24/7, the chat reader) takes no note of what it is used for.
 */
const clips = new WeakSet();
export const markClip = (track) => { if (track) clips.add(track); };
export const isClip = (track) => !!track && clips.has(track);
