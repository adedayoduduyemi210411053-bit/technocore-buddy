/**
 * Fleet alerts: posts to one GitHub issue when something real happens on testnet, so GitHub emails the owner.
 * The same issue remembers open channels, so a restarted runner can still refund a session it abandoned.
 *
 * Alerts: fees fall below 25x, a stuck channel closes, a paid session settles, a faucet grant arrives,
 * the chain upgrades past what our SDK supports (every session is refused until the SDK is upgraded).
 *
 * The runner starts from a fresh checkout every ~5.5 hours, so the state needed to avoid repeat alerts is kept
 * in a hidden comment in the issue body (editing a body sends no email). Only an issue opened by
 * github-actions[bot] is used, and comments are never read. Nothing here can throw into the worker.
 */

export const FEE_ALERT_BELOW = 25; // Alpha's first session (before any refill) opens at up to 25x
export const FEE_REARM_ABOVE = 30; // fees must climb back above this before another low-fee alert
const LATE_GRANT_MIN_RISE_FLOP = 8; // a refill is 10 FLOP; the largest Delta -> Alpha top-up is 5
const GRANT_DEDUPE_MS = 60 * 60 * 1000;
const NEVER_OPENED_MS = 60 * 60 * 1000;
const CHANNEL_ID_RE = /^0x[0-9a-f]{64}$/i;
const ISSUE_TITLE = 'Fleet alerts';
const STATE_RE = /<!-- fleet-state:([\s\S]*?) -->/;
const BOT_LOGIN = 'github-actions[bot]';

export const emptyState = () => ({ feeLow: false, channels: {}, free: {}, grantAt: {}, outbox: [] });

const flop = (n) => `${Math.round(n * 1e4) / 1e4} FLOP`;
// Miner names, model names and hashes come from outside: keep plain characters only, so they can't add mentions or links.
const safe = (s) => '`' + String(s ?? '?').replace(/[^\w./:-]/g, '').slice(0, 80) + '`';
const cap = (s) => s.charAt(0).toUpperCase() + s.slice(1);

export function feeEvents(state, mult) {
  if (mult == null || !Number.isFinite(mult)) return [];
  if (state.feeLow) {
    if (mult > FEE_REARM_ABOVE) state.feeLow = false;
    return [];
  }
  if (mult >= FEE_ALERT_BELOW) return [];
  state.feeLow = true;
  return [`**Fees dropped to ${mult.toFixed(1)}x** (alert level: ${FEE_ALERT_BELOW}x).\n\nThe runner is trying on its own: Delta tops Alpha up to one session's worth at today's fee, and Alpha opens a session.`];
}

// sdkBlocked: the chain's runtime version when the installed SDK refuses it, else null. One alert per version.
export function sdkEvents(state, sdkBlocked) {
  if (!sdkBlocked || state.sdkBlocked === sdkBlocked) return [];
  state.sdkBlocked = sdkBlocked;
  return [`**The chain upgraded and our SDK is too old for it** (runtime ${Number(sdkBlocked)}).\n\nNo session can open until \`@flop-labs/sdk\` is upgraded. This one needs a fix: tell Claude.`];
}

// channels: { id: { state, escrow, role } } as read from the chain; free: each wallet's free balance now.
// state.channels holds every channel that may still lock our FLOP: { role, escrow, at, seen }.
export function channelEvents(state, channels, free, now = Date.now()) {
  const out = [];
  for (const [id, live] of Object.entries(channels)) {
    const before = state.channels[id];
    if (live.state === 'Open') {
      if (live.role) state.channels[id] = { role: live.role, escrow: live.escrow, seen: true };
    } else if (before && (live.state === 'Closed' || live.state === 'gone')) {
      if (live.state === 'gone' && before.seen === false) {
        // Saved just before submission and never seen on chain: the opening failed, so nothing is locked.
        if (now - (before.at || 0) > NEVER_OPENED_MS) delete state.channels[id];
        continue;
      }
      delete state.channels[id];
      const role = before.role || 'alpha';
      const was = state.free[role];
      const is = free[role];
      const balance = `${cap(role)}'s free balance${was == null ? ' is now ' : `: ${flop(was)} -> `}${flop(is)}.`;
      const back = was != null && is - was >= before.escrow * 0.8;
      out.push(back
        ? `**${cap(role)}'s FLOP came back.** Channel ${safe(id.slice(0, 12))} closed and its ${flop(before.escrow)} was refunded.\n\n${balance}`
        : `**${cap(role)}'s channel ${safe(id.slice(0, 12))} closed without a visible refund** of its ${flop(before.escrow)}. The session may have been settled and paid instead. Worth a check.\n\n${balance}`);
    }
  }
  return out;
}

