// lib/discord-bot.js — Discord bot for phone-friendly start/stop/status.
// SPEC §3.6 (decided Nov 25, 2026): both web AND Discord for start/stop.
// A webhook cannot receive commands, so this is a real bot (bot token in
// .env). If no token is configured, startBot is a no-op and web is the only
// way to start/stop.
//
// Commands (no Update/Restore/Delete via Discord in v1):
//   !start <server>   Operator+
//   !stop <server>    Operator+ — pauses: stays down until someone starts it
//   !pause <server>   Operator+ — same as !stop
//   !status [server]  Viewer+ (everyone)
//   !restart <server> Admin only
//
// Roles: roleMap is { discordUserId: 'viewer'|'operator'|'admin' }, merged
// over env DISCORD_ADMINS (admin) and DISCORD_OPERATORS (operator); anyone
// else is a viewer. Every mutation logs who did it (Discord user ID).
//
// Implementation: global WebSocket to the Discord gateway
// (wss://gateway.discord.gg/?v=10&encoding=json), IDENTIFY with intents
// GUILDS (1<<0) + GUILD_MESSAGES (1<<9) + MESSAGE_CONTENT (1<<15) — without
// MESSAGE_CONTENT Discord delivers every message with empty text, so no
// `!` command would ever be seen. MESSAGE_CONTENT is privileged: it must
// also be switched on in the developer portal (Bot → Privileged Gateway
// Intents). Heartbeat per the HELLO interval,
// resume/reconnect on close. Replies are plain text in-channel via the
// Discord REST API (no embeds needed). The token is never logged.

const GATEWAY_URL = 'wss://gateway.discord.gg/?v=10&encoding=json';
const API_BASE = 'https://discord.com/api/v10';
const INTENTS = (1 << 0) | (1 << 9) | (1 << 15); // GUILDS + GUILD_MESSAGES + MESSAGE_CONTENT

// Values Discord sends that end up in an address or a timer. Checked, so that a
// bad one can't send the bot token somewhere else or spin the heartbeat.
const CHANNEL_ID_RE = /^\d{1,20}$/;
const RESUME_URL_RE = /^wss:\/\/[a-z0-9-]+(\.[a-z0-9-]+)*\.discord\.gg\/?$/;
const HEARTBEAT_MS = { min: 1_000, max: 300_000, fallback: 45_000 };

const SERVER_NAME_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/i;

