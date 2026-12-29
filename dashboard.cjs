#!/usr/bin/env node
'use strict';

/**
 * FLOP Testnet Farm — Operator Web Dashboard
 * Zero-dependency HTTP + SSE server for real-time monitoring and management.
 *
 * Usage:
 *   node dashboard.cjs [--host 127.0.0.1] [--port 8787] [--token <secret>]
 *
 * Env:
 *   FLOP_DASHBOARD_HOST=127.0.0.1
 *   FLOP_DASHBOARD_PORT=8787
 *   FLOP_DASHBOARD_TOKEN=          (optional Bearer / ?token= auth)
 */

const fs = require('fs');
const path = require('path');
const http = require('http');
const { spawn, execFile } = require('child_process');

const BASE_DIR = __dirname;
const STATE_DIR = path.join(BASE_DIR, 'state');
const LOG_DIR = path.join(BASE_DIR, 'logs');
const CHECKPOINT_DIR = path.join(STATE_DIR, 'checkpoints');

function loadDotEnv(envPath) {
  if (!fs.existsSync(envPath)) return;
  for (const raw of fs.readFileSync(envPath, 'utf8').split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    const cleaned = line.startsWith('export ') ? line.slice(7).trim() : line;
    const eq = cleaned.indexOf('=');
    if (eq <= 0) continue;
    const k = cleaned.slice(0, eq).trim();
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(k) || process.env[k] !== undefined) continue;
    let v = cleaned.slice(eq + 1).trim();
    if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) v = v.slice(1, -1);
    process.env[k] = v;
  }
}
loadDotEnv(path.join(BASE_DIR, '.env'));

function parseArgs(argv) {
  const out = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a.startsWith('--')) {
      const key = a.slice(2);
      const next = argv[i + 1];
      if (next !== undefined && !next.startsWith('--')) {
        out[key] = next;
        i++;
      } else {
        out[key] = true;
      }
    }
  }
  return out;
}

const ARGS = parseArgs(process.argv.slice(2));
const HOST = String(ARGS.host || process.env.FLOP_DASHBOARD_HOST || '127.0.0.1');
const PORT = Number(ARGS.port || process.env.FLOP_DASHBOARD_PORT || 8787);
const AUTH_TOKEN = String(ARGS.token || process.env.FLOP_DASHBOARD_TOKEN || '').trim();

function readJsonSafe(file, fallback = null) {
  try {
    if (!fs.existsSync(file)) return fallback;
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return fallback;
  }
}

function execFileAsync(bin, args, opts = {}) {
  return new Promise((resolve) => {
    execFile(bin, args, { timeout: 10000, maxBuffer: 2 * 1024 * 1024, ...opts }, (err, stdout, stderr) => {
      resolve({
        ok: !err,
        code: err ? (err.code ?? 1) : 0,
        stdout: String(stdout || ''),
        stderr: String(stderr || ''),
      });
    });
  });
}

function redactProxyUrl(raw) {
  if (!raw || raw === 'direct') return 'direct';
  let s = String(raw).trim();
  // host:port:user:pass
  const parts = s.split(':');
  if (!s.includes('://') && parts.length === 4 && /^\d+$/.test(parts[1])) {
    return `http://***@${parts[0]}:${parts[1]}`;
  }
  try {
    const u = new URL(s.includes('://') ? s : `http://${s}`);
    return `${u.protocol}//${u.username ? '***@' : ''}${u.hostname}${u.port ? ':' + u.port : ''}`;
  } catch {
    return s.replace(/\/\/[^@]+@/, '//***@');
  }
}

function getSystemdStatus() {
  return execFileAsync('systemctl', [
    'show',
    'flop-farm.service',
    '--property=ActiveState,SubState,MainPID,MemoryCurrent,ExecMainStartTimestamp,NRestarts',
  ]).then((res) => {
    const map = {};
    for (const line of res.stdout.split(/\r?\n/)) {
      const eq = line.indexOf('=');
      if (eq > 0) map[line.slice(0, eq)] = line.slice(eq + 1);
    }
    const memBytes = Number(map.MemoryCurrent);
    const pid = Number(map.MainPID) || null;
    return {
      activeState: map.ActiveState || 'unknown',
      subState: map.SubState || 'unknown',
      running: map.ActiveState === 'active',
      pid,
      memoryMb: Number.isFinite(memBytes) && memBytes < 1e15 ? Number((memBytes / (1024 * 1024)).toFixed(1)) : null,
      startedAt: map.ExecMainStartTimestamp || null,
      restarts: Number(map.NRestarts || 0),
    };
  });
}

function readCheckpoints() {
  const list = [];
  try {
    if (!fs.existsSync(CHECKPOINT_DIR)) return list;
    for (const f of fs.readdirSync(CHECKPOINT_DIR)) {
      if (!f.endsWith('.json')) continue;
      const cp = readJsonSafe(path.join(CHECKPOINT_DIR, f), null);
      if (!cp) continue;
      list.push({
        file: f,
        address: cp.address || null,
        channelId: cp.channelId || null,
        minerName: cp.minerName || cp.miner || null,
        model: cp.model || null,
        turnsVerified: cp.turnsVerified ?? 0,
        targetTurns: cp.targetTurns ?? 0,
        aggregateGn: cp.aggregateGn ?? 0,
        maxFlop: cp.maxFlop ?? null,
        updatedAt: cp.updatedAt || null,
      });
    }
  } catch {}
  return list;
}

function readHistoryTail(maxEvents = 250) {
  const file = path.join(STATE_DIR, 'history.jsonl');
  if (!fs.existsSync(file)) return [];
  try {
    const stat = fs.statSync(file);
    const readLen = Math.min(stat.size, 512 * 1024);
    const buf = Buffer.alloc(readLen);
    const fd = fs.openSync(file, 'r');
    try {
      fs.readSync(fd, buf, 0, readLen, Math.max(0, stat.size - readLen));
    } finally {
      fs.closeSync(fd);
    }
    const lines = buf.toString('utf8').split(/\r?\n/);
    if (stat.size > readLen && lines.length) lines.shift();
    const out = [];
    for (const line of lines) {
      if (!line.trim()) continue;
      try { out.push(JSON.parse(line)); } catch {}
    }
    return out.slice(-maxEvents);
  } catch {
    return [];
  }
}

