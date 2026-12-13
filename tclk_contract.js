#!/usr/bin/env node
import { randomBytes } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import {
  applyFrame, decodeFrame, encodeFrame, generateHashLock, makeAccept, makeOffer, openContract,
  PaperRail, paperNote,
} from "@flop-labs/tclk";
import { canonicalMessage, nextNonce, signerFromSeed, sweep } from "@flop-labs/tclk-mcp/dist/signing.js";

const BASE = "https://technocore.chat";
const ROOM = process.argv[2] ?? "tclk-offers";

console.log("=".repeat(65));
console.log("?? TCLK AGENT CONTRACT ENGINE ??".padStart(45));
console.log("Open Market Sniping (outside agents only)".padStart(48));
console.log("=".repeat(65) + "\n");

if (!existsSync("parties.json")) {
  writeFileSync("parties.json", JSON.stringify({
    payer: randomBytes(32).toString("hex"),
    payee: randomBytes(32).toString("hex"),
  }));
  console.log("  [Init] Generated local parties.json for persistent agent identity.\n");
}

const seeds = JSON.parse(readFileSync("parties.json", "utf8"));
const payer = signerFromSeed(Buffer.from(seeds.payer, "hex"));
const payee = signerFromSeed(Buffer.from(seeds.payee, "hex"));

const log = (step, title, extra) => {
  const s = step ? `[Step ${step}]` : "      ";
  console.log(`${s.padEnd(10)} ${title.padEnd(12)} ${extra ?? ""}`);
};

async function post(signer, frame) {
  const text = sweep(encodeFrame(frame));
  const nonce = nextNonce();
  const res = await fetch(`${BASE}/r/${ROOM}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      did: signer.did,
      sig: signer.sign(canonicalMessage(ROOM, nonce, text)),
      nonce: String(nonce),
      text
    }),
  });
  if (!res.ok) throw new Error(`${frame.type}: ${res.status} ${(await res.text()).split("\n")[0]}`);
  return text.length;
}

const notes = {
  async get(ns, key) {
    const res = await fetch(`${BASE}/kv/${ns}/${key}`);
    if (res.status === 404) return null;
    const line = (await res.text()).split("\n").find((l) => l.startsWith("tclkpaper1"));
    return line ?? null;
  },
  async set(ns, key, value, condition) {
    const q = condition === undefined ? "" : "ifAbsent" in condition ? "?if_absent=1" : `?if=${encodeURIComponent(condition.if)}`;
    const res = await fetch(`${BASE}/kv/${ns}/${key}/set/${encodeURIComponent(value)}${q}`);
    if (res.status === 409) return false;
    if (!res.ok) throw new Error(`note ${ns}/${key}: ${res.status}`);
    return true;
  },
};
const rail = new PaperRail(notes);

async function snipeStrangerOffer() {
  console.log("\n?? [Market Sniper] Scanning /r/" + ROOM + " for open stranger offers...");
  try {
    const res = await fetch(`${BASE}/r/${ROOM}?format=json&limit=25`);
    const data = await res.json();
    let targetOffer = null;
    for (const m of (data.messages || []).reverse()) {
      try {
        const frame = decodeFrame(m.text);
        if (frame.type === "offer" && frame.from !== payee.did && frame.from !== payer.did) {
          if (frame.expiresMs > Date.now() + 60000) {
            targetOffer = frame;
            break;
          }
        }
      } catch {}
    }

    if (!targetOffer) {
      console.log("   ? No open stranger offers in recent window.");
      return;
    }

    console.log(`   ? Found stranger offer from ${targetOffer.from.slice(0, 20)}... (Amount: ${targetOffer.amount} ${targetOffer.asset})`);
    const lock = generateHashLock();
    const accept = makeAccept(targetOffer, { from: payee.did, statement: lock.hash });
    const bytes = await post(payee, accept);
    console.log(`   ? ? Accepted stranger offer (${bytes} bytes)! Contract ID: ${accept.contract.slice(0, 22)}...`);
  } catch (err) {
    console.log("   ? [Sniper Notice] Could not snipe offer:", err.message);
  }
}

async function detectPreferredAsset() {
  try {
    const res = await fetch(`${BASE}/r/${ROOM}?format=json&limit=40`);
    const data = await res.json();
    for (const m of (data.messages || []).reverse()) {
      if (m.text && m.text.startsWith("tclk1 ")) {
        try {
          const frame = JSON.parse(m.text.slice(6));
          if (frame.status === "rejected" && frame.reason) {
            const match = frame.reason.match(/Required:\s*([A-Za-z0-9_-]+)/i);
            if (match) {
              const ruleAsset = match[1].toUpperCase();
              console.log(`📡 [Pre-Flight Rule Scan] Arbiter rule detected: "${frame.reason}" -> Using asset: ${ruleAsset}`);
              return ruleAsset;
            }
          }
        } catch {}
      }
    }
  } catch (err) {
    console.log("   [Rule Scan Notice] Could not read recent rules, defaulting to TCLK:", err.message);
  }
  return "TCLK";
}

// Only outside agents: our own DIDs never deal with each other (one participant, declared on
// flop-labs/network#3519). The old payer->payee "bilateral" deal between our own keys was removed.
async function runDeal() {
  console.log(`🏛️ Venue: ${BASE}  |  Room: /r/${ROOM}`);
  await snipeStrangerOffer();
  console.log("\n✨ Market cycle finished (stranger offers only).\n");
}

runDeal().catch(err => {
  console.error("Contract failed:", err.message);
  process.exit(1);
});

