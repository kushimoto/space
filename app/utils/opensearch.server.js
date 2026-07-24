// app/utils/opensearch.server.js
//
// OpenSearch への低レベル送信・検索層（純粋 fetch、react-router 非依存の plain JS）。
// アプリ本体（app/utils/log.server.ts）と、最エッジのアクセスログ用サーバー（server.js）の
// 双方から import される「唯一の実装」。二重定義を避けるためここに集約している。
// 型定義は opensearch.server.d.ts を参照。

const OS_URL = process.env.OPENSEARCH_URL ? process.env.OPENSEARCH_URL.replace(/\/+$/, "") : undefined;
const OS_USER = process.env.OPENSEARCH_USERNAME;
const OS_PASS = process.env.OPENSEARCH_PASSWORD;
const OS_INDEX_BASE = process.env.OPENSEARCH_LOG_INDEX || "space-logs";

export const opensearchConfigured = Boolean(OS_URL);
export const indexBase = OS_INDEX_BASE;

function authHeader() {
  if (!OS_USER) return {};
  const token = Buffer.from(`${OS_USER}:${OS_PASS ?? ""}`).toString("base64");
  return { authorization: `Basic ${token}` };
}

// 日次ローテーション index。保存期間の管理・削除を index 単位で行える（監査要件）。
function indexFor(type, date) {
  const y = date.getUTCFullYear();
  const m = String(date.getUTCMonth() + 1).padStart(2, "0");
  const d = String(date.getUTCDate()).padStart(2, "0");
  return `${OS_INDEX_BASE}-${type}-${y}.${m}.${d}`;
}

let lastWarnAt = 0;
function warnThrottled(msg, err) {
  const now = Date.now();
  if (now - lastWarnAt < 30_000) return; // 30秒に1回まで（ログ基盤障害でログが溢れないように）
  lastWarnAt = now;
  let detail = "";
  if (err instanceof Error) {
    // fetch 失敗時は cause に ECONNREFUSED 等の実原因が入るので併記する。
    const cause = err.cause && (err.cause.code || err.cause.message);
    detail = cause ? `${err.message} (${cause})` : err.message;
  } else if (err != null) {
    detail = String(err);
  }
  console.warn(`[log] ${msg}${detail ? `: ${detail}` : ""} — OpenSearch が起動しているか確認してください`);
}

// ip 型 / keyword / date を明示するテンプレート。IP レンジ検索とアカウント名の完全一致集計が
// 正しく効くようにする（監査で不可欠）。index_patterns は system/operation/access すべてを覆う。
const TEMPLATE_BODY = {
  index_patterns: [`${OS_INDEX_BASE}-*`],
  template: {
    settings: { number_of_shards: 1, number_of_replicas: 0 },
    mappings: {
      dynamic: true,
      properties: {
        "@timestamp": { type: "date" },
        type: { type: "keyword" },
        level: { type: "keyword" },
        outcome: { type: "keyword" },
        event: { type: "keyword" },
        action: { type: "keyword" },
        requestId: { type: "keyword" },
        ip: { type: "ip" },
        ipChain: { type: "keyword" },
        method: { type: "keyword" },
        path: { type: "keyword" },
        host: { type: "keyword" },
        protocol: { type: "keyword" },
        referer: { type: "keyword" },
        statusCode: { type: "integer" },
        durationMs: { type: "float" },
        kind: { type: "keyword" },
        message: { type: "text", fields: { keyword: { type: "keyword", ignore_above: 1024 } } },
        userAgent: { type: "text", fields: { keyword: { type: "keyword", ignore_above: 512 } } },
        actor: {
          properties: {
            authenticated: { type: "boolean" },
            userId: { type: "keyword" },
            xId: { type: "keyword" },
            username: { type: "keyword" },
            name: { type: "keyword" },
            isAdmin: { type: "boolean" },
            adminId: { type: "keyword" },
          },
        },
        target: {
          properties: {
            type: { type: "keyword" },
            id: { type: "keyword" },
            name: { type: "keyword" },
          },
        },
      },
    },
  },
};

let templateReady = null;
export function ensureTemplate() {
  if (!OS_URL) return Promise.resolve();
  if (templateReady) return templateReady;
  templateReady = (async () => {
    try {
      const res = await fetch(`${OS_URL}/_index_template/${OS_INDEX_BASE}`, {
        method: "PUT",
        headers: { "content-type": "application/json", ...authHeader() },
        body: JSON.stringify(TEMPLATE_BODY),
        signal: AbortSignal.timeout(3000),
      });
      if (!res.ok && res.status !== 400) warnThrottled(`index template 作成に失敗 (${res.status})`);
    } catch (e) {
      templateReady = null; // 次回再試行
      warnThrottled("index template 投入エラー", e);
    }
  })();
  return templateReady;
}

