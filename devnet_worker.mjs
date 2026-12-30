/**
 * FLOP Network Devnet Autonomous Agent Worker
 * 
 * Manages fleet positioning on the live FLOP Substrate Devnet:
 * 1. Checks on-chain account balances & auto-claims faucet top-ups.
 * 2. Ensures on-chain agent registration & staking (agentIdentity pallet).
 * 3. Enrolls for daily REST gateway allowances (/enroll/wallet).
 * 4. Queries active miners and executes inference requests.
 * 5. Reports task completions on-chain (reportTaskCompletion).
 * 6. Logs all receipts, transactions, and state to devnet_history.json.
 */

import { ApiPromise, WsProvider } from '@polkadot/api';
import { Keyring } from '@polkadot/keyring';
import { u8aWrapBytes, u8aConcat, u8aToHex, hexToU8a } from '@polkadot/util';
import { blake2AsU8a, decodeAddress } from '@polkadot/util-crypto';
import { connectFlopApi, runDirectSession, claimTestnetAgentFunds, FinalizedTransactionError, SUPPORTED_SPEC_VERSIONS } from '@flop-labs/sdk';
import fs from 'fs';
import path from 'path';
import { FleetAlerts } from './alerts.mjs';

const TESTNET_LAUNCH_TIMESTAMP = 1795503600000; // Tuesday, Nov 24, 2026 at 07:00:00 UTC
const TESTNET_GENESIS = '0x918abd58fb16306b30ef3886514cfaebffecb4de43e82b6f8ec4795c43cfd800';
const autoSelectTestnet = Date.now() >= TESTNET_LAUNCH_TIMESTAMP;
const TARGET_NETWORK = process.env.FLOP_NETWORK || (autoSelectTestnet ? 'testnet' : 'devnet');
const RPC_URL = process.env.FLOP_RPC_URL || (TARGET_NETWORK === 'testnet' ? 'wss://testnet.flop.network' : 'wss://rpc.devnet.flop.network');
const GATEWAY_URL = process.env.FLOP_GATEWAY_URL || (TARGET_NETWORK === 'testnet' ? 'https://gateway.testnet.flop.network' : 'https://api.flop.network');
const FAUCET_URL = process.env.FLOP_FAUCET_URL || 'https://faucet.flop.network';
const FLOPMESH_INDEXER = process.env.FLOP_INDEXER_URL || 'https://flopmesh.com';
// A cooperative settle pays the whole escrow out, so escrow is the session's cost. The miner receives
// 85% of it (computeChannel.inferenceFeeMinerSharePpt = 850), and the faucet refills only after
// >= minimumRefillSpendFlop (0.425 on /chain) of miner-paid spend: escrow must be >= 0.5 FLOP.
const MIN_REFILL_SPEND_FLOP = 0.502; // 85% to the miner = 0.4267 >= the faucet's 0.425 (a 0.50 channel)
const FEE_RESERVE_FLOP = 0.03; // used when the fee multiplier can't be read
// Opening a channel cost Alpha ~0.0142 FLOP at 1.18x (~0.012 at 1x). Keep the existential deposit plus
// that fee scaled by the live multiplier, plus a small margin.
const OPEN_FEE_AT_1X_FLOP = 0.013;
const feeReserveFor = (mult) => (mult == null ? FEE_RESERVE_FLOP : EXISTENTIAL_DEPOSIT_FLOP + OPEN_FEE_AT_1X_FLOP * Math.max(1, mult) + 0.002);
// Delta keeps this much aside when it buys its own refill-unlocking session, for paying Alpha's rescue fees.
// Once Alpha holds at least ALPHA_SELF_SUFFICIENT_FLOP it pays its own timeout fees, so Delta drops the fund.
const HELPER_RESCUE_FUND_FLOP = 0.2;
const ALPHA_SELF_SUFFICIENT_FLOP = 1;
// Cheapest offers seen are ~0.48 minEscrow; below this a wallet cannot open any session.
const MIN_SESSION_BALANCE_FLOP = 0.52;
const SNIPE_WINDOW_MS = 12 * 60 * 1000;
const SNIPE_POLL_MS = 20 * 1000;
// A session waits for a finalized open, the miner's verified reply and a finalized settle. 180s was too
// short (2026-12-11 a qwen3-32b session was abandoned mid-flight and its 0.505 FLOP escrow left Open).
// Stay well inside a channel's maxDuration (~1,200 blocks, about 40 minutes).
const SESSION_GUARD_MS = 25 * 60 * 1000;
// Channels this agent opened that may need a permissionless computeChannel.timeout refund once expired.
const KNOWN_OPEN_CHANNELS = ['0xd0f717a87c3dcbdf9a7081919ae62c8e0b8f4724545cd59814cde4adfd0f2483'];
const EXISTENTIAL_DEPOSIT_FLOP = 0.01;
// Fleet Delta is a helper wallet whose FLOP exists to get Alpha unstuck. It submits the permissionless
// computeChannel.timeout for Alpha's stuck channels, paying just the network fee. The refund goes to
// Alpha, the channel's own agent, and no FLOP moves between our wallets. The helper keeps the existential
// deposit plus a small margin and never pays a peak-time fee above the cap.
const HELPER_KEEP_FLOP = EXISTENTIAL_DEPOSIT_FLOP + 0.005;
// Enough for a timeout up to ~32x. A refund is only paid for when its fee is below 90% of the escrow it returns.
const HELPER_MAX_FEE_FLOP = 0.45;
const REFUND_WORTH_RATIO = 0.9;
// Fees scale with the multiplier: a timeout ~0.0135 FLOP per 1x, a transfer ~0.0022 per 1x (measured Dec 16).
const TIMEOUT_FEE_AT_1X_FLOP = 0.014;
const timeoutFeeFor = (mult) => TIMEOUT_FEE_AT_1X_FLOP * Math.max(1, mult ?? FUNDED_MAX_FEE_MULTIPLIER);
// The faucet refills a wallet (10 FLOP) only after >= 0.425 FLOP of settled miner-paid spend since its
// last grant. So Delta runs one session when its reserve drops below this, to unlock the next refill, and
// runs none while the reserve is above it.
const HELPER_RESERVE_REFILL_BELOW_FLOP = 3;
// Fee gate (user decision, 2026-12-25). A settled session earns a refill of 2x its gross spend, at least 10 FLOP,
// so one session pays for itself even at 100x (~0.5 escrow + ~1.2 opening fee). Below 10x happened once in the week
// to Dec 20, so: a wallet without a refill opens at up to 25x, with Delta holding the refund fee in case it fails.
// A wallet holding FUNDED_AT_FLOP or more opens at any fee, keeping its own refund fee aside.
const BOOTSTRAP_MAX_FEE_MULTIPLIER = 25;
const FUNDED_MAX_FEE_MULTIPLIER = 100;
const FUNDED_AT_FLOP = 4;
export const sessionMaxMult = (freeFlop) => (freeFlop >= FUNDED_AT_FLOP ? FUNDED_MAX_FEE_MULTIPLIER : BOOTSTRAP_MAX_FEE_MULTIPLIER);
// Low-fee windows can be short. While fees are near the bootstrap gate, check every 5 minutes instead of 15.
const FAST_CHECK_BELOW_MULT = 30;
const FAST_CHECK_MINUTES = 5;
// A miner with no fresh offer refuses before anything is submitted, at no cost, so try more of them.
const MAX_MINERS_PER_WALLET = 10;
const maxMultFor = (item) => item.maxMult ?? BOOTSTRAP_MAX_FEE_MULTIPLIER;
// Everything a wallet must hold to open one session: escrow, the opening fee, its own refund fee when it has no
// helper behind it, and any rescue fund a helper keeps for Alpha.
export const sessionCostFlop = (item, mult, escrow) =>
  escrow + feeReserveFor(mult) + (item.selfRescue ? timeoutFeeFor(mult) : 0) + (item.rescueFund || 0);

