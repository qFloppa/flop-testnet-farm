# FLOP Testnet Farming Toolkit

Automated, retryable, DRY-RUN-by-default operator toolkit for FLOP Testnet inference farming and async faucet refills.

## Key Features & Findings Baked In
1. **Per-Miner Offer Join:** Queries `mailbox.testnet.flop.network/api/session-offers?miner=<SS58>&limit=10` for ready `flopmesh` miners passing Gates 1–5 (avoiding the default 20-offer page that misses flopmesh miners).
2. **Fresh Reverse-Offer Proxy + Zero-Cost Fallthrough:** Spins up an ephemeral local HTTP proxy (`--indexer http://127.0.0.1:<port>`) that fetches fresh live offers and reverses order so `flop session run` grabs the newest offer instead of colliding on `offers[0]`. Requires `--min-offers 2` by default and falls through up to 4 candidates only on zero-cost `"No channel was submitted"` misses.
3. **Live On-Chain Gas Gate (`--max-fee-mult`, default `30x`):** Queries `transactionPayment.nextFeeMultiplier` via `wss://testnet.flop.network` before spending and skips high-gas congestion spikes. Reserves a `0.65 FLOP` gas buffer to prevent `FundsUnavailable`.
4. **Tightened 10-Gate Filter + 60m Per-Miner Cooldown:** Defaults to the calibrated `1.0–2.0 FLOP` band, requires `slots >= 5`, `in_progress <= 20`, reliability `>= 55%`, `recentPaidSettlementAt <= 30m`, live HTTP probe, `LOCKED < 6.0 FLOP`, `>= 30m` cooldown after a `LOCKED` channel (`>= 3m` after `PAID`), and puts miners hitting `MinerCapacityFullyReserved` or `LOCKED` on a 60m cooldown (`state/miner-cooldown.json`).
5. **All 4 Known Bugs Guarded:** Never uses `--offline` (BUG 1), waits 3 minutes on `LOCKED` channels and stops without re-opening (BUG 2), uses lockfiles per action (BUG 3), and audits strictly via REST Flopscan/Reader (BUG 4).
6. **Smart Direct Async Faucet Claim (`claim --smart`):** Signs `flop-faucet-agent/v1|<genesisHash>|<SS58>|<nonce>` directly via `@polkadot/keyring` and POSTs to `/v1/testnet/agent-claims` (`async: true`). Persists pending nonces, `429` cooldowns, and rolling 24h IP grants (`3/day`) in `state/claim-state.json`, and batches spend cleanly for `2x` refills.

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
#   --min-escrow 1.0 --max-escrow 2.0 --min-offers 2 --min-slots 5
#   --max-in-progress 20 --max-fee-mult 30 --gas-buffer 0.65

# 3. Async Faucet Claim — DRY RUN / LIVE / SMART
node flop-farm.cjs claim --smart
node flop-farm.cjs claim --send --smart

# 4. Full cycle (spend -> verify PAID -> claim)
node flop-farm.cjs cycle --send
```

## Cron Schedule (`crontab -e`)

```cron
# FLOP Testnet Farming (single shooter per BUG 3)
*/10 * * * * /home/ubuntu/flop/cron-run.sh spend --send --quiet
*/30 * * * * /home/ubuntu/flop/cron-run.sh claim --send --smart --quiet
0 */6 * * * /home/ubuntu/flop/cron-run.sh audit
```

`cron-run.sh` spawns detached `flock -n` workers (`900s` timeout for `spend`/`audit`, `1500s` for `claim`) and writes daily logs to `logs/`.

## Files
* `flop-farm.cjs` — Main operator CLI (`audit`, `spend`, `claim`, `cycle`)
* `cron-run.sh` — Detached `flock` + bounded timeout cron wrapper
* `.env.example` — Environment template (keep real `.env` and `key.json` gitignored!)
* `state/` *(gitignored)* — `claim-state.json`, `miner-cooldown.json`, `history.jsonl`, locks
* `logs/` *(gitignored)* — Daily cron logs
