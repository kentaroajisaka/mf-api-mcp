import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { createServer } from "../dist/server.js";
import { getJwt } from "../dist/apikey.js";

// 主のキー（main）と、追加のキー2本（staff-01・staff-02）。値は試験用の作り物
const apiBase = "https://api-accounting.moneyforward.com/api/v3";
const exchangeUrl = "https://api.biz.moneyforward.com/auth/exchange";
const tenantUrl = "https://api.biz.moneyforward.com/v2/tenant/tenant_user";
const accessibleUrl = `${apiBase}/accessible_offices`;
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
const calls = { exchange: [], accessible: [], tenantUser: [], api: [] };
let staff02Broken = false;
let accessibleAllBroken = false;
let accessibleDelayMs = 0;
let reject401Once = null; // このJWTを1回だけ401で断る
let oddRows = false; // staff-02 の一覧に、番号の欠けた行・名前の欠けた行を混ぜる
let rejectAccessible401Once = null; // 事業者一覧で、このJWTを1回だけ401で断る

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
  writeFileSync(join(dir, "keys", "README.md"), "not a key", { mode: 0o600 });
  writeFileSync(join(dir, "keys", "staff-01.bak"), "key-backup", { mode: 0o600 });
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
      // 発行者が所属している事業者（どのキーでも同じ一覧）。振り分け・一覧には使わないこと
      calls.tenantUser.push(keyOfJwt(auth));
      return Response.json({ items: [{ tenant_code: "1111-0001", tenant_name: "主のキーの会社", tenant_user_roles: ["会計:管理者"] }, { tenant_code: "8888-0001", tenant_name: "所属だけの会社", tenant_user_roles: [] }] });
    }
    if (url === accessibleUrl) {
      const key = keyOfJwt(auth);
      calls.accessible.push(key);
      if (rejectAccessible401Once && auth === rejectAccessible401Once) {
        rejectAccessible401Once = null;
        return new Response("expired", { status: 401 });
      }
      if (accessibleDelayMs) await new Promise((r) => setTimeout(r, accessibleDelayMs));
      if (accessibleAllBroken || (key === "key-staff-02" && staff02Broken)) return new Response("broken", { status: 500 });
      return Response.json({
        accessible_offices: [
          ...keyOffices[key].map(([code, name]) => ({ code, name, type: "corporate", accounting_periods: [] })),
          ...(key === "key-staff-02" && oddRows ? [{ name: "番号の無い行" }, { code: "", name: "空の番号" }, { code: "4444-0001" }] : []),
        ],
      });
    }
    if (url.startsWith(`${apiBase}/`)) {
      const u = new URL(url);
      calls.api.push({ office: u.searchParams.get("office_code"), key: keyOfJwt(auth) });
      if (reject401Once && auth === reject401Once) {
        reject401Once = null;
        return new Response("expired", { status: 401 });
      }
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
  // 「.」で始まるファイル・README・控え・主のキーと同じ値のファイルは読まない
  for (const k of ["key-hidden", "not a key", "key-backup"]) assert.ok(!calls.exchange.includes(k), k);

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
  assert.ok(!/key-(main|staff)|SECRET/.test(JSON.stringify(body)));
});

test("同時に呼んでも、事業者一覧はキーごとに1回だけ引く", async () => {
  await client.callTool({ name: "list_offices", arguments: {} });
  // 30秒の間隔を過ぎた扱いにするため、見つからない事業者を2回目以降に混ぜずに、キーを1本足して取り直させる
  writeFileSync(join(dir, "keys", "staff-03"), "key-staff-02-copy", { mode: 0o600 });
  keyOffices["key-staff-02-copy"] = [["5555-0001", "足したキーの会社"]];
  calls.accessible.length = 0;
  const offices = ["1111-0001", "2222-0001", "3333-0001", "5555-0001", "1111-0001"];
  const results = await Promise.all(offices.map((o) => client.callTool({ name: "mfc_ca_getAccounts", arguments: { office_code: o } })));
  for (const r of results) assert.equal(r.isError, undefined, JSON.stringify(r.content));
  assert.deepEqual([...calls.accessible].sort(), ["key-main", "key-staff-01", "key-staff-02", "key-staff-02-copy"]);
});