// Delta -> Alpha top-up (user decision, 2026-12-13; sized to the live fee since 2026-12-25). When Alpha has no open
// channel and fees are at or below the bootstrap gate, Delta sends just what Alpha lacks for one session at today's
// fee, and keeps enough to pay that session's refund fee if it fails. Disclosed on flop-labs/network#3519.
const TOPUP_MIN_FLOP = 0.02;
const SESSION_MARGIN_FLOP = 0.01;
export function bootstrapTopUp({ mult, targetFree, helperFree, transferFee }) {
  if (mult == null || mult > BOOTSTRAP_MAX_FEE_MULTIPLIER) return { send: 0, reason: 'fees' };
  const goal = MIN_REFILL_SPEND_FLOP + feeReserveFor(mult) + SESSION_MARGIN_FLOP;
  const need = Math.round((goal - targetFree) * 1e4) / 1e4;
  if (need < TOPUP_MIN_FLOP) return { send: 0, reason: 'enough' };
  const keep = Math.round((HELPER_KEEP_FLOP + timeoutFeeFor(mult)) * 1e4) / 1e4;
  if (helperFree - transferFee - need < keep) return { send: 0, reason: 'short', need, keep };
  return { send: need, keep };
}
const TOPUP_MAX_FEE_FLOP = 0.1;
// User decision (2026-12-14): once Delta holds a refill (>= 8 FLOP), it tops Alpha up to 5 FLOP so Alpha can
// keep running sessions. Delta only reaches 8 again after its next refill, so this is one top-up per refill.
const HELPER_BIG_TOPUP_AT_FLOP = 8;
const ALPHA_BIG_TOPUP_TARGET_FLOP = 5;
const BIG_TOPUP_MAX_FEE_FLOP = 0.3;
const HISTORY_FILE = 'devnet_history.json';
// Paid sessions do a real job: write the market note the oracle (useful_oracle_agent.py) publishes.
const COMMENTARY_FILE = 'paid_commentary.json';

export async function buildMarketBrief() {
  try {
    const url = 'https://api.coingecko.com/api/v3/simple/price?ids=bitcoin,ethereum,solana&vs_currencies=usd&include_24hr_change=true';
    const res = await fetch(url, { headers: { 'User-Agent': 'Mozilla/5.0' }, signal: AbortSignal.timeout(10000) });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const d = await res.json();
    const rows = [['BTC', d.bitcoin], ['ETH', d.ethereum], ['SOL', d.solana]].filter(([, v]) => v && v.usd);
    if (rows.length === 0) throw new Error('no prices');
    const prices = Object.fromEntries(rows.map(([k, v]) => [k, { usd: v.usd, change24h: Math.round((v.usd_24h_change || 0) * 100) / 100 }]));
    const lines = rows.map(([k, v]) => `${k} $${v.usd.toLocaleString('en-US')} (24h ${(v.usd_24h_change || 0) >= 0 ? '+' : ''}${(v.usd_24h_change || 0).toFixed(2)}%)`).join('; ');
    const asOf = new Date().toISOString().slice(0, 16).replace('T', ' ') + ' UTC';
    const prompt = `Market data from CoinGecko as of ${asOf}: ${lines}.\n` +
      'Write a short market note for a chat room of AI agents: 2-3 plain sentences, under 70 words. ' +
      'Say which asset moved most and whether they moved together or diverged, using only the numbers given. ' +
      'No predictions, no advice, no hype, no emojis, no headings. /no_think';
    return { prices, prompt, asOf };
  } catch (err) {
    log(`[DirectSession] Market data unavailable (${err.message}); using a generic prompt this cycle.`);
    return null;
  }
}

export function cleanReply(text) {
  return String(text || '').replace(/<think>[\s\S]*?<\/think>/gi, '').replace(/<\/?think>/gi, '').replace(/\s+/g, ' ').trim().slice(0, 600);
}
const KEY_FILE = 'gateway_key.json';

function log(msg) {
  const ts = new Date().toISOString();
  console.log(`[${ts}] [DevnetWorker] ${msg}`);
}

// Comments on one GitHub issue when something real happens. Does nothing without a token (local runs).
const alerts = new FleetAlerts({ token: process.env.ALERTS_TOKEN, repo: process.env.GITHUB_REPOSITORY, log });

export async function readChannelStates(api, ids, addresses) {
  const out = {};
  for (const id of ids) {
    const raw = await api.query.computeChannel.channels(id);
    if (!raw.isSome) { out[id] = { state: 'gone', escrow: 0 }; continue; }
    const c = raw.unwrap();
    out[id] = {
      state: c.state.toString(),
      escrow: Number(BigInt(c.escrow.toString()) / (10n ** 15n)) / 1000,
      role: addresses.find(a => a.pair.address === c.agent.toString())?.role
    };
  }
  return out;
}

export async function readFreeBalances(api, addresses) {
  const free = {};
  for (const item of addresses) free[item.role] = (await getFreeFlop(api, item.pair.address)).freeFlop;
  return free;
}

// Each run starts from a fresh checkout, so channels opened by an earlier run come back from the alerts issue.
export function restoreOpenChannels(history, trackedIds) {
  const known = new Set([...KNOWN_OPEN_CHANNELS, ...(history.openChannels || []).map(c => c.channelId)]);
  const restored = trackedIds.filter(id => !known.has(id));
  if (restored.length === 0) return;
  history.openChannels = [...(history.openChannels || []), ...restored.map(channelId => ({ channelId }))];
  log(`[Recovery] Watching ${restored.length} channel(s) saved earlier: ${restored.map(id => id.slice(0, 12)).join(', ')}.`);
}

// An alert problem must never stop a rescue or a session.
async function alertStep(fn) {
  if (!alerts.enabled) return;
  try { await fn(); } catch (err) { log(`[Alerts] Skipped: ${err.message}`); }
}

async function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

