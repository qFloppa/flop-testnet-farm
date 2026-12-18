# FLOP Testnet Farming Toolkit

Automated, retryable, DRY-RUN-by-default operator toolkit for FLOP Testnet inference farming and async faucet refills.

## Key Features & Findings Baked In
1. **Multi-Directory Miner Discovery + Per-Miner Offer Join:** Aggregates and deduplicates miners across all 5 public directories (`flopmesh`, `tensormesh`, `outcrop`, `sslip`, `hayes`), then queries `mailbox.testnet.flop.network/api/session-offers?miner=<SS58>&limit=10` for on-chain reliability and live signed offers. Ranks by highest 5% reliability tier, then larger model (`32b > 14b > 8b > 4b` for higher `Gn` voucher yield).
2. **Direct `@flop-labs/sdk` Session + Fresh Reverse-Offer Proxy:** Calls `runDirectSession` directly (bypassing the CLI's hardcoded `50x` fee ceiling via `maxFeeMultiplierRaw`) through an ephemeral local HTTP proxy (`indexerUrl`) that reverses live offers so we grab the newest offer instead of colliding on `offers[0]`. Requires `--min-offers 2` by default and falls through up to 4 candidates only on zero-cost `"No channel was submitted"` misses.
3. **Live On-Chain Gas Gate (`--max-fee-mult`, default `110x`) + Dynamic Escrow Sizing:** Queries `transactionPayment.nextFeeMultiplier` over HTTPS JSON-RPC (~300ms). Dynamically reserves `~2.1x` open fee as a gas buffer (`0.65 FLOP` floor) and sizes escrow to **half your free balance** (`5–25 FLOP` when gas > `25x`, `1–25 FLOP` otherwise) so flat gas fees stay low relative to escrow and `2x` faucet refills compound.
4. **Tightened 10-Gate Filter + Cryptographic `info-proof` Probe + 60m Per-Miner Cooldown:** Defaults to the calibrated `1.0–2.0 FLOP` band, requires `slots >= 5`, `in_progress <= 20`, reliability `>= 55%`, `recentPaidSettlementAt <= 30m`, cryptographic sr25519 `/session/info-proof` + `/session/offer` `200` liveness check, `LOCKED < 6.0 FLOP`, `>= 30m` cooldown after a `LOCKED` channel (`>= 3m` after `PAID`), and puts miners hitting `MinerCapacityFullyReserved` or `LOCKED` on a 60m cooldown (`state/miner-cooldown.json`). Sessions default to `--max-duration 900` and `--max-tokens 1024`.
5. **Automated Escrow Reclaim (`reclaim`):** Sweeps `open`, `pendingAck`, and `settling` channels via `@flop-labs/sdk` and submits `computeChannel.timeout`, `expireForceOpen`, or `finalize` with `NOT_DUE` deadline and fee-vs-escrow guards.
6. **Smart Direct Async Faucet Claim (`claim --smart`):** Signs `flop-faucet-agent/v1|<genesisHash>|<SS58>|<nonce>` directly via `@polkadot/keyring`, POSTs to `/v1/testnet/agent-claims` (`async: true`), polls `202` receipts via `/status`, rotates nonces on `409 nonce_reused`, handles Cloudflare 1015 / WAF blocks, detects live egress IP changes via `faucet.flop.network/cdn-cgi/trace` so direct IP swaps automatically get a fresh 3/day bucket, and persists pending nonces/receipts, `429` cooldowns (`nextEligibleAt`), and rolling 24h per-IP/proxy grants (`3/day`) in `state/claim-state.json`.
7. **Automatic Multi-Wallet Round-Robin Rotation & Per-Wallet Proxies:** Auto-discovers `key.json` followed by numbered sibling keystores (`2.json`, `3.json`, ..., or explicit `FLOP_KEYSTORES` / `--keystores`). Whenever the primary wallet (`key.json`) hits its rolling 24h on-chain faucet cap (`100/100 FLOP`, `< 2 FLOP` remaining), `spend` and `claim` round-robin through the overflow wallets (`2.json` spend + faucet claim -> `3.json` spend + faucet claim -> back to `2.json` -> ..., persisted in `state/rotation-state.json`) and switch back to `key.json` as soon as its 24h room reopens. Each wallet can use its own proxy (`proxies.txt`, `proxies.json`, `FLOP_PROXIES`, `FLOP_PROXY_1..N`, or `--proxies`) with independent per-proxy 24h IP grant tracking (`3/day`) and cooldowns. `reclaim` always sweeps expired channels across all configured wallets, and `proxy-check` tests each wallet's exit IP and faucet reachability.

## Setup

```bash
cp .env.example .env
chmod 600 .env
# Edit .env and set FLOP_KEY_PASSWORD and FLOP_KEYSTORE
```

## Usage

```bash
# 1. Read-only audit (balance, live feeMult, REST channels, vouchers, faucet)
node flop-farm.cjs audit

# 2. Spend — DRY RUN (default, 0 transactions) / LIVE
node flop-farm.cjs spend
node flop-farm.cjs spend --send

# Optional spend flags:
#   --escrow 5.0 --min-escrow 5.0 --max-escrow 25.0 --min-offers 2 --min-slots 5
#   --max-in-progress 20 --max-fee-mult 110 --via offer
#   --max-duration 900 --max-tokens 1024

# 3. Async Faucet Claim — DRY RUN / LIVE / SMART
node flop-farm.cjs claim --smart
node flop-farm.cjs claim --send --smart

# 4. Escrow Reclaim — DRY RUN / LIVE
node flop-farm.cjs reclaim
node flop-farm.cjs reclaim --send

# 5. Full cycle (reclaim -> spend -> verify PAID -> claim)
node flop-farm.cjs cycle --send
```

## Cron / Systemd Schedule

```cron
# FLOP Testnet Farming (single shooter per BUG 3 via flock)
*/5 * * * * /home/ubuntu/flop-testnet-farm/cron-run.sh spend --send --quiet
*/5 * * * * /home/ubuntu/flop-testnet-farm/cron-run.sh reclaim --send --quiet
*/15 * * * * /home/ubuntu/flop-testnet-farm/cron-run.sh claim --send --smart --quiet
0 */6 * * * /home/ubuntu/flop-testnet-farm/cron-run.sh audit
```

`cron-run.sh` spawns detached `flock -n` workers (`900s` timeout for `spend`/`audit`, `1500s` for `claim`) and writes daily logs to `logs/`.

## Files
* `flop-farm.cjs` — Main operator CLI (`audit`, `spend`, `claim`, `cycle`)
* `cron-run.sh` — Detached `flock` + bounded timeout cron wrapper
* `.env.example` — Environment template (keep real `.env` and `key.json` gitignored!)
* `state/` *(gitignored)* — `claim-state.json`, `miner-cooldown.json`, `history.jsonl`, locks
* `logs/` *(gitignored)* — Daily cron logs
