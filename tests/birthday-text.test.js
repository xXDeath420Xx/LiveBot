import { test } from 'node:test';
import assert from 'node:assert/strict';
import { birthdayText } from '../core/birthday-manager.js';

const base = { userId: '123', name: 'Ace', server: 'The Lair', age: null };

test('{mention} mentions the member (setup scripts wrote it into six servers)', () => {
  assert.equal(
    birthdayText('🎂 Happy birthday, {mention}! The Lair wishes you a great one.', base),
    '🎂 Happy birthday, <@123>! The Lair wishes you a great one.',
  );
});

test('bare {user} still mentions the member, as birthdays always did', () => {
  assert.equal(birthdayText('Happy Birthday {user}!', base), 'Happy Birthday <@123>!');
});

test('{username}, {server} and {age} keep their birthday meaning', () => {
  assert.equal(
    birthdayText('{username} turns {age} in {server}', { ...base, age: 30 }),
    'Ace turns 30 in The Lair',
  );
});

test('dotted resolver forms work too', () => {
  assert.equal(birthdayText('{user.mention} / {server.name}', base), '<@123> / The Lair');
});

test('age line is added when known and the message has no {age}', () => {
  assert.equal(birthdayText('Hi {mention}', { ...base, age: 22 }), 'Hi <@123>\n🎂 Turning **22** today!');
});

test('{age} without a saved year renders empty and adds no age line', () => {
  assert.equal(birthdayText('Age: {age}', base), 'Age: ');
});

test('unknown placeholders stay visible; empty template gives the default', () => {
  assert.equal(birthdayText('Hi {nope}', base), 'Hi {nope}');
  assert.equal(birthdayText('', base), 'Join us in wishing <@123> a very happy birthday!');
});

test('real member and guild objects are used when passed', () => {
  const user = { id: '9', username: 'ace_real', tag: 'ace_real' };
  const member = { user, displayName: 'Ace!', guild: null };
  const guild = { id: '1', name: 'The Lair', memberCount: 42 };
  assert.equal(
    birthdayText('{mention} {user.display} {server.members} {username}', { userId: '9', name: 'Ace!', server: 'The Lair', age: null, member, guild }),
    '<@9> Ace! 42 Ace!',
  );
});