function summarizeHistory24h(events) {
  const cutoff = Date.now() - 24 * 3600 * 1000;
  let spendsPaid = 0, spendsLocked = 0, spendsSkip = 0, spendsErr = 0;
  let claimsConfirmed = 0, claimsFailover = 0, claimsPending = 0, reclaims = 0;
  let totalVoucherDelta = 0, totalGn = 0;
  for (const ev of events) {
    const t = Date.parse(ev.ts || ev.at || 0);
    if (!Number.isFinite(t) || t < cutoff) continue;
    const act = ev.action || ev.type;
    if (act === 'spend') {
      if (ev.voucherDelta > 0) totalVoucherDelta += Number(ev.voucherDelta || 0);
      if (ev.onChainVerifiedGn > 0) totalGn += Number(ev.onChainVerifiedGn || 0);
      if (ev.exitCode === 0 || ev.voucherDelta > 0) spendsPaid++;
      else if (ev.zeroCostSkip) spendsSkip++;
      else if (ev.channelId) spendsLocked++;
      else spendsErr++;
    } else if (act === 'claim') {
      if (ev.status === 'confirmed') claimsConfirmed++;
      else if (ev.status === 'proxy_failover') claimsFailover++;
      else if (ev.status === 'accepted_pending_receipt') claimsPending++;
    } else if (act === 'reclaim') {
      reclaims++;
    }
  }
  return {
    spendsPaid,
    spendsLocked,
    spendsSkip,
    spendsErr,
    claimsConfirmed,
    claimsFailover,
    claimsPending,
    reclaims,
    totalVoucherDelta: Number(totalVoucherDelta.toFixed(6)),
    totalGn,
  };
}

