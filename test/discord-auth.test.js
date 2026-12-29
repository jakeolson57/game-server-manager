// The Discord bot against a stand-in gateway. It is the other way to change
// something, so only listed users may. And nothing the gateway sends may point
// the bot, and its token, at another address.

import { test } from 'node:test';
import assert from 'node:assert/strict';

let socket;
globalThis.WebSocket = class {
  static OPEN = 1;
  constructor(url) { this.url = url; socket = this; }
  send() {}
  close() {}
};
const replies = [];
const urls = [];
globalThis.fetch = async (url, opts) => { urls.push(url); replies.push(JSON.parse(opts.body).content); return { ok: true }; };
const gateway = (payload) => socket.onmessage({ data: JSON.stringify(payload) });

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
    await gateway({ op: 0, t: 'MESSAGE_CREATE', d: { channel_id: '42', content, author: { id, username: 'someone' } } });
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

test('the bot reconnects only to Discord, and replies only to a real channel', async (t) => {
  const { startBot } = await import('../lib/discord-bot.js');
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval'] });
  const bot = await startBot({ token: 'test-token', handlers: { onStatus: async () => 'ok' } });
  const reconnect = async (resumeUrl) => {
    await gateway({ op: 0, t: 'READY', d: { session_id: 's', resume_gateway_url: resumeUrl } });
    socket.onclose();
    t.mock.timers.tick(60_000);
    return socket.url;
  };
  try {
    const main = socket.url;
    assert.match(main, /^wss:\/\/gateway\.discord\.gg\//);
    assert.equal(await reconnect('wss://gateway-us-east1-b.discord.gg'), 'wss://gateway-us-east1-b.discord.gg/?v=10&encoding=json');
    for (const bad of ['wss://evil.example', 'wss://discord.gg.evil.example', 'wss://evil.example/.discord.gg', 'wss://a@evil.example#.discord.gg', 'ws://gateway.discord.gg', undefined]) {
      assert.equal(await reconnect(bad), main, String(bad));
    }

    urls.length = 0;
    const status = (channel) => gateway({ op: 0, t: 'MESSAGE_CREATE', d: { channel_id: channel, content: '!status', author: { id: '1' } } });
    for (const bad of ['../../users/@me', '1/../2', '', null]) await status(bad);
    assert.deepEqual(urls, []);
    await status('123456789012345678');
    assert.deepEqual(urls, ['https://discord.com/api/v10/channels/123456789012345678/messages']);
  } finally {
    bot.close();
  }
});

test('a senseless heartbeat interval falls back to the usual one', async (t) => {
  const { startBot } = await import('../lib/discord-bot.js');
  const seen = [];
  t.mock.method(globalThis, 'setInterval', (fn, ms) => { seen.push(ms); return 0; });
  const bot = await startBot({ token: 'test-token', handlers: {} });
  for (const interval of [41250, 0, 1, -5, 1e12, 'soon', undefined]) await gateway({ op: 10, d: { heartbeat_interval: interval } });
  bot.close();
  assert.deepEqual(seen, [41250, 45000, 45000, 45000, 45000, 45000, 45000]);
});
