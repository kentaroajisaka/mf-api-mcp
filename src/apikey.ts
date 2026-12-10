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
 *
 * 「キーに入っている事業者」は、クラウド会計 API の accessible_offices（そのキーで実際に使える事業者）で決める。
 * tenant_user は「発行者が所属している事業者」を返し、キーの「利用可能事業者」の選択とは関係がないので使わない
 * （同じ人が発行した2本のキーは、tenant_user ではどちらも同じ一覧になり、振り分けを誤る）。
 * MF リリースノート: 「複数事業者APIキーでは、アプリポータルで有効化した事業者のみが返却されます」。
 * クラウド会計を使えない事業者は含まれない。職員用 mf-api（mf-api-staff）の listAccessibleOffices と同じ考え方。
 */
import { readFileSync, readdirSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

const EXCHANGE_URL = "https://api.biz.moneyforward.com/auth/exchange";
const ACCESSIBLE_URL = "https://api-accounting.moneyforward.com/api/v3/accessible_offices";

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
  /** accessible_offices に入るのはクラウド会計を使える事業者だけなので、いつも true */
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

/** キーとして受け付ける形（印字できるASCIIだけ。改行・空白・全角は不可）。合わない値は MF に送らない */
const KEY_SHAPE = /^[\x21-\x7e]+$/;
/** 2本目以降のキーのファイル名（README・*.bak・エディタの控え*~ などは読まない） */
const KEY_NAME = /^[A-Za-z0-9_-]+$/;

export type InvalidKey = { name: string; source: string; error: string };

/** 使えるキーと、形が合わずに使わないキーを読む（呼ぶたびに読み直すので、キーを足しても再起動は要らない） */
export function readKeySet(): { keys: KeySource[]; invalid: InvalidKey[] } {
  const keys: KeySource[] = [];
  const invalid: InvalidKey[] = [];
  const add = (name: string, source: string, value: string) => {
    if (!KEY_SHAPE.test(value)) {
      invalid.push({ name, source, error: `キー「${name}」の形式が正しくありません（改行・空白・英数記号以外の文字が入っていないか確かめてください）` });
      return;
    }
    if (keys.some((k) => k.value === value)) return; // 同じキーの二重登録は読まない
    keys.push({ name, source, value });
  };

  const direct = process.env.MF_API_KEY?.trim();
  if (direct) {
    add("main", "環境変数 MF_API_KEY", direct);
  } else {
    const fromEnv = process.env.MF_API_KEY_FILE?.trim();
    const v = readFileTrim(fromEnv || join(homedir(), ".mf-api-key"));
    if (v) add("main", fromEnv || "~/.mf-api-key", v);
  }

  const dir = extraKeysDir();
  const dirLabel = process.env.MF_API_KEYS_DIR?.trim() ? dir : "~/.mf-api-keys";
  let names: string[] = [];
  try {
    names = readdirSync(dir).filter((n) => KEY_NAME.test(n) && n !== "main").sort();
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
    if (v) add(n, `${dirLabel}/${n}`, v);
  }

  if (keys.length === 0) {
    if (invalid.length) throw new Error(invalid.map((k) => k.error).join("\n"));
    throw noKeyError();
  }
  return { keys, invalid };
}

/** 使えるキーをすべて返す。値は表示しないこと */
export function readApiKeys(): KeySource[] {
  return readKeySet().keys;
}

/** 主のキー（無ければ追加のキーの先頭）。値は表示しないこと */
export function readApiKey(): string {
  return readApiKeys()[0].value;
}

/** 通信の例外の文面には送ったヘッダー（キーの値）が入ることがあるので、種類だけにする */
async function fetchFor(key: KeySource, url: string, init: RequestInit): Promise<Response> {
  try {
    return await fetch(url, init);
  } catch (e) {
    const kind = e instanceof Error ? e.name : "Error";
    const err = new Error(`MFとの通信に失敗しました（キー「${key.name}」）: ${kind}`);
    err.name = kind;
    throw err;
  }
}

async function jwtFor(key: KeySource, force: boolean, signal?: AbortSignal): Promise<string> {
  const cached = jwtCache.get(key.value);
  if (!force && cached && Date.now() < cached.expiresAt - 60_000) return cached.jwt;

  const res = await fetchFor(key, EXCHANGE_URL, {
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
  if (!body.access_token) throw new Error(`交換の応答に access_token がありません${label}`);

  jwtCache.set(key.value, { jwt: body.access_token, expiresAt: Date.now() + (body.expires_in ?? 3600) * 1000 });
  return body.access_token;
}

/** このキーで実際に使える事業者（accessible_offices）。JWT が先に失効していたら一度だけ取り直す */
async function officesOfKey(key: KeySource, signal?: AbortSignal): Promise<Office[]> {
  const get = async (force: boolean) =>
    fetchFor(key, ACCESSIBLE_URL, {
      headers: { Authorization: `Bearer ${await jwtFor(key, force, signal)}`, Accept: "application/json" },
      signal,
    });
  let res = await get(false);
  if (res.status === 401) res = await get(true);
  const text = await res.text();
  if (!res.ok) throw new Error(`事業者一覧の取得に失敗（キー「${key.name}」）: HTTP ${res.status}\n${text}`);

  // ページ送りは無い（2026-12-10 実測: 応答のキーは accessible_offices だけで、167社が1回で返った）
  const items = (JSON.parse(text).accessible_offices ?? []) as Array<{ code?: string; name?: string }>;
  return items
    .filter((o): o is { code: string; name?: string } => typeof o.code === "string" && o.code !== "")
    .map((o) => ({ office_code: o.code, name: o.name ?? "", has_accounting: true }));
}

export type KeyOffices = { name: string; source: string; offices: Office[] | null; error?: string };

/** キーごとの事業者一覧。失敗したキー・形の合わないキーは error に理由を入れて返す（ほかのキーは止めない） */
async function officesByKey(set: { keys: KeySource[]; invalid: InvalidKey[] }, signal?: AbortSignal): Promise<KeyOffices[]> {
  const ok = await Promise.all(
    set.keys.map(async (k): Promise<KeyOffices> => {
      try {
        return { name: k.name, source: k.source, offices: await officesOfKey(k, signal) };
      } catch (e) {
        return { name: k.name, source: k.source, offices: null, error: e instanceof Error ? e.message : String(e) };
      }
    })
  );
  return [...ok, ...set.invalid.map((k) => ({ name: k.name, source: k.source, offices: null, error: k.error }))];
}

// ---- 事業者 → キー の対応（キーが2本以上のときだけ使う） ----

type OfficeMap = {
  /** 実際に引いた時刻（引き直しの間隔に使う） */
  at: number;
  /** この時刻を過ぎたら引き直す。失敗したキーがあれば早めに引き直す */
  expiresAt: number;
  fingerprint: string;
  byOffice: Map<string, string>;
  failed: string[];
};
let officeMap: OfficeMap | null = null;
let building: Promise<OfficeMap> | null = null;
/** 一覧の取り直しは呼び出し元の signal を使わない（相乗りした別の呼び出しまで巻き込まないため） */
const OFFICE_LIST_TIMEOUT_MS = 30_000;
/** 失敗したキーがあったときに引き直すまでの時間 */
const OFFICE_MAP_FAILED_TTL_MS = 60_000;

function fingerprintOf(keys: KeySource[]): string {
  return keys.map((k) => `${k.name}\u0000${k.value.length}\u0000${k.value.slice(-6)}`).join("\u0001");
}

/**
 * キーごとの一覧から事業者→キーの対応を作って覚える。
 * 一覧を取れなかったキーは、前回の対応をそのまま持ち越す（一時的な失敗で使えていた事業者を止めない）。
 */
function remember(fingerprint: string, keys: KeySource[], per: KeyOffices[]): OfficeMap {
  const prev = officeMap;
  const byOffice = new Map<string, string>();
  // 先に今回取れたキーの対応を入れ、取れなかったキーの前回の対応は、まだ無い事業者にだけ足す
  // （事業者が別のキーへ移ったあとに古いキーが失敗しても、古いキーへ送らない）
  for (const k of keys) {
    const got = per.find((p) => p.name === k.name);
    for (const o of got?.offices ?? []) if (!byOffice.has(o.office_code)) byOffice.set(o.office_code, k.name);
  }
  if (prev) {
    for (const k of keys) {
      if (per.find((p) => p.name === k.name)?.offices) continue;
      for (const [office, name] of prev.byOffice) if (name === k.name && !byOffice.has(office)) byOffice.set(office, k.name);
    }
  }
  const failed = per.filter((k) => k.error).map((k) => `「${k.name}」: ${(k.error ?? "").split("\n")[0]}`);
  const now = Date.now();
  const anyKeyFailed = per.some((k) => k.error && keys.some((x) => x.name === k.name));
  const map: OfficeMap = {
    at: now,
    expiresAt: now + (anyKeyFailed ? OFFICE_MAP_FAILED_TTL_MS : OFFICE_MAP_TTL_MS),
    fingerprint,
    byOffice,
    failed,
  };
  if (byOffice.size > 0 || per.some((k) => k.offices)) officeMap = map;
  return map;
}

function buildOfficeMap(set: { keys: KeySource[]; invalid: InvalidKey[] }): Promise<OfficeMap> {
  if (building) return building;
  const fingerprint = fingerprintOf(set.keys);
  building = (async () => {
    try {
      return remember(fingerprint, set.keys, await officesByKey(set, AbortSignal.timeout(OFFICE_LIST_TIMEOUT_MS)));
    } finally {
      building = null;
    }
  })();
  return building;
}

/** 呼び出し元の signal が切れたら、待つのだけをやめる（相乗りの取り直しそのものは止めない） */
function waitWith<T>(p: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return p;
  if (signal.aborted) return Promise.reject(signal.reason);
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(signal.reason);
    signal.addEventListener("abort", onAbort, { once: true });
    p.then(
      (v) => {
        signal.removeEventListener("abort", onAbort);
        resolve(v);
      },
      (e) => {
        signal.removeEventListener("abort", onAbort);
        reject(e);
      }
    );
  });
}

async function keyForOffice(set: { keys: KeySource[]; invalid: InvalidKey[] }, office: string, signal?: AbortSignal): Promise<KeySource> {
  const { keys } = set;
  const fp = fingerprintOf(keys);
  let map = officeMap;
  if (!map || map.fingerprint !== fp || Date.now() > map.expiresAt) map = await waitWith(buildOfficeMap(set), signal);
  let name = map.byOffice.get(office);
  if (!name && Date.now() - map.at > OFFICE_MAP_RETRY_MS) {
    // キーに事業者を足した直後など。一度だけ引き直す
    map = await waitWith(buildOfficeMap(set), signal);
    name = map.byOffice.get(office);
  }
  const key = name ? keys.find((k) => k.name === name) : undefined;
  if (key) return key;
  if (map.failed.length) {
    // 一覧を取れなかったキーがあるときは「入っていない」と言い切らない
    throw new Error(
      `事業者 ${office} に使うAPIキーを決められませんでした。事業者一覧を取れなかったキーがあります: ${map.failed.join(" / ")}\n` +
        "しばらくしてからもう一度試すか、list_offices でキーの状態を確認してください。"
    );
  }
  throw new Error(
    `事業者 ${office} は、設定されているどのAPIキー（${keys.map((k) => k.name).join("、")}）にも入っていません。` +
      "list_offices で一覧を確認してください。新規顧問先なら https://app-portal.moneyforward.com/api-keys/ の複数事業者タブで、" +
      "いずれかのキーの利用可能事業者にチェックを追加して保存してください。"
  );
}

/**
 * JWT を取得する。1時間有効なので期限の1分前まで使い回す。
 * officeCode を渡すと、キーが2本以上のときはその事業者が入っているキーの JWT を返す。
 */
export async function getJwt(force = false, signal?: AbortSignal, officeCode?: string): Promise<string> {
  const set = readKeySet();
  if (set.keys.length === 1 || !officeCode) return jwtFor(set.keys[0], force, signal);
  return jwtFor(await keyForOffice(set, officeCode, signal), force, signal);
}

/**
 * 使えるキーごとの事業者一覧（キーの値は含まない）。
 * OAuth 版のような自前のトークン台帳は要らない。MF が持っているものを引くだけ。
 */
export async function listOfficesByKey(): Promise<KeyOffices[]> {
  const set = readKeySet();
  const per = await officesByKey(set);
  if (set.keys.length > 1) remember(fingerprintOf(set.keys), set.keys, per); // ついでに事業者→キーの対応も新しくする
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

/** キーごとの件数・失敗（表示用。値は含まない） */
export function summarizeKeys(per: KeyOffices[]) {
  return per.map((k) => ({
    name: k.name,
    source: k.source,
    offices: k.offices ? k.offices.length : null,
    ...(k.error ? { error: k.error.split("\n")[0] } : {}),
  }));
}