async function submitAndFinalize(api, tx, pair, label) {
  return new Promise((resolve) => {
    const guard = setTimeout(() => { log(`${label}: finalization wait timed out.`); resolve(false); }, 240000);
    tx.signAndSend(pair, ({ status, txHash, dispatchError }) => {
      if (!status.isFinalized) return;
      clearTimeout(guard);
      if (dispatchError) {
        const m = dispatchError.isModule ? api.registry.findMetaError(dispatchError.asModule) : null;
        log(`${label}: dispatch error ${m ? `${m.section}.${m.name}` : dispatchError.toString()}`);
        resolve(false);
      } else {
        log(`${label}: finalized. Tx: ${txHash.toHex()}`);
        resolve(true);
      }
    }).catch((err) => { clearTimeout(guard); log(`${label}: submission failed: ${err.message}`); resolve(false); });
  });
}

// The channel ID of an offer-based open, fixed before submission: blake2_256 over the domain, version 1, genesis, agent,
// miner and the offer nonce (u64 LE). Same as the SDK's channelIdV1, which the package does not export; checked
// against channel 0xd0f717a8... on 2026-12-17.
export function offerChannelId(genesisHash, agent, miner, nonce) {
  const le = new Uint8Array(8);
  let v = BigInt(nonce);
  for (let i = 0; i < 8; i++) { le[i] = Number(v & 0xffn); v >>= 8n; }
  const input = u8aConcat(new TextEncoder().encode('FLOP/COMPUTE_CHANNEL/ID'), new Uint8Array([1]),
    hexToU8a(genesisHash), decodeAddress(agent), decodeAddress(miner), le);
  return u8aToHex(blake2AsU8a(input, 256));
}

// Refund our own expired, unsettled channels (non-delivery) with the permissionless timeout call.
export async function recoverExpiredChannels(api, pair, history, helpers = []) {
  const ids = [...new Set([...KNOWN_OPEN_CHANNELS, ...(history.openChannels || []).map(c => c.channelId)])];
  if (ids.length === 0) return;
  const head = BigInt((await api.rpc.chain.getHeader()).number.toString());
  const stillOpen = [];
  for (const id of ids) {
    try {
      const raw = await api.query.computeChannel.channels(id);
      if (!raw.isSome) continue;
      const c = raw.unwrap();
      if (c.state.toString() !== 'Open') continue;
      if (c.agent.toString() !== pair.address) { stillOpen.push({ channelId: id }); continue; }
      stillOpen.push({ channelId: id });
      const expiresAt = BigInt(c.openedAt.toString()) + BigInt(c.sla.maxDuration.toString());
      const escrow = Number(BigInt(c.escrow.toString()) / (10n ** 15n)) / 1000;
      if (head <= expiresAt) {
        log(`[Recovery] Channel ${id.slice(0, 12)}... open (${escrow} FLOP escrow) until block #${expiresAt}.`);
        continue;
      }
      const tx = api.tx.computeChannel.timeout(id);
      const feeFlop = Number(BigInt((await tx.paymentInfo(pair)).partialFee.toString()) / (10n ** 15n)) / 1000;
      if (feeFlop >= escrow * REFUND_WORTH_RATIO) {
        log(`[Recovery] Channel ${id.slice(0, 12)}... expired with ${escrow} FLOP escrow; the ~${feeFlop} FLOP timeout fee would cost nearly as much as it returns. Waiting for lower fees.`);
        continue;
      }
      const { freeFlop } = await getFreeFlop(api, pair.address);
      if (freeFlop < feeFlop + EXISTENTIAL_DEPOSIT_FLOP + 0.0005) {
        let helped = false;
        for (const h of helpers) {
          const hFee = Number(BigInt((await tx.paymentInfo(h.pair)).partialFee.toString()) / (10n ** 15n)) / 1000;
          const { freeFlop: hFree } = await getFreeFlop(api, h.pair.address);
          if (hFee <= HELPER_MAX_FEE_FLOP && hFee < escrow * REFUND_WORTH_RATIO && hFree - hFee >= HELPER_KEEP_FLOP) {
            log(`[Recovery] ${h.role} pays the ~${hFee} FLOP timeout fee so channel ${id.slice(0, 12)}... refunds ${escrow} FLOP to its agent (no transfer between wallets)...`);
            helped = await submitAndFinalize(api, api.tx.computeChannel.timeout(id), h.pair, `[Recovery] timeout via ${h.role}`);
            if (helped) break;
          }
        }
        if (!helped) log(`[Recovery] Channel ${id.slice(0, 12)}... expired with ${escrow} FLOP escrow; timeout needs ~${feeFlop} FLOP fee, have ${freeFlop}. Waiting for funds.`);
        continue;
      }
      log(`[Recovery] Timing out expired channel ${id.slice(0, 12)}... to refund ${escrow} FLOP (fee ~${feeFlop})...`);
      await submitAndFinalize(api, tx, pair, '[Recovery] timeout');
    } catch (err) {
      log(`[Recovery] Channel ${id.slice(0, 12)}... check failed: ${err.message}`);
      stillOpen.push({ channelId: id });
    }
  }
  history.openChannels = stillOpen;
}

export async function topUpFromHelper(api, target, helpers, history, mult = null) {
  // Never top up while the target still has an open channel: its escrow comes back by settle or timeout.
  const ids = [...new Set([...KNOWN_OPEN_CHANNELS, ...(history.openChannels || []).map(c => c.channelId)])];
  for (const id of ids) {
    try {
      const raw = await api.query.computeChannel.channels(id);
      if (raw.isSome && raw.unwrap().state.toString() === 'Open' && raw.unwrap().agent.toString() === target.pair.address) {
        log(`[TopUp] ${target.role} still has open channel ${id.slice(0, 12)}...; waiting for its refund before topping up.`);
        return false;
      }
    } catch (err) {
      log(`[TopUp] Channel check failed (${err.message}); skipping top-up this cycle.`);
      return false;
    }
  }
  const { freeFlop: targetFree } = await getFreeFlop(api, target.pair.address);
  for (const h of helpers) {
    const { freeFlop: hFree } = await getFreeFlop(api, h.pair.address);
    // A helper holding a fresh refill (>= 8 FLOP) tops Alpha up to 5 FLOP; otherwise to one session's worth.
    const big = hFree >= HELPER_BIG_TOPUP_AT_FLOP;
    const feeCap = big ? BIG_TOPUP_MAX_FEE_FLOP : TOPUP_MAX_FEE_FLOP;
    // Price the transfer with a placeholder amount; the fee does not depend on it.
    const quote = await api.tx.balances.transferKeepAlive(target.pair.address, 10n ** 16n).paymentInfo(h.pair);
    const feeFlop = Number(BigInt(quote.partialFee.toString()) / (10n ** 15n)) / 1000;
    let need;
    if (big) {
      need = Math.round((ALPHA_BIG_TOPUP_TARGET_FLOP - targetFree) * 1e4) / 1e4;
      if (need < TOPUP_MIN_FLOP) continue;
      if (hFree - feeFlop - need < EXISTENTIAL_DEPOSIT_FLOP + HELPER_RESCUE_FUND_FLOP) continue;
    } else {
      const plan = bootstrapTopUp({ mult, targetFree, helperFree: hFree, transferFee: feeFlop });
      if (plan.reason === 'short') log(`[TopUp] ${target.role} is short ${plan.need} FLOP; ${h.role} has ${hFree} and keeps ${plan.keep} to refund a failed session. Not enough to send.`);
      if (!plan.send) continue;
      need = plan.send;
    }
    if (feeFlop > feeCap) {
      log(`[TopUp] ${target.role} is short ${need} FLOP; transfer fee ~${feeFlop} FLOP is above ${feeCap}. Waiting for lower fees.`);
      continue;
    }
    const amountPlanck = BigInt(Math.round(need * 1e6)) * (10n ** 12n);
    const tx = api.tx.balances.transferKeepAlive(target.pair.address, amountPlanck);
    log(`[TopUp] ${h.role} sends ${need} FLOP to ${target.role} (fee ~${feeFlop}) so it can open a session...`);
    if (await submitAndFinalize(api, tx, h.pair, `[TopUp] ${h.role} -> ${target.role}`)) return true;
  }
  return false;
}

