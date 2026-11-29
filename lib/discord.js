// lib/discord.js — post change/failure/info pings to a Discord webhook.
// Copied from commandpost/services/watch-manager/lib/discord.js (same shape,
// same green/red, same dry-run behaviour). Footer text is this service's name.
// DISCORD_DRY_RUN=1 logs the payload instead of POSTing (local testing).
// The webhook URL is a bearer credential: never log it, never return it.

const GREEN = 0x2ecc71;
const RED = 0xe74c3c;

async function post(webhookUrl, dryRun, payload) {
  if (!webhookUrl) {
    console.log('[discord] no webhook configured; skipping', JSON.stringify(payload).slice(0, 200));
    return { skipped: true };
  }
  if (dryRun) {
    console.log('[discord:dry-run] would POST:\n' + JSON.stringify(payload, null, 2));
    return { dryRun: true };
  }
  const res = await fetch(webhookUrl, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  });
  if (!res.ok) {
    const text = await res.text().catch(() => '');
    throw new Error(`discord webhook ${res.status}: ${text.slice(0, 200)}`);
  }
  return { ok: true };
}

export async function sendChange({ webhookUrl, dryRun, title, summary, url, changes, mention }) {
  const fields = (changes || []).slice(0, 6).map((c) => ({
    name: String(c.key),
    value: `${c.old ?? '—'} → ${c.new ?? '—'}`,
    inline: false,
  }));
  const payload = {
    content: mention || undefined,
    embeds: [
      {
        title: `🔔 ${title}`,
        description: (summary || 'State changed.').slice(0, 2000),
        color: GREEN,
        fields,
        footer: { text: 'game-server-manager' },
        timestamp: new Date().toISOString(),
      },
    ],
  };
  if (url) payload.embeds[0].url = url;
  return post(webhookUrl, dryRun, payload);
}

export async function sendFailure({ webhookUrl, dryRun, title, failures, lastError, mention }) {
  const payload = {
    content: mention || undefined,
    embeds: [
      {
        title: `⚠️ ${title} — check keeps failing`,
        description: `Failed ${failures} times in a row.\nLast error: ${(lastError || 'unknown').slice(0, 1000)}`,
        color: RED,
        footer: { text: 'game-server-manager' },
        timestamp: new Date().toISOString(),
      },
    ],
  };
  return post(webhookUrl, dryRun, payload);
}

export async function sendInfo({ webhookUrl, dryRun, title, summary, url, mention }) {
  const payload = {
    content: mention || undefined,
    embeds: [
      {
        title: `ℹ️ ${title}`,
        description: (summary || '').slice(0, 2000),
        color: GREEN,
        footer: { text: 'game-server-manager' },
        timestamp: new Date().toISOString(),
      },
    ],
  };
  if (url) payload.embeds[0].url = url;
  return post(webhookUrl, dryRun, payload);
}
