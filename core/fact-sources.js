import axios from 'axios';

/*
 * Facts for /fun fact, /knowledge facts and /knowledge knowledge onthisday. A fact about a number is worked out here, so it
 * is about the number that was asked for; what happened on a date comes from Wikipedia; the rest is the list below.
 */
export const FACTS = {
  science: [
    "Bananas are berries, but strawberries aren't.",
    "Bananas are slightly radioactive because of the potassium in them.",
    "Honey never spoils. Archaeologists have found 3,000-year-old honey in Egyptian tombs that was still edible.",
    "The Eiffel Tower can be 15 cm taller during the summer due to thermal expansion.",
    "The speed of light is exactly 299,792,458 meters per second.",
    "Water can exist in three states at the same time, known as the triple point.",
    "A single bolt of lightning contains enough energy to toast 100,000 slices of bread.",
    "The human brain uses 20% of the body's energy despite being only 2% of its mass.",
    "Diamond and graphite are both made of carbon, but have completely different structures.",
    "Sound travels 4.3 times faster in water than in air.",
    "The Earth's core is as hot as the surface of the sun."
  ],
  history: [
    "Cleopatra lived closer in time to the Moon landing than to the construction of the Great Pyramid.",
    "Oxford University is older than the Aztec Empire.",
    "Nintendo was founded in 1889, originally selling handmade playing cards.",
    "The shortest war in history was between Britain and Zanzibar in 1896. Zanzibar surrendered after 38 minutes.",
    "The Great Wall of China was built over more than 1,800 years.",
    "Ancient Egyptians used slabs of stone as pillows.",
    "The first computer programmer was a woman: Ada Lovelace (1815-1852).",
    "The first email was sent in 1971 by Ray Tomlinson.",
    "The Library of Alexandria was destroyed over several incidents, not just one fire.",
    "Vikings did not wear horned helmets. That myth comes from the 19th century."
  ],
  animals: [
    "Octopuses have three hearts and blue blood.",
    "A group of flamingos is called a \"flamboyance\".",
    "Sea otters hold hands when they sleep to keep from drifting apart.",
    "Cows have best friends and get stressed when separated.",
    "A shrimp's heart is in its head.",
    "Dolphins have names for each other.",
    "Elephants cannot jump.",
    "A snail can sleep for three years.",
    "Butterflies taste with their feet.",
    "Ravens can learn to mimic human speech better than some parrots."
  ],
  space: [
    "There are more stars in the universe than grains of sand on all Earth's beaches.",
    "A day on Venus is longer than its year.",
    "The footprints on the Moon will be there for 100 million years.",
    "Jupiter's Great Red Spot is a storm that has been raging for at least 190 years.",
    "Saturn's moon Titan has lakes, rivers, and seas of liquid methane.",
    "One million Earths could fit inside the Sun.",
    "The International Space Station travels at 17,500 mph.",
    "Space is completely silent because there's no atmosphere for sound to travel.",
    "Neutron stars can spin 600 times per second, and a teaspoon of one would weigh about 6 billion tons."
  ],
  trivia: [
    "42 is the answer to the Ultimate Question of Life, the Universe, and Everything in Douglas Adams' The Hitchhiker's Guide to the Galaxy.",
    "7 is considered lucky in many cultures and appears frequently in mythology and religion.",
    "13 is considered unlucky in Western culture, a superstition called triskaidekaphobia.",
    "8 is considered lucky in Chinese culture because it sounds similar to the word for prosperity.",
    "3 is the first odd prime number and represents harmony in many philosophies.",
    "9 is the highest single-digit number and is considered sacred in many traditions.",
    "108 is a sacred number in Hinduism, Buddhism, and yoga practices.",
    "365 is the number of days in a common year, representing Earth's orbit around the Sun.",
    "52 is the number of weeks in a year and also the number of playing cards in a standard deck.",
    "100 is the basis of our decimal system and represents completeness in many contexts."
  ],
  math: [
    "0 is the only number that cannot be represented in Roman numerals.",
    "1 is the multiplicative identity and the only number that divides all other numbers.",
    "2 is the only even prime number.",
    "Pi (approximately 3.14159) is an irrational number representing the ratio of a circle's circumference to its diameter.",
    "The Fibonacci sequence (0, 1, 1, 2, 3, 5, 8, 13...) appears frequently in nature.",
    "The golden ratio (approximately 1.618) is considered aesthetically pleasing and appears in art and architecture.",
    "Infinity (∞) is not a number but a concept representing something without bound.",
    "e (approximately 2.71828) is the base of natural logarithms and appears in compound interest calculations.",
    "The square root of 2 (approximately 1.414) was the first known irrational number.",
    "Perfect numbers like 6 and 28 equal the sum of their proper divisors."
  ],
  date: [
    "January 1st marks New Year's Day in the Gregorian calendar.",
    "February 14th is celebrated as Valentine's Day in many countries.",
    "March 14th is celebrated as Pi Day (3.14) by mathematics enthusiasts.",
    "April 1st is known as April Fools' Day in many Western cultures.",
    "July 4th is Independence Day in the United States.",
    "October 31st is celebrated as Halloween in many countries.",
    "December 25th is Christmas Day in Christian traditions.",
    "The summer solstice (around June 21) is the longest day of the year in the Northern Hemisphere.",
    "The vernal equinox (around March 20) marks the beginning of spring.",
    "Leap Day (February 29) occurs every four years to keep our calendar synchronized with Earth's orbit."
  ],
  year: [
    "1969 was the year humans first walked on the Moon during the Apollo 11 mission.",
    "1989 marked the fall of the Berlin Wall, symbolizing the end of the Cold War.",
    "2000 was celebrated worldwide with millennium celebrations and Y2K concerns.",
    "1945 marked the end of World War II.",
    "1776 was the year the United States declared independence.",
    "1492 was the year Christopher Columbus reached the Americas.",
    "476 CE marked the fall of the Western Roman Empire.",
    "1215 was the year the Magna Carta was signed in England.",
    "1991 saw the dissolution of the Soviet Union.",
    "2008 marked the global financial crisis."
  ]
};