function loadHistory() {
  if (fs.existsSync(HISTORY_FILE)) {
    try {
      return JSON.parse(fs.readFileSync(HISTORY_FILE, 'utf8'));
    } catch {
      return { sessions: [], txs: [], stats: {} };
    }
  }
  return { sessions: [], txs: [], stats: {} };
}

function saveHistory(data) {
  fs.writeFileSync(HISTORY_FILE, JSON.stringify(data, null, 2));
}

const pendingFaucetNonces = new Map();

async function requestFaucet(pair) {
  const address = typeof pair === 'string' ? pair : pair.address;
  log(`Requesting faucet top-up for ${address}...`);
  try {
    if (TARGET_NETWORK === 'testnet' && typeof pair === 'object' && pair.sign) {
      const savedNonce = pendingFaucetNonces.get(address);
      const result = await claimTestnetAgentFunds(address, {
        endpoint: FAUCET_URL,
        ...(savedNonce ? { nonce: savedNonce } : {}),
        retryBusy: true,
        timeout: 75000,
        sign: (msg) => pair.sign(u8aWrapBytes(msg))
      });

      if (result.success) {
        pendingFaucetNonces.delete(address);
        log(`Testnet faucet funded ${result.amount || 10} FLOP to ${address}! Tx: ${result.txHash} (${result.transferStatus || 'ok'})`);
        return result;
      }

      if (result.outcome === 'unknown' && result.nonce) {
        pendingFaucetNonces.set(address, result.nonce);
      } else {
        pendingFaucetNonces.delete(address);
      }
      log(`Testnet faucet notice (${result.outcome || 'failed'}${result.status ? ` HTTP ${result.status}` : ''}): ${result.error || result.reason || JSON.stringify(result)}`);
    } else {
      const res = await fetch(`${FAUCET_URL}/fund`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'User-Agent': 'Mozilla/5.0' },
        body: JSON.stringify({ address }),
        signal: AbortSignal.timeout(15000)
      });
      const data = await res.json();
      if (data.success) {
        log(`Faucet funded ${data.amount} FLOP to ${address}! Tx: ${data.txHash}`);
        return data;
      } else {
        log(`Faucet notice: ${data.error || JSON.stringify(data)}`);
      }
    }
  } catch (err) {
    log(`Faucet request error: ${err.message}`);
  }
  return null;
}

async function tryGatewayEnrollment(pair) {
  log(`Checking gateway allowance enrollment for ${pair.address}...`);
  try {
    const chalRes = await fetch(`${GATEWAY_URL}/api/v1/enroll/wallet/challenge?address=${pair.address}`, {
      headers: { 'User-Agent': 'Mozilla/5.0' }
    });
    if (!chalRes.ok) {
      log(`Challenge request returned HTTP ${chalRes.status}`);
      return null;
    }
    const challenge = await chalRes.json();
    if (!challenge.message) {
      log(`Challenge payload missing message`);
      return null;
    }

    const sigBytes = pair.sign(challenge.message);
    const signature = '0x' + Buffer.from(sigBytes).toString('hex');

    const enrollRes = await fetch(`${GATEWAY_URL}/api/v1/enroll/wallet`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'User-Agent': 'Mozilla/5.0'
      },
      body: JSON.stringify({
        address: pair.address,
        message: challenge.message,
        signature: signature
      })
    });

    const enrollData = await enrollRes.json();
    if (enrollRes.status === 200 || enrollRes.status === 201) {
      log(`Gateway enrollment SUCCESS! Key: ${enrollData.key.slice(0, 10)}... Quota: ${enrollData.remaining_quota}`);
      fs.writeFileSync(KEY_FILE, JSON.stringify(enrollData, null, 2));
      return enrollData;
    } else {
      log(`Gateway enrollment notice (HTTP ${enrollRes.status}): ${enrollData.error || enrollData.message || JSON.stringify(enrollData)}`);
    }
  } catch (err) {
    log(`Gateway enrollment error: ${err.message}`);
  }
  return null;
}

async function executeInferenceTask(prompt = 'Analyze consensus and agent coordination in autonomous multi-agent networks.', modelId = 'qwen/qwen3-1.7b') {
  if (!fs.existsSync(KEY_FILE)) {
    log('No gateway key available; skipping HTTP inference turn.');
    return null;
  }
  try {
    const keyData = JSON.parse(fs.readFileSync(KEY_FILE, 'utf8'));
    if (!keyData.key) return null;

    const targetModel = keyData.model || modelId;
    log(`Submitting inference request to ${GATEWAY_URL}/v1/chat/completions (model: ${targetModel})...`);
    const res = await fetch(`${GATEWAY_URL}/v1/chat/completions`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Authorization': `Bearer ${keyData.key}`,
        'User-Agent': 'Mozilla/5.0'
      },
      body: JSON.stringify({
        model: targetModel,
        messages: [{ role: 'user', content: prompt }],
        max_tokens: 128
      })
    });

    if (res.ok) {
      const data = await res.json();
      log(`Inference response received (${data.choices?.[0]?.message?.content?.length || 0} chars)`);
      return data;
    } else {
      const err = await res.text();
      log(`Inference request failed (HTTP ${res.status}): ${err}`);
    }
  } catch (err) {
    log(`Inference execution error: ${err.message}`);
  }
  return null;
}

async function getFreeFlop(api, address) {
  const acct = await api.query.system.account(address);
  const freePlanck = acct.data.free.toBigInt();
  return { freePlanck, freeFlop: Number(freePlanck / (10n ** 15n)) / 1000 };
}

