// Offline tests for alerts.mjs, using a fake GitHub. Run: node --test test_alerts.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import { FleetAlerts, parseState } from './alerts.mjs';

const CH = '0xd0f717a87c3dcbdf';

function fakeGitHub() {
  const gh = { issues: [], comments: [], down: false, failComments: false };
  gh.fetch = async (url, { method, body }) => {
    const reply = (status, data) => ({ ok: status < 300, status, json: async () => data });
    if (gh.down) throw new Error('network down');
    const data = body ? JSON.parse(body) : null;
    if (method === 'GET') return reply(200, gh.issues);
    if (method === 'POST' && url.endsWith('/comments')) {
      if (gh.failComments) return reply(502, {});
      gh.comments.push(data.body);
      return reply(201, {});
    }
    if (method === 'POST') {
      const issue = { number: gh.issues.length + 1, title: data.title, body: data.body, user: { login: 'github-actions[bot]' } };
      gh.issues.push(issue);
      return reply(201, issue);
    }
    const target = gh.issues.find(i => i.number === Number(url.split('/').pop()));
    target.body = data.body;
    return reply(200, target);
  };
  return gh;
}
const run = (gh) => new FleetAlerts({ token: 't', repo: 'me/repo', log: () => {}, fetchImpl: gh.fetch });
const stuck = { alpha: 0.0256, delta: 1 };

test('does nothing without a token', async () => {
  const gh = fakeGitHub();
  const a = new FleetAlerts({ repo: 'me/repo', log: () => {}, fetchImpl: gh.fetch });
  await a.cycleStart({ mult: 5, free: stuck });
  await a.sessionSettled({ role: 'delta', escrowFlop: 0.5 });
  assert.equal(gh.issues.length, 0);
});

test('high fees and no change stay quiet, across restarts, with one issue', async () => {
  const gh = fakeGitHub();
  for (let i = 0; i < 3; i++) {
    const a = run(gh);
    await a.cycleStart({ mult: 95, free: stuck });
    await a.channelsChecked({ channels: { [CH]: { state: 'Open', escrow: 0.505 } }, alphaFree: 0.0256 });
    await a.balances(stuck);
  }
  assert.equal(gh.issues.length, 1);
  assert.equal(gh.comments.length, 0);
});

test('low fees alert once per dip, even after a restart', async () => {
  const gh = fakeGitHub();
  for (const mult of [14, 13.9, 9, 15, 13, 21, 12]) await run(gh).cycleStart({ mult, free: stuck });
  assert.equal(gh.comments.length, 2);
  assert.match(gh.comments[0], /Fees dropped to 13\.9x/);
  assert.match(gh.comments[1], /Fees dropped to 12\.0x/);
});

test('reports the refund once', async () => {
  const gh = fakeGitHub();
  let a = run(gh);
  await a.cycleStart({ mult: 95, free: stuck });
  await a.channelsChecked({ channels: { [CH]: { state: 'Open', escrow: 0.505 } }, alphaFree: 0.0256 });
  for (let i = 0; i < 2; i++) {
    a = run(gh);
    await a.channelsChecked({ channels: { [CH]: { state: 'Closed', escrow: 0.505 } }, alphaFree: 0.5306 });
  }
  assert.equal(gh.comments.length, 1);
  assert.match(gh.comments[0], /Alpha's FLOP came back[\s\S]*0\.0256 FLOP -> 0\.5306 FLOP/);
});

test('does not claim a refund when the balance did not rise', async () => {
  const gh = fakeGitHub();
  const a = run(gh);
  await a.cycleStart({ mult: 95, free: stuck });
  await a.channelsChecked({ channels: { [CH]: { state: 'Open', escrow: 0.505 } }, alphaFree: 0.0256 });
  await a.channelsChecked({ channels: { [CH]: { state: 'Settling', escrow: 0.505 } }, alphaFree: 0.0256 });
  assert.equal(gh.comments.length, 0);
  await a.channelsChecked({ channels: { [CH]: { state: 'gone', escrow: 0 } }, alphaFree: 0.0256 });
  assert.equal(gh.comments.length, 1);
  assert.doesNotMatch(gh.comments[0], /came back/);
});

test('a grant is reported once; a top-up is not a grant; a late grant is caught', async () => {
  const gh = fakeGitHub();
  const a = run(gh);
  await a.cycleStart({ mult: 95, free: stuck });
  await a.grantReceived({ role: 'delta', amount: 10, txHash: '0xabc' });
  await run(gh).cycleStart({ mult: 95, free: { alpha: 5, delta: 11 } });
  assert.equal(gh.comments.length, 1);
  assert.match(gh.comments[0], /The faucet sent 10 FLOP to Delta/);
  await run(gh).cycleStart({ mult: 95, free: { alpha: 15, delta: 11 } });
  assert.equal(gh.comments.length, 2);
  assert.match(gh.comments[1], /Alpha received a refill/);
});

test('outside text cannot add mentions or links', async () => {
  const gh = fakeGitHub();
  await run(gh).sessionSettled({ role: 'delta', model: '@someone [x](http://evil)', minerName: '`#1`', escrowFlop: 0.502, channelId: CH, settleTx: '0x1' });
  assert.doesNotMatch(gh.comments[0], /@|\]\(|#1/);
});

test('GitHub being down never throws, and the alert is sent later', async () => {
  const gh = fakeGitHub();
  const a = run(gh);
  gh.down = true;
  await a.sessionSettled({ role: 'delta', model: 'm', minerName: 'n', escrowFlop: 0.502, channelId: CH, settleTx: '0x1' });
  gh.down = false;
  await a.cycleStart({ mult: 95, free: stuck });
  assert.equal(gh.comments.length, 1);
});

test('an unsent alert survives a runner restart', async () => {
  const gh = fakeGitHub();
  gh.failComments = true;
  await run(gh).cycleStart({ mult: 9, free: stuck });
  assert.equal(parseState(gh.issues[0].body).outbox.length, 1);
  gh.failComments = false;
  await run(gh).cycleStart({ mult: 9, free: stuck });
  assert.equal(gh.comments.length, 1);
});

test('ignores a look-alike issue opened by someone else', async () => {
  const gh = fakeGitHub();
  gh.issues.push({ number: 1, title: 'Fleet alerts', body: '', user: { login: 'stranger' } });
  await run(gh).cycleStart({ mult: 9, free: stuck });
  assert.equal(gh.issues.length, 2);
});