function parseIdList(envValue) {
  return String(envValue || '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
}

// Build the effective role map: env DISCORD_ADMINS / DISCORD_OPERATORS
// first, then the caller-supplied roleMap overrides per user.
export function buildRoleMap(roleMap = {}) {
  const map = {};
  for (const id of parseIdList(process.env.DISCORD_ADMINS)) map[id] = 'admin';
  for (const id of parseIdList(process.env.DISCORD_OPERATORS)) {
    if (!map[id]) map[id] = 'operator';
  }
  for (const [id, role] of Object.entries(roleMap || {})) {
    if (['viewer', 'operator', 'admin'].includes(role)) map[id] = role;
  }
  return map;
}

export function roleForUser(userId, roleMap) {
  return roleMap?.[String(userId)] || 'viewer';
}

function canRun(role, command) {
  if (command === 'status') return true; // viewer+
  if (command === 'start' || command === 'stop' || command === 'pause') return role === 'operator' || role === 'admin';
  if (command === 'restart') return role === 'admin';
  return false;
}

function formatResult(result) {
  if (result == null) return 'Done.';
  if (typeof result === 'string') return result;
  if (typeof result === 'object') {
    if (typeof result.text === 'string') return result.text;
    if (typeof result.summary === 'string') return result.summary;
    if (typeof result.message === 'string') return result.message;
    if (result.ok === false) return `Failed: ${result.error || 'unknown error'}`;
    if (result.ok === true) return 'Done.';
  }
  return String(result);
}

export async function startBot({ token, webhookUrl, dryRun, roleMap, handlers } = {}) {
  // webhookUrl/dryRun are accepted for parity with the notify path; the bot
  // replies in-channel and does not post to the webhook.
  void webhookUrl;
  void dryRun;
  if (!token) {
    return { ok: false, error: 'discord bot not configured' };
  }
  const roles = buildRoleMap(roleMap);
  const h = handlers || {};
  let ws = null;
  let heartbeatTimer = null;
  let heartbeatIntervalMs = HEARTBEAT_MS.fallback;
  let lastHeartbeatAck = true;
  let sequence = null;
  let sessionId = null;
  let closed = false;
  let reconnectDelayMs = 5000;
  let resumeUrl = null;

  async function reply(channelId, content) {
    const id = String(channelId || '');
    if (!CHANNEL_ID_RE.test(id)) return;
    try {
      const res = await fetch(`${API_BASE}/channels/${id}/messages`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bot ${token}`,
        },
        // allowed_mentions: none — replies echo user input (e.g. a bad
        // server name), which must never be able to ping @everyone.
        body: JSON.stringify({ content: String(content).slice(0, 2000), allowed_mentions: { parse: [] } }),
      });
      if (!res.ok) {
        console.error(`[discord-bot] reply failed: ${res.status}`);
      }
    } catch (err) {
      console.error(`[discord-bot] reply failed: ${err.message}`);
    }
  }

  function sendHeartbeat() {
    if (!ws || ws.readyState !== WebSocket.OPEN) return;
    if (!lastHeartbeatAck) {
      // Missed an ACK: the connection is stale; reconnect and resume.
      console.error('[discord-bot] heartbeat ACK missed — reconnecting');
      try {
        ws.close(4000, 'heartbeat ack missed');
      } catch {
        // ignore
      }
      return;
    }
    lastHeartbeatAck = false;
    ws.send(JSON.stringify({ op: 1, d: sequence }));
  }

  function startHeartbeat() {
    stopHeartbeat();
    heartbeatTimer = setInterval(sendHeartbeat, heartbeatIntervalMs);
  }
  function stopHeartbeat() {
    if (heartbeatTimer) clearInterval(heartbeatTimer);
    heartbeatTimer = null;
  }

  function sendIdentify() {
    ws.send(
      JSON.stringify({
        op: 2,
        d: {
          token,
          intents: INTENTS,
          properties: { os: 'linux', browser: 'game-server-manager', device: 'game-server-manager' },
        },
      }),
    );
  }

  function sendResume() {
    ws.send(
      JSON.stringify({
        op: 6,
        d: { token, session_id: sessionId, seq: sequence },
      }),
    );
  }

  async function handleCommand(msg) {
    const author = msg.author || {};
    if (author.bot) return;
    const content = String(msg.content || '').trim();
    if (!content.startsWith('!')) return;
    const parts = content.slice(1).split(/\s+/);
    let command = (parts[0] || '').toLowerCase();
    const arg = parts[1] || null;
    const channelId = msg.channel_id;
    const actor = {
      id: String(author.id || ''),
      username: author.username || 'unknown',
      role: roleForUser(author.id, roles),
    };

    if (!['start', 'stop', 'pause', 'status', 'restart', 'help'].includes(command)) return;
    // !stop from a phone means "make it stay down": a plain stop would be
    // auto-started again by the poller within a minute.
    if (command === 'pause') command = 'stop';

    if (command === 'help') {
      await reply(
        channelId,
        'Game Server Manager: `!status [server]` · `!start <server>` · `!stop <server>` (pauses — stays down until started) · `!restart <server>` (admin only)',
      );
      return;
    }

    if (!canRun(actor.role, command)) {
      await reply(channelId, `Sorry ${actor.username} — your role (${actor.role}) can't run \`!${command}\`.`);
      return;
    }

    // !status may omit the server; the others require one.
    if (command !== 'status' && !arg) {
      await reply(channelId, `Usage: \`!${command} <server>\``);
      return;
    }
    const name = arg;
    if (name && !SERVER_NAME_RE.test(name)) {
      await reply(channelId, `Invalid server name: ${name}`);
      return;
    }

    try {
      let result;
      if (command === 'start' && typeof h.onStart === 'function') {
        result = await h.onStart(name, actor);
        await reply(channelId, formatResult(result) || `Starting ${name}…`);
      } else if (command === 'stop' && typeof h.onStop === 'function') {
        result = await h.onStop(name, actor);
        await reply(channelId, formatResult(result) || `Stopping ${name}…`);
      } else if (command === 'restart' && typeof h.onRestart === 'function') {
        result = await h.onRestart(name, actor);
        await reply(channelId, formatResult(result) || `Restarting ${name}…`);
      } else if (command === 'status' && typeof h.onStatus === 'function') {
        result = await h.onStatus(name, actor);
        await reply(channelId, formatResult(result));
      } else {
        await reply(channelId, `\`!${command}\` is not available right now.`);
      }
    } catch (err) {
      console.error(`[discord-bot] !${command} failed: ${err.message}`);
      await reply(channelId, `Failed to ${command} ${name || ''}: ${err.message}`.trim());
    }
  }

  function connect() {
    if (closed) return;
    const url = resumeUrl || GATEWAY_URL;
    try {
      ws = new WebSocket(url);
    } catch (err) {
      console.error(`[discord-bot] connect failed: ${err.message}`);
      scheduleReconnect();
      return;
    }

    ws.onopen = () => {
      reconnectDelayMs = 5000;
      // Identify/resume is sent after HELLO (op 10).
    };

    ws.onmessage = async (event) => {
      let payload;
      try {
        payload = JSON.parse(String(event.data));
      } catch {
        return;
      }
      if (typeof payload.s === 'number') sequence = payload.s;
      switch (payload.op) {
        case 10: {
          // HELLO — start heartbeating, then identify or resume.
          const interval = Number(payload.d?.heartbeat_interval);
          heartbeatIntervalMs = interval >= HEARTBEAT_MS.min && interval <= HEARTBEAT_MS.max
            ? interval : HEARTBEAT_MS.fallback;
          // Fresh connection: no heartbeat is outstanding. Without this
          // reset, a connection closed for a missed ACK would close every
          // new connection on its first heartbeat, forever.
          lastHeartbeatAck = true;
          startHeartbeat();
          if (sessionId) sendResume();
          else sendIdentify();
          break;
        }
        case 11:
          lastHeartbeatAck = true;
          break;
        case 7:
          // Server asks us to reconnect (and resume).
          try {
            ws.close(4000, 'reconnect requested');
          } catch {
            // ignore
          }
          break;
        case 9:
          // Invalid session: if resumable is false, drop the session and re-identify.
          if (!payload.d) {
            sessionId = null;
            sequence = null;
            resumeUrl = null; // a fresh IDENTIFY goes to the main gateway
          }
          try {
            ws.close(4000, 'invalid session');
          } catch {
            // ignore
          }
          break;
        case 0: {
          if (payload.t === 'READY') {
            sessionId = payload.d?.session_id || sessionId;
            const resume = String(payload.d?.resume_gateway_url || '');
            // Not one of Discord's: reconnect through the main gateway.
            resumeUrl = RESUME_URL_RE.test(resume)
              ? `${resume.replace(/\/$/, '')}/?v=10&encoding=json`
              : null;
          } else if (payload.t === 'RESUMED') {
            // session resumed; nothing further needed
          } else if (payload.t === 'MESSAGE_CREATE') {
            try {
              await handleCommand(payload.d || {});
            } catch (err) {
              console.error(`[discord-bot] message handler failed: ${err.message}`);
            }
          }
          break;
        }
        default:
          break;
      }
    };

    ws.onerror = () => {
      // onclose handles the reconnect; never log the token here.
    };

    ws.onclose = () => {
      stopHeartbeat();
      if (!closed) scheduleReconnect();
    };
  }

  function scheduleReconnect() {
    if (closed) return;
    const delay = reconnectDelayMs;
    reconnectDelayMs = Math.min(reconnectDelayMs * 2, 60_000);
    console.log(`[discord-bot] reconnecting in ${delay / 1000}s`);
    setTimeout(() => {
      if (!closed) connect();
    }, delay);
  }

  connect();

  return {
    ok: true,
    close() {
      closed = true;
      stopHeartbeat();
      try {
        if (ws) ws.close(1000, 'shutdown');
      } catch {
        // ignore
      }
    },
  };
}
