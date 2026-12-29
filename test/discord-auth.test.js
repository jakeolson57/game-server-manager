// Discord is the other way to change something: only listed users may, and
// never before their role is checked. Runs the bot against a stand-in gateway.

import { test } from 'node:test';
import assert from 'node:assert/strict';

let socket;
globalThis.WebSocket = class {
  static OPEN = 1;
  constructor() { socket = this; }
  send() {}
  close() {}
};
const replies = [];
globalThis.fetch = async (url, opts) => { replies.push(JSON.parse(opts.body).content); return { ok: true }; };

test('commands that change something need a listed Discord user', async () => {
  process.env.DISCORD_ADMINS = '1';
  process.env.DISCORD_OPERATORS = '2';
  const { startBot } = await import('../lib/discord-bot.js');
  const calls = [];
  const handler = (name) => async (server, actor) => { calls.push(`${name} by ${actor.id}`); return 'ok'; };
  const bot = await startBot({
    token: 'test-token',
    handlers: { onStart: handler('start'), onStop: handler('stop'), onRestart: handler('restart'), onStatus: handler('status') },
  });
  const say = async (id, content) => {
    calls.length = 0;
    replies.length = 0;
    await socket.onmessage({ data: JSON.stringify({ op: 0, t: 'MESSAGE_CREATE', d: { channel_id: 'c', content, author: { id, username: 'someone' } } }) });
    return [...calls];
  };
  try {
    for (const command of ['!start s', '!stop s', '!pause s', '!restart s', '!STOP s']) {
      assert.deepEqual(await say('999', command), [], `${command} from a stranger`);
      assert.match(replies[0], /can't run/);
    }
    // Not available from Discord to anyone.
    for (const command of ['!update s', '!restore s', '!delete s']) assert.deepEqual(await say('1', command), [], command);

    assert.deepEqual(await say('2', '!stop s'), ['stop by 2']);
    assert.deepEqual(await say('2', '!restart s'), []);
    assert.deepEqual(await say('1', '!restart s'), ['restart by 1']);
    assert.deepEqual(await say('999', '!status'), ['status by 999']);
  } finally {
    bot.close();
  }
});