test("401 のときは同じキーで JWT を取り直す", async () => {
  calls.api.length = 0;
  calls.exchange.length = 0;
  reject401Once = jwtOf("key-staff-01");
  const r = await client.callTool({ name: "mfc_ca_getAccounts", arguments: { office_code: "2222-0001" } });
  assert.equal(r.isError, undefined, JSON.stringify(r.content));
  assert.deepEqual(calls.api.map((c) => c.key), ["key-staff-01", "key-staff-01"]);
  assert.deepEqual(calls.exchange, ["key-staff-01"]);
});

test("一覧が一時的に全部取れなくても、前の対応で使い続け「入っていない」とは言わない", async () => {
  accessibleAllBroken = true;
  try {
    // 取り直しを起こす（全部失敗）
    const lst = await client.callTool({ name: "list_offices", arguments: {} });
    assert.equal(lst.isError, true);
    calls.api.length = 0;
    const r = await client.callTool({ name: "mfc_ca_getAccounts", arguments: { office_code: "3333-0001" } });
    assert.equal(r.isError, undefined, JSON.stringify(r.content));
    assert.deepEqual(calls.api, [{ office: "3333-0001", key: "key-staff-02" }]);
    // 前の対応に無い事業者は「決められませんでした」と答える
    const miss = await client.callTool({ name: "mfc_ca_getAccounts", arguments: { office_code: "4444-0002" } });
    assert.equal(miss.isError, true);
    assert.match(miss.content[0].text, /決められませんでした/);
    assert.doesNotMatch(miss.content[0].text, /入っていません/);
  } finally {
    accessibleAllBroken = false;
  }
});

test("形の合わないキー（途中に改行など）は MF に送らず、値を出さずに理由だけ返す", async () => {
  const p = join(dir, "keys", "broken");
  writeFileSync(p, "key-SECRET-XYZ\nメモ", { mode: 0o600 });
  try {
    calls.exchange.length = 0;
    const body = parse(await client.callTool({ name: "list_offices", arguments: {} }));
    assert.ok(!calls.exchange.some((k) => k.includes("SECRET")));
    const broken = body.keys.find((k) => k.name === "broken");
    assert.equal(broken.offices, null);
    assert.match(broken.error, /キー「broken」の形式が正しくありません/);
    const status = await client.callTool({ name: "auth_status", arguments: {} });
    for (const r of [JSON.stringify(body), JSON.stringify(status)]) assert.ok(!r.includes("SECRET"));
    // 形の合わないキーがあると、見つからない事業者を「入っていない」と言い切らない
    const miss = await client.callTool({ name: "mfc_ca_getAccounts", arguments: { office_code: "4444-0003" } });
    assert.match(miss.content[0].text, /決められませんでした/);
    assert.ok(!miss.content[0].text.includes("SECRET"));
  } finally {
    rmSync(p);
  }
});

test("通信の例外の文面（ヘッダーの値が入ることがある）は出さない", async () => {
  const saved = globalThis.fetch;
  globalThis.fetch = async (input, init) => {
    if (String(input) === exchangeUrl) throw new TypeError(`Headers.append: "${init.headers.Authorization}" is an invalid header value.`);
    return saved(input, init);
  };
  writeFileSync(join(dir, "keys", "staff-04"), "key-SECRET-NET", { mode: 0o600 });
  try {
    const body = await client.callTool({ name: "list_offices", arguments: {} });
    const text = JSON.stringify(body);
    assert.ok(!text.includes("SECRET"), text);
    assert.match(text, /MFとの通信に失敗しました（キー「staff-04」）: TypeError/);
  } finally {
    globalThis.fetch = saved;
    rmSync(join(dir, "keys", "staff-04"));
  }
});

test("1本のキーの一覧が取れないときは、そのキーの前回の対応で使い続ける", async () => {
  await client.callTool({ name: "list_offices", arguments: {} });
  staff02Broken = true;
  try {
    await client.callTool({ name: "list_offices", arguments: {} }); // staff-02 だけ失敗
    calls.api.length = 0;
    const r = await client.callTool({ name: "mfc_ca_getAccounts", arguments: { office_code: "3333-0001" } });
    assert.equal(r.isError, undefined, JSON.stringify(r.content));
    assert.deepEqual(calls.api, [{ office: "3333-0001", key: "key-staff-02" }]);
  } finally {
    staff02Broken = false;
  }
});

