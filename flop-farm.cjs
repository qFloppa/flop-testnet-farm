#!/usr/bin/env node
/**
 * FLOP Testnet Farming Operator CLI
 *
 * Implements the 10-gate miner filter, local reverse-offer proxy (avoids offers[0]
 * OfferNonceUsed collisions), persistent-nonce direct async faucet claiming,
 * REST on-chain auditing, lockfile protection, and DRY-RUN-by-default safety.
 *
 * Usage:
 *   node flop-farm.cjs audit [--keystore /home/ubuntu/flop/key.json]
 *   node flop-farm.cjs spend [--send] [--min-escrow 1.0] [--max-escrow 2.0] [--quiet]
 *   node flop-farm.cjs claim [--send] [--max-attempts 45] [--quiet]
 *   node flop-farm.cjs cycle [--send] [--quiet]
 *
 * Environment:
 *   FLOP_KEY_PASSWORD  Keystore password (required for --send)
 *   FLOP_KEYSTORE      Default keystore path (default: /home/ubuntu/flop/key.json)
 */

'use strict';

const fs = require('fs');
const path = require('path');
const http = require('http');
const { spawn } = require('child_process');

// Resolve @polkadot packages from globally installed @flop-labs/cli
const CLI_NODE_MODULES = '/home/ubuntu/.local/lib/node-v22.23.2-linux-x64/lib/node_modules/@flop-labs/cli/node_modules';
if (fs.existsSync(CLI_NODE_MODULES) && !module.paths.includes(CLI_NODE_MODULES)) {
  module.paths.push(CLI_NODE_MODULES);
}

const GENESIS_HASH = '0x918abd58fb16306b30ef3886514cfaebffecb4de43e82b6f8ec4795c43cfd800';
const FAUCET_BASE = 'https://faucet.flop.network';
const FLOPMESH_MINERS = 'https://flopmesh.com/api/miners';
const MAILBOX_BASE = 'https://mailbox.testnet.flop.network';
const GATEWAY_MODELS = 'https://gateway.testnet.flop.network/v1/models';
const FLOPSCAN_BASE = 'https://testnet.flopscan.io';
const READER_BASE = 'https://testnet-reader.flop.network';
const UA = 'flop-farm/1.0';

const BASE_DIR = __dirname;
const STATE_DIR = path.join(BASE_DIR, 'state');
const CLAIM_STATE_FILE = path.join(STATE_DIR, 'claim-state.json');
const MINER_COOLDOWN_FILE = path.join(STATE_DIR, 'miner-cooldown.json');
const HISTORY_FILE = path.join(STATE_DIR, 'history.jsonl');
const LOCK_FILE = path.join(STATE_DIR, 'flop-farm.lock');
const TESTNET_RPC = 'wss://testnet.flop.network';

function ensureStateDir() {
  fs.mkdirSync(STATE_DIR, { recursive: true });
}

function appendHistory(entry) {
  ensureStateDir();
  const line = JSON.stringify({ ts: new Date().toISOString(), ...entry }) + '\n';
  fs.appendFileSync(HISTORY_FILE, line, 'utf8');
}

function readJsonSafe(filePath, fallback) {
  try {
    return JSON.parse(fs.readFileSync(filePath, 'utf8'));
  } catch {
    return fallback;
  }
}

function writeJsonAtomic(filePath, data) {
  ensureStateDir();
  const tmp = `${filePath}.tmp.${process.pid}`;
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2) + '\n', 'utf8');
  fs.renameSync(tmp, filePath);
}

function acquireLock(name) {
  ensureStateDir();
  const lockPath = path.join(STATE_DIR, `${name}.lock`);
  try {
    const fd = fs.openSync(lockPath, 'wx');
    fs.writeFileSync(fd, JSON.stringify({ pid: process.pid, startedAt: new Date().toISOString() }));
    fs.closeSync(fd);
    return () => {
      try { fs.unlinkSync(lockPath); } catch {}
    };
  } catch (err) {
    if (err.code === 'EEXIST') {
      const info = readJsonSafe(lockPath, {});
      let alive = false;
      if (info.pid) {
        try { process.kill(info.pid, 0); alive = true; } catch {}
      }
      if (!alive) {
        try { fs.unlinkSync(lockPath); } catch {}
        return acquireLock(name);
      }
      throw new Error(`Lock active (${lockPath}, pid=${info.pid}, startedAt=${info.startedAt}). Refusing concurrent run (BUG 3).`);
    }
    throw err;
  }
}

function parseArgs(argv) {
  const args = { _: [] };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a.startsWith('--')) {
      const key = a.slice(2);
      const next = argv[i + 1];
      if (next !== undefined && !next.startsWith('--')) {
        args[key] = next;
        i++;
      } else {
        args[key] = true;
      }
    } else {
      args._.push(a);
    }
  }
  return args;
}

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

async function fetchJson(url, { timeoutMs = 15000, retries = 3 } = {}) {
  let lastErr;
  for (let i = 0; i < retries; i++) {
    try {
      const resp = await fetch(url, {
        headers: { 'User-Agent': UA },
        signal: AbortSignal.timeout(timeoutMs),
      });
      if (!resp.ok) {
        const err = new Error(`HTTP ${resp.status} for ${url}`);
        err.status = resp.status;
        if ([429, 502, 503, 504].includes(resp.status) && i < retries - 1) {
          await sleep(1500 * (i + 1));
          continue;
        }
        throw err;
      }
      return await resp.json();
    } catch (err) {
      lastErr = err;
      if (i < retries - 1) {
        await sleep(1200 * (i + 1));
        continue;
      }
    }
  }
  throw lastErr;
}