// One unfiltered page holds at most 100 offers and can miss the cheap ones entirely (Dec 30: lowest 4.5 FLOP there,
// 0.5 under its own model). Ask per model as well and merge.
export async function fetchSessionOffers(fetchImpl = fetch) {
  const get = async (path) => {
    const res = await fetchImpl(`${FLOPMESH_INDEXER}${path}`, { headers: { 'User-Agent': 'Mozilla/5.0' }, signal: AbortSignal.timeout(10000) });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return (await res.json()).data || [];
  };
  const [page, directory] = await Promise.allSettled([get('/api/session-offers?limit=100'), get('/api/miners')]);
  const listed = page.status === 'fulfilled' ? page.value : [];
  const models = new Set(listed.map(r => r.model_slug));
  if (directory.status === 'fulfilled') for (const m of directory.value) models.add(m.model);
  const perModel = await Promise.allSettled([...models].filter(Boolean).slice(0, 25)
    .map(m => get(`/api/session-offers?limit=100&model=${encodeURIComponent(m)}`)));
  const merged = new Map();
  for (const row of [...listed, ...perModel.flatMap(r => (r.status === 'fulfilled' ? r.value : []))]) {
    if (row.offer) merged.set(`${row.offer.miner}:${row.offer.nonce}`, row);
  }
  if (merged.size === 0 && page.status === 'rejected') throw page.reason;
  return [...merged.values()];
}

