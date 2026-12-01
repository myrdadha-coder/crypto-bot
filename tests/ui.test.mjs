import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import vm from "node:vm";

const html = readFileSync(new URL("../index.html", import.meta.url), "utf8");
const mirror = readFileSync(new URL("../public/index.html", import.meta.url), "utf8");

function inlineScripts(source) {
  const scripts = [];
  for (const tag of source.split("<script").slice(1)) {
    const openEnd = tag.indexOf(">");
    const closeStart = tag.indexOf("</script>");
    if (openEnd < 0 || closeStart < 0 || tag.slice(0, openEnd).includes("src=")) continue;
    const body = tag.slice(openEnd + 1, closeStart);
    if (body.trim()) scripts.push(body);
  }
  return scripts;
}

test("published HTML mirror is byte-for-byte identical to source", () => {
  assert.equal(html, mirror);
});

test("all inline JavaScript parses", () => {
  const scripts = inlineScripts(html);
  assert.ok(scripts.length > 0, "expected inline application scripts");
  assert.doesNotThrow(() => new vm.Script(scripts.join("\n")));
});

test("all inline onclick handlers reference declared functions", () => {
  const declared = new Set([...html.matchAll(/\\bfunction\\s+([A-Za-z_$][\\w$]*)\\s*\\(/g)].map(match => match[1]));
  const ignored = new Set(["confirm", "alert", "prompt"]);
  const calls = new Set();
  for (const match of html.matchAll(/\\bonclick\\s*=\\s*["']([^"']+)["']/g)) {
    for (const call of match[1].matchAll(/\\b([A-Za-z_$][\\w$]*)\\s*\\(/g)) {
      if (!ignored.has(call[1])) calls.add(call[1]);
    }
  }
  const missing = [...calls].filter(name => !declared.has(name));
  assert.deepEqual(missing, [], "undefined inline click handlers");
});

test("bottom navigation has exactly five working destinations", () => {
  const buttons = [...html.matchAll(/<button[^>]*class=["'][^"']*navbtn[^"']*["'][^>]*data-screen=["']([^"']+)["'][^>]*>([\\s\\S]*?)<\\/button>/g)];
  assert.equal(buttons.length, 5);
  const screens = new Set([...html.matchAll(/<section[^>]*class=["'][^"']*screen[^"']*["'][^>]*id=["']([^"']+)["']/g)].map(match => match[1]));
  assert.deepEqual(buttons.map(match => match[1]), ["wallet", "market", "exchange", "p2p", "profile"]);
  for (const [, screen, labelMarkup] of buttons) {
    assert.ok(screens.has(screen), "missing screen for " + screen);
    const label = labelMarkup.replace(/<[^>]*>/g, "").trim();
    assert.ok(label.length > 0, "empty navigation label for " + screen);
  }
});

test("HTML IDs are unique", () => {
  const ids = [...html.matchAll(/\\bid=["']([^"']+)["']/g)].map(match => match[1]);
  const duplicates = ids.filter((id, index) => ids.indexOf(id) !== index);
  assert.deepEqual([...new Set(duplicates)], []);
});

test("external money flows and the USDT game remain unavailable", () => {
  assert.match(html, /Внешнее пополнение не подключено/);
  assert.match(html, /Вывод.*недоступен|Внешние переводы отключены/);
  assert.match(html, /Игра за USDT[\\s\\S]*?Экран недоступен/);
  assert.doesNotMatch(html, /api\\/demo\\/(?:deposit|withdraw|order|game)/);
});