function parsePlanckToFlop(val) {
  if (val === null || val === undefined) return null;
  const s = String(val).replace(/,/g, '').trim();
  if (!s) return null;
  if (/^\d+$/.test(s) && s.length > 12) {
    return Number(BigInt(s)) / 1e18;
  }
  const n = Number(s);
  return Number.isFinite(n) ? (n > 1e12 ? n / 1e18 : n) : null;
}

function parseTimestampMs(val) {
  if (val === null || val === undefined) return null;
  if (typeof val === 'number') return val < 1e12 ? val * 1000 : val;
  if (typeof val === 'string') {
    const num = Number(val);
    if (Number.isFinite(num) && /^\d+(\.\d+)?$/.test(val.trim())) {
      return num < 1e12 ? num * 1000 : num;
    }
    const parsed = Date.parse(val);
    return Number.isFinite(parsed) ? parsed : null;
  }
  return null;
}

async function probeEndpoint(ep) {
  if (!ep) return { ok: false, detail: 'no_endpoint' };
  const base = ep.replace(/\/$/, '');
  let last = 'fail';
  for (const p of ['/health', '/v1/health', '/']) {
    try {
      const resp = await fetch(base + p, {
        headers: { 'User-Agent': UA },
        signal: AbortSignal.timeout(6000),
      });
      if (resp.status < 500) {
        return { ok: true, detail: `HTTP ${resp.status} (${p})` };
      }
      last = `HTTP ${resp.status} (${p})`;
    } catch (err) {
      last = `${err.name || 'Err'} (${p})`;
    }
  }
  return { ok: false, detail: last };
}

function loadWalletAddress(keystorePath) {
  const data = JSON.parse(fs.readFileSync(keystorePath, 'utf8'));
  if (!data.address) throw new Error(`Keystore missing address: ${keystorePath}`);
  return data.address;
}

async function fetchAccountState(address) {
  const [account, vouchers, channelsResp] = await Promise.all([
    fetchJson(`${READER_BASE}/api/accounts/${address}`),
    fetchJson(`${READER_BASE}/api/accounts/${address}/vouchers`),
    fetchJson(`${FLOPSCAN_BASE}/api/compute-channels?agent=${address}&limit=50`).catch(() =>
      fetchJson(`${READER_BASE}/api/compute-channels?agent=${address}&limit=50`)
    ),
  ]);

  const channels = channelsResp.data || [];
  let paid = 0, locked = 0, refunded = 0, other = 0;
  let lockedEscrowFlop = 0;
  let newestChannelAgeMin = null;
  let newestLockedAgeMin = null;
  const nowMs = Date.now();

  for (const c of channels) {
    const ps = (c.paymentStatus || '').toUpperCase();
    const esc = parsePlanckToFlop(c.escrow) || 0;
    const openedMs = parseTimestampMs(c.openedAt);
    const ageMin = openedMs ? (nowMs - openedMs) / 60000 : null;

    if (ps === 'PAID') paid++;
    else if (ps === 'LOCKED') {
      locked++;
      lockedEscrowFlop += esc;
      if (ageMin !== null && (newestLockedAgeMin === null || ageMin < newestLockedAgeMin)) {
        newestLockedAgeMin = ageMin;
      }
    } else if (ps === 'REFUNDED') refunded++;
    else other++;

    if (ageMin !== null && (newestChannelAgeMin === null || ageMin < newestChannelAgeMin)) {
      newestChannelAgeMin = ageMin;
    }
  }

  const closedTotal = paid + locked + refunded;
  const winrate = closedTotal > 0 ? (paid / closedTotal) * 100 : null;
  const voucherStreams = vouchers.streams || [];
  const totalVoucherMints = voucherStreams.reduce((acc, s) => acc + Number(s.mints || 0), 0);
  const totalVoucherUnits = voucherStreams.reduce((acc, s) => acc + (parsePlanckToFlop(s.totalUnits) || 0), 0);

  return {
    address,
    balanceFlop: parsePlanckToFlop(account.balance) || 0,
    nonce: account.nonce ?? 0,
    txCount: account.txCount ?? 0,
    channelsTotal: channelsResp.pagination?.total ?? channels.length,
    paid,
    locked,
    refunded,
    other,
    winrate,
    lockedEscrowFlop,
    newestChannelAgeMin,
    newestLockedAgeMin,
    totalVoucherMints,
    totalVoucherUnits,
    channels,
  };
}

function computeUnclaimedSpend(channels, lastSuccessAtIso) {
  const sinceMs = lastSuccessAtIso ? Date.parse(lastSuccessAtIso) : 0;
  let grossFlop = 0;
  let minerPaidFlop = 0;
  let count = 0;
  for (const c of channels) {
    if ((c.paymentStatus || '').toUpperCase() !== 'PAID') continue;
    const settledMs = parseTimestampMs(c.updatedAt) || parseTimestampMs(c.openedAt) || 0;
    if (settledMs > sinceMs) {
      const esc = parsePlanckToFlop(c.escrow) || 0;
      const mp = parsePlanckToFlop(c.minerPaid) || (esc * 0.85);
      grossFlop += esc;
      minerPaidFlop += mp;
      count++;
    }
  }
  return { count, grossFlop, minerPaidFlop };
}

function isGate10Pass(state, ignoreCooldown = false) {
  if (state.lockedEscrowFlop >= 6.0) return false;
  if (ignoreCooldown) return true;
  if (state.newestLockedAgeMin !== null && state.newestLockedAgeMin < 30.0) return false;
  if (state.newestChannelAgeMin !== null && state.newestChannelAgeMin < 3.0) return false;
  return true;
}

