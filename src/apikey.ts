/**
 * APIキー認証。OAuth と違い「アプリ」の概念が無い。
 *
 *   APIキー（期限なし） → POST /auth/exchange → JWT（1時間）
 *
 * OAuth の refresh_token と違い **APIキーの値は使っても変わらない**ので、
 * 複数の環境が同じキーを持っても互いを無効化しない（取り合いが起きない）。
 *
 * キーの渡し方:
 *   主のキー（優先順）
 *     1. 環境変数 MF_API_KEY
 *     2. 環境変数 MF_API_KEY_FILE が指すファイル
 *     3. ~/.mf-api-key
 *   追加のキー（任意。1本のキーに入れられる事業者は100社までのため）
 *     4. 環境変数 MF_API_KEYS_DIR が指すフォルダ（既定 ~/.mf-api-keys/）の中のファイル。
 *        1ファイルに1キー。ファイル名がキーの名前になる。「.」で始まるファイルは読まない。
 *
 * キーが1本だけなら、これまでと同じく事業者を調べずにそのキーで呼ぶ。
 * 2本以上あるときは、事業者番号からその事業者が入っているキーを選ぶ
 * （同じ事業者が複数のキーに入っていれば、主のキー → 名前順の先のキー）。
 */
import { readFileSync, readdirSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

const EXCHANGE_URL = "https://api.biz.moneyforward.com/auth/exchange";
const TENANT_URL = "https://api.biz.moneyforward.com/v2/tenant/tenant_user";

/** 事業者→キーの対応を引き直すまでの時間。見つからない事業者が来たときはその場で引き直す */
const OFFICE_MAP_TTL_MS = 60 * 60_000;
/** 見つからない事業者で引き直す間隔の下限（存在しない番号の連打で MF を叩き続けない） */
const OFFICE_MAP_RETRY_MS = 30_000;

export type KeySource = {
  /** キーの名前（値ではない）。主のキーは "main" */
  name: string;
  /** どこから読んだか（表示用。値は含まない） */
  source: string;
  value: string;
};

export type Office = {
  office_code: string;
  name: string;
  roles: string[];
  has_accounting: boolean;
};

const jwtCache = new Map<string, { jwt: string; expiresAt: number }>();

function readFileTrim(path: string): string | undefined {
  try {
    const v = readFileSync(path, "utf8").trim();
    return v || undefined;
  } catch {
    return undefined;
  }
}

function extraKeysDir(): string {
  return process.env.MF_API_KEYS_DIR?.trim() || join(homedir(), ".mf-api-keys");
}

function noKeyError(): Error {
  return new Error(
    "APIキーが見つかりません。環境変数 MF_API_KEY か、~/.mf-api-key（600）に入れてください。\n" +
      "発行: https://app-portal.moneyforward.com/api-keys/ → 複数事業者タブ → 新規登録\n" +
      "  利用可能サービス: 会計 と 事業者情報\n" +
      "  利用可能事業者: ページ送りも確認し、アクセスしたい会社だけ選択する。新規顧問先は使用中のキーの編集画面からチェック追加・保存が必要\n" +
      "  100社を超えるときはキーを分け、2本目以降は ~/.mf-api-keys/<名前>（600）に置く"
  );
}

/** 使えるキーをすべて読む（呼ぶたびに読み直すので、キーを足しても再起動は要らない） */
export function readApiKeys(): KeySource[] {
  const keys: KeySource[] = [];
  const direct = process.env.MF_API_KEY?.trim();
  if (direct) {
    keys.push({ name: "main", source: "環境変数 MF_API_KEY", value: direct });
  } else {
    const path = process.env.MF_API_KEY_FILE?.trim() || join(homedir(), ".mf-api-key");
    const v = readFileTrim(path);
    if (v) keys.push({ name: "main", source: process.env.MF_API_KEY_FILE?.trim() ? "MF_API_KEY_FILE" : "~/.mf-api-key", value: v });
  }

  const dir = extraKeysDir();
  let names: string[] = [];
  try {
    names = readdirSync(dir).filter((n) => !n.startsWith(".")).sort();
  } catch {
    /* フォルダが無ければ追加のキーは無し */
  }
  for (const n of names) {
    const p = join(dir, n);
    try {
      if (!statSync(p).isFile()) continue;
    } catch {
      continue;
    }
    const v = readFileTrim(p);
    if (!v || keys.some((k) => k.value === v)) continue; // 空・同じキーの二重登録は読まない
    keys.push({ name: n, source: `${process.env.MF_API_KEYS_DIR?.trim() ? "MF_API_KEYS_DIR" : "~/.mf-api-keys"}/${n}`, value: v });
  }

  if (keys.length === 0) throw noKeyError();
  return keys;
}

/** 主のキー（無ければ追加のキーの先頭）。値は表示しないこと */
export function readApiKey(): string {
  return readApiKeys()[0].value;
}

async function jwtFor(key: KeySource, force: boolean, signal?: AbortSignal): Promise<string> {
  const cached = jwtCache.get(key.value);
  if (!force && cached && Date.now() < cached.expiresAt - 60_000) return cached.jwt;

  const res = await fetch(EXCHANGE_URL, {
    method: "POST",
    headers: { Authorization: `Bearer ${key.value}`, Accept: "application/json" },
    signal,
  });
  const text = await res.text();
  const label = `（キー「${key.name}」）`;

  if (res.status === 429) {
    const retry = res.headers.get("Retry-After");
    throw new Error(
      `APIキーの交換がレート制限に当たりました${label}（毎分100回）。${retry ? `${retry}秒` : "しばらく"}待ってください。`
    );
  }
  if (!res.ok) {
    throw new Error(
      `APIキーの交換に失敗しました${label}: HTTP ${res.status}\n${text}\n` +
        (res.status === 401 ? "キーが無効か失効しています。アプリポータルで確認してください。" : "")
    );
  }

  const body = JSON.parse(text) as { access_token?: string; expires_in?: number };
  if (!body.access_token) throw new Error(`交換の応答に access_token がありません${label}:\n${text}`);

  jwtCache.set(key.value, { jwt: body.access_token, expiresAt: Date.now() + (body.expires_in ?? 3600) * 1000 });
  return body.access_token;
}

async function officesOfKey(key: KeySource, signal?: AbortSignal): Promise<Office[]> {
  const res = await fetch(TENANT_URL, {
    headers: { Authorization: `Bearer ${await jwtFor(key, false, signal)}`, Accept: "application/json" },
    signal,
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`事業者一覧の取得に失敗（キー「${key.name}」）: HTTP ${res.status}\n${text}`);

  const items = (JSON.parse(text).items ?? []) as Array<{
    tenant_code: string;
    tenant_name: string;
    tenant_user_roles?: string[];
  }>;
  return items.map((o) => {
    const roles = o.tenant_user_roles ?? [];
    return {
      office_code: o.tenant_code,
      name: o.tenant_name,
      roles,
      has_accounting: roles.some((r) => r.includes("会計")),
    };
  });
}

export type KeyOffices = { name: string; source: string; offices: Office[] | null; error?: string };

/** キーごとの事業者一覧。失敗したキーは error に理由を入れて返す（ほかのキーは止めない） */
async function officesByKey(keys: KeySource[], signal?: AbortSignal): Promise<KeyOffices[]> {
  return Promise.all(
    keys.map(async (k) => {
      try {
        return { name: k.name, source: k.source, offices: await officesOfKey(k, signal) };
      } catch (e) {
        return { name: k.name, source: k.source, offices: null, error: e instanceof Error ? e.message : String(e) };
      }
    })
  );
}

// ---- 事業者 → キー の対応（キーが2本以上のときだけ使う） ----

type OfficeMap = { at: number; fingerprint: string; byOffice: Map<string, string>; failed: string[] };
let officeMap: OfficeMap | null = null;
let building: Promise<OfficeMap> | null = null;

function fingerprintOf(keys: KeySource[]): string {
  return keys.map((k) => `${k.name}\u0000${k.value.length}\u0000${k.value.slice(-6)}`).join("\u0001");
}

/** キーごとの一覧から事業者→キーの対応を作って覚える。全部のキーが失敗したときは覚えない（次の呼び出しでまた引く） */
function remember(fingerprint: string, per: KeyOffices[]): OfficeMap {
  const byOffice = new Map<string, string>();
  for (const k of per) for (const o of k.offices ?? []) if (!byOffice.has(o.office_code)) byOffice.set(o.office_code, k.name);
  const failed = per.filter((k) => k.error).map((k) => `「${k.name}」: ${(k.error ?? "").split("\n")[0]}`);
  const map = { at: Date.now(), fingerprint, byOffice, failed };
  if (per.some((k) => k.offices)) officeMap = map;
  return map;
}

function buildOfficeMap(keys: KeySource[], signal?: AbortSignal): Promise<OfficeMap> {
  if (building) return building;
  const fingerprint = fingerprintOf(keys);
  building = (async () => {
    try {
      return remember(fingerprint, await officesByKey(keys, signal));
    } finally {
      building = null;
    }
  })();
  return building;
}

async function keyForOffice(keys: KeySource[], office: string, signal?: AbortSignal): Promise<KeySource> {
  const fp = fingerprintOf(keys);
  let map = officeMap;
  if (!map || map.fingerprint !== fp || Date.now() - map.at > OFFICE_MAP_TTL_MS) map = await buildOfficeMap(keys, signal);
  let name = map.byOffice.get(office);
  if (!name && Date.now() - map.at > OFFICE_MAP_RETRY_MS) {
    // キーに事業者を足した直後など。一度だけ引き直す
    map = await buildOfficeMap(keys, signal);
    name = map.byOffice.get(office);
  }
  const key = name ? keys.find((k) => k.name === name) : undefined;
  if (key) return key;
  throw new Error(
    `事業者 ${office} は、設定されているどのAPIキー（${keys.map((k) => k.name).join("、")}）にも入っていません。` +
      "list_offices で一覧を確認してください。新規顧問先なら https://app-portal.moneyforward.com/api-keys/ の複数事業者タブで、" +
      "いずれかのキーの利用可能事業者にチェックを追加して保存してください。" +
      (map.failed.length ? `\n事業者一覧を取れなかったキー: ${map.failed.join(" / ")}` : "")
  );
}

/**
 * JWT を取得する。1時間有効なので期限の1分前まで使い回す。
 * officeCode を渡すと、キーが2本以上のときはその事業者が入っているキーの JWT を返す。
 */
export async function getJwt(force = false, signal?: AbortSignal, officeCode?: string): Promise<string> {
  const keys = readApiKeys();
  if (keys.length === 1 || !officeCode) return jwtFor(keys[0], force, signal);
  return jwtFor(await keyForOffice(keys, officeCode, signal), force, signal);
}

/**
 * 使えるキーごとの事業者一覧（キーの値は含まない）。
 * OAuth 版のような自前のトークン台帳は要らない。MF が持っているものを引くだけ。
 */
export async function listOfficesByKey(): Promise<KeyOffices[]> {
  const keys = readApiKeys();
  const per = await officesByKey(keys);
  if (keys.length > 1) remember(fingerprintOf(keys), per); // ついでに事業者→キーの対応も新しくする
  return per;
}

/**
 * 使える事業者の一覧（すべてのキーを合わせ、重複は除く）。
 * どのキーでも取れなかったときだけエラーにする。
 */
export async function listOffices(): Promise<Office[]> {
  return mergeOffices(await listOfficesByKey());
}

/** キーごとの一覧を1つにまとめる（重複は先のキーを残す）。どのキーでも取れなかったときはエラー */
export function mergeOffices(per: KeyOffices[]): Office[] {
  if (!per.some((k) => k.offices)) throw new Error(per.map((k) => k.error).join("\n"));
  const seen = new Set<string>();
  const all: Office[] = [];
  for (const k of per) {
    for (const o of k.offices ?? []) {
      if (seen.has(o.office_code)) continue;
      seen.add(o.office_code);
      all.push(o);
    }
  }
  return all;
}

/** 事業者一覧の合計と、キーごとの件数・失敗（表示用） */
export function summarizeKeys(per: KeyOffices[]) {
  return per.map((k) => ({
    name: k.name,
    source: k.source,
    offices: k.offices ? k.offices.length : null,
    ...(k.error ? { error: k.error.split("\n")[0] } : {}),
  }));
}