function buildProxyTable(claimState, ipGrantsPerDay = 3) {
  const now = Date.now();
  const cutoff = now - 24 * 3600 * 1000;
  const grantsMap = claimState._ipGrantsByProxy || {};
  const coolMap = claimState._proxyCooldownUntil || {};
  const keys = new Set([...Object.keys(grantsMap), ...Object.keys(coolMap)]);

  // Also include configured proxies from proxies.txt
  const configuredDisplays = new Set();
  const proxiesTxt = path.join(BASE_DIR, 'proxies.txt');
  if (fs.existsSync(proxiesTxt)) {
    for (const raw of fs.readFileSync(proxiesTxt, 'utf8').split(/\r?\n/)) {
      const line = raw.trim();
      if (!line || line.startsWith('#')) continue;
      configuredDisplays.add(redactProxyUrl(line));
    }
  }

  const rows = [];
  for (const k of keys) {
    const isDirect = k.startsWith('direct');
    const cleanKey = k.replace(/#[0-9a-f]+$/i, '');
    const disp = isDirect ? k : redactProxyUrl(cleanKey);
    const grants = (Array.isArray(grantsMap[k]) ? grantsMap[k] : []).filter((ts) => ts > cutoff);
    const coolUntil = Number(coolMap[k] || 0);
    const coolMin = coolUntil > now ? Number(((coolUntil - now) / 60000).toFixed(1)) : 0;
    const isPrivate = isDirect || configuredDisplays.has(disp);
    if (!isPrivate && grants.length === 0 && coolMin === 0) continue;
    let status = 'READY';
    if (grants.length >= ipGrantsPerDay) status = 'CAPPED';
    else if (coolMin > 0) status = 'COOLED';
    rows.push({
      key: k,
      display: disp,
      tier: isDirect ? 'direct' : (isPrivate ? 'private' : 'free'),
      grants24h: grants.length,
      cap: ipGrantsPerDay,
      remainingSlots: status === 'READY' ? Math.max(0, ipGrantsPerDay - grants.length) : 0,
      coolMin,
      coolUntilIso: coolUntil > now ? new Date(coolUntil).toISOString() : null,
      nextGrantAt: grants.length >= ipGrantsPerDay ? new Date(Math.min(...grants) + 86400000).toISOString() : null,
      status,
    });
  }

  // Ensure any configured private proxy not yet in claimState still shows up
  const seenDisp = new Set(rows.map((r) => r.display));
  for (const d of configuredDisplays) {
    if (!seenDisp.has(d)) {
      rows.push({
        key: d,
        display: d,
        tier: 'private',
        grants24h: 0,
        cap: ipGrantsPerDay,
        remainingSlots: ipGrantsPerDay,
        coolMin: 0,
        coolUntilIso: null,
        nextGrantAt: null,
        status: 'READY',
      });
    }
  }

  const order = { direct: 0, private: 1, free: 2 };
  rows.sort((a, b) => (order[a.tier] - order[b.tier]) || a.display.localeCompare(b.display));
  return rows;
}

function getLogFilePath(kind) {
  const allowed = new Set(['daemon', 'spend', 'claim', 'reclaim', 'audit']);
  const k = allowed.has(kind) ? kind : 'daemon';
  const today = new Date().toISOString().slice(0, 10).replace(/-/g, '');
  const todayPath = path.join(LOG_DIR, `${k}-${today}.log`);
  if (fs.existsSync(todayPath)) return todayPath;
  // Fallback to newest file of that kind
  try {
    const files = fs.readdirSync(LOG_DIR)
      .filter((f) => f.startsWith(`${k}-`) && f.endsWith('.log'))
      .sort();
    if (files.length) return path.join(LOG_DIR, files[files.length - 1]);
  } catch {}
  return todayPath;
}

function readTailLines(filePath, maxLines = 150) {
  if (!fs.existsSync(filePath)) return [];
  try {
    const stat = fs.statSync(filePath);
    const readLen = Math.min(stat.size, 256 * 1024);
    const buf = Buffer.alloc(readLen);
    const fd = fs.openSync(filePath, 'r');
    try {
      fs.readSync(fd, buf, 0, readLen, Math.max(0, stat.size - readLen));
    } finally {
      fs.closeSync(fd);
    }
    const lines = buf.toString('utf8').split(/\r?\n/);
    if (stat.size > readLen && lines.length) lines.shift();
    return lines.filter((l) => l.length > 0).slice(-maxLines);
  } catch {
    return [];
  }
}

// Track running on-demand dashboard actions so we don't overlap identical commands
const activeActions = new Map();
let actionSeq = 1;

function startAction(name, bin, args) {
  const id = `act-${actionSeq++}`;
  const rec = {
    id,
    name,
    cmd: [bin, ...args].join(' '),
    startedAt: new Date().toISOString(),
    finishedAt: null,
    running: true,
    exitCode: null,
    output: '',
  };
  activeActions.set(id, rec);
  // Keep only last 15 actions in memory
  if (activeActions.size > 15) {
    const oldest = activeActions.keys().next().value;
    activeActions.delete(oldest);
  }

  const child = spawn(bin, args, {
    cwd: BASE_DIR,
    env: { ...process.env, NO_COLOR: '1' },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const append = (chunk) => {
    rec.output += chunk.toString('utf8');
    if (rec.output.length > 64000) rec.output = rec.output.slice(-64000);
  };
  child.stdout.on('data', append);
  child.stderr.on('data', append);
  child.on('close', (code) => {
    rec.running = false;
    rec.exitCode = code ?? 0;
    rec.finishedAt = new Date().toISOString();
  });
  child.on('error', (err) => {
    rec.output += `\nERROR: ${err.message}\n`;
    rec.running = false;
    rec.exitCode = 1;
    rec.finishedAt = new Date().toISOString();
  });
  return rec;
}

async function buildOverviewPayload() {
  const [daemon, helpReport, claimState, feeCache, minerCooldowns, checkpoints, history] = await Promise.all([
    getSystemdStatus(),
    Promise.resolve(readJsonSafe(path.join(STATE_DIR, 'claim-help.json'), null)),
    Promise.resolve(readJsonSafe(path.join(STATE_DIR, 'claim-state.json'), {})),
    Promise.resolve(readJsonSafe(path.join(STATE_DIR, 'fee-probe-cache.json'), null)),
    Promise.resolve(readJsonSafe(path.join(STATE_DIR, 'miner-cooldown.json'), {})),
    Promise.resolve(readCheckpoints()),
    Promise.resolve(readHistoryTail(300)),
  ]);

  const wallets = Array.isArray(helpReport?.wallets) ? helpReport.wallets : [];
  const totalBalanceFlop = Number(wallets.reduce((s, w) => s + (Number(w.balanceFlop) || 0), 0).toFixed(4));
  const total24hClaimed = wallets.reduce((s, w) => s + (Number(w.wallet24hClaimed) || 0), 0);
  const total24hCap = wallets.reduce((s, w) => s + (Number(w.wallet24hCap) || 100), 0);
  const totalUnclaimedGross = Number(wallets.reduce((s, w) => s + (Number(w.unclaimedGrossFlop) || 0), 0).toFixed(4));

  const now = Date.now();
  const activeCooldowns = Object.entries(minerCooldowns || {})
    .filter(([, v]) => v && Number(v.until) > now)
    .map(([miner, v]) => ({
      miner,
      reason: v.reason || 'cooldown',
      strikes: v.strikes || 1,
      untilIso: v.untilIso || new Date(v.until).toISOString(),
      remMin: Number(((v.until - now) / 60000).toFixed(1)),
    }))
    .sort((a, b) => a.remMin - b.remMin);

  const ipGrantsPerDay = Number(helpReport?.localProxyPool?.ipGrantsPerDay ?? 3);
  const proxies = buildProxyTable(claimState || {}, ipGrantsPerDay);
  const stats24h = summarizeHistory24h(history);

  return {
    now: new Date().toISOString(),
    daemon,
    feeCache,
    totals: {
      walletCount: wallets.length,
      totalBalanceFlop,
      total24hClaimed,
      total24hCap,
      totalUnclaimedGross,
    },
    stats24h,
    help: helpReport,
    proxies,
    checkpoints,
    activeCooldowns,
    recentEvents: history.slice(-80).reverse(),
    actions: [...activeActions.values()].reverse(),
  };
}

function sendJson(res, status, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
  });
  res.end(body);
}

function readRequestBody(req) {
  return new Promise((resolve) => {
    let data = '';
    req.on('data', (c) => {
      data += c.toString('utf8');
      if (data.length > 64 * 1024) req.destroy();
    });
    req.on('end', () => {
      try { resolve(data ? JSON.parse(data) : {}); } catch { resolve({}); }
    });
    req.on('error', () => resolve({}));
  });
}

function checkAuth(req, urlObj) {
  if (!AUTH_TOKEN) return true;
  const qTok = urlObj.searchParams.get('token');
  if (qTok && qTok === AUTH_TOKEN) return true;
  const hdr = String(req.headers.authorization || '');
  if (hdr === `Bearer ${AUTH_TOKEN}`) return true;
  return false;
}

const INDEX_HTML = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width,initial-scale=1" />
<title>FLOP Testnet Farm — Operator Dashboard</title>
<style>
  :root {
    --bg: #0b0f17;
    --panel: #121826;
    --panel2: #172033;
    --border: #243047;
    --text: #e6edf7;
    --muted: #8b9bb4;
    --green: #22c55e;
    --yellow: #eab308;
    --red: #ef4444;
    --cyan: #06b6d4;
    --blue: #3b82f6;
    --purple: #a855f7;
  }
  * { box-sizing: border-box; }
  body {
    margin: 0;
    font-family: ui-sans-serif, system-ui, -apple-system, Segoe UI, Roboto, sans-serif;
    background: var(--bg);
    color: var(--text);
    font-size: 13px;
    line-height: 1.45;
  }
  header {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    justify-content: space-between;
    gap: 12px;
    padding: 14px 20px;
    background: var(--panel);
    border-bottom: 1px solid var(--border);
    position: sticky;
    top: 0;
    z-index: 10;
  }
  .brand { display: flex; align-items: center; gap: 10px; font-weight: 700; font-size: 16px; letter-spacing: 0.2px; }
  .dot { width: 10px; height: 10px; border-radius: 50%; display: inline-block; }
  .dot.ok { background: var(--green); box-shadow: 0 0 8px var(--green); }
  .dot.bad { background: var(--red); box-shadow: 0 0 8px var(--red); }
  .toolbar { display: flex; flex-wrap: wrap; gap: 8px; align-items: center; }
  button {
    background: var(--panel2);
    color: var(--text);
    border: 1px solid var(--border);
    border-radius: 6px;
    padding: 6px 11px;
    font-size: 12px;
    font-weight: 600;
    cursor: pointer;
    transition: background .15s, border-color .15s;
  }
  button:hover { background: #1e2a42; border-color: #3b4f73; }
  button.primary { background: #1d4ed8; border-color: #2563eb; }
  button.primary:hover { background: #2563eb; }
  button.warn { background: #854d0e; border-color: #a16207; }
  button.danger { background: #991b1b; border-color: #b91c1c; }
  button.sm { padding: 3px 8px; font-size: 11px; }
  main { max-width: 1480px; margin: 0 auto; padding: 16px 20px 40px; display: flex; flex-direction: column; gap: 16px; }
  .grid-kpi { display: grid; grid-template-columns: repeat(auto-fit, minmax(210px, 1fr)); gap: 12px; }
  .card {
    background: var(--panel);
    border: 1px solid var(--border);
    border-radius: 10px;
    padding: 14px 16px;
  }
  .kpi-label { color: var(--muted); font-size: 11px; text-transform: uppercase; letter-spacing: .6px; }
  .kpi-val { font-size: 22px; font-weight: 700; margin-top: 4px; }
  .kpi-sub { color: var(--muted); font-size: 11px; margin-top: 4px; }
  .alert-banner {
    background: linear-gradient(135deg, rgba(239,68,68,.16), rgba(234,179,8,.10));
    border: 1px solid rgba(239,68,68,.55);
    border-radius: 10px;
    padding: 14px 16px;
  }
  .alert-banner.ok {
    background: rgba(34,197,94,.08);
    border-color: rgba(34,197,94,.35);
  }
  .cmd-box {
    background: #070a10;
    border: 1px solid var(--border);
    border-radius: 6px;
    padding: 8px 10px;
    font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
    font-size: 12px;
    color: #93c5fd;
    overflow-x: auto;
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 10px;
    margin-top: 8px;
  }
  .section-head { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 10px; margin-bottom: 10px; }
  .section-title { font-weight: 700; font-size: 14px; }
  .table-wrap { overflow-x: auto; }
  table { width: 100%; border-collapse: collapse; font-size: 12px; }
  th, td { text-align: left; padding: 8px 10px; border-bottom: 1px solid var(--border); white-space: nowrap; }
  th { color: var(--muted); font-weight: 600; font-size: 11px; text-transform: uppercase; letter-spacing: .5px; }
  tr:hover td { background: rgba(255,255,255,.02); }
  .mono { font-family: ui-monospace, SFMono-Regular, Menlo, monospace; }
  .badge {
    display: inline-block; padding: 2px 7px; border-radius: 999px; font-size: 10px; font-weight: 700; letter-spacing: .4px;
  }
  .b-urgent { background: rgba(239,68,68,.22); color: #fca5a5; border: 1px solid rgba(239,68,68,.5); }
  .b-needed { background: rgba(234,179,8,.22); color: #fde047; border: 1px solid rgba(234,179,8,.5); }
  .b-local { background: rgba(34,197,94,.18); color: #86efac; border: 1px solid rgba(34,197,94,.45); }
  .b-batch { background: rgba(6,182,212,.18); color: #67e8f9; border: 1px solid rgba(6,182,212,.45); }
  .b-capped { background: rgba(168,85,247,.2); color: #d8b4fe; border: 1px solid rgba(168,85,247,.5); }
  .b-idle { background: rgba(139,155,180,.15); color: var(--muted); border: 1px solid var(--border); }
  .bar { width: 92px; height: 7px; background: #1e293b; border-radius: 99px; overflow: hidden; display: inline-block; vertical-align: middle; margin-right: 6px; }
  .bar-fill { height: 100%; background: linear-gradient(90deg, var(--blue), var(--cyan)); }
  .bar-fill.full { background: var(--green); }
  .two-col { display: grid; grid-template-columns: 1.1fr 0.9fr; gap: 16px; }
  @media (max-width: 1024px) { .two-col { grid-template-columns: 1fr; } }
  .tabs { display: flex; gap: 6px; flex-wrap: wrap; }
  .tab { padding: 4px 10px; border-radius: 6px; font-size: 11px; cursor: pointer; background: var(--panel2); border: 1px solid var(--border); color: var(--muted); }
  .tab.active { background: #1d4ed8; color: #fff; border-color: #2563eb; }
  .log-box {
    background: #06090f;
    border: 1px solid var(--border);
    border-radius: 8px;
    padding: 10px;
    height: 330px;
    overflow-y: auto;
    font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
    font-size: 11.5px;
    white-space: pre-wrap;
    word-break: break-word;
    color: #cbd5e1;
  }
  .log-line.err { color: #fca5a5; }
  .log-line.ok { color: #86efac; }
  .log-line.warn { color: #fde047; }
  .log-line.info { color: #67e8f9; }
  input[type="text"] {
    background: #0b0f17; border: 1px solid var(--border); color: var(--text);
    border-radius: 6px; padding: 5px 9px; font-size: 12px;
  }
  .toast {
    position: fixed; bottom: 18px; right: 18px; background: #1e293b; border: 1px solid var(--cyan);
    color: var(--text); padding: 10px 14px; border-radius: 8px; font-size: 12px; z-index: 100;
    box-shadow: 0 8px 24px rgba(0,0,0,.5); display: none; max-width: 420px;
  }
  .reason-cell { max-width: 320px; overflow: hidden; text-overflow: ellipsis; color: var(--muted); }
</style>
</head>
<body>
<header>
  <div class="brand">
    <span id="daemonDot" class="dot bad"></span>
    <span>FLOP Testnet Farm</span>
    <span id="daemonBadge" class="badge b-idle">LOADING</span>
    <span id="lastUpdate" style="font-size:11px;font-weight:400;color:var(--muted)"></span>
  </div>
  <div class="toolbar">
    <button class="primary" onclick="runAction('faucet-help')">Refresh Faucet-Help</button>
    <button onclick="runAction('reclaim')">Run Reclaim</button>
    <button onclick="runAction('proxy-refresh')">Refresh Free Proxies</button>
    <button onclick="runAction('proxy-check')">Proxy Check</button>
    <button class="warn" onclick="controlDaemon('restart')">Restart Daemon</button>
    <button class="danger" id="stopStartBtn" onclick="toggleDaemon()">Stop Daemon</button>
  </div>
</header>

<main>
  <div id="helpBanner" class="alert-banner ok">Loading manual claim status...</div>

  <div class="grid-kpi">
    <div class="card">
      <div class="kpi-label">Daemon &amp; Active Slots</div>
      <div class="kpi-val" id="kpiDaemon">—</div>
      <div class="kpi-sub" id="kpiDaemonSub">—</div>
    </div>
    <div class="card">
      <div class="kpi-label">Total Wallet Balance</div>
      <div class="kpi-val" id="kpiBalance">—</div>
      <div class="kpi-sub" id="kpiUnclaimed">—</div>
    </div>
    <div class="card">
      <div class="kpi-label">24h Faucet Filled</div>
      <div class="kpi-val" id="kpiFaucet24h">—</div>
      <div class="kpi-sub" id="kpiFaucetQueue">—</div>
    </div>
    <div class="card">
      <div class="kpi-label">24h Spends &amp; Vouchers</div>
      <div class="kpi-val" id="kpiSpends24h">—</div>
      <div class="kpi-sub" id="kpiVouchers24h">—</div>
    </div>
    <div class="card">
      <div class="kpi-label">Local Proxy Slots</div>
      <div class="kpi-val" id="kpiProxySlots">—</div>
      <div class="kpi-sub" id="kpiGas">—</div>
    </div>
  </div>

  <div class="card">
    <div class="section-head">
      <div class="section-title">Wallets (<span id="walletCount">0</span>)</div>
      <div class="tabs" id="walletFilters">
        <span class="tab active" onclick="setWalletFilter('ALL', this)">All</span>
        <span class="tab" onclick="setWalletFilter('HELP', this)">Needs Help</span>
        <span class="tab" onclick="setWalletFilter('LOCAL_OK', this)">Local OK</span>
        <span class="tab" onclick="setWalletFilter('BATCHING', this)">Batching</span>
        <span class="tab" onclick="setWalletFilter('IDLE', this)">Idle / Low</span>
      </div>
    </div>
    <div class="table-wrap">
      <table>
        <thead>
          <tr>
            <th>Wallet</th>
            <th>Status</th>
            <th>Balance</th>
            <th>Unclaimed</th>
            <th>24h Faucet Cap</th>
            <th>Pending / Info</th>
            <th>Actions</th>
          </tr>
        </thead>
        <tbody id="walletRows"></tbody>
      </table>
    </div>
  </div>

  <div class="two-col">
    <div class="card">
      <div class="section-head">
        <div class="section-title">Local Proxy Pool &amp; Direct Egress</div>
        <span id="proxySummary" style="font-size:11px;color:var(--muted)"></span>
      </div>
      <div class="table-wrap">
        <table>
          <thead>
            <tr><th>Proxy / Egress</th><th>Tier</th><th>24h Grants</th><th>Status</th><th>Cooldown / Next</th></tr>
          </thead>
          <tbody id="proxyRows"></tbody>
        </table>
      </div>
    </div>

    <div class="card">
      <div class="section-head">
        <div class="section-title">Recent History (last 80)</div>
        <div class="tabs">
          <span class="tab active" onclick="setEventFilter('all', this)">All</span>
          <span class="tab" onclick="setEventFilter('spend', this)">Spends</span>
          <span class="tab" onclick="setEventFilter('claim', this)">Claims</span>
          <span class="tab" onclick="setEventFilter('reclaim', this)">Reclaims</span>
        </div>
      </div>
      <div class="table-wrap" style="max-height:300px;overflow-y:auto">
        <table>
          <thead>
            <tr><th>Time (UTC)</th><th>Action</th><th>Wallet</th><th>Outcome</th><th>Details</th></tr>
          </thead>
          <tbody id="eventRows"></tbody>
        </table>
      </div>
    </div>
  </div>

  <div class="card" id="actionPanel" style="display:none">
    <div class="section-head">
      <div class="section-title">Action Output: <span id="actionTitle" class="mono"></span></div>
      <button class="sm" onclick="document.getElementById('actionPanel').style.display='none'">Hide</button>
    </div>
    <div id="actionOutput" class="log-box" style="height:180px"></div>
  </div>

  <div class="card">
    <div class="section-head">
      <div class="section-title">Live Logs</div>
      <div style="display:flex;gap:8px;align-items:center;flex-wrap:wrap">
        <div class="tabs" id="logTabs">
          <span class="tab active" onclick="switchLog('daemon', this)">daemon</span>
          <span class="tab" onclick="switchLog('spend', this)">spend</span>
          <span class="tab" onclick="switchLog('claim', this)">claim</span>
          <span class="tab" onclick="switchLog('reclaim', this)">reclaim</span>
          <span class="tab" onclick="switchLog('audit', this)">audit</span>
        </div>
        <input type="text" id="logFilter" placeholder="Filter logs..." oninput="renderLogs()" />
        <label style="font-size:11px;color:var(--muted)"><input type="checkbox" id="autoScroll" checked /> Auto-scroll</label>
      </div>
    </div>
    <div id="logBox" class="log-box"></div>
  </div>
</main>

<div id="toast" class="toast"></div>

<script>
const TOKEN = new URLSearchParams(location.search).get('token') || '';
function apiUrl(p) {
  if (!TOKEN) return p;
  return p + (p.includes('?') ? '&' : '?') + 'token=' + encodeURIComponent(TOKEN);
}
function esc(s) {
  return String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;' }[c]));
}
function toast(msg) {
  const el = document.getElementById('toast');
  el.textContent = msg;
  el.style.display = 'block';
  clearTimeout(window._toastT);
  window._toastT = setTimeout(() => { el.style.display = 'none'; }, 3500);
}
function fallbackCopyText(txt) {
  const ta = document.createElement('textarea');
  ta.value = txt;
  ta.setAttribute('readonly', '');
  ta.style.position = 'fixed';
  ta.style.top = '-9999px';
  ta.style.left = '-9999px';
  ta.style.opacity = '0';
  document.body.appendChild(ta);
  ta.focus();
  ta.select();
  ta.setSelectionRange(0, ta.value.length);
  let ok = false;
  try {
    ok = document.execCommand('copy');
  } catch (e) {
    ok = false;
  }
  document.body.removeChild(ta);
  return ok;
}
function copyText(txt, label) {
  const val = String(txt ?? '');
  if (!val) {
    toast('Nothing to copy');
    return;
  }
  const okMsg = 'Copied ' + (label || 'to clipboard');
  if (navigator.clipboard && window.isSecureContext) {
    navigator.clipboard.writeText(val)
      .then(() => toast(okMsg))
      .catch(() => {
        if (fallbackCopyText(val)) toast(okMsg);
        else toast('Copy failed');
      });
    return;
  }
  if (fallbackCopyText(val)) toast(okMsg);
  else toast('Copy failed (browser blocked clipboard)');
}

let stateData = null;
let walletFilter = 'ALL';
let eventFilter = 'all';
let currentLogKind = 'daemon';
let logLines = [];
let logEs = null;
let activeActionId = null;

function setWalletFilter(f, el) {
  walletFilter = f;
  el.parentElement.querySelectorAll('.tab').forEach((t) => t.classList.remove('active'));
  el.classList.add('active');
  renderWallets();
}
function setEventFilter(f, el) {
  eventFilter = f;
  el.parentElement.querySelectorAll('.tab').forEach((t) => t.classList.remove('active'));
  el.classList.add('active');
  renderEvents();
}

function badgeClass(st) {
  const s = String(st || '').toUpperCase();
  if (s === 'URGENT') return 'b-urgent';
  if (s === 'NEEDED') return 'b-needed';
  if (s === 'LOCAL_OK' || s === 'READY' || s === 'PAID' || s === 'CONFIRMED') return 'b-local';
  if (s === 'BATCHING' || s === 'OPTIONAL') return 'b-batch';
  if (s === 'CAPPED' || s === 'COOLED') return 'b-capped';
  return 'b-idle';
}

function renderAll() {
  if (!stateData) return;
  const d = stateData;
  const daemon = d.daemon || {};
  document.getElementById('daemonDot').className = 'dot ' + (daemon.running ? 'ok' : 'bad');
  const db = document.getElementById('daemonBadge');
  db.textContent = daemon.running ? 'RUNNING (PID ' + daemon.pid + ')' : (daemon.activeState || 'STOPPED').toUpperCase();
  db.className = 'badge ' + (daemon.running ? 'b-local' : 'b-urgent');
  document.getElementById('stopStartBtn').textContent = daemon.running ? 'Stop Daemon' : 'Start Daemon';
  document.getElementById('lastUpdate').textContent = 'Updated ' + new Date(d.now).toLocaleTimeString();

  // Help Banner
  const h = d.help || {};
  const helpList = [...(h.urgent || []), ...(h.needed || [])];
  const banner = document.getElementById('helpBanner');
  if (helpList.length > 0) {
    banner.className = 'alert-banner';
    const cmd = h.commands?.flopFarm || '';
    const chips = helpList.map((w) => '<span class="badge ' + badgeClass(w.status) + '" style="margin-right:6px">' + esc(w.label) + ' (' + w.balanceFlop.toFixed(1) + 'F, ~+' + w.estRefillFlop + 'F)</span>').join('');
    banner.innerHTML =
      '<div style="display:flex;justify-content:space-between;align-items:center;flex-wrap:wrap;gap:8px">' +
      '<div><strong style="color:#fca5a5">ACTION NEEDED: ' + helpList.length + ' wallet(s) need manual faucet claim from another machine (~+' + (h.totalEstRefillFlop || 0) + ' FLOP)</strong>' +
      '<div style="margin-top:6px">' + chips + '</div></div>' +
      '<div style="font-size:11px;color:var(--muted)">Snapshot: ' + esc(h.generatedAt || '—') + '</div></div>' +
      (cmd ? '<div class="cmd-box"><span style="overflow:hidden;text-overflow:ellipsis">' + esc(cmd) + '</span><button class="sm primary" onclick="copyText(' + esc(JSON.stringify(cmd)) + ', ' + esc(JSON.stringify('multi-wallet claim command')) + ')">Copy Cmd</button></div>' : '');
  } else {
    banner.className = 'alert-banner ok';
    banner.innerHTML = '<strong style="color:#86efac">ALL GOOD:</strong> No wallets currently require manual faucet help from another machine. <span style="color:var(--muted);font-size:11px">(Snapshot: ' + esc(h.generatedAt || 'none') + ')</span>';
  }

  // KPIs
  const cps = d.checkpoints || [];
  document.getElementById('kpiDaemon').textContent = daemon.running ? (cps.length + ' open ch / ' + (daemon.memoryMb ?? '?') + ' MB') : 'STOPPED';
  document.getElementById('kpiDaemonSub').textContent = daemon.running ? ('Started: ' + (daemon.startedAt || '—') + ' | Restarts: ' + daemon.restarts) : 'Click Start Daemon above';

  document.getElementById('kpiBalance').textContent = d.totals.totalBalanceFlop.toFixed(2) + ' FLOP';
  document.getElementById('kpiUnclaimed').textContent = 'Unclaimed gross: ' + d.totals.totalUnclaimedGross.toFixed(2) + ' FLOP across ' + d.totals.walletCount + ' wallets';

  document.getElementById('kpiFaucet24h').textContent = d.totals.total24hClaimed + ' / ' + d.totals.total24hCap + ' FLOP';
  const fq = h.faucet || {};
  const queueState = fq.queueAccepting === false ? 'paused' : fq.queueAccepting === true ? 'accepting' : '?';
  const fenceState = fq.signingHeld ? ' | signing HELD' + (fq.signingReason ? ' (' + fq.signingReason + ')' : '') : '';
  document.getElementById('kpiFaucetQueue').textContent = 'Faucet: ' + (fq.status || '?') + ' | Queue: ' + (fq.queueWaiting ?? '?') + '/' + (fq.queueCapacity ?? '?') + ' (' + queueState + ')' + fenceState;

  const s24 = d.stats24h || {};
  document.getElementById('kpiSpends24h').textContent = s24.spendsPaid + ' PAID / ' + s24.spendsLocked + ' LOCKED';
  document.getElementById('kpiVouchers24h').textContent = '+' + (s24.totalVoucherDelta || 0).toFixed(4) + 'v | Claims: ' + s24.claimsConfirmed + ' ok, ' + s24.claimsFailover + ' failovers';

  const pool = h.localProxyPool || {};
  document.getElementById('kpiProxySlots').textContent = (pool.reliableRemainingSlots ?? 0) + ' slots (' + (pool.reliableReadyEgresses ?? 0) + ' IPs)';
  const fee = d.feeCache || {};
  document.getElementById('kpiGas').textContent = 'Gas: ' + (fee.mult ?? '?') + 'x (open~' + (fee.openFlop ? fee.openFlop.toFixed(2) : '?') + 'F) | Cooldowns: ' + (d.activeCooldowns?.length || 0);

  renderWallets();
  renderProxies();
  renderEvents();
}

function renderWallets() {
  const wallets = stateData?.help?.wallets || [];
  document.getElementById('walletCount').textContent = wallets.length;
  const filtered = wallets.filter((w) => {
    if (walletFilter === 'ALL') return true;
    if (walletFilter === 'HELP') return w.status === 'URGENT' || w.status === 'NEEDED';
    if (walletFilter === 'IDLE') return w.status === 'NOT_ELIGIBLE' || w.status === 'CAPPED' || w.status === 'RATE_LIMITED';
    return w.status === walletFilter;
  });
  const tbody = document.getElementById('walletRows');
  tbody.innerHTML = filtered.map((w) => {
    const claimed = w.wallet24hClaimed ?? 0;
    const cap = w.wallet24hCap ?? 100;
    const pct = Math.min(100, Math.round((claimed * 100) / Math.max(1, cap)));
    const cliCmd = 'flop --network testnet --keystore ' + w.label + ' --password-env FLOP_KEY_PASSWORD faucet request';
    const reason = (w.reasons || []).join('; ');
    return '<tr>' +
      '<td><strong>' + esc(w.label) + '</strong> <span class="mono" style="color:var(--muted);cursor:pointer" title="Click to copy address" onclick="copyText(' + esc(JSON.stringify(w.address || '')) + ', ' + esc(JSON.stringify('address')) + ')">' + esc(String(w.address || '').slice(0, 10)) + '…</span></td>' +
      '<td><span class="badge ' + badgeClass(w.status) + '">' + esc(w.status) + '</span></td>' +
      '<td class="mono">' + (w.balanceFlop != null ? w.balanceFlop.toFixed(2) + ' F' : '—') + '</td>' +
      '<td class="mono">' + (w.unclaimedGrossFlop > 0 ? w.unclaimedGrossFlop.toFixed(2) + 'F <span style="color:#86efac">(~+' + w.estRefillFlop + 'F)</span>' : '<span style="color:var(--muted)">0</span>') + '</td>' +
      '<td><div class="bar"><div class="bar-fill ' + (pct >= 98 ? 'full' : '') + '" style="width:' + pct + '%"></div></div><span class="mono">' + claimed + '/' + cap + '</span></td>' +
      '<td class="reason-cell" title="' + esc(reason) + '">' + esc(reason || '—') + '</td>' +
      '<td>' +
        '<button class="sm" onclick="runWalletClaim(' + esc(JSON.stringify(w.label)) + ')">Claim</button> ' +
        '<button class="sm" onclick="copyText(' + esc(JSON.stringify(cliCmd)) + ', ' + esc(JSON.stringify('CLI cmd for ' + w.label)) + ')">Copy CLI</button>' +
      '</td>' +
    '</tr>';
  }).join('') || '<tr><td colspan="7" style="color:var(--muted);text-align:center">No wallets match this filter</td></tr>';
}

function renderProxies() {
  const rows = stateData?.proxies || [];
  const readyCount = rows.filter((r) => r.status === 'READY').length;
  document.getElementById('proxySummary').textContent = readyCount + '/' + rows.length + ' ready';
  document.getElementById('proxyRows').innerHTML = rows.map((p) => {
    const nextStr = p.coolMin > 0 ? ('cooled ' + p.coolMin + 'm') : (p.nextGrantAt ? ('next @ ' + p.nextGrantAt.slice(11, 16) + 'Z') : 'ready');
    return '<tr>' +
      '<td class="mono">' + esc(p.display) + '</td>' +
      '<td><span class="badge b-idle">' + esc(p.tier) + '</span></td>' +
      '<td class="mono">' + p.grants24h + '/' + p.cap + '</td>' +
      '<td><span class="badge ' + badgeClass(p.status) + '">' + esc(p.status) + '</span></td>' +
      '<td class="mono" style="color:var(--muted)">' + esc(nextStr) + '</td>' +
    '</tr>';
  }).join('');
}

function renderEvents() {
  const evs = (stateData?.recentEvents || []).filter((e) => eventFilter === 'all' || (e.action || e.type) === eventFilter);
  document.getElementById('eventRows').innerHTML = evs.map((e) => {
    const ts = String(e.ts || '').slice(11, 19);
    const act = e.action || e.type || '?';
    let outcome = e.status || (act === 'spend' ? (e.exitCode === 0 ? 'PAID' : (e.zeroCostSkip ? 'SKIP' : 'LOCKED/ERR')) : 'OK');
    let details = '';
    if (act === 'spend') {
      details = (e.minerName || '') + (e.voucherDelta > 0 ? (' +' + e.voucherDelta.toFixed(4) + 'v') : (e.snippet ? (' ' + String(e.snippet).slice(0, 50)) : ''));
    } else if (act === 'claim') {
      details = (e.proxy || '') + (e.cause ? (' ' + e.cause) : (e.gained ? (' +' + e.gained.toFixed(2) + 'F') : ''));
    } else {
      details = e.channelId ? String(e.channelId).slice(0, 14) : '';
    }
    return '<tr>' +
      '<td class="mono" style="color:var(--muted)">' + esc(ts) + '</td>' +
      '<td>' + esc(act) + '</td>' +
      '<td><strong>' + esc(e.wallet || '—') + '</strong></td>' +
      '<td><span class="badge ' + badgeClass(outcome) + '">' + esc(outcome) + '</span></td>' +
      '<td class="reason-cell" title="' + esc(details) + '">' + esc(details) + '</td>' +
    '</tr>';
  }).join('');
}

async function fetchOverview() {
  try {
    const r = await fetch(apiUrl('/api/overview'));
    if (!r.ok) return;
    stateData = await r.json();
    renderAll();
    if (activeActionId) pollAction(activeActionId);
  } catch {}
}

async function runAction(action, extra = {}) {
  toast('Started: ' + action);
  const r = await fetch(apiUrl('/api/action'), {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ action, ...extra }),
  });
  const j = await r.json();
  if (!r.ok) { toast('Error: ' + (j.error || r.status)); return; }
  activeActionId = j.id;
  document.getElementById('actionPanel').style.display = 'block';
  document.getElementById('actionTitle').textContent = j.cmd + ' (running...)';
  document.getElementById('actionOutput').textContent = '';
  pollAction(j.id);
}

function runWalletClaim(label) {
  runAction('claim-wallet', { keystore: label });
}

async function pollAction(id) {
  try {
    const r = await fetch(apiUrl('/api/actions/' + encodeURIComponent(id)));
    if (!r.ok) return;
    const a = await r.json();
    document.getElementById('actionTitle').textContent = a.cmd + (a.running ? ' (running...)' : (' (exit ' + a.exitCode + ')'));
    const box = document.getElementById('actionOutput');
    box.textContent = a.output || '(no output yet)';
    box.scrollTop = box.scrollHeight;
    if (a.running) {
      setTimeout(() => pollAction(id), 1500);
    } else {
      activeActionId = null;
      fetchOverview();
    }
  } catch {}
}

async function controlDaemon(op) {
  toast('Daemon ' + op + '...');
  const r = await fetch(apiUrl('/api/daemon/' + op), { method: 'POST' });
  const j = await r.json();
  if (!r.ok) toast('Failed: ' + (j.error || j.stderr || r.status));
  else toast('Daemon ' + op + ' OK');
  setTimeout(fetchOverview, 1200);
}

function toggleDaemon() {
  const running = stateData?.daemon?.running;
  controlDaemon(running ? 'stop' : 'start');
}

function classifyLogLine(line) {
  if (/FATAL|ERROR|STOPPING|URGENT|FAIL/i.test(line)) return 'err';
  if (/CONFIRMED|On-chain verified|PAID|ALL GOOD/i.test(line)) return 'ok';
  if (/WARN|429|1015|502|503|FAILOVER|LOCKED|MANUAL CLAIM/i.test(line)) return 'warn';
  if (/DAEMON DISPATCH|RESUME|\\[SEND/i.test(line)) return 'info';
  return '';
}

function renderLogs() {
  const q = (document.getElementById('logFilter').value || '').toLowerCase();
  const box = document.getElementById('logBox');
  const filtered = q ? logLines.filter((l) => l.toLowerCase().includes(q)) : logLines;
  box.innerHTML = filtered.slice(-300).map((l) => '<div class="log-line ' + classifyLogLine(l) + '">' + esc(l) + '</div>').join('');
  if (document.getElementById('autoScroll').checked) {
    box.scrollTop = box.scrollHeight;
  }
}

function switchLog(kind, el) {
  currentLogKind = kind;
  if (el) {
    el.parentElement.querySelectorAll('.tab').forEach((t) => t.classList.remove('active'));
    el.classList.add('active');
  }
  if (logEs) { logEs.close(); logEs = null; }
  logLines = [];
  renderLogs();
  logEs = new EventSource(apiUrl('/api/logs/stream?kind=' + encodeURIComponent(kind)));
  logEs.onmessage = (ev) => {
    try {
      const msg = JSON.parse(ev.data);
      if (Array.isArray(msg.lines)) {
        logLines.push(...msg.lines);
        if (logLines.length > 500) logLines = logLines.slice(-500);
        renderLogs();
      }
    } catch {}
  };
}

fetchOverview();
setInterval(fetchOverview, 10000);
switchLog('daemon');
</script>
</body>
</html>`;

const server = http.createServer(async (req, res) => {
  const urlObj = new URL(req.url || '/', `http://${req.headers.host || 'localhost'}`);
  if (!checkAuth(req, urlObj)) {
    res.writeHead(401, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: 'Unauthorized' }));
    return;
  }

  const p = urlObj.pathname;

  if (req.method === 'GET' && (p === '/' || p === '/index.html')) {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
    res.end(INDEX_HTML);
    return;
  }

  if (req.method === 'GET' && p === '/api/overview') {
    try {
      const data = await buildOverviewPayload();
      sendJson(res, 200, data);
    } catch (err) {
      sendJson(res, 500, { error: String(err?.message || err) });
    }
    return;
  }

  if (req.method === 'GET' && p === '/api/logs/stream') {
    const kind = urlObj.searchParams.get('kind') || 'daemon';
    const logPath = getLogFilePath(kind);
    res.writeHead(200, {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-cache',
      Connection: 'keep-alive',
    });
    const initLines = readTailLines(logPath, 140);
    res.write(`data: ${JSON.stringify({ file: path.basename(logPath), lines: initLines })}\n\n`);

    let pos = fs.existsSync(logPath) ? fs.statSync(logPath).size : 0;
    let activePath = logPath;
    const poll = setInterval(() => {
      try {
        const latestPath = getLogFilePath(kind);
        if (latestPath !== activePath) {
          activePath = latestPath;
          pos = 0;
        }
        if (!fs.existsSync(activePath)) return;
        const size = fs.statSync(activePath).size;
        if (size < pos) pos = 0;
        if (size > pos) {
          const len = Math.min(size - pos, 64 * 1024);
          const buf = Buffer.alloc(len);
          const fd = fs.openSync(activePath, 'r');
          try { fs.readSync(fd, buf, 0, len, pos); } finally { fs.closeSync(fd); }
          pos += len;
          const lines = buf.toString('utf8').split(/\r?\n/).filter((l) => l.length > 0);
          if (lines.length) {
            res.write(`data: ${JSON.stringify({ lines })}\n\n`);
          }
        } else {
          res.write(': keepalive\n\n');
        }
      } catch {}
    }, 1500);

    req.on('close', () => clearInterval(poll));
    return;
  }

  if (req.method === 'POST' && /^\/api\/daemon\/(start|stop|restart)$/.test(p)) {
    const op = p.split('/').pop();
    const r = await execFileAsync('sudo', ['-n', 'systemctl', op, 'flop-farm.service'], { timeout: 65000 });
    sendJson(res, r.ok ? 200 : 500, { ok: r.ok, op, stdout: r.stdout, stderr: r.stderr });
    return;
  }

  if (req.method === 'POST' && p === '/api/action') {
    const body = await readRequestBody(req);
    const act = String(body.action || '');
    const cli = path.join(BASE_DIR, 'flop-farm.cjs');
    let rec = null;
    if (act === 'faucet-help') {
      rec = startAction(act, process.execPath, [cli, 'faucet-help', '--no-color']);
    } else if (act === 'reclaim') {
      rec = startAction(act, process.execPath, [cli, 'reclaim', '--send', '--no-color']);
    } else if (act === 'proxy-refresh') {
      rec = startAction(act, process.execPath, [cli, 'proxy-refresh', '--no-color']);
    } else if (act === 'proxy-check') {
      rec = startAction(act, process.execPath, [cli, 'proxy-check', '--no-color']);
    } else if (act === 'claim-wallet') {
      const ks = String(body.keystore || '').trim();
      if (!/^[A-Za-z0-9_.-]+\.json$/.test(ks) || !fs.existsSync(path.join(BASE_DIR, ks))) {
        sendJson(res, 400, { error: 'Invalid keystore filename' });
        return;
      }
      rec = startAction(`claim:${ks}`, process.execPath, [cli, 'claim', '--send', '--keystore', path.join(BASE_DIR, ks), '--max-attempts', '8', '--no-color']);
    } else {
      sendJson(res, 400, { error: `Unknown action: ${act}` });
      return;
    }
    sendJson(res, 200, rec);
    return;
  }

  if (req.method === 'GET' && p.startsWith('/api/actions/')) {
    const id = decodeURIComponent(p.slice('/api/actions/'.length));
    const rec = activeActions.get(id);
    if (!rec) { sendJson(res, 404, { error: 'Not found' }); return; }
    sendJson(res, 200, rec);
    return;
  }

  sendJson(res, 404, { error: 'Not found' });
});

server.listen(PORT, HOST, () => {
  console.log(`FLOP Testnet Farm Dashboard listening on http://${HOST}:${PORT}${AUTH_TOKEN ? ' (token auth enabled)' : ''}`);
});
