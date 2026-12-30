/*
 * What a test from the dashboard says on top (core/post-previews/index.js), and how the jobs that read back what stands in a channel tell it
 * from a real post: a test is never "already posted", and never the forgotten post of a stream.
 */
const START = '-# This is a test from the dashboard';

export const testLine = (by) => `${START}, sent by <@${by}>. Nobody was pinged.`;

/** Is this message a test? In a message made of components the line is the first of them. */
export const isTestPost = (message) => [message?.content, message?.components?.[0]?.content].some((text) => typeof text === 'string' && text.startsWith(START));