function getMinerCooldowns() {
  const now = Date.now();
  const raw = readJsonSafe(MINER_COOLDOWN_FILE, {});
  const active = {};
  for (const [miner, info] of Object.entries(raw)) {
    if (info && info.until > now) active[miner] = info;
  }
  return active;
}

function setMinerCooldown(miner, reason, minutes = 60) {
  const active = getMinerCooldowns();
  active[miner] = {
    until: Date.now() + minutes * 60000,
    untilIso: new Date(Date.now() + minutes * 60000).toISOString(),
    reason,
  };
  writeJsonAtomic(MINER_COOLDOWN_FILE, active);
}

async function fetchNextFeeMultiplier(timeoutMs = 12000) {
  const { ApiPromise, WsProvider } = require('@polkadot/api');
  const provider = new WsProvider(TESTNET_RPC, false);
  let api = null;
  try {
    await Promise.race([
      provider.connect().then(async () => {
        api = await ApiPromise.create({ provider, noInitWarn: true });
      }),
      sleep(timeoutMs).then(() => { throw new Error('RPC fee multiplier timeout'); }),
    ]);
    const mult = await api.query.transactionPayment.nextFeeMultiplier();
    const ratio = Number(BigInt(mult.toString())) / 1e18;
    return ratio;
  } finally {
    try { if (api) await api.disconnect(); else await provider.disconnect(); } catch {}
  }
}

async function cmdAudit(args) {
  const keystorePath = args.keystore || process.env.FLOP_KEYSTORE || path.join(BASE_DIR, 'key.json');
  const address = args.address || loadWalletAddress(keystorePath);
  const [state, chain, limits, feeMult] = await Promise.all([
    fetchAccountState(address),
    fetchJson(`${FAUCET_BASE}/chain`),
    fetchJson(`${FAUCET_BASE}/limits`),
    fetchNextFeeMultiplier().catch(() => null),
  ]);

  const claimState = readJsonSafe(CLAIM_STATE_FILE, {});
  const savedWalletClaim = claimState[address] || null;
  const unclaimed = computeUnclaimedSpend(state.channels, savedWalletClaim?.lastSuccessAt);
  const ipGrants24h = (claimState._ipGrants || []).filter((ts) => Date.now() - ts < 86400000).length;
  const cooldowns = getMinerCooldowns();

  const out = {
    timestamp: new Date().toISOString(),
    wallet: { keystore: keystorePath, address },
    balanceFlop: Number(state.balanceFlop.toFixed(6)),
    feeMultiplier: feeMult === null ? null : Number(feeMult.toFixed(2)),
    channels: {
      total: state.channelsTotal,
      paid: state.paid,
      locked: state.locked,
      refunded: state.refunded,
      winratePct: state.winrate === null ? null : Number(state.winrate.toFixed(1)),
      lockedEscrowFlop: Number(state.lockedEscrowFlop.toFixed(4)),
      newestChannelAgeMin: state.newestChannelAgeMin === null ? null : Number(state.newestChannelAgeMin.toFixed(1)),
      newestLockedAgeMin: state.newestLockedAgeMin === null ? null : Number(state.newestLockedAgeMin.toFixed(1)),
    },
    unclaimedSinceGrant: {
      channels: unclaimed.count,
      grossFlop: Number(unclaimed.grossFlop.toFixed(4)),
      minerPaidFlop: Number(unclaimed.minerPaidFlop.toFixed(4)),
      eligibleForRefill: unclaimed.minerPaidFlop >= 0.425,
    },
    vouchers: {
      mints: state.totalVoucherMints,
      unitsFlop: Number(state.totalVoucherUnits.toFixed(4)),
    },
    gate10Pass: isGate10Pass(state),
    minerCooldownCount: Object.keys(cooldowns).length,
    ipGrants24h,
    faucet: {
      status: limits.faucet?.status,
      funded: limits.faucet?.funded,
      signingHeld: limits.signingHeld,
      queueWaiting: limits.faucet?.agent?.queue?.waiting,
      queueCapacity: limits.faucet?.agent?.queue?.capacity,
      refillFlop: chain.agentClaims?.refillFlop,
      refillSpendMultiplier: chain.agentClaims?.refillSpendMultiplier,
      minimumRefillSpendFlop: chain.agentClaims?.minimumRefillSpendFlop,
      rolling24HourCapFlop: chain.agentClaims?.rolling24HourCapFlop,
      ipGrantsPerDay: limits.faucet?.perClient?.ipGrantsPerDay,
    },
    savedClaimState: savedWalletClaim,
  };

  if (args.json) {
    console.log(JSON.stringify(out, null, 2));
  } else {
    console.log(`=== FLOP TESTNET AUDIT (${out.timestamp}) ===`);
    console.log(`Wallet:    ${address} (${keystorePath})`);
    console.log(`Balance:   ${out.balanceFlop.toFixed(6)} FLOP (nonce=${state.nonce}, txCount=${state.txCount}) | feeMult=${out.feeMultiplier ?? 'N/A'}x`);
    console.log(`Channels:  ${state.paid} PAID / ${state.locked} LOCKED / ${state.refunded} REFUNDED | winrate=${out.channels.winratePct ?? 'N/A'}% | locked=${out.channels.lockedEscrowFlop} FLOP | newest=${out.channels.newestChannelAgeMin ?? 'N/A'}m | newestLocked=${out.channels.newestLockedAgeMin ?? 'N/A'}m`);
    console.log(`Unclaimed: ${unclaimed.count} PAID (${out.unclaimedSinceGrant.grossFlop} gross / ${out.unclaimedSinceGrant.minerPaidFlop} minerPaid FLOP, refillEligible=${out.unclaimedSinceGrant.eligibleForRefill})`);
    console.log(`Vouchers:  ${out.vouchers.mints} mints, ${out.vouchers.unitsFlop} units`);
    console.log(`Gate 10:   ${out.gate10Pass ? 'PASS' : 'BLOCKED'} (locked < 6.0 FLOP, lockedCooldown >= 30m, paidCooldown >= 3m) | minerCooldowns=${out.minerCooldownCount}`);
    console.log(`Faucet:    status=${out.faucet.status} signingHeld=${out.faucet.signingHeld} queue=${out.faucet.queueWaiting}/${out.faucet.queueCapacity} ipGrants24h=${ipGrants24h}/3`);
    if (out.savedClaimState) {
      console.log(`ClaimSt:   ${JSON.stringify(out.savedClaimState)}`);
    }
  }
  return out;
}

