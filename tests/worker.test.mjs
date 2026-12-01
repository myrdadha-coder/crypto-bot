import test from "node:test";
import assert from "node:assert/strict";
import { webcrypto } from "node:crypto";

globalThis.crypto = webcrypto;
const { default: worker } = await import("../src/index.js");

const BOT_TOKEN = "123456:unit-test-token";

async function hmac(keyBytes, message) {
  const key = await crypto.subtle.importKey("raw", keyBytes, { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  return new Uint8Array(await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(message)));
}

async function makeInitData({ id = 123456789, authDate = Math.floor(Date.now() / 1000), firstName = "Test" } = {}) {
  const params = new URLSearchParams({
    auth_date: String(authDate),
    user: JSON.stringify({ id, first_name: firstName })
  });
  const checkString = [...params.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([k, v]) => k + "=" + v).join("\n");
  const secret = await hmac(new TextEncoder().encode(BOT_TOKEN), "WebAppData");
  const hash = [...await hmac(secret, checkString)].map(x => x.toString(16).padStart(2, "0")).join("");
  params.set("hash", hash);
  return params.toString();
}

function mockDb() {
  const calls = [];
  return {
    calls,
    prepare(sql) {
      const statement = {
        bind(...args) { this.args = args; return this; },
        async run() { calls.push({ method: "run", sql, args: this.args || [] }); return { meta: { changes: 1 } }; },
        async all() { calls.push({ method: "all", sql, args: this.args || [] }); return { results: [] }; },
        async first() { calls.push({ method: "first", sql, args: this.args || [] }); return null; }
      };
      return statement;
    },
    async batch() { throw new Error("Unexpected batch call in state smoke test"); }
  };
}

test("health endpoint is available without Telegram authentication", async () => {
  const response = await worker.fetch(new Request("https://worker.test/health"), {});
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { ok: true, service: "crypto-bot", mode: "virtual" });
});

test("private API rejects missing Telegram initData before touching the database", async () => {
  const DB = mockDb();
  const response = await worker.fetch(new Request("https://worker.test/api/demo/state"), { BOT_TOKEN, DB });
  assert.equal(response.status, 401);
  assert.deepEqual(await response.json(), { error: "Open inside Telegram" });
  assert.equal(DB.calls.length, 0);
});

test("private API rejects tampered Telegram initData", async () => {
  const DB = mockDb();
  const initData = await makeInitData();
  const tampered = initData.replace("first_name%22%3A%22Test", "first_name%22%3A%22Fake");
  const response = await worker.fetch(new Request("https://worker.test/api/demo/state", {
    headers: { "X-Telegram-Init-Data": tampered }
  }), { BOT_TOKEN, DB });
  assert.equal(response.status, 401);
  assert.equal(DB.calls.length, 0);
});

test("private API rejects expired Telegram initData", async () => {
  const DB = mockDb();
  const initData = await makeInitData({ authDate: Math.floor(Date.now() / 1000) - 86401 });
  const response = await worker.fetch(new Request("https://worker.test/api/demo/state", {
    headers: { "X-Telegram-Init-Data": initData }
  }), { BOT_TOKEN, DB });
  assert.equal(response.status, 401);
  assert.equal(DB.calls.length, 0);
});

test("valid Telegram initData opens the virtual state endpoint", async () => {
  const DB = mockDb();
  const initData = await makeInitData();
  const response = await worker.fetch(new Request("https://worker.test/api/demo/state", {
    headers: { "X-Telegram-Init-Data": initData }
  }), { BOT_TOKEN, DB });
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { mode: "virtual", balances: {}, offers: [], myOffers: [] });
  assert.equal(DB.calls.filter(x => x.method === "run").length, 1);
  assert.equal(DB.calls.filter(x => x.method === "all").length, 3);
});

test("future-dated Telegram initData is rejected", async () => {
  const DB = mockDb();
  const initData = await makeInitData({ authDate: Math.floor(Date.now() / 1000) + 3600 });
  const response = await worker.fetch(new Request("https://worker.test/api/demo/state", {
    headers: { "X-Telegram-Init-Data": initData }
  }), { BOT_TOKEN, DB });
  assert.equal(response.status, 401);
  assert.equal(DB.calls.length, 0);
});

test("transfer rejects self-transfer and malformed recipients before database lookup", async () => {
  const DB = mockDb();
  const initData = await makeInitData({ id: 123456789 });
  const response = await worker.fetch(new Request("https://worker.test/api/demo/transfer", {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-Telegram-Init-Data": initData },
    body: JSON.stringify({ recipient: "123456789", currency: "USDT", amount: 1 })
  }), { BOT_TOKEN, DB });
  assert.equal(response.status, 400);
  assert.equal(DB.calls.length, 1); // only the authenticated user upsert
});

test("transfer rejects unsupported currency and invalid precision", async () => {
  for (const payload of [
    { recipient: "987654321", currency: "DOGE", amount: 1 },
    { recipient: "987654321", currency: "USDT", amount: 0.000000001 }
  ]) {
    const DB = mockDb();
    const initData = await makeInitData();
    const response = await worker.fetch(new Request("https://worker.test/api/demo/transfer", {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Telegram-Init-Data": initData },
      body: JSON.stringify(payload)
    }), { BOT_TOKEN, DB });
    assert.equal(response.status, 400);
    assert.equal(DB.calls.length, 1);
  }
});

test("swap rejects same asset and invalid amount", async () => {
  for (const payload of [
    { from: "USDT", to: "USDT", amount: 1 },
    { from: "USDT", to: "BTC", amount: -1 }
  ]) {
    const DB = mockDb();
    const initData = await makeInitData();
    const response = await worker.fetch(new Request("https://worker.test/api/demo/swap", {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Telegram-Init-Data": initData },
      body: JSON.stringify(payload)
    }), { BOT_TOKEN, DB });
    assert.equal(response.status, 400);
    assert.equal(DB.calls.length, 1);
  }
});

test("P2P offer rejects USDT and invalid price before database mutation", async () => {
  const DB = mockDb();
  const initData = await makeInitData();
  const response = await worker.fetch(new Request("https://worker.test/api/demo/p2p/offer", {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-Telegram-Init-Data": initData },
    body: JSON.stringify({ currency: "USDT", amount: 1, priceUsd: 1 })
  }), { BOT_TOKEN, DB });
  assert.equal(response.status, 400);
  assert.equal(DB.calls.length, 1);
});

test("unknown P2P offer cannot be cancelled or purchased", async () => {
  const initData = await makeInitData();
  for (const route of ["/api/demo/p2p/cancel", "/api/demo/p2p/buy"]) {
    const DB = mockDb();
    const response = await worker.fetch(new Request("https://worker.test" + route, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Telegram-Init-Data": initData },
      body: JSON.stringify({ offerId: "not-a-real-offer" })
    }), { BOT_TOKEN, DB });
    assert.equal(response.status, 404);
    assert.equal(DB.calls.filter(x => x.method === "run").length, 1);
    assert.equal(DB.calls.filter(x => x.method === "first").length, 1);
  }
});

test("API preflight advertises required request headers", async () => {
  const response = await worker.fetch(new Request("https://worker.test/api/demo/state", { method: "OPTIONS" }), {});
  assert.equal(response.status, 204);
  assert.equal(response.headers.get("Access-Control-Allow-Origin"), "*");
  assert.match(response.headers.get("Access-Control-Allow-Headers"), /X-Telegram-Init-Data/);
});
