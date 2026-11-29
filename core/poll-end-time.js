/*
 * A poll's new end time as a Date, dependency-free (tests/poll-end-time.test.js).
 *
 * The dashboard runs in its own process and calls pollsManager.editPoll over the bot bridge
 * (core/bot-bridge), which sends arguments as JSON. A Date arrives there as its ISO string, so
 * editPoll must accept a string (or epoch ms) as well as a Date. Anything else, or text that is
 * not a date, gives an Invalid Date for the caller to refuse.
 */
export function toEndDate(value) {
  if (value instanceof Date) return value;
  if (typeof value === 'string' || typeof value === 'number') return new Date(value);
  return new Date(NaN);
}

export default { toEndDate };