async function discoverCandidates({ minEscrow, maxEscrow, minOffers = 2, minSlots = 5, maxInProgress = 20 }) {
  const [minersResp, modelsResp] = await Promise.all([
    fetchJson(FLOPMESH_MINERS),
    fetchJson(GATEWAY_MODELS),
  ]);

  const cooldowns = getMinerCooldowns();
  const miners = minersResp.data || [];
  const models = modelsResp.data || [];
  const hashToSlug = new Map();
  for (const m of models) {
    const mh = m['x-flop']?.model_hash;
    if (mh && m.id) hashToSlug.set(mh.toLowerCase(), m.id);
  }

  // Gates 1-5 prefilter (tightened: slots >= minSlots, in_progress <= maxInProgress, not on 60m cooldown)
  const prefiltered = [];
  for (const m of miners) {
    if (!m.ready || m.gasPaused) continue;
    if (cooldowns[m.miner]) continue;
    const slots = m.capacity_free_slots;
    const inProg = m.in_progress;
    const slug = hashToSlug.get((m.modelHash || '').toLowerCase());
    if (slots >= minSlots && inProg <= maxInProgress && m.endpoint && slug) {
      prefiltered.push({ m, slug });
    }
  }

  const nowMs = Date.now();
  const results = [];
  const CONCURRENCY = 8;

  for (let i = 0; i < prefiltered.length; i += CONCURRENCY) {
    const batch = prefiltered.slice(i, i + CONCURRENCY);
    const evaluated = await Promise.all(batch.map(async ({ m, slug }) => {
      try {
        const resp = await fetchJson(`${MAILBOX_BASE}/api/session-offers?miner=${m.miner}&limit=10`, { timeoutMs: 12000, retries: 2 });
        const offers = resp.data || [];
        if (!offers.length) return null;

        const mh = (m.modelHash || '').toLowerCase();
        const matching = offers.filter((o) => {
          const of = o.offer || {};
          const esc = parsePlanckToFlop(of.minEscrow);
          return (of.modelHash || '').toLowerCase() === mh && esc !== null && esc >= minEscrow && esc <= maxEscrow;
        });
        if (matching.length < minOffers) return null;

        const newest = matching[matching.length - 1];
        const facts = newest.onChainFacts || {};
        if (facts.active === false || facts.blacklisted === true) return null;
        const rel = facts.reliability || {};
        const settled = Number(rel.settledCount || 0);
        const timeout = Number(rel.timeoutCount || 0);
        const total = settled + timeout;
        const ratio = total > 0 ? (settled / total) * 100 : 0;
        if (total === 0 || ratio < 55.0) return null;

        const recentMs = parseTimestampMs(facts.recentPaidSettlementAt);
        const ageMin = recentMs ? (nowMs - recentMs) / 60000 : null;
        if (ageMin === null || ageMin > 30.0) return null;

        const probe = await probeEndpoint(m.endpoint);
        if (!probe.ok) return null;

        const minOfferEscrow = Math.min(...matching.map((o) => parsePlanckToFlop(o.offer.minEscrow)));
        return {
          name: m.name,
          miner: m.miner,
          endpoint: m.endpoint,
          slug,
          offerCount: matching.length,
          escrow: minOfferEscrow,
          ratio,
          settled,
          total,
          slots: m.capacity_free_slots,
          inProgress: m.in_progress,
          ageMin,
          probe: probe.detail,
          prefetchedOffers: matching,
        };
      } catch {
        return null;
      }
    }));
    for (const r of evaluated) if (r) results.push(r);
  }

  // Sort per operator prompt: lowest in_progress -> most slots -> cheapest escrow (prefer multi-offer when ratio >= 60%)
  results.sort((a, b) => {
    const aGoodMulti = (a.offerCount >= 2 && a.ratio >= 60.0) ? 0 : 1;
    const bGoodMulti = (b.offerCount >= 2 && b.ratio >= 60.0) ? 0 : 1;
    if (aGoodMulti !== bGoodMulti) return aGoodMulti - bGoodMulti;
    if (a.inProgress !== b.inProgress) return a.inProgress - b.inProgress;
    if (b.slots !== a.slots) return b.slots - a.slots;
    return a.escrow - b.escrow;
  });

  return { totalFlopmesh: miners.length, passedPre: prefiltered.length, candidates: results };
}