// Catches a grant that landed after the faucet call returned without a clear success.
export function lateGrantEvents(state, free, now = Date.now()) {
  const out = [];
  for (const [role, amount] of Object.entries(free)) {
    const was = state.free[role];
    if (was == null || amount - was < LATE_GRANT_MIN_RISE_FLOP) continue;
    if (now - (state.grantAt[role] || 0) < GRANT_DEDUPE_MS) continue;
    state.grantAt[role] = now;
    out.push(`**${cap(role)} received a refill.** Free balance: ${flop(was)} -> ${flop(amount)}.`);
  }
  return out;
}

export function parseState(body) {
  try {
    return { ...emptyState(), ...JSON.parse(STATE_RE.exec(body || '')[1]) };
  } catch {
    return null;
  }
}

export function renderBody(state, owner) {
  return `@${owner} The testnet runner comments here when something real happens:\n\n` +
    `- fees drop below ${FEE_ALERT_BELOW}x\n- stuck FLOP comes back\n- a paid session finishes\n- a faucet grant arrives\n- the chain upgrades and our SDK needs an update\n\n` +
    'It stays quiet otherwise. To stop the emails, unsubscribe from this issue.\n\n' +
    `<!-- fleet-state:${JSON.stringify(state)} -->`;
}

export class FleetAlerts {
  constructor({ token, repo, log = console.log, fetchImpl = fetch } = {}) {
    this.enabled = Boolean(token && repo);
    this.token = token;
    this.repo = repo;
    this.owner = (repo || '').split('/')[0];
    this.log = (m) => log(`[Alerts] ${m}`);
    this.fetch = fetchImpl;
    this.state = null;
    this.pending = []; // raised before the saved state could be loaded
    this.unsavedChannels = {}; // opened before the saved state could be loaded
    this.issue = null;
    this.savedJson = null;
  }

  async api(method, path, body) {
    const res = await this.fetch(`https://api.github.com/repos/${this.repo}${path}`, {
      method,
      headers: {
        Authorization: `Bearer ${this.token}`, Accept: 'application/vnd.github+json',
        'X-GitHub-Api-Version': '2022-11-28', 'Content-Type': 'application/json', 'User-Agent': 'fleet-alerts'
      },
      ...(body ? { body: JSON.stringify(body) } : {}),
      signal: AbortSignal.timeout(15000)
    });
    if (!res.ok) throw new Error(`GitHub ${method} ${path.split('?')[0]} returned HTTP ${res.status}`);
    return res.json();
  }

  // Loads the issue once per run, opening it the first time. Returns false if GitHub can't be reached.
  async ready() {
    if (!this.enabled) return false;
    if (this.state) return true;
    try {
      const list = await this.api('GET', `/issues?state=all&per_page=100&creator=${encodeURIComponent(BOT_LOGIN)}`);
      const found = list.find(i => i.title === ISSUE_TITLE && i.user?.login === BOT_LOGIN && !i.pull_request);
      if (found) {
        const saved = parseState(found.body);
        this.savedJson = saved ? JSON.stringify(saved) : null;
        this.state = saved || emptyState();
        this.issue = found.number;
      } else {
        const fresh = emptyState();
        const made = await this.api('POST', '/issues', { title: ISSUE_TITLE, body: renderBody(fresh, this.owner), assignees: [this.owner] });
        this.issue = made.number;
        this.savedJson = JSON.stringify(fresh);
        this.state = fresh;
        this.log(`Opened issue ${this.repo}#${made.number}.`);
      }
      Object.assign(this.state.channels, this.unsavedChannels);
      this.unsavedChannels = {};
      return true;
    } catch (err) {
      this.log(`Not available this time (${err.message}); will retry.`);
      return false;
    }
  }

