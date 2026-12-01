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
  const secret = await hmac(new TextEncoder().encode("WebAppData"), BOT_TOKEN);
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