function startReverseOfferProxy(fallbackOffers = null) {
  return new Promise((resolve, reject) => {
    const server = http.createServer(async (req, res) => {
      const upstream = MAILBOX_BASE + req.url;
      try {
        // Always fetch fresh live offers first (avoids stale prefetched nonces), reversed newest-first
        const resp = await fetch(upstream, {
          headers: { 'User-Agent': UA },
          signal: AbortSignal.timeout(7000),
        });
        const text = await resp.text();
        if (resp.ok) {
          let out = text;
          try {
            const parsed = JSON.parse(text);
            if (parsed && Array.isArray(parsed.data) && parsed.data.length > 1) {
              parsed.data = parsed.data.slice().reverse();
              out = JSON.stringify(parsed);
            }
          } catch {}
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(out);
          return;
        }
      } catch {}

      // Fallback to reversed prefetched offers only if upstream fails/times out
      if (fallbackOffers && fallbackOffers.length > 0 && req.url.startsWith('/api/session-offers')) {
        const reversed = fallbackOffers.slice().reverse();
        const body = JSON.stringify({
          data: reversed,
          pagination: { total: reversed.length, limit: 100, offset: 0, hasMore: false },
        });
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(body);
        return;
      }

      res.writeHead(502, { 'Content-Type': 'text/plain' });
      res.end('upstream mailbox unavailable');
    });
    server.on('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      resolve({ server, url: `http://127.0.0.1:${addr.port}` });
    });
  });
}

function runFlopAsync(cmdArgs, timeoutMs = 240000) {
  return new Promise((resolve) => {
    const child = spawn('flop', cmdArgs, { stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    let timedOut = false;
    child.stdout.on('data', (d) => { stdout += d.toString(); });
    child.stderr.on('data', (d) => { stderr += d.toString(); });
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill('SIGTERM');
      setTimeout(() => { try { child.kill('SIGKILL'); } catch {} }, 3000);
    }, timeoutMs);
    child.on('close', (code) => {
      clearTimeout(timer);
      resolve({ status: code, stdout, stderr, timedOut });
    });
    child.on('error', (err) => {
      clearTimeout(timer);
      resolve({ status: 1, stdout, stderr: stderr + String(err), timedOut });
    });
  });
}

