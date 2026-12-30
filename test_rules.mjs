// Offline tests for the session fee gate and the Delta -> Alpha top-up. Run: node --test test_rules.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import { sessionMaxMult, sessionCostFlop, bootstrapTopUp, fetchSessionOffers } from './devnet_worker.mjs';

const ESCROW = 0.502;
const alpha = 0.6806; // balances on 2026-12-25
const delta = 0.6433;
const transferFee = (mult) => 0.0022 * mult;

test('a wallet without a refill opens at up to 25x; one holding a refill at any fee', () => {
  assert.equal(sessionMaxMult(alpha), 25);
  assert.equal(sessionMaxMult(3.99), 25);
  assert.equal(sessionMaxMult(4), 100);
  assert.equal(sessionMaxMult(10.5), 100);
});

test('no top-up while fees are above 25x', () => {
  for (const mult of [25.1, 40, 100]) {
    assert.equal(bootstrapTopUp({ mult, targetFree: alpha, helperFree: delta, transferFee: transferFee(mult) }).send, 0);
  }
});

test('at 25x and below, Delta sends just enough for one session and keeps the refund fee', () => {
  for (const mult of [15, 20, 25]) {
    const plan = bootstrapTopUp({ mult, targetFree: alpha, helperFree: delta, transferFee: transferFee(mult) });
    assert.ok(plan.send > 0, `sends at ${mult}x`);
    const alphaAfter = alpha + plan.send;
    const deltaAfter = delta - transferFee(mult) - plan.send;
    assert.ok(sessionCostFlop({ selfRescue: false }, mult, ESCROW) <= alphaAfter, `Alpha affords a session at ${mult}x`);
    assert.ok(deltaAfter >= 0.014 * mult + 0.01, `Delta can still pay a timeout at ${mult}x`);
    assert.ok(alphaAfter - sessionCostFlop({ selfRescue: false }, mult, ESCROW) < 0.03, `no more than needed at ${mult}x`);
  }
});

test('below about 8x Alpha already has enough and nothing is sent', () => {
  assert.equal(bootstrapTopUp({ mult: 8, targetFree: alpha, helperFree: delta, transferFee: transferFee(8) }).send, 0);
});

test('Delta does not send what it needs for the refund fee', () => {
  const plan = bootstrapTopUp({ mult: 25, targetFree: alpha, helperFree: 0.45, transferFee: transferFee(25) });
  assert.equal(plan.send, 0);
  assert.equal(plan.reason, 'short');
});

test('after the top-up Delta cannot afford a session of its own, so it stays the rescue wallet', () => {
  const plan = bootstrapTopUp({ mult: 25, targetFree: alpha, helperFree: delta, transferFee: transferFee(25) });
  const deltaAfter = delta - transferFee(25) - plan.send;
  assert.ok(sessionCostFlop({ selfRescue: false, rescueFund: 0.2 }, 25, ESCROW) > deltaAfter);
});

test('with a 10 FLOP refill Alpha can run a session at 100x and still pay its own refund', () => {
  const cost = sessionCostFlop({ selfRescue: true }, 100, ESCROW);
  assert.ok(cost < 3.5 && cost <= 10, `cost ${cost}`);
  assert.ok(cost > ESCROW + 0.014 * 100, 'keeps the timeout fee aside');
});

test('offers missing from the first page are found under their own model', async () => {
  const row = (miner, model_slug) => ({ offer: { miner, nonce: '1' }, model_slug });
  const reply = (data) => ({ ok: true, json: async () => ({ data }) });
  const fake = async (url) => {
    if (url.includes('model=cheap')) return reply([row('m2', 'cheap')]);
    if (url.includes('model=')) return { ok: false, status: 500 };
    return url.includes('/api/miners') ? reply([{ model: 'cheap' }]) : reply([row('m1', 'pricey')]);
  };
  assert.deepEqual((await fetchSessionOffers(fake)).map(r => r.offer.miner), ['m1', 'm2']);
  await assert.rejects(fetchSessionOffers(async () => ({ ok: false, status: 503 })), /503/);
});
