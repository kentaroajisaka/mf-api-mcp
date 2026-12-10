import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { createServer } from "../dist/server.js";

// 主のキー（main）と、追加のキー2本（staff-01・staff-02）。値は試験用の作り物
const apiBase = "https://api-accounting.moneyforward.com/api/v3";
const exchangeUrl = "https://api.biz.moneyforward.com/auth/exchange";
const tenantUrl = "https://api.biz.moneyforward.com/v2/tenant/tenant_user";
const keyOffices = {
  "key-main": [["1111-0001", "主のキーの会社"], ["9999-0000", "両方にある会社"]],
  "key-staff-01": [["2222-0001", "新しい顧問先A"], ["9999-0000", "両方にある会社"]],
  "key-staff-02": [["3333-0001", "新しい顧問先B"]],
};

let dir;
let client;
let server;
let originalFetch;
const saved = {};
const calls = { exchange: [], tenant: [], api: [] };
let staff02Broken = false;

const jwtOf = (key) => `jwt-for-${key}`;
const keyOfJwt = (jwt) => jwt.replace(/^jwt-for-/, "");

before(async () => {
  for (const k of ["MF_API_KEY", "MF_API_KEY_FILE", "MF_API_KEYS_DIR", "MF_OFFICE_CODE"]) saved[k] = process.env[k];
  dir = mkdtempSync(join(tmpdir(), "mf-api-multikey-"));
  writeFileSync(join(dir, "main"), "key-main\n", { mode: 0o600 });
  mkdirSync(join(dir, "keys"));
  writeFileSync(join(dir, "keys", "staff-02"), "key-staff-02", { mode: 0o600 });
  writeFileSync(join(dir, "keys", "staff-01"), " key-staff-01 \n", { mode: 0o600 });
  writeFileSync(join(dir, "keys", ".hidden"), "key-hidden", { mode: 0o600 });
  writeFileSync(join(dir, "keys", "dup-of-main"), "key-main", { mode: 0o600 });
  delete process.env.MF_API_KEY;
  delete process.env.MF_OFFICE_CODE;
  process.env.MF_API_KEY_FILE = join(dir, "main");
  process.env.MF_API_KEYS_DIR = join(dir, "keys");

  originalFetch = globalThis.fetch;
  globalThis.fetch = async (input, init) => {
    const url = String(input);
    const auth = String(init?.headers?.Authorization ?? "").replace(/^Bearer /, "");
    if (url === exchangeUrl) {
      calls.exchange.push(auth);
      if (!keyOffices[auth]) return new Response("unknown key", { status: 401 });
      return Response.json({ access_token: jwtOf(auth), expires_in: 3600 });
    }
    if (url === tenantUrl) {
      const key = keyOfJwt(auth);
      calls.tenant.push(key);
      if (key === "key-staff-02" && staff02Broken) return new Response("broken", { status: 500 });
      return Response.json({
        items: keyOffices[key].map(([code, name]) => ({ tenant_code: code, tenant_name: name, tenant_user_roles: ["会計:管理者"] })),
      });
    }
    if (url.startsWith(`${apiBase}/`)) {
      const u = new URL(url);
      calls.api.push({ office: u.searchParams.get("office_code"), key: keyOfJwt(auth) });
      return Response.json({ ok: true });
    }
    throw new Error(`Unexpected fetch: ${url}`);
  };

  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  server = createServer();
  client = new Client({ name: "multikey-test", version: "1.0.0" });
  await server.connect(serverTransport);
  await client.connect(clientTransport);
});

after(async () => {
  await client?.close();
  await server?.close();
  globalThis.fetch = originalFetch;
  for (const [k, v] of Object.entries(saved)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  rmSync(dir, { recursive: true, force: true });
});

const parse = (result) => JSON.parse(result.content[0].text);

test("list_offices は全キーの事業者をまとめ、重複を1つにする", async () => {
  const body = parse(await client.callTool({ name: "list_offices", arguments: {} }));
  assert.deepEqual(body.offices.map((o) => o.office_code).sort(), ["1111-0001", "2222-0001", "3333-0001", "9999-0000"]);
  assert.equal(body.total, 4);
  assert.deepEqual(body.keys.map((k) => [k.name, k.offices]), [["main", 2], ["staff-01", 2], ["staff-02", 1]]);
  // 「.」で始まるファイル・主のキーと同じ値のファイルは読まない
  assert.ok(!calls.exchange.includes("key-hidden"));
  // キーの値は応答に出さない
  assert.ok(!JSON.stringify(body).includes("key-main"));
});

test("事業者ごとに、その事業者が入っているキーで呼ぶ", async () => {
  calls.api.length = 0;
  for (const office of ["1111-0001", "2222-0001", "3333-0001", "9999-0000"]) {
    const r = await client.callTool({ name: "mfc_ca_getAccounts", arguments: { office_code: office } });
    assert.equal(r.isError, undefined, JSON.stringify(r.content));
  }
  assert.deepEqual(calls.api, [
    { office: "1111-0001", key: "key-main" },
    { office: "2222-0001", key: "key-staff-01" },
    { office: "3333-0001", key: "key-staff-02" },
    // 複数のキーに入っている事業者は主のキー
    { office: "9999-0000", key: "key-main" },
  ]);
});

test("どのキーにも無い事業者は MF を呼ばずに案内を返す", async () => {
  calls.api.length = 0;
  const r = await client.callTool({ name: "mfc_ca_getAccounts", arguments: { office_code: "4444-0001" } });
  assert.equal(r.isError, true);
  assert.match(r.content[0].text, /どのAPIキー（main、staff-01、staff-02）にも入っていません/);
  assert.equal(calls.api.length, 0);
});

test("1本のキーが一覧を返せなくても、ほかのキーの事業者は使える", async () => {
  staff02Broken = true;
  try {
    const body = parse(await client.callTool({ name: "list_offices", arguments: {} }));
    assert.deepEqual(body.offices.map((o) => o.office_code).sort(), ["1111-0001", "2222-0001", "9999-0000"]);
    const broken = body.keys.find((k) => k.name === "staff-02");
    assert.equal(broken.offices, null);
    assert.match(broken.error, /キー「staff-02」/);
    calls.api.length = 0;
    const r = await client.callTool({ name: "mfc_ca_getAccounts", arguments: { office_code: "2222-0001" } });
    assert.equal(r.isError, undefined, JSON.stringify(r.content));
    assert.deepEqual(calls.api, [{ office: "2222-0001", key: "key-staff-01" }]);
  } finally {
    staff02Broken = false;
  }
});

test("auth_status はキーの本数と名前・件数だけを返す", async () => {
  const body = parse(await client.callTool({ name: "auth_status", arguments: {} }));
  assert.match(body.api_key, /3本/);
  assert.deepEqual(body.keys.map((k) => k.name), ["main", "staff-01", "staff-02"]);
  assert.ok(!/key-(main|staff)/.test(JSON.stringify(body)));
});
