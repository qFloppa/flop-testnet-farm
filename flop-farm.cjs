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
const crypto = require('crypto');
const { spawn } = require('child_process');
const { pathToFileURL } = require('url');

// Resolve @polkadot and @flop-labs packages from installed @flop-labs/cli
const CLI_MODULE_CANDIDATES = [
  '/home/ubuntu/.local/lib/node_modules/@flop-labs/cli/node_modules',
  '/home/ubuntu/.local/lib/node-v22.23.2-linux-x64/lib/node_modules/@flop-labs/cli/node_modules',
  '/usr/local/lib/node_modules/@flop-labs/cli/node_modules',
  process.env.APPDATA ? path.join(process.env.APPDATA, 'npm', 'node_modules', '@flop-labs', 'cli', 'node_modules') : null,
].filter(Boolean);
const CLI_NODE_MODULES = CLI_MODULE_CANDIDATES.find((p) => fs.existsSync(p)) || CLI_MODULE_CANDIDATES[0];
if (fs.existsSync(CLI_NODE_MODULES) && !module.paths.includes(CLI_NODE_MODULES)) {
  module.paths.push(CLI_NODE_MODULES);
}

let _sdkPromise = null;
async function loadFlopSdk() {
  if (_sdkPromise) return _sdkPromise;
  const sdkEntry = path.join(CLI_NODE_MODULES, '@flop-labs', 'sdk', 'dist', 'index.js');
  if (!fs.existsSync(sdkEntry)) {
    throw new Error(`@flop-labs/sdk not found at ${sdkEntry}. Install @flop-labs/cli first.`);
  }
  _sdkPromise = import(pathToFileURL(sdkEntry).href);
  return _sdkPromise;
}

const GENESIS_HASH = '0x918abd58fb16306b30ef3886514cfaebffecb4de43e82b6f8ec4795c43cfd800';
const FAUCET_BASE = 'https://faucet.flop.network';
const MINER_DIRECTORIES = [
  { name: 'flopmesh', url: 'https://flopmesh.com/api/miners' },
  { name: 'tensormesh', url: 'https://flop.tensormesh.app/api/miners' },
  { name: 'outcrop', url: 'https://m1.flop.outcrop.vc/api/miners' },
  { name: 'sslip', url: 'https://live.138-201-203-184.sslip.io/api/miners' },
  { name: 'hayes', url: 'https://hayesfloptribe.com/api/miners' },
];
const MODEL_SIZE_RANK = ['32b', '14b', '8b', '4b'];
const MAILBOX_BASE = 'https://mailbox.testnet.flop.network';
const GATEWAY_MODELS = 'https://gateway.testnet.flop.network/v1/models';
const FLOPSCAN_BASE = 'https://testnet.flopscan.io';
const READER_BASE = 'https://testnet-reader.flop.network';
const UA = 'flop-farm/1.0';

const BASE_DIR = __dirname;

function loadDotEnv(envPath) {
  if (!fs.existsSync(envPath)) return;
  const lines = fs.readFileSync(envPath, 'utf8').split(/\r?\n/);
  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const cleaned = line.startsWith('export ') ? line.slice(7).trim() : line;
    const eq = cleaned.indexOf('=');
    if (eq <= 0) continue;
    const key = cleaned.slice(0, eq).trim();
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) continue;
    if (process.env[key] !== undefined) continue;
    let val = cleaned.slice(eq + 1).trim();
    if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
      val = val.slice(1, -1);
    }
    process.env[key] = val;
  }
}
loadDotEnv(path.join(BASE_DIR, '.env'));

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

const FAUCET_HEADERS = {
  accept: 'application/json, text/plain, */*',
  'accept-language': 'en-US,en;q=0.9',
  'user-agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
};
const BASE_OPEN_FEE_FLOP = 0.0121;
const DEFAULT_PROMPTS = [
  'Explain how a write-ahead log survives a crash between fsync and checkpoint commit, with the recovery steps in order.',
  'Compare optimistic and pessimistic concurrency control for a ledger that must stay consistent across three regions.',
  'Walk through debugging a p99 latency regression in a service that only appears under 40k requests per second.',
  'Describe a rollback plan for a schema migration that has already run on half the shards.',
  'Design an idempotency layer for a payments API that must tolerate client retries and network partitions.',
];

let _cryptoReadyPromise = null;
async function ensureCryptoReady() {
  if (!_cryptoReadyPromise) {
    const { cryptoWaitReady } = require('@polkadot/util-crypto');
    _cryptoReadyPromise = cryptoWaitReady();
  }
  await _cryptoReadyPromise;
}

const _textEnc = new TextEncoder();
const _u32le = (n) => Uint8Array.of(n & 0xff, (n >>> 8) & 0xff, (n >>> 16) & 0xff, (n >>> 24) & 0xff);

function verifyInfoProofSync(proof, { challengeHex, miner, modelSlug, genesis = GENESIS_HASH }) {
  const { blake2AsU8a, sr25519Verify, decodeAddress } = require('@polkadot/util-crypto');
  const { hexToU8a, u8aConcat, u8aToHex } = require('@polkadot/util');

  const lp = (bytes) => u8aConcat(_u32le(bytes.length), bytes);
  const hexField = (v, len) => {
    if (typeof v !== 'string' || !new RegExp(`^[0-9a-f]{${len * 2}}$`).test(v)) return null;
    return hexToU8a('0x' + v);
  };

  let challengeBytes;
  try {
    challengeBytes = hexToU8a(challengeHex.startsWith('0x') ? challengeHex : '0x' + challengeHex);
  } catch {
    return { ok: false, reason: 'bad_challenge' };
  }
  if (!challengeBytes || challengeBytes.length !== 32) return { ok: false, reason: 'bad_challenge' };
  if (!proof || typeof proof !== 'object') return { ok: false, reason: 'no_proof_body' };

  const genesisHash = hexField(proof.genesis_hash, 32);
  const account = hexField(proof.account_id, 32);
  const enclaveKey = hexField(proof.enclave_key, 32);
  const signature = hexField(proof.signature, 64);
  const mi = proof.model_identity;
  if (!genesisHash || !account || !enclaveKey || !signature || !mi || typeof mi !== 'object') {
    return { ok: false, reason: 'malformed_proof' };
  }

  const modelHash = hexField(mi.model_hash, 32);
  const decodePolicyHash = hexField(mi.decode_policy_hash, 32);
  const measuredRoot = hexField(mi.measured_root, 32);
  const miStrings = [mi.requested_slug, mi.registry_model, mi.registry_version, mi.backend_model_name];
  if (!modelHash || !decodePolicyHash || !measuredRoot || !miStrings.every((s) => typeof s === 'string')) {
    return { ok: false, reason: 'malformed_model_identity' };
  }
  if (!Number.isInteger(mi.precision) || mi.precision < 0 || mi.precision > 255) {
    return { ok: false, reason: 'bad_precision' };
  }

  if (genesis && u8aToHex(genesisHash) !== String(genesis).toLowerCase()) return { ok: false, reason: 'wrong_genesis' };
  if (proof.ready !== true) return { ok: false, reason: 'not_ready' };
  const image = proof.image;
  const backend = proof.backend;
  if (!image || typeof image.version !== 'string' || typeof image.revision !== 'string') {
    return { ok: false, reason: 'no_build_info' };
  }
  if (backend !== undefined && (!backend || typeof backend.version !== 'string' || typeof backend.revision !== 'string' || typeof backend.chat_profile !== 'string')) {
    return { ok: false, reason: 'bad_v2_block' };
  }

  if (miner) {
    let expectedAccount;
    try { expectedAccount = decodeAddress(miner); } catch { return { ok: false, reason: 'bad_miner_addr' }; }
    if (u8aToHex(account) !== u8aToHex(expectedAccount)) return { ok: false, reason: 'account_mismatch' };
  }
  if (modelSlug && mi.requested_slug !== modelSlug) {
    return { ok: false, reason: `serves_${mi.requested_slug}` };
  }

  const modelIdentityHash = blake2AsU8a(u8aConcat(
    _textEnc.encode('flop-model-identity-v1'),
    lp(_textEnc.encode(mi.requested_slug)),
    lp(_textEnc.encode(mi.registry_model)),
    lp(_textEnc.encode(mi.registry_version)),
    modelHash,
    Uint8Array.of(mi.precision),
    decodePolicyHash,
    measuredRoot,
    lp(_textEnc.encode(mi.backend_model_name)),
  ), 256);

  const parts = [
    _textEnc.encode(backend ? 'flop-session-info-v2' : 'flop-session-info-v1'),
    challengeBytes,
    genesisHash,
    account,
    enclaveKey,
    modelIdentityHash,
    Uint8Array.of(1),
    lp(_textEnc.encode(image.version)),
    lp(_textEnc.encode(image.revision)),
  ];
  if (backend) {
    parts.push(
      lp(_textEnc.encode(backend.version)),
      lp(_textEnc.encode(backend.revision)),
      lp(_textEnc.encode(backend.chat_profile)),
    );
  }

  let valid = false;
  try {
    valid = sr25519Verify(u8aConcat(...parts), signature, enclaveKey);
  } catch {
    return { ok: false, reason: 'sig_verify_error' };
  }
  return valid ? { ok: true, detail: `proof+offer OK (${image.version})` } : { ok: false, reason: 'bad_signature' };
}