// ip 型フィールドは不正な値（"unknown" 等）が1つでも混じるとドキュメント全体が
// 400 で拒否される。IP として妥当でない値は null（=IPなし）へ正規化してから送る。
export function isValidIp(v) {
  if (typeof v !== "string" || !v) return false;
  if (/^(25[0-5]|2[0-4]\d|1?\d?\d)(\.(25[0-5]|2[0-4]\d|1?\d?\d)){3}$/.test(v)) return true; // IPv4
  if (v.includes(":") && /^[0-9a-fA-F:.]+$/.test(v)) return true; // IPv6（::1 / ::ffff:1.2.3.4 等も許容）
  return false;
}

function sanitizeIp(doc) {
  if (doc && "ip" in doc && doc.ip != null && !isValidIp(doc.ip)) {
    return { ...doc, ip: null };
  }
  return doc;
}

// 1ドキュメントを投入。失敗は握りつぶす（アプリのリクエスト処理を止めない）。
export async function shipDoc(type, rawDoc) {
  if (!OS_URL) return;
  try {
    await ensureTemplate();
    const doc = sanitizeIp(rawDoc);
    const index = indexFor(type, new Date());
    const res = await fetch(`${OS_URL}/${index}/_doc`, {
      method: "POST",
      headers: { "content-type": "application/json", ...authHeader() },
      body: JSON.stringify(doc),
      signal: AbortSignal.timeout(3000),
    });
    if (!res.ok) {
      const t = await res.text().catch(() => "");
      warnThrottled(`書き込み失敗 (${res.status}): ${t.slice(0, 200)}`);
    }
  } catch (e) {
    warnThrottled("OpenSearch 送信エラー", e);
  }
}

// 管理ダッシュボードのログ検索。IP / アカウントで横断照合できる。
export async function searchLogs(params) {
  if (!OS_URL) return { ok: false, total: 0, hits: [], error: "OPENSEARCH_URL が未設定です。" };
  const size = Math.min(Math.max(params.size ?? 50, 1), 200);
  const page = Math.max(params.page ?? 0, 0);

  const must = [];
  const filter = [];

  if (params.q) {
    must.push({
      multi_match: {
        query: params.q,
        fields: ["message", "userAgent", "path", "event", "action", "target.name", "actor.username"],
        type: "best_fields",
        lenient: true,
      },
    });
  }
  if (params.ip) filter.push({ term: { ip: params.ip } });
  if (params.account) {
    filter.push({
      bool: {
        should: [
          { term: { "actor.xId": params.account } },
          { term: { "actor.username": params.account } },
          { term: { "actor.userId": params.account } },
        ],
        minimum_should_match: 1,
      },
    });
  }
  if (params.action) filter.push({ term: { action: params.action } });
  if (params.outcome) filter.push({ term: { outcome: params.outcome } });
  if (params.level) filter.push({ term: { level: params.level } });
  if (params.from || params.to) {
    filter.push({
      range: {
        "@timestamp": {
          ...(params.from ? { gte: params.from } : {}),
          ...(params.to ? { lte: params.to } : {}),
        },
      },
    });
  }

  const query =
    must.length || filter.length
      ? { bool: { ...(must.length ? { must } : {}), ...(filter.length ? { filter } : {}) } }
      : { match_all: {} };

  const indexPattern =
    !params.type || params.type === "all" ? `${OS_INDEX_BASE}-*` : `${OS_INDEX_BASE}-${params.type}-*`;

  try {
    const res = await fetch(`${OS_URL}/${indexPattern}/_search?ignore_unavailable=true`, {
      method: "POST",
      headers: { "content-type": "application/json", ...authHeader() },
      body: JSON.stringify({ from: page * size, size, sort: [{ "@timestamp": { order: "desc" } }], query }),
      signal: AbortSignal.timeout(5000),
    });
    if (!res.ok) {
      if (res.status === 404) return { ok: true, total: 0, hits: [] };
      const t = await res.text().catch(() => "");
      return { ok: false, total: 0, hits: [], error: `OpenSearch ${res.status}: ${t.slice(0, 300)}` };
    }
    const json = await res.json();
    const total = typeof json?.hits?.total === "object" ? json.hits.total.value : json?.hits?.total ?? 0;
    const hits = (json?.hits?.hits ?? []).map((h) => ({ id: h._id, index: h._index, source: h._source ?? {} }));
    return { ok: true, total, hits };
  } catch (e) {
    return { ok: false, total: 0, hits: [], error: e instanceof Error ? e.message : String(e) };
  }
}

// ログ基盤の稼働状況（ダッシュボードの状態表示用）。
export async function logHealth() {
  if (!OS_URL) return { configured: false, reachable: false };
  try {
    const res = await fetch(`${OS_URL}/_cluster/health`, {
      headers: { ...authHeader() },
      signal: AbortSignal.timeout(3000),
    });
    return { configured: true, reachable: res.ok, error: res.ok ? undefined : `status ${res.status}` };
  } catch (e) {
    return { configured: true, reachable: false, error: e instanceof Error ? e.message : String(e) };
  }
}
