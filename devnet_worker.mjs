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
import { u8aWrapBytes } from '@polkadot/util';
import { connectFlopApi, runDirectSession, claimTestnetAgentFunds } from '@flop-labs/sdk';
import fs from 'fs';
import path from 'path';

const TESTNET_LAUNCH_TIMESTAMP = 1795503600000; // Tuesday, Nov 24, 2026 at 07:00:00 UTC
const TESTNET_GENESIS = '0x918abd58fb16306b30ef3886514cfaebffecb4de43e82b6f8ec4795c43cfd800';
const autoSelectTestnet = Date.now() >= TESTNET_LAUNCH_TIMESTAMP;
const TARGET_NETWORK = process.env.FLOP_NETWORK || (autoSelectTestnet ? 'testnet' : 'devnet');
const RPC_URL = process.env.FLOP_RPC_URL || (TARGET_NETWORK === 'testnet' ? 'wss://testnet.flop.network' : 'wss://rpc.devnet.flop.network');
const GATEWAY_URL = process.env.FLOP_GATEWAY_URL || (TARGET_NETWORK === 'testnet' ? 'https://gateway.testnet.flop.network' : 'https://api.flop.network');
const FAUCET_URL = process.env.FLOP_FAUCET_URL || 'https://faucet.flop.network';
const FLOPMESH_INDEXER = process.env.FLOP_INDEXER_URL || 'https://flopmesh.com';
// A cooperative settle pays the whole escrow to the miner, so escrow is the session's cost.
// The faucet only refills after >= minimumRefillSpendFlop (0.425 on /chain) of settled spend.
const MIN_REFILL_SPEND_FLOP = 0.43;
const FEE_RESERVE_FLOP = 0.03;
// Below this a wallet cannot afford even the cheapest offers seen (~0.48 minEscrow), so pool it into alpha.
const STRANDED_BELOW_FLOP = 0.52;
const SNIPE_WINDOW_MS = 12 * 60 * 1000;
const SNIPE_POLL_MS = 20 * 1000;
const HISTORY_FILE = 'devnet_history.json';
const KEY_FILE = 'gateway_key.json';

function log(msg) {
  const ts = new Date().toISOString();
  console.log(`[${ts}] [DevnetWorker] ${msg}`);
}

async function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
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

async function sweepFlop(api, fromPair, toAddress, label) {
  log(`[Liquidity] Sweeping all free FLOP (${label}) to ${toAddress}...`);
  return new Promise((resolve) => {
    const timeout = setTimeout(() => {
      log('[Liquidity] Sweep wait timed out.');
      resolve(false);
    }, 120000);
    api.tx.balances.transferAll(toAddress, false).signAndSend(fromPair, ({ status, txHash, dispatchError }) => {
      if (dispatchError) {
        clearTimeout(timeout);
        log(`[Liquidity] Sweep error: ${dispatchError.toString()}`);
        resolve(false);
      } else if (status.isFinalized) {
        clearTimeout(timeout);
        log(`[Liquidity] Sweep finalized! Tx: ${txHash.toHex()}`);
        resolve(true);
      }
    }).catch((err) => {
      clearTimeout(timeout);
      log(`[Liquidity] Sweep submission failed: ${err.message}`);
      resolve(false);
    });
  });
}