async function probeEndpoint(ep, { miner = null, modelSlug = null, skipProof = false } = {}) {
  if (!ep) return { ok: false, detail: 'no_endpoint' };
  const base = ep.replace(/\/$/, '');

  if (!skipProof) {
    try {
      await ensureCryptoReady();
      const challengeHex = crypto.randomBytes(32).toString('hex');
      const proofResp = await fetch(`${base}/session/info-proof`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'User-Agent': UA },
        body: JSON.stringify({ challenge: challengeHex }),
        signal: AbortSignal.timeout(8000),
      });
      if (!proofResp.ok) return { ok: false, detail: `info-proof HTTP ${proofResp.status}` };
      const proof = await proofResp.json();
      const verified = verifyInfoProofSync(proof, { challengeHex, miner, modelSlug });
      if (!verified.ok) return { ok: false, detail: `proof:${verified.reason}` };

      const offerResp = await fetch(`${base}/session/offer`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'User-Agent': UA },
        body: '{}',
        signal: AbortSignal.timeout(8000),
      });
      if (offerResp.status !== 200) return { ok: false, detail: `offer HTTP ${offerResp.status}` };
      return { ok: true, detail: verified.detail };
    } catch (err) {
      return { ok: false, detail: `proof_err:${err.name || 'Err'}` };
    }
  }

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

async function fetchOnChainFaucetGrants24h(address, faucetSigner = null) {
  const nowMs = Date.now();
  const cutoffMs = nowMs - 86400000;
  let signer = faucetSigner;
  if (!signer) {
    const limits = await fetchJson(`${FAUCET_BASE}/limits`, { timeoutMs: 10000, retries: 2 }).catch(() => null);
    signer = limits?.faucet?.signer || null;
  }
  if (!signer) return null;

  const grants = [];
  const PAGE = 100;
  for (let offset = 0; offset < 500; offset += PAGE) {
    let rows;
    try {
      const resp = await fetchJson(
        `${READER_BASE}/api/accounts/${address}/transactions?limit=${PAGE}&offset=${offset}`,
        { timeoutMs: 15000, retries: 2 }
      );
      rows = Array.isArray(resp) ? resp : (resp.data || []);
    } catch {
      if (offset === 0) return null;
      break;
    }
    if (!rows.length) break;

    let oldestPageTs = Infinity;
    for (const t of rows) {
      const ts = parseTimestampMs(t.timestamp);
      if (ts !== null && ts < oldestPageTs) oldestPageTs = ts;
      if (t.sender !== signer || !t.success || ts === null) continue;

      let amountFlop = 0;
      if (t.section === 'utility' && Array.isArray(t.params?.[0])) {
        for (const c of t.params[0]) {
          const dest = c?.args?.dest?.Id || c?.args?.dest;
          if (dest === address && c?.args?.value != null) {
            amountFlop += parsePlanckToFlop(c.args.value) || 0;
          }
        }
      } else if (t.section === 'balances' && /transfer/i.test(String(t.method || ''))) {
        const dest = t.params?.[0]?.Id || t.params?.[0];
        if (dest === address && t.params?.[1] != null) {
          amountFlop += parsePlanckToFlop(t.params[1]) || 0;
        }
      }

      if (amountFlop > 0) {
        grants.push({ ts, iso: new Date(ts).toISOString(), amountFlop, hash: t.hash || null });
      }
    }

    if (rows.length < PAGE || oldestPageTs < cutoffMs) break;
  }

  grants.sort((a, b) => b.ts - a.ts);
  const grants24h = grants.filter((g) => nowMs - g.ts < 86400000);
  const total24hFlop = grants24h.reduce((acc, g) => acc + g.amountFlop, 0);
  const oldest24h = grants24h.length ? grants24h[grants24h.length - 1] : null;
  const newestGrant = grants.length ? grants[0] : null;
  return {
    signer,
    count24h: grants24h.length,
    total24hFlop: Number(total24hFlop.toFixed(6)),
    grants24h,
    nextRoomAt: oldest24h ? new Date(oldest24h.ts + 86400000).toISOString() : null,
    nextRoomFlop: oldest24h ? Number(oldest24h.amountFlop.toFixed(6)) : null,
    lastGrantAt: newestGrant ? newestGrant.iso : null,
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

const TESTNET_RPC_HTTP = 'https://testnet.flop.network';
// twox128("TransactionPayment") + twox128("NextFeeMultiplier")
const NEXT_FEE_MULT_STORAGE_KEY = '0x3f1467a096bcd71a5b6a0c8155e208103f2edf3bdf381debe331ab7446addfdc';

async function fetchNextFeeMultiplier(timeoutMs = 10000) {
  // Fast HTTPS JSON-RPC read (~300ms vs 20-40s over WS)
  try {
    const resp = await fetch(TESTNET_RPC_HTTP, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'User-Agent': UA },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'state_getStorage',
        params: [NEXT_FEE_MULT_STORAGE_KEY],
      }),
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (resp.ok) {
      const data = await resp.json();
      if (data && typeof data.result === 'string' && data.result.startsWith('0x') && data.result.length >= 34) {
        const leHex = data.result.slice(2).match(/../g).reverse().join('');
        return Number(BigInt('0x' + leHex)) / 1e18;
      }
    }
  } catch {}

  // Fallback to WebSocket if HTTPS fails
  const { ApiPromise, WsProvider } = require('@polkadot/api');
  const provider = new WsProvider(TESTNET_RPC, false);
  let api = null;
  try {
    await Promise.race([
      provider.connect().then(async () => {
        api = await ApiPromise.create({ provider, noInitWarn: true });
      }),
      sleep(Math.max(timeoutMs, 25000)).then(() => { throw new Error('RPC fee multiplier timeout'); }),
    ]);
    const mult = await api.query.transactionPayment.nextFeeMultiplier();
    return Number(BigInt(mult.toString())) / 1e18;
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
  const onChainGrants = await fetchOnChainFaucetGrants24h(address, limits?.faucet?.signer || null).catch(() => null);

  const claimState = readJsonSafe(CLAIM_STATE_FILE, {});
  const savedWalletClaim = claimState[address] || null;
  const localLastMs = savedWalletClaim?.lastSuccessAt ? Date.parse(savedWalletClaim.lastSuccessAt) : 0;
  const chainLastMs = onChainGrants?.lastGrantAt ? Date.parse(onChainGrants.lastGrantAt) : 0;
  const effectiveLastGrantIso = Math.max(localLastMs, chainLastMs) > 0
    ? new Date(Math.max(localLastMs, chainLastMs)).toISOString()
    : null;
  const unclaimed = computeUnclaimedSpend(state.channels, effectiveLastGrantIso);
  const ipGrants24h = (claimState._ipGrants || []).filter((ts) => Date.now() - ts < 86400000).length;
  const ipGrantsPerDay = limits.faucet?.perClient?.ipGrantsPerDay ?? 3;
  const walletCap24h = Number(chain.agentClaims?.rolling24HourCapFlop ?? limits.faucet?.agent?.rolling24HourCapFlop ?? 100);
  const walletRemaining24h = onChainGrants
    ? Number(Math.max(0, walletCap24h - onChainGrants.total24hFlop).toFixed(4))
    : null;
  const cooldowns = getMinerCooldowns();

  const minRefillSpend = Number(chain.agentClaims?.minimumRefillSpendFlop ?? limits.faucet?.agent?.minimumRefillSpendFlop ?? 0.425);
  const starterGrantFlop = Number(chain.agentClaims?.starterFlop ?? limits.faucet?.agent?.grantFlop ?? 5);
  const eligibleForStarter = starterGrantFlop > 0
    && state.balanceFlop === 0
    && state.txCount === 0
    && state.channelsTotal === 0
    && effectiveLastGrantIso === null;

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
      since: effectiveLastGrantIso,
      channels: unclaimed.count,
      grossFlop: Number(unclaimed.grossFlop.toFixed(4)),
      minerPaidFlop: Number(unclaimed.minerPaidFlop.toFixed(4)),
      eligibleForRefill: unclaimed.minerPaidFlop >= minRefillSpend,
      eligibleForStarter,
    },
    vouchers: {
      mints: state.totalVoucherMints,
      unitsFlop: Number(state.totalVoucherUnits.toFixed(4)),
    },
    gate10Pass: isGate10Pass(state),
    minerCooldownCount: Object.keys(cooldowns).length,
    ipGrants24h,
    onChainFaucet24h: onChainGrants
      ? {
          claimedFlop: onChainGrants.total24hFlop,
          capFlop: walletCap24h,
          remainingFlop: walletRemaining24h,
          grantsCount: onChainGrants.count24h,
          lastGrantAt: onChainGrants.lastGrantAt,
          nextRoomAt: onChainGrants.nextRoomAt,
          nextRoomFlop: onChainGrants.nextRoomFlop,
          grants: onChainGrants.grants24h,
        }
      : null,
    faucet: {
      status: limits.faucet?.status,
      funded: limits.faucet?.funded,
      signingHeld: limits.signingHeld,
      queueWaiting: limits.faucet?.agent?.queue?.waiting,
      queueCapacity: limits.faucet?.agent?.queue?.capacity,
      refillFlop: chain.agentClaims?.refillFlop,
      refillSpendMultiplier: chain.agentClaims?.refillSpendMultiplier,
      minimumRefillSpendFlop: chain.agentClaims?.minimumRefillSpendFlop,
      rolling24HourCapFlop: walletCap24h,
      ipGrantsPerDay,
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
    console.log(`Unclaimed: ${unclaimed.count} PAID (${out.unclaimedSinceGrant.grossFlop} gross / ${out.unclaimedSinceGrant.minerPaidFlop} minerPaid FLOP, refillEligible=${out.unclaimedSinceGrant.eligibleForRefill}, starterEligible=${out.unclaimedSinceGrant.eligibleForStarter})`);
    console.log(`Vouchers:  ${out.vouchers.mints} mints, ${out.vouchers.unitsFlop} units`);
    console.log(`Gate 10:   ${out.gate10Pass ? 'PASS' : 'BLOCKED'} (locked < 6.0 FLOP, lockedCooldown >= 30m, paidCooldown >= 3m) | minerCooldowns=${out.minerCooldownCount}`);
    const chain24hStr = out.onChainFaucet24h
      ? `wallet24h=${out.onChainFaucet24h.claimedFlop}/${walletCap24h} FLOP (rem=${walletRemaining24h}${out.onChainFaucet24h.nextRoomAt ? `, +${out.onChainFaucet24h.nextRoomFlop} @ ${out.onChainFaucet24h.nextRoomAt}` : ''})`
      : 'wallet24h=N/A';
    console.log(`Faucet:    status=${out.faucet.status} signingHeld=${out.faucet.signingHeld} queue=${out.faucet.queueWaiting}/${out.faucet.queueCapacity} ipGrants24h=${ipGrants24h}/${ipGrantsPerDay} | ${chain24hStr}`);
    if (out.savedClaimState) {
      console.log(`ClaimSt:   ${JSON.stringify(out.savedClaimState)}`);
    }
  }
  return out;
}

