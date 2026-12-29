# FLOP Testnet Farming Toolkit

Automated, retryable, DRY-RUN-by-default operator toolkit for FLOP Testnet inference farming and async faucet refills.

## Key Features & Findings Baked In
1. **Multi-Directory Miner Discovery (6 Directories) + Multi-Indexer Offer Join:** Aggregates and deduplicates miners across 6 public directories (`flopmesh`, `gpupark`, `tensormesh`, `outcrop`, `sslip`, `hayes`), queries `mailbox.testnet.flop.network/api/session-offers` with per-directory indexer fallback (including full-list local filter fallback), and ranks by **Tier-1 live settlement health** (`>=90%` last 50 & `0` timeouts in last 10, 8m cache), then larger model (`32b > 14b > 8b > 4b` for higher `Gn` voucher yield), then lowest queue (`in_progress`) and longer offer duration.
2. **15-Turn Growing-Context Direct Session Engine (`@flop-labs/sdk` `ChannelSession`) + Per-Turn Checkpoint & Resume:** Opens one channel via fresh direct `/session/offer` (or `forceOpen` with `maxTurns >= turns` and `--max-duration 10800`), runs `--turns 15` growing-context turns with **actual ≥900-word technical prompts per turn** (`--max-tokens 1024`), sliding-window context guard (`--max-context-chars 78000`, also honoring miner `contextLength`), in-place retries on transient errors, and **per-turn durable checkpoints (`state/checkpoints/`)** so interrupted open channels automatically resume from the last verified Merkle accumulator leaf instead of opening a new channel. Retries **cooperative close ONLY** (never falling back to `force_settle`) and verifies settlement on-chain via voucher mint delta (`voucherDelta / 2e-8 = verified aggregateGn`).
3. **PublicNode + Official RPC Failover + Live Gas Gate (`--max-fee-mult`, default `110x`) + Compute-First Escrow Sizing:** Rotates `flop-testnet-rpc.publicnode.com` and `testnet.flop.network` (HTTP + WS) with `@polkadot/api` transient `unhandledRejection` crash guards. Sizes each channel to **`max(0.50, minerFloor + 0.05)`** (`0.50–1.50 FLOP` default) because Dec 17+ vouchers follow `min(escrow, Gn * 2e-8)` and `0.50 FLOP` (`0.425` minerPaid) is the exact minimum for `+10 FLOP` faucet refills.
4. **Tightened Gate Filter + Cryptographic `info-proof` Probe + Per-Miner Cooldown:** Requires `maxTurns >= 2`, `maxDuration >= 1200` blocks, `slots >= 5`, `in_progress <= 40` (soft-sorted by lowest queue), reliability `>= 55%`, live winrate `>= 55%`, cryptographic sr25519 `/session/info-proof` + `/session/offer` `200` liveness check, `LOCKED (12h) < 6.0 FLOP`, and escalating cooldowns on `MinerCapacityFullyReserved` / `LOCKED` (`state/miner-cooldown.json`).
5. **Automated Escrow Reclaim (`reclaim`) + Permissionless Sponsor-Rescue:** Sweeps `open`, `pendingAck`, and `settling` channels via `@flop-labs/sdk` and submits `computeChannel.timeout`, `expireForceOpen`, or `finalize` with `NOT_DUE` deadline, fee-vs-escrow, and high-gas guards. Automatically uses a healthy idle wallet as a permissionless gas sponsor (`--sponsor` / `--no-sponsor`) when a wallet is gas-deadlocked or stuck below the spendable balance floor so 100% of refunded escrow lands in the stuck wallet without wallet-to-wallet transfers.
6. **Smart Direct Async Faucet Claim (`claim --smart`):** Signs `flop-faucet-agent/v1|<genesisHash>|<SS58>|<nonce>` directly via `@polkadot/keyring`, POSTs to `/v1/testnet/agent-claims` (`async: true`), polls `202` receipts via `/status`, confirms on-chain balance delta within 60s on `finalized` receipts (auto-detecting and rotating stale already-credited receipts via persisted `completedNonces`), rotates nonces on `409 nonce_reused`, handles Cloudflare 1015 / WAF blocks, reads `/health` + `/limits` so a fenced faucet signer (`signing_held`, `queue.accepting=false`) pauses claims without burning proxies, and persists state in `state/claim-state.json`.
7. **Automatic Multi-Wallet Parallel Spend, Claim Sweep & Tiered Proxy Failover:** Auto-discovers `key.json` followed by numbered sibling keystores (`2.json`, `3.json`, ..., or explicit `FLOP_KEYSTORES` / `--keystores`). Runs up to `--parallel 6` eligible wallets concurrently on distinct miners (without starving overflow wallets when `key.json` is capped or in cooldown), sweeps all eligible wallets in one `claim` run, deduplicates per-wallet private proxies (`proxies.txt` / `proxies.json` / `FLOP_PROXIES`), balances across the lowest-grant healthy private proxies, and automatically fails over to live-verified free proxies from **Proxifly**, **ProxyScrape (v4 + GitHub)**, **IPLocate**, **GeoNode**, **Proxmint**, and **FreeProxy.World** (`proxy-refresh`) when private IP quotas are saturated. `reclaim` always sweeps expired channels across all configured wallets, and `proxy-check` tests each wallet's exit IP and faucet reachability.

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

# 1b. Check if any wallets need manual faucet help from another machine
node flop-farm.cjs faucet-help              # Live check (aliases: claim-help, need-help)
node flop-farm.cjs faucet-help --all        # Include full per-wallet table
node flop-farm.cjs faucet-help --cached     # Instant offline read from state/claim-help.json
node flop-farm.cjs faucet-help --watch 60   # Auto-refreshing monitor view
node flop-farm.cjs faucet-help --exit-code  # Exit code 2 when manual help is needed

# 2. Spend — DRY RUN (default, 0 transactions) / LIVE
node flop-farm.cjs spend
node flop-farm.cjs spend --send

# Optional spend flags:
#   --escrow 0.50 --min-escrow 0.50 --max-escrow 1.50 --turns 12 --min-offers 2 --min-slots 5
#   --max-in-progress 40 --max-fee-mult 110 --via offer --max-allowance-wait 900
#   --max-duration 10800 --max-tokens 1024

# 3. Async Faucet Claim — DRY RUN / LIVE / SMART
node flop-farm.cjs claim --smart
node flop-farm.cjs claim --send --smart
node flop-farm.cjs claim --send --no-rotation   # Only claim for FLOP_KEYSTORE from .env (no wallet rotation)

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

`cron-run.sh` spawns detached `flock -n` workers (`2400s` timeout for `spend`, `1500s` for `claim`, `900s` for `reclaim`/`audit`) and writes daily logs to `logs/`.

## Files
* `flop-farm.cjs` — Main operator CLI (`audit`, `faucet-help`, `spend`, `claim`, `reclaim`, `cycle`)
* `@flop-labs/cli` `0.14.0` / `@flop-labs/sdk` `0.19.0` — Updated upstream CLI and SDK baselines
* `cron-run.sh` — Detached `flock` + bounded timeout cron wrapper
* `.env.example` — Environment template (keep real `.env` and `key.json` gitignored!)
* `state/` *(gitignored)* — `claim-state.json`, `claim-help.json`, `miner-cooldown.json`, `history.jsonl`, locks
* `logs/` *(gitignored)* — Daily cron logs
