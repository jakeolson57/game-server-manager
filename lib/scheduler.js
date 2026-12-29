// lib/scheduler.js — due-time math, America/Chicago (TZ env, default
// America/Chicago). Adapted from a sibling service
// scheduler.js: same ctParts / ctToUtcMs / parseEvery / nextDue / isDue,
// plus game-server helpers isIdleDue and the weekly update schedule.
//
// Kinds: interval {every: "30m"|"12h"}, daily {time: "09:44"},
//         weekly {dow: ["Wed"], time: "09:44"}.

const TZ = process.env.TZ || 'America/Chicago';
const DOW = { sun: 0, mon: 1, tue: 2, wed: 3, thu: 4, fri: 5, sat: 6 };

const ctFmt = new Intl.DateTimeFormat('en-US', {
  timeZone: TZ,
  year: 'numeric', month: '2-digit', day: '2-digit',
  hour: '2-digit', minute: '2-digit', hour12: false,
  weekday: 'short',
});

export function ctParts(date) {
  const parts = {};
  for (const p of ctFmt.formatToParts(date)) parts[p.type] = p.value;
  return {
    y: Number(parts.year),
    mo: Number(parts.month),
    d: Number(parts.day),
    h: Number(parts.hour) % 24,
    mi: Number(parts.minute),
    dow: DOW[parts.weekday.toLowerCase().slice(0, 3)],
  };
}

// Wall-clock CT -> UTC ms, with a correction pass for DST edges.
export function ctToUtcMs(y, mo, d, h, mi) {
  let guess = Date.UTC(y, mo - 1, d, h, mi);
  for (let i = 0; i < 2; i++) {
    const p = ctParts(new Date(guess));
    const want = Date.UTC(y, mo - 1, d, h, mi);
    const got = Date.UTC(p.y, p.mo - 1, p.d, p.h, p.mi);
    const diff = want - got;
    if (diff === 0) break;
    guess += diff;
  }
  return guess;
}

export function parseEvery(s) {
  const m = /^(\d+)\s*([smh])$/.exec(String(s).trim());
  if (!m) throw new Error(`bad every value: ${s}`);
  const n = Number(m[1]);
  return n * (m[2] === 's' ? 1000 : m[2] === 'm' ? 60000 : 3600000);
}

function parseTime(s) {
  const m = /^(\d{1,2}):(\d{2})$/.exec(String(s).trim());
  if (!m) throw new Error(`bad time value: ${s}`);
  return { h: Number(m[1]), mi: Number(m[2]) };
}

// Next due timestamp (ms) strictly after `fromMs`. fromMs=null → due now.
export function nextDue(schedule, fromMs) {
  const now = Date.now();
  if (fromMs == null) return now;
  const kind = schedule.kind;

  if (kind === 'interval') {
    return fromMs + parseEvery(schedule.every);
  }

  if (kind === 'daily' || kind === 'weekly') {
    const { h, mi } = parseTime(schedule.time);
    const dows = kind === 'weekly'
      ? schedule.dow.map((d) => DOW[String(d).toLowerCase().slice(0, 3)])
      : [0, 1, 2, 3, 4, 5, 6];
    // Search the next 8 days for the first matching slot after fromMs.
    const start = ctParts(new Date(fromMs));
    for (let add = 0; add < 8; add++) {
      const candUtc = Date.UTC(start.y, start.mo - 1, start.d + add, 12, 0);
      const candDow = ctParts(new Date(candUtc)).dow;
      if (!dows.includes(candDow)) continue;
      const p = ctParts(new Date(candUtc));
      const slot = ctToUtcMs(p.y, p.mo, p.d, h, mi);
      if (slot > fromMs) return slot;
    }
    throw new Error('no due slot found in 8 days');
  }

  throw new Error(`unknown schedule kind: ${kind}`);
}

// Generic due check for an item with { enabled, config: { schedule } }
// (watch-manager shape). Report-only items are never due here.
export function isDue(item, now = Date.now()) {
  if (!item.enabled) return false;
  const schedule = item.config?.schedule || item.schedule;
  if (!schedule) return false;
  if (item.config?.source === 'report') return false;
  const last = item.last_run_at ? Date.parse(item.last_run_at) : null;
  return nextDue(schedule, last) <= now;
}

// -- game-server helpers ------------------------------------------------------

// Default idle timeout, hours: IDLE_TIMEOUT_HOURS from the env, else 48.
export function defaultIdleTimeoutHours() {
  const h = Number(process.env.IDLE_TIMEOUT_HOURS);
  return Number.isFinite(h) && h > 0 ? h : 48;
}

// Idle timeout for a server, hours. Per-server config wins; otherwise the
// IDLE_TIMEOUT_HOURS default (SPEC §3.8).
export function idleTimeoutHours(server) {
  const h = Number(server?.config?.idle_timeout_hours);
  return Number.isFinite(h) && h > 0 ? h : defaultIdleTimeoutHours();
}

// True when the server has been continuously empty (idle_since set) for at
// least its idle timeout. idle_since is maintained by the poller: set when
// the player count first hits 0, cleared on any join.
export function isIdleDue(server, nowMs = Date.now()) {
  if (!server?.idle_since) return false;
  const since = Date.parse(server.idle_since);
  if (!Number.isFinite(since)) return false;
  return nowMs - since >= idleTimeoutHours(server) * 3600 * 1000;
}

// Weekly update schedule for a server (SPEC §3.7): opt-in, weekly, only when
// empty. Defaults: day Sun, time 03:00 America/Chicago.
export function updateSchedule(server) {
  const cfg = server?.config || {};
  return {
    kind: 'weekly',
    dow: [cfg.update_day || 'Sun'],
    time: cfg.update_time || '03:00',
  };
}

// New servers are saved as 'manual'. One saved without a mode predates that
// choice, so it keeps the weekly updates it has always had.
export function updateMode(server) {
  return server?.config?.update_mode || 'scheduled';
}

// True when a scheduled update is due. fromMs is the last update (or last
// update check) timestamp; null means "no baseline yet" — never due, so a
// first poll cannot trigger an update. 'manual' mode is never due.
export function isUpdateDue(server, fromMs, nowMs = Date.now()) {
  if (updateMode(server) === 'manual') return false;
  if (fromMs == null) return false;
  try {
    return nextDue(updateSchedule(server), fromMs) <= nowMs;
  } catch {
    return false;
  }
}

// Daily backup schedule for a server. Default 03:00 America/Chicago.
export function dailyBackupSchedule(server) {
  const cfg = server?.config || {};
  return { kind: 'daily', time: cfg.backup_time || '03:00' };
}