function modelSizeRank(slug) {
  const s = String(slug || '').toLowerCase();
  const idx = MODEL_SIZE_RANK.findIndex((tag) => s.includes(tag));
  return idx < 0 ? MODEL_SIZE_RANK.length : idx;
}

async function discoverCandidates({
  minEscrow,
  maxEscrow,
  minOffers = 2,
  minSlots = 5,
  maxInProgress = 20,
  minReliability = 55.0,
  skipProof = false,
}) {
  const [modelsResp, ...dirSettled] = await Promise.all([
    fetchJson(GATEWAY_MODELS),
    ...MINER_DIRECTORIES.map((d) =>
      fetchJson(d.url, { timeoutMs: 10000, retries: 1 })
        .then((resp) => ({ dir: d.name, rows: Array.isArray(resp) ? resp : (resp.data || []) }))
        .catch(() => ({ dir: d.name, rows: [], failed: true }))
    ),
  ]);

  const cooldowns = getMinerCooldowns();
  const models = modelsResp.data || [];
  const hashToSlug = new Map();
  for (const m of models) {
    const mh = m['x-flop']?.model_hash;
    if (mh && m.id) hashToSlug.set(mh.toLowerCase(), m.id);
  }

  // Merge and deduplicate miners across all live public directories
  const seen = new Map();
  const dirCounts = {};
  for (const entry of dirSettled) {
    dirCounts[entry.dir] = entry.failed ? 'err' : entry.rows.length;
    for (const raw of entry.rows) {
      const minerAddr = raw.miner || raw.minerAddress;
      if (!minerAddr || seen.has(minerAddr)) continue;
      seen.set(minerAddr, { ...raw, miner: minerAddr, _dir: entry.dir });
    }
  }
  const miners = [...seen.values()];

  // Gates 1-5 prefilter across heterogeneous directory schemas
  const prefiltered = [];
  for (const m of miners) {
    if (m.ready === false || m.workerReady === false) continue;
    if (m.gasPaused === true || m.tempPaused === true) continue;
    if (m.acceptingNow === false) continue;
    if (cooldowns[m.miner]) continue;

    const ep = (m.endpoint || '').replace(/\/$/, '');
    if (!ep) continue;

    const rawSlots = m.capacity_free_slots ?? m.free_slots ?? m.freeSeats;
    const slots = Number.isFinite(Number(rawSlots)) && rawSlots !== null && rawSlots !== undefined ? Number(rawSlots) : null;
    if (slots !== null && slots < minSlots) continue;

    const rawInProg = m.in_progress ?? m.inProgress;
    let inProg = Number.isFinite(Number(rawInProg)) && rawInProg !== null && rawInProg !== undefined ? Number(rawInProg) : null;
    if (inProg === null && slots !== null && Number.isFinite(Number(m.total_slots))) {
      inProg = Math.max(0, Number(m.total_slots) - slots);
    }
    if (inProg !== null && inProg > maxInProgress) continue;

    const slug = hashToSlug.get((m.modelHash || '').toLowerCase()) || m.model || m.modelId;
    if (!slug) continue;

    // Fast skip if directory explicitly advertises a floor above maxEscrow
    const dirFloor = Number(m.offerMinEscrowFlop ?? m.signedOfferFloorFlop ?? m.minEscrowFlop ?? m.min_escrow_flop ?? 0);
    if (Number.isFinite(dirFloor) && dirFloor > maxEscrow) continue;

    const shortName = m.name || m.id || ep.replace(/^https?:\/\//, '').split('.')[0];
    prefiltered.push({ m, slug, ep, slots, inProg, label: `${m._dir}:${shortName}` });
  }

  const nowMs = Date.now();
  const results = [];
  const CONCURRENCY = 10;

  for (let i = 0; i < prefiltered.length; i += CONCURRENCY) {
    const batch = prefiltered.slice(i, i + CONCURRENCY);
    const evaluated = await Promise.all(batch.map(async ({ m, slug, ep, slots, inProg, label }) => {
      try {
        const resp = await fetchJson(`${MAILBOX_BASE}/api/session-offers?miner=${m.miner}&limit=10`, { timeoutMs: 12000, retries: 2 });
        const offers = resp.data || [];
        if (!offers.length) return null;

        const mh = (m.modelHash || '').toLowerCase();
        const matching = offers.filter((o) => {
          const of = o.offer || {};
          const esc = parsePlanckToFlop(of.minEscrow);
          const hashOk = !mh || (of.modelHash || '').toLowerCase() === mh;
          return hashOk && esc !== null && esc >= minEscrow && esc <= maxEscrow;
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
        if (total === 0 || ratio < minReliability) return null;

        const recentMs = parseTimestampMs(facts.recentPaidSettlementAt);
        const ageMin = recentMs ? (nowMs - recentMs) / 60000 : null;
        if (ageMin === null || ageMin > 30.0) return null;

        const probe = await probeEndpoint(ep, { miner: m.miner, modelSlug: slug, skipProof });
        if (!probe.ok) return null;

        const minOfferEscrow = Math.min(...matching.map((o) => parsePlanckToFlop(o.offer.minEscrow)));
        return {
          name: label,
          dir: m._dir,
          miner: m.miner,
          endpoint: ep,
          slug,
          offerCount: matching.length,
          escrow: minOfferEscrow,
          ratio,
          settled,
          total,
          slots,
          inProgress: inProg,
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

  // Sort: highest reliability tier (5% buckets) -> larger model (32b > 14b > 8b > 4b for more Gn) -> lowest in_progress -> most slots -> cheapest floor
  results.sort((a, b) => {
    const aTier = Math.floor(a.ratio / 5);
    const bTier = Math.floor(b.ratio / 5);
    if (bTier !== aTier) return bTier - aTier;
    const aSize = modelSizeRank(a.slug);
    const bSize = modelSizeRank(b.slug);
    if (aSize !== bSize) return aSize - bSize;
    const aInProg = a.inProgress ?? 5;
    const bInProg = b.inProgress ?? 5;
    if (aInProg !== bInProg) return aInProg - bInProg;
    const aSlots = a.slots ?? 5;
    const bSlots = b.slots ?? 5;
    if (bSlots !== aSlots) return bSlots - aSlots;
    if (b.ratio !== a.ratio) return b.ratio - a.ratio;
    return a.escrow - b.escrow;
  });

  return { totalDiscovered: miners.length, dirCounts, passedPre: prefiltered.length, candidates: results };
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

function parseFlopToPlanck(amount) {
  const str = String(amount).trim();
  if (!/^\d+(\.\d+)?$/.test(str)) throw new Error(`Invalid FLOP amount: ${str}`);
  const [whole, frac = ''] = str.split('.');
  return BigInt(whole) * (10n ** 18n) + BigInt((frac + '0'.repeat(18)).slice(0, 18));
}

async function runSdkSession({
  api,
  sdk,
  account,
  miner,
  model,
  endpoint,
  indexerUrl,
  escrowFlop,
  maxDuration,
  maxTokens,
  maxFeeMult,
  via,
  prompt,
  timeoutMs,
}) {
  const started = Date.now();
  let raceTimer = null;
  let prepared = null;

  try {
    const runPromise = sdk.runDirectSession({
      api,
      signer: account,
      miner,
      model,
      prompt,
      maxTokens,
      maxFlop: parseFlopToPlanck(escrowFlop.toFixed(6)),
      maxDurationSeconds: maxDuration,
      via,
      endpoint,
      indexerUrl,
      maxFeeMultiplierRaw: BigInt(Math.ceil(maxFeeMult)) * (10n ** 18n),
      ...(via === 'force'
        ? {
            onPrepared: async (intent) => {
              prepared = intent;
              ensureStateDir();
              fs.writeFileSync(
                path.join(STATE_DIR, `sdk-intent-${account.address}.json`),
                JSON.stringify(intent, null, 2),
                { mode: 0o600 }
              );
            },
          }
        : {}),
    });
    runPromise.catch(() => {});

    const timeoutPromise = new Promise((resolve) => {
      raceTimer = setTimeout(() => resolve({ __timeout: true }), timeoutMs);
    });

    const res = await Promise.race([runPromise, timeoutPromise]);
    if (raceTimer) clearTimeout(raceTimer);

    if (res && res.__timeout) {
      return {
        status: 1,
        timedOut: true,
        channelId: prepared?.channelId || null,
        rawOut: `SDK session timeout after ${Math.round(timeoutMs / 1000)}s`,
        ms: Date.now() - started,
      };
    }

    const settlement = res?.settlement || null;
    const rawCid = res?.channelId || res?.channel?.id || res?.channel?.channelId || prepared?.channelId || null;
    const channelId = rawCid instanceof Uint8Array
      ? '0x' + Buffer.from(rawCid).toString('hex')
      : (typeof rawCid === 'string' ? rawCid : null);
    const gnStr = settlement?.aggregateGn != null ? String(settlement.aggregateGn) : null;
    const minerPaidStr = settlement?.minerPaid != null ? String(settlement.minerPaid) : null;
    return {
      status: 0,
      timedOut: false,
      channelId,
      gn: gnStr,
      minerPaid: minerPaidStr,
      rawOut: JSON.stringify({
        ok: true,
        channelId,
        state: res?.channel?.state || null,
        gn: gnStr,
        minerPaid: minerPaidStr,
      }),
      ms: Date.now() - started,
    };
  } catch (err) {
    if (raceTimer) clearTimeout(raceTimer);
    const msg = String(err?.message || err);
    return {
      status: 1,
      timedOut: false,
      channelId: err?.channelId || prepared?.channelId || null,
      rawOut: msg,
      ms: Date.now() - started,
    };
  }
}

async function cmdSpend(args) {
  const send = Boolean(args.send);
  const quiet = Boolean(args.quiet);
  const keystorePath = args.keystore || process.env.FLOP_KEYSTORE || path.join(BASE_DIR, 'key.json');
  const passwordEnv = args['password-env'] || 'FLOP_KEY_PASSWORD';
  const maxFeeMult = Number(args['max-fee-mult'] ?? 110.0);
  const minOffers = Number(args['min-offers'] ?? 2);
  const minSlots = Number(args['min-slots'] ?? 5);
  const maxInProgress = Number(args['max-in-progress'] ?? 20);
  const minReliability = Number(args['min-reliability'] ?? 55.0);
  const maxDuration = Number(args['max-duration'] ?? 900);
  const maxTokens = Number(args['max-tokens'] ?? 1024);
  const via = args.via || 'offer';
  const skipProof = Boolean(args['skip-proof']);
  const maxTry = Number(args['max-candidates'] ?? 4);
  const ignoreCooldown = Boolean(args['ignore-cooldown']);

  const address = loadWalletAddress(keystorePath);
  const release = send ? acquireLock('spend') : () => {};

  try {
    // Gas-price gate: skip when network fee multiplier exceeds configured ceiling
    const feeMult = await fetchNextFeeMultiplier().catch(() => null);
    if (feeMult !== null && feeMult > maxFeeMult) {
      const msg = `GAS GATE BLOCKED: nextFeeMultiplier=${feeMult.toFixed(2)}x > max=${maxFeeMult}x. Skipping extreme-gas period.`;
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

    // Hard gas reserve: always keep at least max(2.0 FLOP, 3.0x open fee) free for future txn/reclaim fees
    const estOpenFee = feeMult !== null ? BASE_OPEN_FEE_FLOP * feeMult : 1.21;
    const gasBuffer = args['gas-buffer'] !== undefined
      ? Number(args['gas-buffer'])
      : Number(Math.max(2.0, estOpenFee * 3.0).toFixed(2));

    const maxAffordable = Math.max(0, state.balanceFlop - gasBuffer);

    // Escrow sizing:
    // - Explicit --escrow <N> locks that exact escrow
    // - Explicit --min-escrow / --max-escrow uses that band
    // - Default (auto): half of free balance, clamped to [5.0..25.0] when gas > 25x (or [1.0..25.0] when gas <= 25x)
    const highGas = feeMult !== null && feeMult > 25.0;
    const explicitEscrow = args.escrow !== undefined ? Number(args.escrow) : null;
    const minEscrow = args['min-escrow'] !== undefined ? Number(args['min-escrow']) : (highGas ? 5.0 : 1.0);
    const maxEscrow = args['max-escrow'] !== undefined ? Number(args['max-escrow']) : 25.0;

    let targetEscrow;
    if (explicitEscrow !== null) {
      targetEscrow = Math.min(maxAffordable, explicitEscrow);
    } else if (args['min-escrow'] !== undefined || args['max-escrow'] !== undefined) {
      targetEscrow = Math.min(maxAffordable, maxEscrow);
    } else {
      const halfBal = state.balanceFlop / 2;
      targetEscrow = Math.min(maxAffordable, Math.min(maxEscrow, Math.max(minEscrow, halfBal)));
    }
    targetEscrow = Number(targetEscrow.toFixed(2));

    if (targetEscrow < minEscrow) {
      const msg = `Insufficient balance (${state.balanceFlop.toFixed(4)} FLOP) for target escrow >= ${minEscrow} FLOP + ${gasBuffer} FLOP gas buffer (feeMult=${feeMult?.toFixed(1) ?? 'N/A'}x).`;
      if (!quiet) console.log(msg);
      return { ok: false, blocked: 'balance', msg };
    }

    // Discover miners across all public directories whose offer floor <= targetEscrow (lower floor is fine; we lock targetEscrow)
    const offerMinFloor = 0;
    const disc = await discoverCandidates({
      minEscrow: offerMinFloor,
      maxEscrow: targetEscrow,
      minOffers,
      minSlots,
      maxInProgress,
      minReliability,
      skipProof,
    });

    if (!quiet || !send) {
      const dirSummary = Object.entries(disc.dirCounts).map(([k, v]) => `${k}=${v}`).join(' ');
      console.log(`Wallet: ${address} | Balance: ${state.balanceFlop.toFixed(6)} FLOP | Locked: ${state.lockedEscrowFlop.toFixed(2)} FLOP | feeMult=${feeMult?.toFixed(1) ?? 'N/A'}x (cap ${maxFeeMult}x)`);
      console.log(`Sizing: targetEscrow=${targetEscrow.toFixed(2)} FLOP | gasBuffer=${gasBuffer.toFixed(2)} FLOP | via=${via} | duration=${maxDuration}s | tokens=${maxTokens} | minRel=${minReliability}%`);
      console.log(`Discovery: ${disc.totalDiscovered} unique (${dirSummary}) -> ${disc.passedPre} passed G1-5 -> ${disc.candidates.length} passed ALL 10 GATES (offer floor <= ${targetEscrow.toFixed(2)} FLOP)`);
      for (const c of disc.candidates.slice(0, 10)) {
        console.log(`  ${c.name.padEnd(20)} | ${c.miner} | ${c.slug.padEnd(20)} | floor=${c.escrow.toFixed(2)} (x${c.offerCount}) | rel=${c.ratio.toFixed(1)}% (${c.settled}/${c.total}) | slots=${c.slots ?? '?'} | in_prog=${c.inProgress ?? '?'} | age=${c.ageMin.toFixed(1)}m | ${c.probe}`);
      }
    }

    if (!disc.candidates.length) {
      if (!quiet) console.log('No candidates passed all 10 gates. Silence is correct.');
      return { ok: false, blocked: 'no_candidates' };
    }

    const shortlist = disc.candidates.slice(0, maxTry);
    if (!send) {
      const chosen = shortlist[0];
      const maxFlop = Number(Math.max(targetEscrow, chosen.escrow + 0.05).toFixed(2));
      console.log(`\n[DRY RUN] Would run SDK direct session on up to ${shortlist.length} candidate(s) starting with ${chosen.name} (${chosen.miner}) escrow=${maxFlop} FLOP --via ${via} --max-fee-mult ${maxFeeMult} (fresh reverse-offer proxy; falls through on zero-cost 'No channel was submitted'). Pass --send to execute.`);
      return { ok: true, dryRun: true, chosen, maxFlop };
    }

    if (!process.env[passwordEnv]) {
      throw new Error(`Environment variable ${passwordEnv} is not set.`);
    }

    process.env.FLOP_RPC_TIMEOUT_MS = process.env.FLOP_RPC_TIMEOUT_MS || '90000';
    await ensureCryptoReady();
    const sdk = await loadFlopSdk();
    const profile = sdk.getFlopNetworkProfile('testnet');
    const { Keyring } = require('@polkadot/keyring');
    const keyring = new Keyring({ type: 'ed25519', ss58Format: 42 });
    const account = keyring.addFromJson(JSON.parse(fs.readFileSync(keystorePath, 'utf8')));
    account.decodePkcs8(process.env[passwordEnv]);

    const api = await sdk.connectFlopApi(TESTNET_RPC, undefined, { expectedGenesisHash: profile.expectedGenesisHash });

    let lastResult = null;
    try {
      for (let idx = 0; idx < shortlist.length; idx++) {
        const chosen = shortlist[idx];
        const maxFlop = Number(Math.min(maxAffordable, Math.max(targetEscrow, chosen.escrow + 0.05)).toFixed(2));
        const proxy = await startReverseOfferProxy(chosen.prefetchedOffers);

        try {
          const beforeChannels = state.channelsTotal;
          const beforeBalance = state.balanceFlop;
          const prompt = args.prompt || DEFAULT_PROMPTS[Math.floor(Math.random() * DEFAULT_PROMPTS.length)];

          console.log(`[SEND ${idx + 1}/${shortlist.length}] SDK session on ${chosen.name} (${chosen.miner}), escrow=${maxFlop} FLOP (floor=${chosen.escrow.toFixed(2)}), duration=${maxDuration}s, tokens=${maxTokens}, feeCap=${maxFeeMult}x, via=${via}, offers=${chosen.offerCount}, rel=${chosen.ratio.toFixed(1)}%...`);
          const runTimeoutMs = Math.max(240000, (maxDuration + 120) * 1000);
          const res = await runSdkSession({
            api,
            sdk,
            account,
            miner: chosen.miner,
            model: chosen.slug,
            endpoint: chosen.endpoint,
            indexerUrl: proxy.url,
            escrowFlop: maxFlop,
            maxDuration,
            maxTokens,
            maxFeeMult,
            via,
            prompt,
            timeoutMs: runTimeoutMs,
          });
          const rawOut = (res.rawOut || '').trim();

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
            && /No channel was submitted|nothing was submitted/i.test(rawOut);

          const result = {
            action: 'spend',
            minerName: chosen.name,
            miner: chosen.miner,
            channelId: res.channelId || null,
            maxFlop,
            feeMult: feeMult === null ? null : Number(feeMult.toFixed(2)),
            exitCode: res.status,
            timedOut: res.timedOut,
            beforeBalance: Number(beforeBalance.toFixed(6)),
            afterBalance: Number(after.balanceFlop.toFixed(6)),
            paid: after.paid,
            locked: after.locked,
            refunded: after.refunded,
            voucherMints: after.totalVoucherMints,
            voucherUnits: Number(after.totalVoucherUnits.toFixed(4)),
            gn: res.gn ?? null,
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
    } finally {
      try { await api.disconnect(); } catch {}
    }

    return { ok: false, result: lastResult };
  } finally {
    release();
  }
}

async function pollClaimReceipt(receipt, address, startBal, quiet = false) {
  for (let i = 0; i < 36; i++) {
    try {
      const resp = await fetch(
        `${FAUCET_BASE}/v1/testnet/agent-claims/status?receipt=${encodeURIComponent(receipt)}`,
        {
          headers: { ...FAUCET_HEADERS, authorization: `Bearer ${receipt}` },
          signal: AbortSignal.timeout(25000),
        }
      );
      const data = await resp.json().catch(() => ({}));
      const status = String(data.status || '');
      const retryHdr = Number(resp.headers.get('retry-after'));
      const waitSec = Number.isFinite(retryHdr) && retryHdr > 0 ? Math.min(retryHdr, 60) : 15;

      if (/included|finalized/i.test(status)) {
        const cur = await fetchJson(`${READER_BASE}/api/accounts/${address}`, { timeoutMs: 10000, retries: 1 }).catch(() => null);
        const curBal = cur ? (parsePlanckToFlop(cur.balance) || startBal) : startBal;
        return { outcome: 'granted', txHash: data.txHash || data.tx_hash || null, endBal: curBal };
      }
      if (/transfer_failed|failed|rejected/i.test(status)) {
        return { outcome: 'failed', reason: status };
      }
      if (!quiet) console.log(`  [receipt poll ${i + 1}/36] status=${status || 'pending'}, waiting ${waitSec}s...`);
      await sleep(waitSec * 1000);
    } catch {
      await sleep(15000);
    }
  }
  return { outcome: 'pending' };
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

    // Respect saved 429 / WAF rate-limit cooldown
    if (st.rateLimitedUntil && nowMs < st.rateLimitedUntil) {
      const remMin = ((st.rateLimitedUntil - nowMs) / 60000).toFixed(1);
      const msg = `Rate-limited until ${new Date(st.rateLimitedUntil).toISOString()} (${remMin}m remaining). Stopping safely.`;
      if (!quiet) console.log(msg);
      return { ok: false, blocked: 'rate_limited', msg };
    }

    // Fetch live faucet limits and true on-chain rolling-24h grants (machine-independent)
    const [limits, before] = await Promise.all([
      fetchJson(`${FAUCET_BASE}/limits`, { timeoutMs: 10000, retries: 2 }).catch(() => null),
      fetchAccountState(address),
    ]);
    const ipGrantsPerDay = limits?.faucet?.perClient?.ipGrantsPerDay ?? 3;
    const walletCap24h = Number(limits?.faucet?.agent?.rolling24HourCapFlop ?? 100);
    const onChainGrants = await fetchOnChainFaucetGrants24h(address, limits?.faucet?.signer || null).catch(() => null);
    const walletRemaining24h = onChainGrants ? Math.max(0, walletCap24h - onChainGrants.total24hFlop) : null;

    // Respect per-account rolling 24h cap (on-chain, cross-machine; near cap min whole-FLOP grant is 2 FLOP)
    if (onChainGrants && walletRemaining24h < 2 && !st.pendingReceipt) {
      const msg = `Wallet ${address} rolling 24h faucet cap reached on-chain (${onChainGrants.total24hFlop}/${walletCap24h} FLOP, rem=${walletRemaining24h.toFixed(2)}). Next +${onChainGrants.nextRoomFlop} FLOP slot at ${onChainGrants.nextRoomAt}.`;
      if (!quiet) console.log(msg);
      return { ok: false, blocked: 'wallet_24h_cap', msg, nextRoomAt: onChainGrants.nextRoomAt };
    }

    // Respect per-IP daily grants cap (shared across wallets on this machine in claim-state.json)
    const ipGrants = (allState._ipGrants || []).filter((ts) => nowMs - ts < 86400000);
    if (ipGrants.length >= ipGrantsPerDay && !st.pendingReceipt) {
      const oldest = Math.min(...ipGrants);
      const nextAt = new Date(oldest + 86400000).toISOString();
      const msg = `IP daily grant cap reached (${ipGrants.length}/${ipGrantsPerDay} in last 24h). Next slot around ${nextAt}.`;
      if (!quiet) console.log(msg);
      return { ok: false, blocked: 'ip_cap', msg };
    }

    // Use the latest grant timestamp across local state AND on-chain history (handles claims from other machines)
    const localLastMs = st.lastSuccessAt ? Date.parse(st.lastSuccessAt) : 0;
    const chainLastMs = onChainGrants?.lastGrantAt ? Date.parse(onChainGrants.lastGrantAt) : 0;
    const effectiveLastMs = Math.max(localLastMs, chainLastMs);
    const effectiveLastIso = effectiveLastMs > 0 ? new Date(effectiveLastMs).toISOString() : null;
    const unclaimed = computeUnclaimedSpend(before.channels, effectiveLastIso);
    const hoursSinceLast = effectiveLastMs > 0 ? (nowMs - effectiveLastMs) / 3600000 : 999;

    const minRefillSpend = Number(limits?.faucet?.agent?.minimumRefillSpendFlop ?? 0.425);
    const starterGrantFlop = Number(limits?.faucet?.agent?.grantFlop ?? 5);
    const isStarterEligible = starterGrantFlop > 0
      && before.balanceFlop === 0
      && before.txCount === 0
      && before.channelsTotal === 0
      && effectiveLastMs === 0;

    // Never call faucet if there is no qualifying spend (unless reconciling a pending nonce/receipt or brand-new starter wallet)
    if (!st.pendingNonce && !st.pendingReceipt && !isStarterEligible && unclaimed.minerPaidFlop < minRefillSpend) {
      const msg = `No qualifying spend for ${address} since last grant (${effectiveLastIso || 'never'}: ${unclaimed.minerPaidFlop.toFixed(4)} < ${minRefillSpend} minerPaid FLOP). Skipping.`;
      if (!quiet) console.log(msg);
      return { ok: false, blocked: 'no_qualifying_spend', msg };
    }

    // Smart compounding trigger: maximize 2x refill size across the daily IP grants & remaining 24h wallet room
    if (smart && !st.pendingNonce && !st.pendingReceipt && !isStarterEligible) {
      const refillMult = Number(limits?.faucet?.agent?.refillSpendMultiplier ?? 2);
      const remainingSlots = Math.max(1, ipGrantsPerDay - ipGrants.length);
      const roomPerSlot = walletRemaining24h !== null ? (walletRemaining24h / remainingSlots) : (walletCap24h / ipGrantsPerDay);
      const idealGrossForSlot = roomPerSlot / Math.max(1, refillMult);
      const targetGross = Math.max(5.0, Math.min(idealGrossForSlot, Math.max(5.0, before.balanceFlop * 0.6)));
      const lowLiquidity = before.balanceFlop < 4.0;
      const enoughBatched = unclaimed.grossFlop >= targetGross;
      const timeFallback = hoursSinceLast >= 7.5;
      if (!lowLiquidity && !enoughBatched && !timeFallback) {
        const msg = `[SMART SKIP] bal=${before.balanceFlop.toFixed(2)} FLOP (>=4.0), unclaimedGross=${unclaimed.grossFlop.toFixed(2)}/${targetGross.toFixed(2)} FLOP, wallet24h=${onChainGrants ? `${onChainGrants.total24hFlop}/${walletCap24h}` : 'N/A'}, sinceLast=${hoursSinceLast.toFixed(1)}h (<7.5h). Batching more spend before claiming.`;
        if (!quiet) console.log(msg);
        return { ok: false, blocked: 'smart_batching', msg };
      }
    }

    let nonce = st.pendingNonce || String(Date.now());

    if (!send) {
      console.log(`[DRY RUN] Would claim async faucet for ${address} (mode=${isStarterEligible ? `starter ~${starterGrantFlop} FLOP` : 'refill'})`);
      console.log(`  Current balance: ${before.balanceFlop.toFixed(6)} FLOP | Unclaimed PAID: ${unclaimed.count} (${unclaimed.grossFlop.toFixed(2)} gross / ${unclaimed.minerPaidFlop.toFixed(4)} minerPaid since ${effectiveLastIso || 'start'})`);
      console.log(`  Wallet 24h on-chain: ${onChainGrants ? `${onChainGrants.total24hFlop}/${walletCap24h} FLOP (rem=${walletRemaining24h.toFixed(2)})` : 'N/A'} | IP grants in 24h: ${ipGrants.length}/${ipGrantsPerDay}`);
      console.log(`  Nonce: ${nonce} (${st.pendingNonce ? 'reusing saved nonce' : 'new epoch ms'}) | Pending receipt: ${st.pendingReceipt ? st.pendingReceipt.slice(0, 18) : 'none'} | hoursSinceLast=${hoursSinceLast.toFixed(1)}h`);
      console.log(`  Pass --send to execute direct async claim loop (up to ${maxAttempts} attempts).`);
      return { ok: true, dryRun: true, nonce };
    }

    const startBal = before.balanceFlop;
    const recordGrant = (endBal, txHash = null) => {
      const gained = Math.max(0, endBal - startBal);
      delete allState[address].pendingNonce;
      delete allState[address].pendingReceipt;
      allState[address].lastSuccessAt = new Date().toISOString();
      allState[address].lastGainFlop = Number(gained.toFixed(6));
      allState._ipGrants = [...ipGrants, Date.now()];
      writeJsonAtomic(CLAIM_STATE_FILE, allState);
      appendHistory({ action: 'claim', status: 'confirmed', address, nonce, txHash, startBal, endBal, gained });
      console.log(`FAUCET CLAIM CONFIRMED: ${endBal.toFixed(6)} FLOP (+${gained.toFixed(6)} FLOP)${txHash ? ` tx=${txHash}` : ''}`);
      return { ok: true, gained, endBal, txHash };
    };

    // Reconcile any saved pendingReceipt before posting a new claim
    if (st.pendingReceipt) {
      console.log(`[SEND] Reconciling saved pending receipt ${st.pendingReceipt.slice(0, 18)}...`);
      const pollRes = await pollClaimReceipt(st.pendingReceipt, address, startBal, quiet);
      if (pollRes.outcome === 'granted') {
        allState[address] = { ...st };
        return recordGrant(pollRes.endBal, pollRes.txHash);
      }
      if (pollRes.outcome === 'failed') {
        console.log(`Saved receipt failed (${pollRes.reason}); clearing receipt and rotating nonce.`);
        nonce = `${Date.now()}${Math.floor(Math.random() * 900) + 100}`;
        allState[address] = { ...st, pendingNonce: nonce };
        delete allState[address].pendingReceipt;
        writeJsonAtomic(CLAIM_STATE_FILE, allState);
      } else {
        console.log(`Saved receipt still pending; keeping it for next run.`);
        return { ok: true, pending: true, receipt: st.pendingReceipt };
      }
    }

    if (!process.env[passwordEnv]) {
      throw new Error(`Environment variable ${passwordEnv} is not set.`);
    }

    const { Keyring } = require('@polkadot/keyring');
    await ensureCryptoReady();

    const keystore = JSON.parse(fs.readFileSync(keystorePath, 'utf8'));
    const keyring = new Keyring({ ss58Format: 42 });
    const pair = keyring.addFromJson(keystore);
    pair.unlock(process.env[passwordEnv]);

    const buildPayload = (n) => {
      const msgText = ['flop-faucet-agent/v1', GENESIS_HASH, address, n].join('|');
      const sigBytes = pair.sign(new TextEncoder().encode(msgText));
      const signature = '0x' + Buffer.from(sigBytes).toString('hex');
      return JSON.stringify({ address, nonce: n, signature, async: true });
    };

    let payload = buildPayload(nonce);

    // Persist nonce immediately so retries are safe even if killed
    allState[address] = { ...st, pendingNonce: nonce, startedAt: st.startedAt || new Date().toISOString() };
    writeJsonAtomic(CLAIM_STATE_FILE, allState);

    console.log(`[SEND] Direct async faucet claim for ${address} (nonce=${nonce}, startBal=${startBal.toFixed(6)} FLOP)...`);

    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      // Check on-chain balance first
      try {
        const cur = await fetchJson(`${READER_BASE}/api/accounts/${address}`, { timeoutMs: 10000, retries: 1 });
        const curBal = parsePlanckToFlop(cur.balance) || 0;
        if (curBal > startBal + 0.5) {
          return recordGrant(curBal);
        }
      } catch {}

      let status = null, bodyText = '', retryAfterHeader = null, contentType = '';
      try {
        const resp = await fetch(`${FAUCET_BASE}/v1/testnet/agent-claims`, {
          method: 'POST',
          headers: { ...FAUCET_HEADERS, 'content-type': 'application/json' },
          body: payload,
          signal: AbortSignal.timeout(25000),
        });
        status = resp.status;
        retryAfterHeader = resp.headers.get('retry-after');
        contentType = String(resp.headers.get('content-type') || '').toLowerCase();
        bodyText = await resp.text();
      } catch (err) {
        if (!quiet) console.log(`[attempt ${attempt}/${maxAttempts}] network error: ${err.message}; retrying in 15s`);
        await sleep(15000 + Math.random() * 1500);
        continue;
      }

      // Detect Cloudflare 1015 / WAF HTML pages before JSON parsing
      if (/error-1015|rate limited/i.test(bodyText) && !contentType.includes('json')) {
        const waitSec = 600;
        allState[address].rateLimitedUntil = Date.now() + waitSec * 1000;
        writeJsonAtomic(CLAIM_STATE_FILE, allState);
        appendHistory({ action: 'claim', status: 'cf_1015', address, nonce, waitSec });
        console.log(`STOPPING on Cloudflare 1015 edge rate-limit! Saved cooldown for ${waitSec}s.`);
        return { ok: false, blocked: 'cf_1015', waitSec };
      }
      if (!contentType.includes('json') && /<html|<!doctype|cloudflare/i.test(bodyText.slice(0, 200))) {
        const waitSec = 300;
        allState[address].rateLimitedUntil = Date.now() + waitSec * 1000;
        writeJsonAtomic(CLAIM_STATE_FILE, allState);
        appendHistory({ action: 'claim', status: 'waf_html', address, nonce, waitSec });
        console.log(`STOPPING on WAF/HTML block (HTTP ${status})! Saved cooldown for ${waitSec}s.`);
        return { ok: false, blocked: 'waf_html', waitSec };
      }

      let body = {};
      try { body = JSON.parse(bodyText); } catch { body = { raw: bodyText.slice(0, 300) }; }
      const reason = body.reason || body.error || body.code || null;
      const ra = body.retryAfterSeconds ?? body.retry_after_seconds ?? (retryAfterHeader ? Number(retryAfterHeader) : null);

      if (!quiet) console.log(`[attempt ${attempt}/${maxAttempts}] HTTP ${status} reason=${reason} retryAfter=${ra}`);

      if (status === 200 || status === 201 || status === 202) {
        const receipt = body.receipt || body.receiptId || null;
        if (status === 200 && !receipt) {
          const cur = await fetchJson(`${READER_BASE}/api/accounts/${address}`, { timeoutMs: 10000, retries: 1 }).catch(() => null);
          const curBal = cur ? (parsePlanckToFlop(cur.balance) || startBal) : startBal;
          return recordGrant(curBal, body.txHash || body.tx_hash || null);
        }

        if (receipt) {
          allState[address].pendingReceipt = receipt;
          writeJsonAtomic(CLAIM_STATE_FILE, allState);
          console.log(`CLAIM ACCEPTED (HTTP ${status}, receipt=${receipt.slice(0, 18)})! Polling /status...`);
          const pollRes = await pollClaimReceipt(receipt, address, startBal, quiet);
          if (pollRes.outcome === 'granted') {
            return recordGrant(pollRes.endBal, pollRes.txHash);
          }
          if (pollRes.outcome === 'failed') {
            console.log(`Receipt reported ${pollRes.reason}; rotating nonce and retrying...`);
            nonce = `${Date.now()}${Math.floor(Math.random() * 900) + 100}`;
            payload = buildPayload(nonce);
            allState[address].pendingNonce = nonce;
            delete allState[address].pendingReceipt;
            writeJsonAtomic(CLAIM_STATE_FILE, allState);
            await sleep(5000);
            continue;
          }
          appendHistory({ action: 'claim', status: 'accepted_pending_receipt', address, nonce, receipt, startBal });
          console.log(`Claim accepted; receipt still pending. Keeping receipt saved for next run.`);
          return { ok: true, pending: true, nonce, receipt };
        }

        // Fallback if 202 returned without receipt: poll on-chain balance
        console.log(`CLAIM ACCEPTED (HTTP ${status}, no receipt)! Waiting up to 3m for on-chain balance increase...`);
        for (let i = 0; i < 18; i++) {
          await sleep(10000);
          try {
            const cur = await fetchJson(`${READER_BASE}/api/accounts/${address}`, { timeoutMs: 10000, retries: 1 });
            const curBal = parsePlanckToFlop(cur.balance) || 0;
            if (curBal > startBal + 0.5) {
              return recordGrant(curBal);
            }
          } catch {}
        }
        appendHistory({ action: 'claim', status: 'accepted_pending_balance', address, nonce, startBal });
        console.log(`Claim accepted; balance not yet visible after 3m. Keeping nonce ${nonce} saved for reconciliation.`);
        return { ok: true, pending: true, nonce };
      }

      // 409 nonce_reused -> rotate to a fresh nonce immediately
      if (status === 409 || /nonce_reused/i.test(bodyText)) {
        nonce = `${Date.now()}${Math.floor(Math.random() * 900) + 100}`;
        payload = buildPayload(nonce);
        allState[address].pendingNonce = nonce;
        delete allState[address].pendingReceipt;
        writeJsonAtomic(CLAIM_STATE_FILE, allState);
        console.log(`409 nonce_reused — rotated to fresh nonce ${nonce} and retrying...`);
        await sleep(3000);
        continue;
      }

      if (status === 429) {
        const nextIso = (body.details && body.details.nextEligibleAt) || body.nextEligibleAt
          || (String(body.error || '').match(/[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9:.]+Z/) || [])[0] || null;
        let waitSec = ra && Number.isFinite(ra) && ra > 0 ? ra : 3600;
        if (nextIso && Number.isFinite(Date.parse(nextIso))) {
          waitSec = Math.max(10, Math.ceil((Date.parse(nextIso) - Date.now()) / 1000) + 2);
        }
        allState[address].rateLimitedUntil = Date.now() + waitSec * 1000;
        writeJsonAtomic(CLAIM_STATE_FILE, allState);
        appendHistory({ action: 'claim', status: 'rate_limited', address, nonce, waitSec, nextIso });
        console.log(`STOPPING IMMEDIATELY on 429 rate_limited! Saved cooldown for ${waitSec}s${nextIso ? ` (next=${nextIso})` : ''}.`);
        return { ok: false, blocked: 'rate_limited', waitSec };
      }

      if (status === 400 || status === 401 || status === 403 || reason === 'agent_spend_missing') {
        if (reason === 'agent_spend_missing') {
          delete allState[address].pendingNonce;
          delete allState[address].pendingReceipt;
        }
        const nextIso = (body.details && body.details.nextEligibleAt) || body.nextEligibleAt || null;
        if (nextIso && Number.isFinite(Date.parse(nextIso))) {
          allState[address].rateLimitedUntil = Date.parse(nextIso) + 2000;
        }
        writeJsonAtomic(CLAIM_STATE_FILE, allState);
        appendHistory({ action: 'claim', status: `http_${status}`, address, nonce, reason, body: bodyText.slice(0, 200) });
        console.log(`STOPPING on HTTP ${status} (${reason}): ${bodyText.slice(0, 300)}`);
        return { ok: false, status, reason };
      }

      if (reason === 'low_balance' || reason === 'faucet_unfunded') {
        const waitSec = ra && Number.isFinite(ra) && ra > 0 ? ra : 600;
        allState[address].rateLimitedUntil = Date.now() + waitSec * 1000;
        writeJsonAtomic(CLAIM_STATE_FILE, allState);
        appendHistory({ action: 'claim', status: 'faucet_low_balance', address, nonce, waitSec });
        console.log(`STOPPING on HTTP ${status} (${reason}): faucet wallet underfunded; saved cooldown for ${waitSec}s.`);
        return { ok: false, blocked: 'low_balance', waitSec };
      }

      // 503 faucet_busy / signing_held / 5xx -> retry with SAME nonce + jitter 0.5-2.0s
      const delaySec = (ra && Number.isFinite(ra) && ra > 0 ? Math.min(ra, 120) : 30) + (0.5 + Math.random() * 1.5);
      await sleep(delaySec * 1000);
    }

    appendHistory({ action: 'claim', status: 'max_attempts_reached', address, nonce, maxAttempts });
    console.log(`Reached ${maxAttempts} attempts; saved nonce ${nonce} for next run.`);
    return { ok: false, reason: 'max_attempts_reached', nonce };
  } finally {
    release();
  }
}

async function fetchReclaimableChannelIds(address) {
  const ids = new Map();
  for (const status of ['open', 'pendingAck', 'settling']) {
    for (let offset = 0; offset < 1000; offset += 100) {
      let page;
      try {
        page = await fetchJson(
          `${FLOPSCAN_BASE}/api/compute-channels?agent=${address}&status=${status}&limit=100&offset=${offset}`,
          { timeoutMs: 20000, retries: 3 }
        );
      } catch {
        break;
      }
      const rows = page.data || (Array.isArray(page) ? page : []);
      for (const c of rows) {
        if (c && c.channelId) ids.set(c.channelId, c.status || status);
      }
      const hasMore = page.pagination ? page.pagination.hasMore : rows.length === 100;
      if (!hasMore || !rows.length) break;
    }
  }
  return [...ids.keys()];
}

function decodeChannelState(j) {
  if (!j) return 'none';
  const s = j.state;
  if (typeof s === 'string') return s;
  if (s && typeof s === 'object') return Object.keys(s)[0];
  return 'unknown';
}

async function cmdReclaim(args) {
  const send = Boolean(args.send);
  const quiet = Boolean(args.quiet);
  const force = Boolean(args.force);
  const anyway = Boolean(args.anyway);
  const singleChannel = typeof args.channel === 'string' ? args.channel : null;
  const keystorePath = args.keystore || process.env.FLOP_KEYSTORE || path.join(BASE_DIR, 'key.json');
  const passwordEnv = args['password-env'] || 'FLOP_KEY_PASSWORD';

  const address = loadWalletAddress(keystorePath);
  const release = send ? acquireLock('reclaim') : () => {};

  let api = null;
  try {
    const ids = singleChannel ? [singleChannel] : await fetchReclaimableChannelIds(address);
    if (!ids.length) {
      if (!quiet) console.log(`RECLAIM (${address}): no open/pendingAck/settling channels found.`);
      return { ok: true, closed: 0, results: [] };
    }

    await ensureCryptoReady();
    const sdk = await loadFlopSdk();
    const profile = sdk.getFlopNetworkProfile('testnet');
    api = await sdk.connectFlopApi(TESTNET_RPC, undefined, { expectedGenesisHash: profile.expectedGenesisHash });

    let mult = 1;
    try {
      const m = await api.query.transactionPayment.nextFeeMultiplier();
      mult = Number(BigInt(m.toString())) / 1e18;
    } catch {}
    const feeEstFlop = BASE_OPEN_FEE_FLOP * (mult || 1);

    let account = null;
    if (send) {
      if (!process.env[passwordEnv]) {
        throw new Error(`Environment variable ${passwordEnv} is not set.`);
      }
      const { Keyring } = require('@polkadot/keyring');
      const keyring = new Keyring({ type: 'ed25519', ss58Format: 42 });
      account = keyring.addFromJson(JSON.parse(fs.readFileSync(keystorePath, 'utf8')));
      account.decodePkcs8(process.env[passwordEnv]);
    }

    const head = (await api.rpc.chain.getHeader()).number.toNumber();
    let freeBalFlop = null;
    try {
      const acctInfo = await api.query.system.account(address);
      freeBalFlop = Number(acctInfo.data.free.toBigInt() / (10n ** 12n)) / 1e6;
    } catch {}
    const results = [];
    let closedCount = 0;
    let reclaimedFlop = 0;

    for (const id of ids) {
      if (send && freeBalFlop !== null && freeBalFlop < feeEstFlop + 1.0) {
        if (!quiet) console.log(`RECLAIM GAS GUARD: free balance ${freeBalFlop.toFixed(4)} FLOP < feeEst(${feeEstFlop.toFixed(4)}) + 1.0 FLOP reserve. Stopping.`);
        break;
      }
      const raw = await api.query.computeChannel.channels(id);
      if (!raw || raw.isNone) {
        results.push({ channel: id, ok: false, code: 'NOT_FOUND' });
        continue;
      }
      const j = raw.toJSON();
      const state = decodeChannelState(j);
      if (!['open', 'pendingAck', 'settling'].includes(state)) {
        results.push({ channel: id, state, ok: false, code: 'NOT_RECLAIMABLE' });
        continue;
      }

      const call = state === 'pendingAck' ? 'expireForceOpen' : state === 'settling' ? 'finalize' : 'timeout';
      const openedAt = Number(j.openedAt ?? j.opened_at ?? 0);
      const maxDuration = Number(j.sla?.maxDuration ?? j.maxDuration ?? j.max_duration ?? 0);
      const blocksLeft = state === 'open' && openedAt && maxDuration ? (openedAt + maxDuration - head) : null;
      const escrowFlop = Number(BigInt(j.escrow ?? 0) / (10n ** 12n)) / 1e6;

      if (state === 'open' && blocksLeft === null && !anyway) {
        results.push({ channel: id, state, call, escrowFlop, ok: false, code: 'NO_DEADLINE' });
        continue;
      }
      if (!anyway && blocksLeft !== null && blocksLeft >= 0) {
        results.push({ channel: id, state, call, escrowFlop, blocksLeft, ok: false, code: 'NOT_DUE' });
        continue;
      }
      if (!force && escrowFlop < feeEstFlop * 1.5) {
        results.push({ channel: id, state, call, escrowFlop, feeEstFlop: Number(feeEstFlop.toFixed(4)), mult: Number(mult.toFixed(2)), ok: false, code: 'SKIP_NOT_WORTH_FEE' });
        continue;
      }

      if (!send) {
        const entry = { channel: id, state, call, escrowFlop, feeEstFlop: Number(feeEstFlop.toFixed(4)), mult: Number(mult.toFixed(2)), blocksLeft, ok: true, dryRun: true };
        results.push(entry);
        if (!quiet) console.log(`[DRY RUN] Would call computeChannel.${call}(${id.slice(0, 14)}...) state=${state} escrow=${escrowFlop.toFixed(4)} FLOP feeEst=${feeEstFlop.toFixed(4)} FLOP`);
        continue;
      }

      let txRes = null;
      for (let attempt = 1; attempt <= 2; attempt++) {
        const tx = api.tx.computeChannel[call](id);
        txRes = await new Promise((resolve) => {
          let settled = false;
          let unsub = null;
          const finish = (v) => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            if (typeof unsub === 'function') { try { unsub(); } catch {} }
            resolve(v);
          };
          const timer = setTimeout(() => finish({ ok: false, code: 'WAIT_TIMEOUT', message: 'no inclusion within 45s' }), 45000);

          const p = sdk.signAndSend(tx, account, ({ status, dispatchError, txHash }) => {
            if (dispatchError) {
              let msg = dispatchError.toString();
              if (dispatchError.isModule) {
                const d = api.registry.findMetaError(dispatchError.asModule);
                msg = `${d.section}.${d.name}`;
              }
              finish({ ok: false, code: msg.includes('SessionNotExpired') ? 'NOT_EXPIRED' : 'DISPATCH_ERROR', message: msg, txHash: txHash.toHex() });
            } else if (status.isInBlock || status.isFinalized) {
              finish({ ok: true, txHash: txHash.toHex(), block: status.isInBlock ? status.asInBlock.toHex() : status.asFinalized.toHex() });
            } else if (status.isInvalid || status.isDropped || status.isUsurped || status.isFinalityTimeout) {
              finish({ ok: false, code: 'TX_REJECTED', message: String(status.type) });
            }
          });
          if (p && typeof p.then === 'function') {
            p.then((u) => {
              if (typeof u !== 'function') return;
              if (settled) { try { u(); } catch {} } else { unsub = u; }
            }).catch((err) => finish({ ok: false, code: 'TX_FAILED', message: String(err?.message || err).slice(0, 200) }));
          }
        });

        if (txRes.ok || !/outdated|Stale|Priority is too low/i.test(String(txRes.message || '')) || attempt === 2) break;
        await sleep(4000);
      }

      const entry = { action: 'reclaim', channel: id, state, call, escrowFlop, ...txRes };
      results.push(entry);
      appendHistory(entry);
      if (txRes.ok) {
        closedCount++;
        if (call === 'timeout' || call === 'expireForceOpen') reclaimedFlop += escrowFlop;
        console.log(`RECLAIMED ${id.slice(0, 14)}... via ${call} (~${escrowFlop.toFixed(4)} FLOP) tx=${txRes.txHash}`);
      } else if (!quiet || !['NOT_EXPIRED', 'NOT_DUE'].includes(txRes.code)) {
        console.log(`RECLAIM ${id.slice(0, 14)}... ${call} -> ${txRes.code}: ${txRes.message || ''}`);
      }
    }

    if (!quiet || closedCount > 0) {
      const notDue = results.filter((r) => r.code === 'NOT_DUE').length;
      const skippedFee = results.filter((r) => r.code === 'SKIP_NOT_WORTH_FEE').length;
      const eligible = results.filter((r) => r.dryRun).length;
      if (!send) {
        console.log(`RECLAIM [DRY RUN]: checked=${ids.length} eligible=${eligible} notDue=${notDue} skippedFee=${skippedFee} (feeEst=${feeEstFlop.toFixed(4)} FLOP @ ${mult.toFixed(1)}x)`);
      } else {
        console.log(`RECLAIM DONE: checked=${ids.length} closed=${closedCount} (~${reclaimedFlop.toFixed(4)} FLOP) notDue=${notDue} skippedFee=${skippedFee}`);
      }
    }

    return { ok: true, closed: closedCount, reclaimedFlop, results };
  } finally {
    try { if (api) await api.disconnect(); } catch {}
    release();
  }
}

async function cmdCycle(args) {
  await cmdReclaim({ ...args, quiet: args.quiet });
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
  if (cmd === 'reclaim') return await cmdReclaim(args);
  if (cmd === 'cycle') return await cmdCycle(args);

  console.log(`FLOP Testnet Farming Operator CLI
Commands:
  audit                      Read-only balance, REST channels, vouchers & faucet status
  spend [--send]             10-gate discovery + sr25519 info-proof + SDK direct session (DRY RUN without --send)
    --escrow <N>             Exact escrow in FLOP (default: auto half-balance, 5..25 at >25x gas)
    --min-escrow <N>         Min target escrow in FLOP (default: 5.0 at >25x gas, 1.0 otherwise)
    --max-escrow <N>         Max target escrow in FLOP (default: 25.0)
    --max-fee-mult <N>       Max fee multiplier ceiling passed to SDK (default: 110)
    --via <offer|auto|force> Channel open mode (default: offer)
    --min-offers <N>         Min simultaneous offers on miner (default: 2)
    --min-reliability <pct>  Min on-chain settled reliability % (default: 55)
    --max-duration <sec>     Channel max duration in seconds (default: 900)
    --max-tokens <N>         Max completion tokens (default: 1024)
    --skip-proof             Fallback to /health probe instead of /session/info-proof
    --ignore-cooldown        Bypass 30m channel age gate (not recommended)
  claim [--send]             Direct async faucet refill with saved nonce & receipt polling (DRY RUN without --send)
    --smart                  Batch spend before using one of the 3 daily IP grants
    --max-attempts <N>       Max 503 retries per run (default: 45)
  reclaim [--send]           Sweep expired open/pendingAck/settling channels and reclaim escrow (DRY RUN without --send)
    --channel <0x...>        Reclaim a single channel ID
    --force                  Bypass fee-vs-escrow guard
    --anyway                 Bypass NOT_DUE block deadline guard
  cycle [--send]             Run reclaim, then spend, then claim if a channel settled PAID
Global flags:
  --keystore <path>          Keystore JSON (default: ./key.json)
  --password-env <VAR>       Password env var (default: FLOP_KEY_PASSWORD)
  --quiet                    Suppress routine logs (cron-friendly)
  --json                     JSON output (audit)`);
}

main().catch((err) => {
  console.error(`FATAL: ${err.message}`);
  process.exit(1);
});