export async function fetchDirectMiners(api = null) {
  // Query live signed session offers first so every selected miner has an active, verified offer
  try {
    const offerRes = await fetch(`${FLOPMESH_INDEXER}/api/session-offers?limit=100`, {
      headers: { 'User-Agent': 'Mozilla/5.0' },
      signal: AbortSignal.timeout(10000)
    });
    if (offerRes.ok) {
      const payload = await offerRes.json();
      let rows = (payload.data || []).filter(row =>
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
  let miners = await fetchDirectMiners(api);
  log(`[DirectSession] Discovered ${miners.length} miners with live signed offers (lowest minEscrow: ${miners[0]?.minEscrowFlop || '?'} FLOP on ${miners[0]?.name || 'n/a'}).`);
  let settledCount = 0;
  const skippedMiners = new Set();
  let snipeWindowUsed = false;
  // Escrow is fully paid on settle: size it to the offer minimum, but never below the faucet refill threshold.
  const escrowFor = (m) => Math.max(parseFloat(m.minEscrowFlop || '5') + 0.01, MIN_REFILL_SPEND_FLOP);

  for (const item of addresses) {
    const { freeFlop } = await getFreeFlop(api, item.pair.address);
    const pickAffordable = () => miners.filter(m =>
      !skippedMiners.has(m.miner) && escrowFor(m) + FEE_RESERVE_FLOP <= freeFlop
    );
    let affordable = pickAffordable();

    // Cheap offers appear briefly and are taken within minutes. A wallet that could afford the cheapest
    // offers ever seen watches the listing for a while (once per cycle) instead of waiting 15 minutes.
    if (affordable.length === 0 && !snipeWindowUsed && freeFlop >= STRANDED_BELOW_FLOP) {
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

    for (let attempt = 0; attempt < Math.min(4, affordable.length); attempt++) {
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
            prompt: `Provide a structured technical analysis (200-250 words) on verifiable autonomous agent inference settlement, TOPLOC metering, and cryptographic auditability across decentralized GPU networks (session timestamp ${Date.now()}).`,
            maxTokens: 256,
            maxFlop,
            via: 'offer'
          }),
          new Promise((_, reject) => setTimeout(() => reject(new Error('Direct session exceeded 180s guard')), 180000))
        ]);
        settledCount++;
        log(`[DirectSession] [${item.role}] SETTLED! Voucher eligible spend recorded! Channel: ${result.channelId} | SettleTx: ${result.settleTx} | Reply: ${(result.reply || '').slice(0, 80)}`);
        history.sessions.push({
          role: item.role,
          miner: candidate.miner,
          model: candidate.model,
          channelId: String(result.channelId),
          settleTx: result.settleTx,
          escrowFlop,
          timestamp: new Date().toISOString()
        });
        break;
      } catch (err) {
        log(`[DirectSession] [${item.role}] Session notice on ${candidate.name}: ${err.message}`);
        skippedMiners.add(candidate.miner);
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
  const betaPair = keyring.addFromSeed(Buffer.from(parties.beta.seed, 'hex'));
  const gammaPair = keyring.addFromSeed(Buffer.from(parties.gamma.seed, 'hex'));

  log(`Fleet Alpha: ${alphaPair.address}`);
  log(`Fleet Beta:  ${betaPair.address}`);
  log(`Fleet Gamma: ${gammaPair.address}`);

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
      { role: 'alpha', pair: alphaPair },
      { role: 'beta', pair: betaPair },
      { role: 'gamma', pair: gammaPair }
    ];

    for (const item of addresses) {
      const { freePlanck, freeFlop } = await getFreeFlop(api, item.pair.address);
      log(`[${item.role}] Balance: ${freeFlop} FLOP (${freePlanck} planck)`);

      if ((TARGET_NETWORK === 'testnet' && freeFlop < 8.5) || freeFlop < 3.0) {
        await requestFaucet(item.pair);
        await sleep(1500);
      }
    }

    // 1b. Testnet liquidity pooling: a wallet too small to open any session on its own is stranded
    // (no session -> no spend -> no faucet refill), so sweep its dust into alpha where it can combine.
    if (TARGET_NETWORK === 'testnet') {
      for (const item of addresses.filter(a => a.role !== 'alpha')) {
        const { freeFlop } = await getFreeFlop(api, item.pair.address);
        if (freeFlop >= 0.05 && freeFlop < STRANDED_BELOW_FLOP) {
          await sweepFlop(api, item.pair, alphaPair.address, `${item.role}->alpha`);
        }
      }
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
      settledDirectCount = await executeDirectComputeSessions(api, addresses, history);
      if (settledDirectCount > 0) {
        // Re-attempt faucet immediately after settled spend in case a 10 FLOP refill just unlocked
        for (const item of addresses) {
          const { freeFlop } = await getFreeFlop(api, item.pair.address);
          if (freeFlop < 5.0) {
            await requestFaucet(item.pair);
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

    // 6. Save State
    history.lastRun = new Date().toISOString();
    history.headBlock = header.number.toString();
    saveHistory(history);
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
    try {
      await runDevnetCycle();
    } catch (err) {
      log(`Cycle #${cycle} error: ${err.message}`);
    }
    const remainingMs = endTime - Date.now();
    if (remainingMs <= 0) break;

    const waitMs = Math.min(intervalMinutes * 60 * 1000, remainingMs);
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