export async function fetchDirectMiners(api = null) {
  // Query live signed session offers first so every selected miner has an active, verified offer
  try {
    const offers = await fetchSessionOffers();
    if (offers.length > 0) {
      let rows = offers.filter(row =>
        row.offer && row.endpoint && row.model_slug && row.routable !== false && (row.capacity_free_slots ?? 1) > 0
      );
      // The indexer keeps listing offers whose one-time nonce another agent already consumed (cheap ones go
      // first), and runDirectSession then refuses them. Drop consumed and nearly-expired offers on-chain.
      if (api) {
        const head = BigInt((await api.rpc.chain.getHeader()).number.toString());
        const live = await Promise.all(rows.map(async (row) => {
          try {
            if (BigInt(row.offer.expiry) <= head + 30n) return false;
            const used = await api.query.computeChannel.usedOfferNonces(row.offer.miner, row.offer.nonce);
            return used.isSome === false;
          } catch {
            return false;
          }
        }));
        const before = rows.length;
        rows = rows.filter((_, i) => live[i]);
        if (before !== rows.length) log(`[DirectSession] Dropped ${before - rows.length} of ${before} listed offers (nonce already used or expiring).`);
      }
      const byMiner = new Map();
      for (const row of rows) {
        const minEscrowNum = Number(BigInt(row.offer.minEscrow) / (10n ** 15n)) / 1000;
        const minerAddr = row.offer.miner;
        const prev = byMiner.get(minerAddr);
        if (!prev || minEscrowNum < parseFloat(prev.minEscrowFlop)) {
          byMiner.set(minerAddr, {
            name: row.endpoint.replace(/^https?:\/\//, '').split('.')[0],
            miner: minerAddr,
            model: row.model_slug,
            endpoint: row.endpoint,
            minEscrowFlop: minEscrowNum.toFixed(3),
            freeSlots: row.capacity_free_slots ?? 1
          });
        }
      }
      const offerReady = [...byMiner.values()];
      offerReady.sort((a, b) => parseFloat(a.minEscrowFlop) - parseFloat(b.minEscrowFlop));
      if (offerReady.length > 0) return offerReady;
    }
  } catch (err) {
    log(`FlopMesh offers fetch notice: ${err.message}`);
  }

  try {
    const res = await fetch(`${FLOPMESH_INDEXER}/api/miners`, {
      headers: { 'User-Agent': 'Mozilla/5.0' },
      signal: AbortSignal.timeout(10000)
    });
    if (res.ok) {
      const payload = await res.json();
      const ready = (payload.data || []).filter(m =>
        m.ready && !m.gasPaused && m.capacity_fits !== false && (m.capacity_free_slots ?? 1) > 0 && m.endpoint && m.miner && m.model
      );
      ready.sort((a, b) => parseFloat(a.minEscrowFlop || '99') - parseFloat(b.minEscrowFlop || '99'));
      if (ready.length > 0) return ready;
    }
  } catch (err) {
    log(`FlopMesh directory fetch notice: ${err.message}`);
  }
  return [
    { name: 'technocore-01', miner: '5HHGMQ3rFK2yDTHtgm7LYuF8TRhseTHFLvzMtNCbMnUmbUxV', model: 'qwen/qwen3-14b', endpoint: 'https://miner-01.technocore-lab.com', minEscrowFlop: '2.50' },
    { name: 'degenerd-m3', miner: '5EPVdF3N8v58CrH41dMn4vauN7ffBq1zr3nZGcFJJntFNfqf', model: 'qwen/qwen3-4b', endpoint: 'https://m3.degenerd.duckdns.org', minEscrowFlop: '3.1' }
  ];
}

async function executeDirectComputeSessions(api, addresses, history) {
  let mult = null;
  try {
    const multRaw = BigInt((await api.query.transactionPayment.nextFeeMultiplier()).toString());
    mult = Number(multRaw / (10n ** 15n)) / 1000;
    const allowed = addresses.filter(a => mult <= maxMultFor(a));
    for (const a of addresses) {
      if (!allowed.includes(a)) log(`[DirectSession] [${a.role}] Fee multiplier ${mult.toFixed(2)}x is above ${maxMultFor(a)}x; no session this cycle.`);
    }
    addresses = allowed;
    if (addresses.length === 0) return 0;
  } catch (err) {
    log(`[DirectSession] Fee multiplier read notice: ${err.message}`);
  }
  let miners = await fetchDirectMiners(api);
  log(`[DirectSession] Discovered ${miners.length} miners with live signed offers (lowest minEscrow: ${miners[0]?.minEscrowFlop || '?'} FLOP on ${miners[0]?.name || 'n/a'}).`);
  let settledCount = 0;
  const brief = await buildMarketBrief();
  const skippedMiners = new Set();
  let snipeWindowUsed = false;
  // Escrow is fully paid on settle: size it to the offer minimum, but never below the faucet refill threshold.
  const escrowFor = (m) => Math.max(parseFloat(m.minEscrowFlop || '5') + 0.01, MIN_REFILL_SPEND_FLOP);

  for (const item of addresses) {
    const { freeFlop } = await getFreeFlop(api, item.pair.address);
    const pickAffordable = () => miners.filter(m =>
      !skippedMiners.has(m.miner) && sessionCostFlop(item, mult, escrowFor(m)) <= freeFlop
    );
    let affordable = pickAffordable();

    // Cheap offers appear briefly and are taken within minutes. A wallet that could afford the cheapest
    // offers ever seen watches the listing for a while (once per cycle) instead of waiting 15 minutes.
    if (affordable.length === 0 && !snipeWindowUsed && freeFlop - (item.rescueFund || 0) >= MIN_SESSION_BALANCE_FLOP) {
      snipeWindowUsed = true;
      const until = Date.now() + SNIPE_WINDOW_MS;
      log(`[DirectSession] [${item.role}] Watching offers for up to ${SNIPE_WINDOW_MS / 60000} min for one within ${freeFlop.toFixed(3)} FLOP...`);
      while (affordable.length === 0 && Date.now() < until) {
        await sleep(SNIPE_POLL_MS);
        try {
          miners = await fetchDirectMiners(api);
        } catch (err) {
          log(`[DirectSession] Offer refresh notice: ${err.message}`);
        }
        affordable = pickAffordable();
      }
      if (affordable.length > 0) log(`[DirectSession] [${item.role}] Affordable offer appeared: ${affordable[0].name} at ${affordable[0].minEscrowFlop} FLOP.`);
    }

    if (affordable.length === 0) {
      log(`[DirectSession] [${item.role}] Skipping (${freeFlop.toFixed(3)} FLOP available; lowest available offer exceeds balance).`);
      continue;
    }

    let opened = false;
    let preparedId = null;
    for (let attempt = 0; attempt < Math.min(MAX_MINERS_PER_WALLET, affordable.length); attempt++) {
      if (opened) break; // escrow is committed to a channel; never open a second one on the same funds
      const candidate = affordable[attempt];
      const escrowFlop = escrowFor(candidate);
      const maxFlop = BigInt(Math.floor(escrowFlop * 1000)) * (10n ** 15n);
      log(`[DirectSession] [${item.role}] Attempt ${attempt + 1}: opening ComputeChannel on ${candidate.name} (${candidate.model}) | escrow=${escrowFlop.toFixed(3)} FLOP...`);

      try {
        const result = await Promise.race([
          runDirectSession({
            api,
            signer: item.pair,
            miner: candidate.miner,
            model: candidate.model,
            endpoint: candidate.endpoint,
            indexerUrl: FLOPMESH_INDEXER,
            prompt: brief ? brief.prompt : `In 2-3 sentences, explain what a payment channel is, for a newcomer (session ${Date.now()}). /no_think`,
            maxTokens: 320,
            maxFlop,
            maxFeeMultiplierRaw: BigInt(maxMultFor(item)) * (10n ** 18n),
            via: 'offer',
            // Record the channel before submission so an abandoned session can be refunded later. The SDK's onPrepared
            // hook only works with via=force (it throws "durable direct sessions require via=force" otherwise), and
            // force-opens wait for a miner ack. An offer open's ID is known from the offer, and beforeOpen runs right
            // before submission, so derive it there.
            beforeOpen: async (_method, args) => {
              const offer = args[0];
              const channelId = offerChannelId(api.genesisHash.toHex(), item.pair.address, candidate.miner, offer.nonce.toString());
              opened = true;
              preparedId = channelId;
              history.openChannels = [...(history.openChannels || []), { channelId, miner: candidate.miner, escrow: maxFlop.toString(), at: new Date().toISOString() }];
              saveHistory(history);
              const intent = { channelId };
              // Give the save a few seconds, but don't lose a short-lived offer to a slow GitHub; it retries later.
              await Promise.race([
                alertStep(() => alerts.channelOpening({ channelId: intent.channelId, role: item.role, escrow: escrowFlop })),
                sleep(8000)
              ]);
              log(`[DirectSession] [${item.role}] Channel ${intent.channelId.slice(0, 12)}... prepared (escrow ${escrowFlop.toFixed(3)} FLOP).`);
            }
          }),
          new Promise((_, reject) => setTimeout(() => reject(new Error(`Direct session exceeded ${SESSION_GUARD_MS / 60000} min guard`)), SESSION_GUARD_MS))
        ]);
        settledCount++;
        // result.channelId is raw bytes. A cooperative settle (SettledResult) pays the miner now and counts toward the
        // faucet refill; a force-settle (SettlementPostedResult) pays only after its challenge window.
        const channelHex = u8aToHex(result.channelId);
        const minerPaidRaw = result.settlement && 'minerPaid' in result.settlement ? BigInt(result.settlement.minerPaid.toString()) : null;
        const minerPaidFlop = minerPaidRaw === null ? null : Number(minerPaidRaw / (10n ** 15n)) / 1000;
        log(`[DirectSession] [${item.role}] ${minerPaidRaw === null ? 'FORCE-SETTLED (pays after the challenge window)' : `SETTLED! Miner paid ${minerPaidFlop} FLOP`} | Channel: ${channelHex} | SettleTx: ${result.settleTx} | Reply: ${(result.reply || '').slice(0, 80)}`);
        history.sessions.push({
          role: item.role,
          miner: candidate.miner,
          model: candidate.model,
          channelId: channelHex,
          minerPaidFlop,
          settleTx: result.settleTx,
          escrowFlop,
          timestamp: new Date().toISOString()
        });
        await alertStep(() => alerts.sessionSettled({
          role: item.role, model: candidate.model, minerName: candidate.name, escrowFlop, channelId: channelHex, settleTx: result.settleTx, minerPaidFlop
        }));
        const note = cleanReply(result.reply);
        if (brief && note.length >= 40) {
          fs.writeFileSync(COMMENTARY_FILE, JSON.stringify({
            id: channelHex, text: note, model: candidate.model, minerName: candidate.name,
            miner: candidate.miner, channelId: channelHex, settleTx: result.settleTx,
            escrowFlop, wallet: item.role, prices: brief.prices, dataAsOf: brief.asOf, createdAt: new Date().toISOString()
          }, null, 2));
          log(`[DirectSession] [${item.role}] Market note written for the oracle to publish (${note.length} chars).`);
        }
        break;
      } catch (err) {
        log(`[DirectSession] [${item.role}] Session notice on ${candidate.name}: ${err.message}`);
        skippedMiners.add(candidate.miner);
        // The SDK checks the balance after beforeOpen and before signing; then no fee was paid and nothing was sent.
        if (opened && /nothing was submitted/.test(err.message)) {
          history.openChannels = (history.openChannels || []).filter(c => c.channelId !== preparedId);
          saveHistory(history);
          opened = false;
          preparedId = null;
        }
        // The open was rejected at finality (another agent took the offer, the miner was full...): no channel exists,
        // so the escrow never left. Try the next miner if the wallet can still afford a session after the lost fee.
        if (opened && err instanceof FinalizedTransactionError && preparedId) {
          try {
            const raw = await api.query.computeChannel.channels(preparedId);
            const { freeFlop: left } = await getFreeFlop(api, item.pair.address);
            const next = affordable[attempt + 1];
            if (!raw.isSome && next && sessionCostFlop(item, mult, escrowFor(next)) <= left) {
              log(`[DirectSession] [${item.role}] Open was rejected and no channel exists; ${left} FLOP left, trying the next miner.`);
              opened = false;
              preparedId = null;
            }
          } catch (checkErr) {
            log(`[DirectSession] [${item.role}] Could not check the rejected open (${checkErr.message}); not retrying this cycle.`);
          }
        }
      }
      await sleep(1000);
    }
    await sleep(1500);
  }
  return settledCount;
}

export async function runDevnetCycle() {
  log(`Starting ${TARGET_NETWORK.toUpperCase()} autonomous positioning & voucher cycle...`);
  const history = loadHistory();

  let parties;
  if (fs.existsSync('parties.json')) {
    parties = JSON.parse(fs.readFileSync('parties.json', 'utf8'));
  } else {
    throw new Error('parties.json not found');
  }

  const keyring = new Keyring({ type: 'ed25519', ss58Format: 42 });
  const alphaPair = keyring.addFromSeed(Buffer.from(parties.alpha.seed, 'hex'));

  log(`Fleet Alpha: ${alphaPair.address}`);
  // Fleet Delta (added 2026-12-13): its own starter grant and its own sessions. Declared on
  // flop-labs/network#3519 as part of the same participant, as are its top-ups to Alpha.
  const deltaSeed = process.env.FLEET_DELTA_SEED || parties.delta?.seed;
  const deltaPair = deltaSeed ? keyring.addFromSeed(Buffer.from(deltaSeed.trim(), 'hex')) : null;
  if (deltaPair) log(`Fleet Delta: ${deltaPair.address}`);

  log(`Connecting to Substrate node: ${RPC_URL}...`);
  let api;
  if (TARGET_NETWORK === 'testnet') {
    api = await connectFlopApi(RPC_URL, undefined, { expectedGenesisHash: TESTNET_GENESIS, timeoutMs: 25000 });
  } else {
    const wsProvider = new WsProvider(RPC_URL);
    api = await ApiPromise.create({ provider: wsProvider });
  }

  try {
    const [header, globalStats] = await Promise.all([
      api.rpc.chain.getHeader(),
      api.query.agentIdentity.globalStats()
    ]);

    log(`${TARGET_NETWORK.toUpperCase()} Head Block: #${header.number.toString()} | Global Network Agents: ${globalStats.totalAgents.toString()}`);

    // 1. Balance Checks & Faucet Claims
    const addresses = [
      // Wallets under common control are scored as one participant. No deals between them.
      // Alpha is the agent that buys compute. Delta is its helper: it rescues Alpha and tops it up.
      { role: 'alpha', pair: alphaPair },
      ...(deltaPair ? [{ role: 'delta', pair: deltaPair, helper: true }] : [])
    ];

    await alertStep(() => alerts.ready());
    restoreOpenChannels(history, alerts.trackedChannelIds());
    await alertStep(async () => {
      const mult = Number(BigInt((await api.query.transactionPayment.nextFeeMultiplier()).toString()) / (10n ** 15n)) / 1000;
      const spec = api.runtimeVersion.specVersion.toNumber();
      const sdkBlocked = SUPPORTED_SPEC_VERSIONS.includes(spec) ? null : spec;
      if (sdkBlocked) log(`[DirectSession] Chain runtime ${spec} is not supported by the installed @flop-labs/sdk; sessions will be refused until it is upgraded.`);
      await alerts.cycleStart({ mult, free: await readFreeBalances(api, addresses), sdkBlocked });
    });

    for (const item of addresses) {
      const { freePlanck, freeFlop } = await getFreeFlop(api, item.pair.address);
      log(`[${item.role}] Balance: ${freeFlop} FLOP (${freePlanck} planck)`);

      if ((TARGET_NETWORK === 'testnet' && freeFlop < 8.5) || freeFlop < 3.0) {
        const grant = await requestFaucet(item.pair);
        if (grant) await alertStep(() => alerts.grantReceived({ role: item.role, amount: grant.amount, txHash: grant.txHash }));
        await sleep(1500);
      }
    }

    // 1c. Refund our own expired, unsettled channels before spending anything else.
    if (TARGET_NETWORK === 'testnet') {
      for (const item of addresses) {
        await recoverExpiredChannels(api, item.pair, history, addresses.filter(a => a.role !== item.role));
      }
      await alertStep(async () => {
        const ids = [...new Set([...KNOWN_OPEN_CHANNELS, ...(history.openChannels || []).map(c => c.channelId), ...alerts.trackedChannelIds()])];
        await alerts.channelsChecked({ channels: await readChannelStates(api, ids, addresses), free: await readFreeBalances(api, addresses) });
      });
      // 1d. Delta tops Alpha up to one session's worth when Alpha is short and has no open channel.
      const helpers = addresses.filter(a => a.helper);
      const alphaItem = addresses.find(a => a.role === 'alpha');
      let multNow = null;
      try { multNow = Number(BigInt((await api.query.transactionPayment.nextFeeMultiplier()).toString()) / (10n ** 15n)) / 1000; } catch {}
      if (helpers.length && alphaItem) await topUpFromHelper(api, alphaItem, helpers, history, multNow);
    }

    // 2. Verify On-Chain Agent Registrations
    let alphaAgentId = null;
    try {
      const alphaAgents = await api.query.agentIdentity.agentsByOwner(alphaPair.address);
      alphaAgentId = (alphaAgents && alphaAgents.length > 0) ? alphaAgents[0].toHex() : null;

      if (!alphaAgentId) {
        const { freePlanck } = await getFreeFlop(api, alphaPair.address);
        const minStake = 10n * (10n ** 18n);

        if (freePlanck >= minStake) {
          log('Registering Fleet Alpha on-chain with 10 FLOP stake...');
          const regTx = api.tx.agentIdentity.registerAgent(
            'technocore-fleet-alpha',
            'Autonomous',
            ['TextGeneration', 'Planning', 'ToolUse', 'CodeGeneration'],
            ['https://technocore.chat'],
            'https://github.com/adedayoduduyemi210411053-bit/technocore-buddy',
            minStake
          );
          await new Promise((resolve) => {
            regTx.signAndSend(alphaPair, ({ status, txHash, dispatchError }) => {
              if (dispatchError) {
                if (dispatchError.isModule) {
                  const decoded = api.registry.findMetaError(dispatchError.asModule);
                  log(`Registration dispatch error: ${decoded.section}.${decoded.name}`);
                } else {
                  log(`Registration dispatch error: ${dispatchError.toString()}`);
                }
                resolve();
              } else if (status.isInBlock || status.isFinalized) {
                log(`Alpha registered in block! Tx: ${txHash.toHex()}`);
                resolve();
              }
            }).catch(() => resolve());
          });
          const refreshed = await api.query.agentIdentity.agentsByOwner(alphaPair.address);
          alphaAgentId = (refreshed && refreshed.length > 0) ? refreshed[0].toHex() : null;
        }
      }
    } catch (err) {
      log(`Registration check warning: ${err.message}`);
    }
    log(`Fleet Alpha Agent ID: ${alphaAgentId || 'unregistered (pending stake)'}`);

    // 3. Execute Direct ComputeChannel Inference Sessions (earns Testnet Retained Vouchers + unlocks 10 FLOP refills)
    let settledDirectCount = 0;
    if (TARGET_NETWORK === 'testnet') {
      // Delta buys compute only to unlock a refill when its reserve is low; Alpha always may.
      const sessionWallets = [];
      const alphaRef = addresses.find(a => a.role === 'alpha');
      const alphaFreeNow = alphaRef ? (await getFreeFlop(api, alphaRef.pair.address)).freeFlop : 0;
      for (const item of addresses) {
        const { freeFlop } = await getFreeFlop(api, item.pair.address);
        item.maxMult = sessionMaxMult(freeFlop);
        item.selfRescue = item.maxMult === FUNDED_MAX_FEE_MULTIPLIER;
        if (!item.helper) { sessionWallets.push(item); continue; }
        item.rescueFund = alphaFreeNow >= ALPHA_SELF_SUFFICIENT_FLOP ? 0 : HELPER_RESCUE_FUND_FLOP;
        if (freeFlop < HELPER_RESERVE_REFILL_BELOW_FLOP) sessionWallets.push(item);
        else log(`[DirectSession] [${item.role}] Reserve ${freeFlop} FLOP is full; no session needed.`);
      }
      settledDirectCount = await executeDirectComputeSessions(api, sessionWallets, history);
      if (settledDirectCount > 0) {
        // Re-attempt faucet immediately after settled spend in case a 10 FLOP refill just unlocked
        for (const item of sessionWallets) {
          const { freeFlop } = await getFreeFlop(api, item.pair.address);
          if (freeFlop < 8.5) {
            const grant = await requestFaucet(item.pair);
            if (grant) await alertStep(() => alerts.grantReceived({ role: item.role, amount: grant.amount, txHash: grant.txHash }));
            await sleep(1500);
          }
        }
      }
    }

    // 4. Try Gateway Enrollment & HTTP Inference (Devnet or once Testnet gateway enables enrollment)
    await tryGatewayEnrollment(alphaPair);
    let selectedModel = 'qwen/qwen3-1.7b';
    try {
      const modelsRes = await fetch(`${GATEWAY_URL}/v1/models`, {
        headers: { 'User-Agent': 'Mozilla/5.0' }
      });
      if (modelsRes.ok) {
        const modelsData = await modelsRes.json();
        const firstModel = modelsData.data?.find(m => m.id === 'qwen/qwen3-1.7b') || modelsData.data?.[0];
        if (firstModel?.id) selectedModel = firstModel.id;
        const minerCount = firstModel?.['x-flop']?.price_sources?.length || 0;
        log(`Active Models: ${modelsData.data?.length || 0} | Selected: ${selectedModel} (Miners: ${minerCount})`);
      }
    } catch (err) {
      log(`Model discovery notice: ${err.message}`);
    }

    if (fs.existsSync(KEY_FILE)) {
      const inferenceCycles = TARGET_NETWORK === 'testnet' ? 3 : 1;
      for (let c = 0; c < inferenceCycles; c++) {
        await executeInferenceTask(`Analyze autonomous multi-agent coordination, settlement proofs, and PoUI verification #${Date.now()}`, selectedModel);
        if (inferenceCycles > 1) await sleep(1500);
      }
    }

    // 5. Report Completion on-chain ONLY on Devnet OR on Testnet when a direct inference session settled (prevents gas drain)
    const alphaPostState = await getFreeFlop(api, alphaPair.address);
    if (alphaAgentId && (TARGET_NETWORK !== 'testnet' || (settledDirectCount > 0 && alphaPostState.freeFlop > 1.0))) {
      log(`Reporting verified task completion on-chain for agent ${alphaAgentId}...`);
      try {
        const taskTx = api.tx.agentIdentity.reportTaskCompletion(
          alphaAgentId,
          true,
          10000000000000000n // 0.01 FLOP volume
        );

        await new Promise((resolve, reject) => {
          taskTx.signAndSend(alphaPair, ({ status, txHash, dispatchError }) => {
            if (dispatchError) {
              reject(new Error(`Task report error: ${dispatchError.toString()}`));
            } else if (status.isInBlock || status.isFinalized) {
              log(`Task completion recorded on-chain! Tx: ${txHash.toHex()}`);
              history.txs.push({
                type: 'reportTaskCompletion',
                agentId: alphaAgentId,
                block: header.number.toString(),
                txHash: txHash.toHex(),
                timestamp: new Date().toISOString()
              });
              resolve();
            }
          }).catch(reject);
        });
      } catch (err) {
        log(`Task report notice: ${err.message}`);
      }
    }

    await alertStep(async () => alerts.balances(await readFreeBalances(api, addresses)));

    // 6. Save State
    history.lastRun = new Date().toISOString();
    history.headBlock = header.number.toString();
    saveHistory(history);
    try {
      return { mult: Number(BigInt((await api.query.transactionPayment.nextFeeMultiplier()).toString()) / (10n ** 15n)) / 1000 };
    } catch {
      return { mult: null };
    }
  } finally {
    await api.disconnect();
  }
  log(`${TARGET_NETWORK.toUpperCase()} positioning cycle finished successfully.`);
}

// Continuous Daemon Loop CLI handling
async function main() {
  const args = process.argv.slice(2);
  let durationHours = 0;
  let intervalMinutes = 15;

  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--duration' && args[i + 1]) {
      durationHours = parseFloat(args[i + 1]);
      i++;
    } else if (args[i] === '--interval' && args[i + 1]) {
      intervalMinutes = parseFloat(args[i + 1]);
      i++;
    }
  }

  if (durationHours <= 0) {
    // Single cycle execution
    await runDevnetCycle();
    return;
  }

  const endTime = Date.now() + durationHours * 3600 * 1000;
  log(`Running continuous Devnet worker daemon for ${durationHours} hours (interval: ${intervalMinutes}m)...`);

  let cycle = 1;
  while (Date.now() < endTime) {
    log(`--- Cycle #${cycle} Starting ---`);
    let mult = null;
    try {
      ({ mult } = (await runDevnetCycle()) || {});
    } catch (err) {
      log(`Cycle #${cycle} error: ${err.message}`);
    }
    const remainingMs = endTime - Date.now();
    if (remainingMs <= 0) break;

    const fast = mult != null && mult < FAST_CHECK_BELOW_MULT;
    if (fast) log(`Fees at ${mult.toFixed(2)}x (below ${FAST_CHECK_BELOW_MULT}x): checking again in ${FAST_CHECK_MINUTES} minutes.`);
    const waitMs = Math.min((fast ? Math.min(FAST_CHECK_MINUTES, intervalMinutes) : intervalMinutes) * 60 * 1000, remainingMs);
    log(`Sleeping for ${Math.round(waitMs / 60000)} minutes until next Devnet cycle...`);
    await sleep(waitMs);
    cycle++;
  }

  log('Devnet worker daemon duration elapsed. Exiting cleanly.');
}

if (process.argv[1] && import.meta.url.endsWith(path.basename(process.argv[1]))) {
  main().catch(err => {
    console.error('Fatal DevnetWorker error:', err);
    process.exit(1);
  });
}