test("事業者が別のキーへ移ったあとに古いキーが失敗しても、新しいキーへ送る", async () => {
  await client.callTool({ name: "list_offices", arguments: {} });
  const moved = keyOffices["key-staff-02"].shift(); // 3333-0001 を staff-02 から staff-01 へ
  keyOffices["key-staff-01"].push(moved);
  staff02Broken = true;
  try {
    await client.callTool({ name: "list_offices", arguments: {} });
    calls.api.length = 0;
    const r = await client.callTool({ name: "mfc_ca_getAccounts", arguments: { office_code: "3333-0001" } });
    assert.equal(r.isError, undefined, JSON.stringify(r.content));
    assert.deepEqual(calls.api, [{ office: "3333-0001", key: "key-staff-01" }]);
  } finally {
    staff02Broken = false;
    keyOffices["key-staff-01"].pop();
    keyOffices["key-staff-02"].unshift(moved);
  }
});

test("短いタイムアウトの呼び出しが切れても、相乗りした別の呼び出しは巻き込まれない", async () => {
  writeFileSync(join(dir, "keys", "staff-05"), "key-staff-02-copy2", { mode: 0o600 }); // 取り直しを起こす
  keyOffices["key-staff-02-copy2"] = [["6666-0001", "もう1つの会社"]];
  accessibleDelayMs = 200;
  try {
    calls.api.length = 0;
    const short = getJwt(false, AbortSignal.timeout(20), "1111-0001");
    const other = client.callTool({ name: "mfc_ca_getAccounts", arguments: { office_code: "2222-0001" } });
    await assert.rejects(short);
    const r = await other;
    assert.equal(r.isError, undefined, JSON.stringify(r.content));
    assert.deepEqual(calls.api, [{ office: "2222-0001", key: "key-staff-01" }]);
  } finally {
    accessibleDelayMs = 0;
    rmSync(join(dir, "keys", "staff-05"));
  }
});

test("事業者一覧は accessible_offices（キーで使える事業者）で取り、tenant_user（発行者の所属）は使わない", async () => {
  const body = parse(await client.callTool({ name: "list_offices", arguments: {} }));
  assert.ok(!body.offices.some((o) => o.office_code === "8888-0001"), "所属だけの会社は出さない");
  assert.ok(body.offices.every((o) => o.has_accounting === true && !("roles" in o)));
  assert.equal(body.with_accounting, body.total);
  assert.deepEqual(calls.tenantUser, []);
});

test("事業者一覧が401なら、そのキーの JWT を取り直して一度だけやり直す", async () => {
  await client.callTool({ name: "list_offices", arguments: {} }); // JWT を覚えさせる
  calls.exchange.length = 0;
  rejectAccessible401Once = "jwt-for-key-staff-01";
  const body = parse(await client.callTool({ name: "list_offices", arguments: {} }));
  assert.equal(rejectAccessible401Once, null);
  assert.ok(calls.exchange.includes("key-staff-01"), "staff-01 の JWT を取り直す");
  assert.equal(body.keys.find((k) => k.name === "staff-01")?.offices, 2);
  assert.ok(!body.keys.find((k) => k.name === "staff-01")?.error);
});

test("事業者一覧の番号の欠けた行は捨て、名前の欠けた行は名前を空にして使う", async () => {
  oddRows = true;
  try {
    const body = parse(await client.callTool({ name: "list_offices", arguments: {} }));
    const staff02 = body.keys.find((k) => k.name === "staff-02");
    assert.equal(staff02.offices, keyOffices["key-staff-02"].length + 1);
    const added = body.offices.find((o) => o.office_code === "4444-0001");
    assert.equal(added?.name, "");
    assert.ok(body.offices.every((o) => typeof o.office_code === "string" && o.office_code !== ""));
  } finally {
    oddRows = false;
  }
});