const pick = (list) => list[Math.floor(Math.random() * list.length)];

/** The categories of /fun fact. */
export const FACT_CATEGORIES = Object.freeze({ random: 'Random', science: 'Science', history: 'History', animals: 'Animals', space: 'Space', number: 'Numbers', date: 'Dates', year: 'Years' });

/** One fact of a category, or of all of them. For a date Wikipedia is asked first. */
export async function tellFact(category) {
  if (category === 'date') {
    const [month, day] = [12, 28].map((n) => Math.floor(Math.random() * n) + 1);
    const event = await dateFact(month, day).catch(() => null);
    if (event) return `**${month}/${day}** ${event}`;
  }
  if (category === 'number') return pick([...FACTS.trivia, ...FACTS.math]);
  return pick(FACTS[category] || Object.values(FACTS).flat());
}

function roman(n) {
  let out = '';
  for (const [value, sign] of [[1000, 'M'], [900, 'CM'], [500, 'D'], [400, 'CD'], [100, 'C'], [90, 'XC'], [50, 'L'], [40, 'XL'], [10, 'X'], [9, 'IX'], [5, 'V'], [4, 'IV'], [1, 'I']]) {
    while (n >= value) { out += sign; n -= value; }
  }
  return out;
}

const about = (n, list) => list.filter((fact) => fact.startsWith(`${n} `));

/** What a number stands for, and other ways to write it. */
export function numberFact(n) {
  const facts = about(n, [...FACTS.trivia, ...FACTS.math]);
  if (n > 99 && String(n) === [...String(n)].reverse().join('')) facts.push(`${n} reads the same backwards.`);
  if (n > 0 && n < 4000) facts.push(`In Roman numerals ${n} is ${roman(n)}.`);
  facts.push(`In binary ${n} is ${n.toString(2)}, and in hexadecimal ${n.toString(16).toUpperCase()}.`);
  return facts.join('\n');
}

const MAX_FACTORED = 1e12;   // one million divisions at most
function factors(n) {
  const out = [];
  for (let d = 2; d * d <= n; d++) while (n % d === 0) { out.push(d); n /= d; }
  if (n > 1) out.push(n);
  return out;
}

/** What mathematics has to say about a number. */
export function mathFact(n) {
  const facts = [`${n} is ${n % 2 === 0 ? 'even' : 'odd'}.`, ...about(n, FACTS.math)];
  if (n > 1 && n <= MAX_FACTORED) {
    const parts = factors(n);
    facts.push(parts.length === 1 ? `It is a prime number: only 1 and ${n} divide it.` : `It is ${parts.join(' × ')}.`);
    const root = Math.round(Math.sqrt(n)), cube = Math.round(Math.cbrt(n)), side = Math.floor((Math.sqrt(8 * n + 1) - 1) / 2);
    if (root * root === n) facts.push(`It is the square of ${root}.`);
    if (cube ** 3 === n) facts.push(`It is the cube of ${cube}.`);
    if (side * (side + 1) / 2 === n) facts.push(`It is a triangular number: all numbers from 1 to ${side} added up.`);
    let [x, y] = [1, 2];
    while (y < n) [x, y] = [y, x + y];
    if (y === n) facts.push(`It is a Fibonacci number: ${y - x} + ${x}.`);
    if ([6, 28, 496, 8128, 33550336].includes(n)) facts.push('It is a perfect number: the smaller numbers that divide it add up to it.');
  }
  return facts.join('\n');
}

/**
 * What Wikipedia lists for a day of the year.
 * @param {string} kind - events, births, deaths or all
 */
export async function onThisDay(kind, month, day) {
  // 07/04, not 7/4: without the zeros the address does not exist.
  const [mm, dd] = [month, day].map((n) => String(n).padStart(2, '0'));
  const { data } = await axios.get(`https://api.wikimedia.org/feed/v1/wikipedia/en/onthisday/${kind}/${mm}/${dd}`, {
    headers: { 'User-Agent': 'DiscordBot/1.0 (Educational Purpose)' },
    timeout: 10000
  });
  return data;
}

/** One event of a day: "1969: ...", or null when none is listed. */
export async function dateFact(month, day) {
  const { events } = await onThisDay('events', month, day);
  const event = events?.length ? pick(events) : null;
  return event && `${event.year}: ${event.text}`;
}