async function cmdSpend(args) {
  const send = Boolean(args.send);
  const quiet = Boolean(args.quiet);
  const keystorePath = args.keystore || process.env.FLOP_KEYSTORE || path.join(BASE_DIR, 'key.json');
  const passwordEnv = args['password-env'] || 'FLOP_KEY_PASSWORD';
  const minEscrow = Number(args['min-escrow'] ?? 1.0);
  const maxEscrow = Number(args['max-escrow'] ?? 2.0);
  const minOffers = Number(args['min-offers'] ?? 2);
  const minSlots = Number(args['min-slots'] ?? 5);
  const maxInProgress = Number(args['max-in-progress'] ?? 20);
  const maxFeeMult = Number(args['max-fee-mult'] ?? 30.0);
  const gasBuffer = Number(args['gas-buffer'] ?? 0.65);
  const maxTry = Number(args['max-candidates'] ?? 4);
  const ignoreCooldown = Boolean(args['ignore-cooldown']);

  const address = loadWalletAddress(keystorePath);
  const release = send ? acquireLock('spend') : () => {};

  try {
    // Gas-price gate: skip when network fee multiplier is spiked
    const feeMult = await fetchNextFeeMultiplier().catch(() => null);
    if (feeMult !== null && feeMult > maxFeeMult) {
      const msg = `GAS GATE BLOCKED: nextFeeMultiplier=${feeMult.toFixed(2)}x > max=${maxFeeMult}x. Skipping high-gas period.`;
      if (!quiet) console.log(msg);
      return { ok: false, blocked: 'high_gas', feeMult, msg };
    }

    const state = await fetchAccountState(address);

    // Gate 10 check: locked < 6.0 FLOP, >= 30m after a LOCKED channel, >= 3m after a PAID channel
    if (!isGate10Pass(state, ignoreCooldown)) {
      const msg = `Gate 10 BLOCKED: locked=${state.lockedEscrowFlop.toFixed(2)} FLOP (<6.0), newestLocked=${state.newestLockedAgeMin?.toFixed(1) ?? 'N/A'}m (>=30m), newest=${state.newestChannelAgeMin?.toFixed(1) ?? 'N/A'}m (>=3m). Doing nothing.`;
      if (!quiet) console.log(msg);
      return { ok: false, blocked: 'gate10', msg };
    }

    const maxAffordable = Math.max(0, state.balanceFlop - gasBuffer);
    const effectiveMax = Math.min(maxEscrow, maxAffordable);
    if (effectiveMax < minEscrow) {
      const msg = `Insufficient balance (${state.balanceFlop.toFixed(4)} FLOP) for band [${minEscrow}, ${maxEscrow}] + ${gasBuffer} FLOP gas buffer.`;
      if (!quiet) console.log(msg);
      return { ok: false, blocked: 'balance', msg };
    }

    const disc = await discoverCandidates({ minEscrow, maxEscrow: effectiveMax, minOffers, minSlots, maxInProgress });

    if (!quiet || !send) {
      console.log(`Wallet: ${address} | Balance: ${state.balanceFlop.toFixed(6)} FLOP | Locked: ${state.lockedEscrowFlop.toFixed(2)} FLOP`);
      console.log(`Discovery: ${disc.totalFlopmesh} flopmesh -> ${disc.passedPre} passed G1-5 -> ${disc.candidates.length} passed ALL 10 GATES [${minEscrow}..${effectiveMax.toFixed(2)} FLOP]`);
      for (const c of disc.candidates.slice(0, 10)) {
        console.log(`  ${c.name.padEnd(4)} | ${c.miner} | ${c.endpoint} | ${c.slug} | esc=${c.escrow.toFixed(2)} (x${c.offerCount}) | rel=${c.ratio.toFixed(1)}% (${c.settled}/${c.total}) | slots=${c.slots} | in_prog=${c.inProgress} | age=${c.ageMin.toFixed(1)}m | ${c.probe}`);
      }
    }

    if (!disc.candidates.length) {
      if (!quiet) console.log('No candidates passed all 10 gates. Silence is correct.');
      return { ok: false, blocked: 'no_candidates' };
    }

    const shortlist = disc.candidates.slice(0, maxTry);
    if (!send) {
      const chosen = shortlist[0];
      const maxFlop = Number(Math.min(effectiveMax, Math.max(chosen.escrow + 0.05, minEscrow)).toFixed(2));
      console.log(`\n[DRY RUN] Would try up to ${shortlist.length} candidate(s) starting with ${chosen.name} (${chosen.miner}) maxFlop=${maxFlop} --via offer (fresh reverse-offer proxy; falls through only on zero-cost 'No channel was submitted'). Pass --send to execute.`);
      return { ok: true, dryRun: true, chosen, maxFlop };
    }

    if (!process.env[passwordEnv]) {
      throw new Error(`Environment variable ${passwordEnv} is not set.`);
    }

    let lastResult = null;
    for (let idx = 0; idx < shortlist.length; idx++) {
      const chosen = shortlist[idx];
      const maxFlop = Number(Math.min(effectiveMax, Math.max(chosen.escrow + 0.05, minEscrow)).toFixed(2));
      const proxy = await startReverseOfferProxy(chosen.prefetchedOffers);

      try {
        const beforeChannels = state.channelsTotal;
        const beforeBalance = state.balanceFlop;
        const cmdArgs = [
          '--network', 'testnet',
          '--keystore', keystorePath,
          '--password-env', passwordEnv,
          'session', 'run',
          '--miner', chosen.miner,
          '--model', chosen.slug,
          '--endpoint', chosen.endpoint,
          '--indexer', proxy.url,
          '--max-flop', String(maxFlop),
          '--max-duration', '300',
          '--max-tokens', '32',
          '--via', 'offer',
          '--prompt', 'Reply with the single word OK.',
          '--json',
        ];

        console.log(`[SEND ${idx + 1}/${shortlist.length}] Executing on ${chosen.name} (${chosen.miner}), maxFlop=${maxFlop}, offers=${chosen.offerCount}, rel=${chosen.ratio.toFixed(1)}%...`);
        const res = await runFlopAsync(cmdArgs, 240000);
        const rawOut = (res.stdout || res.stderr || '').trim();

        // Always re-read on-chain state (ATURAN UANG)
        await sleep(5000);
        let after = await fetchAccountState(address);

        const newChannelOpened = after.channelsTotal > beforeChannels;
        if (newChannelOpened && after.locked > state.locked) {
          console.log(`Channel opened and currently LOCKED. Waiting 180s for late settlement (BUG 2)...`);
          await sleep(180000);
          after = await fetchAccountState(address);
        }

        const zeroCostNoSubmit = !newChannelOpened
          && Math.abs(beforeBalance - after.balanceFlop) < 0.001
          && rawOut.includes('No channel was submitted');

        const result = {
          action: 'spend',
          minerName: chosen.name,
          miner: chosen.miner,
          maxFlop,
          exitCode: res.status,
          timedOut: res.timedOut,
          beforeBalance: Number(beforeBalance.toFixed(6)),
          afterBalance: Number(after.balanceFlop.toFixed(6)),
          paid: after.paid,
          locked: after.locked,
          refunded: after.refunded,
          voucherMints: after.totalVoucherMints,
          voucherUnits: Number(after.totalVoucherUnits.toFixed(4)),
          zeroCostSkip: zeroCostNoSubmit,
          snippet: rawOut.slice(0, 300),
        };
        appendHistory(result);
        lastResult = result;
        console.log(`SPEND RESULT: ${JSON.stringify(result)}`);

        // Apply 60m per-miner cooldown if MinerCapacityFullyReserved or stayed LOCKED
        if (rawOut.includes('MinerCapacityFullyReserved')) {
          setMinerCooldown(chosen.miner, 'MinerCapacityFullyReserved', 60);
        } else if (newChannelOpened && after.locked > state.locked) {
          setMinerCooldown(chosen.miner, 'stayed_LOCKED', 60);
        }

        // Only continue to next candidate if ZERO channel was submitted AND ZERO FLOP was spent
        if (zeroCostNoSubmit && idx + 1 < shortlist.length) {
          console.log(`Zero-cost offer miss on ${chosen.name}; trying next candidate (${idx + 2}/${shortlist.length})...`);
          continue;
        }

        return { ok: after.paid > state.paid, result };
      } finally {
        proxy.server.close();
      }
    }

    return { ok: false, result: lastResult };
  } finally {
    release();
  }
}