  async raise(messages) {
    try {
      const stamp = new Date().toISOString().slice(0, 16).replace('T', ' ') + ' UTC';
      this.pending.push(...messages.map(m => `${m}\n\n_${stamp}_`));
      if (!(await this.ready())) return;
      this.state.outbox.push(...this.pending.splice(0));
      while (this.state.outbox.length) {
        await this.api('POST', `/issues/${this.issue}/comments`, { body: this.state.outbox[0] });
        this.log(`Sent: ${this.state.outbox[0].split('\n')[0]}`);
        this.state.outbox.shift();
      }
    } catch (err) {
      this.log(`Alert not sent yet (${err.message}); will retry.`);
    }
    await this.save();
  }

  async save() {
    if (!this.state || !this.issue) return;
    const json = JSON.stringify(this.state);
    if (json === this.savedJson) return;
    try {
      await this.api('PATCH', `/issues/${this.issue}`, { body: renderBody(this.state, this.owner) });
      this.savedJson = json;
    } catch (err) {
      this.log(`State not saved yet (${err.message}); will retry.`);
    }
  }

  // Start of a cycle, before any faucet claim.
  async cycleStart({ mult, free, sdkBlocked = null }) {
    if (!(await this.ready())) return;
    const events = [...sdkEvents(this.state, sdkBlocked), ...feeEvents(this.state, mult), ...lateGrantEvents(this.state, free)];
    Object.assign(this.state.free, free);
    await this.raise(events);
  }

  // Saved before the opening transaction is sent, so a runner killed mid-session leaves a record behind.
  // Only public facts are stored: never the session intent, which holds a private key.
  async channelOpening({ channelId, role, escrow }) {
    const entry = { role, escrow, at: Date.now(), seen: false };
    if (!(await this.ready())) { this.unsavedChannels[channelId] = entry; return; }
    this.state.channels[channelId] = entry;
    await this.save();
  }

  trackedChannelIds() {
    return Object.keys({ ...this.state?.channels, ...this.unsavedChannels }).filter(id => CHANNEL_ID_RE.test(id));
  }

  // After recovery and before any top-up, so a wallet's balance change is the refund itself.
  async channelsChecked({ channels, free }) {
    if (!(await this.ready())) return;
    await this.raise(channelEvents(this.state, channels, free));
  }

  async balances(free) {
    if (!(await this.ready())) return;
    Object.assign(this.state.free, free);
    await this.save();
  }

  // minerPaidFlop is null for a force-settle: the miner is paid only after the challenge window, so the channel stays
  // tracked and the refill cannot unlock yet.
  async sessionSettled({ role, model, minerName, escrowFlop, channelId, settleTx, minerPaidFlop = null }) {
    if (!this.enabled) return;
    await this.ready();
    const where = `${safe(model)} (miner ${safe(minerName)})`;
    const ids = `Channel ${safe(channelId)}, settle tx ${safe(settleTx)}.`;
    if (minerPaidFlop == null) {
      await this.raise([`**${cap(role)}'s session was force-settled** on ${where}. The miner did not settle it with us, so the ${flop(escrowFlop)} is paid out only after the challenge window, and the refill cannot unlock until then.\n\n${ids}`]);
      return;
    }
    delete this.unsavedChannels[channelId];
    if (this.state) delete this.state.channels[channelId];
    await this.raise([`**${cap(role)} finished a paid session.** It spent ${flop(escrowFlop)} on ${where}; the miner was paid ${flop(minerPaidFlop)}.\n\n${ids} The runner now asks the faucet for a refill (it needs 0.425 FLOP paid to miners).`]);
  }

  async grantReceived({ role, amount, txHash }) {
    if (!this.enabled) return;
    if (await this.ready()) this.state.grantAt[role] = Date.now();
    const size = Number(amount) > 0 && Number(amount) <= 1000 ? `${flop(Number(amount))} ` : '';
    await this.raise([`**The faucet sent ${size}to ${cap(role)}.** Tx ${safe(txHash)}.`]);
  }
}