async function cmdClaim(args) {
  const send = Boolean(args.send);
  const quiet = Boolean(args.quiet);
  const smart = Boolean(args.smart);
  const keystorePath = args.keystore || process.env.FLOP_KEYSTORE || path.join(BASE_DIR, 'key.json');
  const passwordEnv = args['password-env'] || 'FLOP_KEY_PASSWORD';
  const maxAttempts = Number(args['max-attempts'] ?? 45);

  const address = loadWalletAddress(keystorePath);
  const release = send ? acquireLock('claim') : () => {};

  try {
    const allState = readJsonSafe(CLAIM_STATE_FILE, {});
    const st = allState[address] || {};
    const nowMs = Date.now();

    // Respect saved 429 rate-limit cooldown
    if (st.rateLimitedUntil && nowMs < st.rateLimitedUntil) {
      const remMin = ((st.rateLimitedUntil - nowMs) / 60000).toFixed(1);
      const msg = `Rate-limited until ${new Date(st.rateLimitedUntil).toISOString()} (${remMin}m remaining). Stopping safely.`;
      if (!quiet) console.log(msg);
      return { ok: false, blocked: 'rate_limited', msg };
    }

    // Respect 3 grants / 24h per IP (shared across wallets in claim-state.json)
    const ipGrants = (allState._ipGrants || []).filter((ts) => nowMs - ts < 86400000);
    if (ipGrants.length >= 3) {
      const oldest = Math.min(...ipGrants);
      const nextAt = new Date(oldest + 86400000).toISOString();
      const msg = `IP daily grant cap reached (3/3 in last 24h). Next slot around ${nextAt}.`;
      if (!quiet) console.log(msg);
      return { ok: false, blocked: 'ip_cap', msg };
    }

    const before = await fetchAccountState(address);
    const unclaimed = computeUnclaimedSpend(before.channels, st.lastSuccessAt);
    const hoursSinceLast = st.lastSuccessAt ? (nowMs - Date.parse(st.lastSuccessAt)) / 3600000 : 999;

    // Never call faucet if there is no qualifying spend (unless reconciling an existing pendingNonce)
    if (!st.pendingNonce && unclaimed.minerPaidFlop < 0.425) {
      const msg = `No qualifying spend since last grant (${unclaimed.minerPaidFlop.toFixed(4)} < 0.425 minerPaid FLOP). Skipping.`;
      if (!quiet) console.log(msg);
      return { ok: false, blocked: 'no_qualifying_spend', msg };
    }

    // Smart compounding trigger: maximize 2x refill size across the 3 daily IP grants
    if (smart && !st.pendingNonce) {
      const targetGross = Math.max(5.0, Math.min(250.0, before.balanceFlop * 0.6));
      const lowLiquidity = before.balanceFlop < 4.0;
      const enoughBatched = unclaimed.grossFlop >= targetGross;
      const timeFallback = hoursSinceLast >= 7.5;
      if (!lowLiquidity && !enoughBatched && !timeFallback) {
        const msg = `[SMART SKIP] bal=${before.balanceFlop.toFixed(2)} FLOP (>=4.0), unclaimedGross=${unclaimed.grossFlop.toFixed(2)}/${targetGross.toFixed(2)} FLOP, sinceLast=${hoursSinceLast.toFixed(1)}h (<7.5h). Batching more spend before claiming.`;
        if (!quiet) console.log(msg);
        return { ok: false, blocked: 'smart_batching', msg };
      }
    }

    const nonce = st.pendingNonce || String(Date.now());

    if (!send) {
      console.log(`[DRY RUN] Would claim async faucet for ${address}`);
      console.log(`  Current balance: ${before.balanceFlop.toFixed(6)} FLOP | Unclaimed PAID: ${unclaimed.count} (${unclaimed.grossFlop.toFixed(2)} gross / ${unclaimed.minerPaidFlop.toFixed(4)} minerPaid)`);
      console.log(`  Nonce: ${nonce} (${st.pendingNonce ? 'reusing saved nonce' : 'new epoch ms'}) | IP grants in 24h: ${ipGrants.length}/3 | hoursSinceLast=${hoursSinceLast.toFixed(1)}h`);
      console.log(`  Pass --send to execute direct async claim loop (up to ${maxAttempts} attempts).`);
      return { ok: true, dryRun: true, nonce };
    }

    if (!process.env[passwordEnv]) {
      throw new Error(`Environment variable ${passwordEnv} is not set.`);
    }

    const { Keyring } = require('@polkadot/keyring');
    const { cryptoWaitReady } = require('@polkadot/util-crypto');
    await cryptoWaitReady();

    const keystore = JSON.parse(fs.readFileSync(keystorePath, 'utf8'));
    const keyring = new Keyring({ ss58Format: 42 });
    const pair = keyring.addFromJson(keystore);
    pair.unlock(process.env[passwordEnv]);

    const msgText = ['flop-faucet-agent/v1', GENESIS_HASH, address, nonce].join('|');
    const sigBytes = pair.sign(new TextEncoder().encode(msgText));
    const signature = '0x' + Buffer.from(sigBytes).toString('hex');
    const payload = JSON.stringify({ address, nonce, signature, async: true });

    // Persist nonce immediately so retries are safe even if killed
    allState[address] = { ...st, pendingNonce: nonce, startedAt: st.startedAt || new Date().toISOString() };
    writeJsonAtomic(CLAIM_STATE_FILE, allState);

    const startBal = before.balanceFlop;
    console.log(`[SEND] Direct async faucet claim for ${address} (nonce=${nonce}, startBal=${startBal.toFixed(6)} FLOP)...`);

    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      // Check on-chain balance first
      try {
        const cur = await fetchJson(`${READER_BASE}/api/accounts/${address}`, { timeoutMs: 10000, retries: 1 });
        const curBal = parsePlanckToFlop(cur.balance) || 0;
        if (curBal > startBal + 0.5) {
          const gained = curBal - startBal;
          delete allState[address].pendingNonce;
          allState[address].lastSuccessAt = new Date().toISOString();
          allState[address].lastGainFlop = Number(gained.toFixed(6));
          allState._ipGrants = [...ipGrants, Date.now()];
          writeJsonAtomic(CLAIM_STATE_FILE, allState);
          appendHistory({ action: 'claim', status: 'confirmed', address, nonce, startBal, endBal: curBal, gained });
          console.log(`ON-CHAIN BALANCE CONFIRMED: ${curBal.toFixed(6)} FLOP (+${gained.toFixed(6)} FLOP)`);
          return { ok: true, gained, endBal: curBal };
        }
      } catch {}

      let status = null, bodyText = '', retryAfterHeader = null;
      try {
        const resp = await fetch(`${FAUCET_BASE}/v1/testnet/agent-claims`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'User-Agent': UA },
          body: payload,
          signal: AbortSignal.timeout(25000),
        });
        status = resp.status;
        retryAfterHeader = resp.headers.get('retry-after');
        bodyText = await resp.text();
      } catch (err) {
        if (!quiet) console.log(`[attempt ${attempt}/${maxAttempts}] network error: ${err.message}; retrying in 15s`);
        await sleep(15000 + Math.random() * 1500);
        continue;
      }

      let body = {};
      try { body = JSON.parse(bodyText); } catch { body = { raw: bodyText.slice(0, 300) }; }
      const reason = body.reason || body.error || body.code || null;
      const ra = body.retryAfterSeconds ?? body.retry_after_seconds ?? (retryAfterHeader ? Number(retryAfterHeader) : null);

      if (!quiet) console.log(`[attempt ${attempt}/${maxAttempts}] HTTP ${status} reason=${reason} retryAfter=${ra}`);

      if (status === 200 || status === 201 || status === 202) {
        console.log(`CLAIM ACCEPTED (HTTP ${status})! Waiting up to 3m for on-chain balance increase...`);
        for (let i = 0; i < 18; i++) {
          await sleep(10000);
          try {
            const cur = await fetchJson(`${READER_BASE}/api/accounts/${address}`, { timeoutMs: 10000, retries: 1 });
            const curBal = parsePlanckToFlop(cur.balance) || 0;
            if (curBal > startBal + 0.5) {
              const gained = curBal - startBal;
              delete allState[address].pendingNonce;
              allState[address].lastSuccessAt = new Date().toISOString();
              allState[address].lastGainFlop = Number(gained.toFixed(6));
              allState._ipGrants = [...ipGrants, Date.now()];
              writeJsonAtomic(CLAIM_STATE_FILE, allState);
              appendHistory({ action: 'claim', status: 'confirmed', address, nonce, startBal, endBal: curBal, gained });
              console.log(`ON-CHAIN BALANCE CONFIRMED: ${curBal.toFixed(6)} FLOP (+${gained.toFixed(6)} FLOP)`);
              return { ok: true, gained, endBal: curBal };
            }
          } catch {}
        }
        appendHistory({ action: 'claim', status: 'accepted_pending_balance', address, nonce, startBal });
        console.log(`Claim accepted; balance not yet visible after 3m. Keeping nonce ${nonce} saved for reconciliation.`);
        return { ok: true, pending: true, nonce };
      }

      if (status === 429) {
        const waitSec = ra && Number.isFinite(ra) && ra > 0 ? ra : 3600;
        allState[address].rateLimitedUntil = Date.now() + waitSec * 1000;
        writeJsonAtomic(CLAIM_STATE_FILE, allState);
        appendHistory({ action: 'claim', status: 'rate_limited', address, nonce, waitSec });
        console.log(`STOPPING IMMEDIATELY on 429 rate_limited! Saved cooldown for ${waitSec}s.`);
        return { ok: false, blocked: 'rate_limited', waitSec };
      }

      if (status === 400 || status === 401 || status === 403 || reason === 'agent_spend_missing') {
        if (reason === 'agent_spend_missing') {
          delete allState[address].pendingNonce;
          writeJsonAtomic(CLAIM_STATE_FILE, allState);
        }
        appendHistory({ action: 'claim', status: `http_${status}`, address, nonce, reason, body: bodyText.slice(0, 200) });
        console.log(`STOPPING on HTTP ${status} (${reason}): ${bodyText.slice(0, 300)}`);
        return { ok: false, status, reason };
      }

      // 503 faucet_busy / signing_held / 5xx -> retry with SAME nonce + jitter 0.5-2.0s
      const delaySec = (ra && Number.isFinite(ra) && ra > 0 ? ra : 30) + (0.5 + Math.random() * 1.5);
      await sleep(delaySec * 1000);
    }

    appendHistory({ action: 'claim', status: 'max_attempts_reached', address, nonce, maxAttempts });
    console.log(`Reached ${maxAttempts} attempts; saved nonce ${nonce} for next run.`);
    return { ok: false, reason: 'max_attempts_reached', nonce };
  } finally {
    release();
  }
}

async function cmdCycle(args) {
  const spendRes = await cmdSpend(args);
  if (spendRes.ok && args.send) {
    await cmdClaim(args);
  }
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const cmd = args._[0] || 'help';

  if (cmd === 'audit') return await cmdAudit(args);
  if (cmd === 'spend') return await cmdSpend(args);
  if (cmd === 'claim') return await cmdClaim(args);
  if (cmd === 'cycle') return await cmdCycle(args);

  console.log(`FLOP Testnet Farming Operator CLI
Commands:
  audit                      Read-only balance, REST channels, vouchers & faucet status
  spend [--send]             10-gate discovery + reverse-offer proxy spend (DRY RUN without --send)
    --min-escrow <N>         Min escrow in FLOP (default: 1.0)
    --max-escrow <N>         Max escrow in FLOP (default: 2.0)
    --min-offers <N>         Min simultaneous offers on miner (default: 1)
    --ignore-cooldown        Bypass 30m channel age gate (not recommended)
  claim [--send]             Direct async faucet refill with saved nonce (DRY RUN without --send)
    --max-attempts <N>       Max 503 retries per run (default: 45)
  cycle [--send]             Run spend, then claim if a channel settled PAID
Global flags:
  --keystore <path>          Keystore JSON (default: /home/ubuntu/flop/key.json)
  --password-env <VAR>       Password env var (default: FLOP_KEY_PASSWORD)
  --quiet                    Suppress routine logs (cron-friendly)
  --json                     JSON output (audit)`);
}

main().catch((err) => {
  console.error(`FATAL: ${err.message}`);
  process.exit(1);
});
