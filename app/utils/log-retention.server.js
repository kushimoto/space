// app/utils/log-retention.server.js
//
// ログの保存期間管理（一定期間を過ぎたログを自動削除する）の純粋ロジック＋OpenSearch の index 操作。
// DB(Prisma) には依存しないので単体テスト可能。DB を伴う実行（保全ホールドの読み出し・入退室記録の
// 削除・実行記録の保存・スケジューラ）は log-retention-sweeper.server.ts が担う。
//
// ───────────────────────────────────────────────────────────────────────────
// なぜ「期間を定めて消す」のか（日本法上の根拠）
// ───────────────────────────────────────────────────────────────────────────
//  ① 消さなければならない（上限を設ける理由）
//   - 電気通信事業法4条（通信の秘密）／総務省「電気通信事業における個人情報等の適正な取扱いに
//     関するガイドライン」… 通信履歴は、業務の遂行上必要な場合に限り、かつ「保存期間を定めて」
//     記録できる。無期限保存は「必要な範囲」を超える。
//   - 個人情報保護法22条 … 利用する必要がなくなった個人データは、遅滞なく消去するよう努める。
//  ② 消してはいけない（下限を設ける理由）
//   - 情報流通プラットフォーム対処法（旧・プロバイダ責任制限法）に基づく発信者情報開示請求、
//     警察・裁判所からの照会に応じるには、接続元IPを含む記録が残っている必要がある。
//     被害者が気付いてから請求に至るまでの時間を踏まえ、実務上の目安は「3ヶ月以上」。
//   - 刑事訴訟法197条3項 … 捜査機関からの通信履歴の保全要請（30日以内・延長で最長60日）を
//     受けた記録は、保存期間を過ぎても消してはならない。
//     → 「保全ホールド」（LogPreservationHold）に該当する期間は削除対象から必ず除外する。
//
// 上記②があるため、保存期間は「短ければ短いほど良い」ではない。既定値は①と②の両立点として
// 決めてあり、変更する場合は下の DEFAULT_RETENTION_DAYS のコメントを必ず読むこと。
//
// ───────────────────────────────────────────────────────────────────────────
// 削除の単位
// ───────────────────────────────────────────────────────────────────────────
// ログは日次ローテーション index（`${base}-${type}-YYYY.MM.DD`、UTC日付）に入るので、
// 削除は index 単位で行う（ドキュメント単位の delete_by_query より速く・確実）。
// index 内の最新ドキュメントは「その日の 23:59:59 UTC」なので、index 全体が保存期間を
// 過ぎるのは (日付 + 保存日数 + 1日) 以降。保存期間内のログを1件でも巻き込まないよう、
// この条件を満たすまで削除しない（＝最大1日ぶん長く残ることがある。安全側の丸め）。

import { osFetch, opensearchConfigured, indexBase } from "./opensearch.server.js";

export const LOG_TYPES = ["system", "operation", "access"];

/**
 * 保存期間の既定値（日）。環境変数で上書きできる（下記 ENV_KEYS）。
 *
 *  access    … 全 HTTP リクエストの記録（＝通信履歴。接続元IPを含む）。
 *              90日 = 発信者情報開示請求に応じられる実務上の下限。通信の秘密に触れる情報量が
 *              最も多いジャンルなので、下限を満たす最短に置く。
 *  operation … ユーザー/管理者の操作記録（入退室・登録・凍結・絵文字審査など）。
 *              180日 = 不正利用の調査と紛争対応に必要な期間。アカウントに紐づく行為の履歴で、
 *              「誰が何をしたか」を後から立証する必要が生じるまでの間隔が access より長い。
 *  system    … サーバー内部イベント・例外。障害調査が目的で、個人データの含有は限定的。
 *              30日 = 運用上の調査に十分な期間。
 *  presence  … DB 側の入退室記録（SpacePresenceEvent）。operation ログと同じ位置づけなので同値。
 */
export const DEFAULT_RETENTION_DAYS = {
  system: 30,
  operation: 180,
  access: 90,
  presence: 180,
};

export const ENV_KEYS = {
  system: "LOG_RETENTION_DAYS_SYSTEM",
  operation: "LOG_RETENTION_DAYS_OPERATION",
  access: "LOG_RETENTION_DAYS_ACCESS",
  presence: "LOG_RETENTION_DAYS_PRESENCE",
};

/** 設定できる範囲。上限5年 = 民法166条1項の債権の消滅時効（5年）に合わせた運用上の天井。 */
export const MIN_RETENTION_DAYS = 7;
export const MAX_RETENTION_DAYS = 1825;

/**
 * これを下回ると発信者情報開示請求・捜査照会に応じられない可能性が高くなる下限の目安（日）。
 * 強制はしない（運営判断で短くできる）が、警告として画面とログに出す。
 */
export const ADVISED_MIN_DAYS = { access: 90, operation: 90, system: 7, presence: 90 };

function clampDays(n) {
  return Math.min(Math.max(Math.trunc(n), MIN_RETENTION_DAYS), MAX_RETENTION_DAYS);
}

/**
 * 保存期間ポリシーを環境変数から解決する。
 * 不正値（数値でない・範囲外）は既定値へフォールバックし、理由を warning に残す（黙って
 * 無期限保存になる／黙って即削除になる、のどちらも避ける）。
 */
export function resolveRetentionPolicy(env = process.env) {
  const policy = {};
  for (const key of Object.keys(DEFAULT_RETENTION_DAYS)) {
    const envKey = ENV_KEYS[key];
    const raw = env[envKey];
    let days = DEFAULT_RETENTION_DAYS[key];
    let source = "default";
    let warning = null;

    if (raw != null && String(raw).trim() !== "") {
      const parsed = Number(String(raw).trim());
      if (!Number.isFinite(parsed) || parsed <= 0) {
        warning = `${envKey}="${raw}" は日数として解釈できないため既定値 ${days}日 を使います。`;
      } else {
        const clamped = clampDays(parsed);
        if (clamped !== Math.trunc(parsed)) {
          warning = `${envKey}=${raw} は設定可能範囲（${MIN_RETENTION_DAYS}〜${MAX_RETENTION_DAYS}日）外のため ${clamped}日 に丸めました。`;
        }
        days = clamped;
        source = "env";
      }
    }

    if (days < ADVISED_MIN_DAYS[key]) {
      const advisory = `保存期間が ${ADVISED_MIN_DAYS[key]}日 を下回っています。発信者情報開示請求や捜査照会に応じられなくなる可能性があります。`;
      warning = warning ? `${warning} ${advisory}` : advisory;
    }

    policy[key] = { days, source, envKey, warning };
  }
  return policy;
}

/** 自動削除（スイープ）が有効か。OpenSearch 未設定なら無効、明示的な off も尊重する。 */
export function retentionSweepEnabled(env = process.env) {
  const raw = env.LOG_RETENTION_SWEEP_ENABLED;
  if (raw != null && /^(0|false|off|no)$/i.test(String(raw).trim())) return false;
  return opensearchConfigured;
}

/** スイープを実行する時刻（JSTの時。既定 4時＝アクセスが最も少ない時間帯）。 */
export function retentionSweepHourJst(env = process.env) {
  const raw = Number(env.LOG_RETENTION_SWEEP_HOUR_JST);
  return Number.isInteger(raw) && raw >= 0 && raw <= 23 ? raw : 4;
}

// ───────────────────────────────────────────────────────────────────────────
// 日付ユーティリティ（すべて UTC 日付基準。index 名が UTC 日付で切られているため）
// ───────────────────────────────────────────────────────────────────────────

const MS_PER_DAY = 86_400_000;

/** Date / "YYYY-MM-DD" / "YYYY.MM.DD" を「1970-01-01 からの UTC 日数」に変換する。 */
export function toDayNumber(value) {
  if (value == null) return null;
  if (value instanceof Date) {
    if (Number.isNaN(value.getTime())) return null;
    return Math.floor(Date.UTC(value.getUTCFullYear(), value.getUTCMonth(), value.getUTCDate()) / MS_PER_DAY);
  }
  const m = String(value).match(/^(\d{4})[-.](\d{2})[-.](\d{2})/);
  if (!m) {
    const d = new Date(value);
    return Number.isNaN(d.getTime()) ? null : toDayNumber(d);
  }
  return Math.floor(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3])) / MS_PER_DAY);
}

/** 日数 → "YYYY-MM-DD"（UTC）。 */
export function dayNumberToIsoDate(dayNumber) {
  return new Date(dayNumber * MS_PER_DAY).toISOString().slice(0, 10);
}

/** 次に hour(JST) になる瞬間までのミリ秒。JST = UTC+9 固定で計算する（サーバーTZに依存しない）。 */
export function msUntilNextJstHour(hourJst, now = new Date()) {
  const targetUtcHour = (((hourJst - 9) % 24) + 24) % 24;
  const next = new Date(now.getTime());
  next.setUTCHours(targetUtcHour, 0, 0, 0);
  if (next.getTime() <= now.getTime()) next.setUTCDate(next.getUTCDate() + 1);
  return next.getTime() - now.getTime();
}

// ───────────────────────────────────────────────────────────────────────────
// index 名の解釈と削除ガード
// ───────────────────────────────────────────────────────────────────────────

function escapeRegExp(s) {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

const INDEX_NAME_RE = new RegExp(`^${escapeRegExp(indexBase)}-(system|operation|access)-(\\d{4})\\.(\\d{2})\\.(\\d{2})$`);

/** ログ index 名を {type, date, dayNumber} に分解する。規則に合わなければ null（＝削除しない）。 */
export function parseLogIndexName(name) {
  const m = typeof name === "string" ? name.match(INDEX_NAME_RE) : null;
  if (!m) return null;
  const date = `${m[2]}-${m[3]}-${m[4]}`;
  const dayNumber = toDayNumber(date);
  if (dayNumber == null) return null;
  return { type: m[1], date, dayNumber };
}

/**
 * 削除を許す index 名か。
 * ⚠️ 削除は取り返しがつかないので、「日次ローテーション名の完全一致」だけを許可する。
 *    ワイルドカード・カンマ区切り・エイリアス・別 index を一切通さないための最後の砦。
 */
export function isDeletableLogIndexName(name) {
  return parseLogIndexName(name) != null;
}

// ───────────────────────────────────────────────────────────────────────────
// 保全ホールド（リーガルホールド）
// ───────────────────────────────────────────────────────────────────────────

/**
 * ホールドがその日付（UTC日）を保全対象に含むか。
 * targetFrom / targetTo が null ならその側は無制限（null/null = 全期間）。
 */
export function holdCoversDay(hold, dayNumber) {
  const from = toDayNumber(hold.targetFrom ?? null);
  const to = toDayNumber(hold.targetTo ?? null);
  if (from != null && dayNumber < from) return false;
  if (to != null && dayNumber > to) return false;
  return true;
}

/** 有効なホールドか（解除済み・失効済みを除く）。DB 側でも絞るが、境界判定はここを正とする。 */
export function isHoldActive(hold, now = new Date()) {
  if (hold.releasedAt) return false;
  if (hold.expiresAt && new Date(hold.expiresAt).getTime() <= now.getTime()) return false;
  return true;
}

// ───────────────────────────────────────────────────────────────────────────
// スイープ計画
// ───────────────────────────────────────────────────────────────────────────

/**
 * 削除計画を立てる（副作用なし）。
 *
 * @param indices  [{ index, docs, size }]
 * @param policy   resolveRetentionPolicy() の戻り値
 * @param now      基準時刻
 * @param holds    有効な保全ホールド（絞り込み済みでなくても isHoldActive で再確認する）
 * @returns { toDelete, held, keep, unknown } — 各要素は判定の内訳を持つ
 */
export function planRetentionSweep({ indices = [], policy, now = new Date(), holds = [] } = {}) {
  const today = toDayNumber(now);
  const activeHolds = holds.filter((h) => isHoldActive(h, now));
  const result = { toDelete: [], held: [], keep: [], unknown: [] };

  for (const entry of indices) {
    const name = typeof entry === "string" ? entry : entry.index;
    const parsed = parseLogIndexName(name);
    if (!parsed) {
      result.unknown.push({ index: name, reason: "日次ローテーションの命名規則に一致しないため削除対象にしない" });
      continue;
    }
    const docs = typeof entry === "string" ? 0 : Number(entry.docs ?? 0) || 0;
    const size = typeof entry === "string" ? null : entry.size ?? null;
    const retentionDays = policy[parsed.type].days;
    // index 全体が保存期間を過ぎるのは (日付 + 保存日数 + 1日) 以降（末尾のドキュメントは当日23:59Z）。
    const deletableFrom = parsed.dayNumber + retentionDays + 1;
    const item = {
      index: name,
      type: parsed.type,
      date: parsed.date,
      docs,
      size,
      retentionDays,
      ageDays: today - parsed.dayNumber,
      deletableOn: dayNumberToIsoDate(deletableFrom),
      remainingDays: deletableFrom - today,
    };

    if (today < deletableFrom) {
      result.keep.push(item);
      continue;
    }
    const hits = activeHolds.filter((h) => holdCoversDay(h, parsed.dayNumber));
    if (hits.length > 0) {
      result.held.push({ ...item, holds: hits.map((h) => ({ id: h.id, reason: h.reason, expiresAt: h.expiresAt })) });
      continue;
    }
    result.toDelete.push(item);
  }

  const byDate = (a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : a.type.localeCompare(b.type));
  result.toDelete.sort(byDate);
  result.held.sort(byDate);
  result.keep.sort(byDate);
  return result;
}

/** 入退室記録（DB）の削除境界。この時刻より前の記録が削除対象（呼び出しは sweeper 側）。 */
export function presenceCutoff(policy, now = new Date()) {
  return new Date(now.getTime() - policy.presence.days * MS_PER_DAY);
}

// ───────────────────────────────────────────────────────────────────────────
// OpenSearch の index 操作
// ───────────────────────────────────────────────────────────────────────────

/** ログ index の一覧（件数・サイズ付き）。 */
export async function listLogIndices() {
  if (!opensearchConfigured) return { ok: false, configured: false, indices: [], error: "OPENSEARCH_URL が未設定です。" };
  try {
    const res = await osFetch(`/_cat/indices/${indexBase}-*?format=json&h=index,docs.count,store.size&expand_wildcards=open`);
    if (!res) return { ok: false, configured: false, indices: [], error: "OPENSEARCH_URL が未設定です。" };
    if (!res.ok) {
      if (res.status === 404) return { ok: true, configured: true, indices: [] }; // まだ1件も無い
      const t = await res.text().catch(() => "");
      return { ok: false, configured: true, indices: [], error: `OpenSearch ${res.status}: ${t.slice(0, 300)}` };
    }
    const json = await res.json();
    const indices = (Array.isArray(json) ? json : []).map((row) => ({
      index: row.index,
      docs: Number(row["docs.count"] ?? 0) || 0,
      size: row["store.size"] ?? null,
    }));
    return { ok: true, configured: true, indices };
  } catch (e) {
    return { ok: false, configured: true, indices: [], error: e instanceof Error ? e.message : String(e) };
  }
}

/** ログ index を1つ削除する。命名規則に一致しない名前は必ず拒否する。 */
export async function deleteLogIndex(name) {
  if (!isDeletableLogIndexName(name)) {
    return { ok: false, error: `削除を拒否: "${name}" は日次ログ index の命名規則に一致しません。` };
  }
  try {
    const res = await osFetch(`/${name}?ignore_unavailable=true`, { method: "DELETE" });
    if (!res) return { ok: false, error: "OPENSEARCH_URL が未設定です。" };
    if (!res.ok) {
      const t = await res.text().catch(() => "");
      return { ok: false, error: `OpenSearch ${res.status}: ${t.slice(0, 300)}` };
    }
    return { ok: true };
  } catch (e) {
    return { ok: false, error: e instanceof Error ? e.message : String(e) };
  }
}

/**
 * 保存期間を過ぎたログ index を削除する（OpenSearch 側のみ。DB 側は sweeper が担当）。
 * dryRun=true なら計画だけを返す（管理画面のプレビュー用）。
 */
export async function sweepLogIndices({ now = new Date(), holds = [], dryRun = false, policy } = {}) {
  const resolved = policy ?? resolveRetentionPolicy();
  const listed = await listLogIndices();
  if (!listed.ok) {
    return { ok: false, configured: listed.configured, error: listed.error, policy: resolved, plan: null, deleted: [], failed: [] };
  }
  const plan = planRetentionSweep({ indices: listed.indices, policy: resolved, now, holds });
  const deleted = [];
  const failed = [];
  if (!dryRun) {
    for (const item of plan.toDelete) {
      const res = await deleteLogIndex(item.index);
      if (res.ok) deleted.push(item);
      else failed.push({ ...item, error: res.error });
    }
  }
  return {
    ok: failed.length === 0,
    configured: true,
    dryRun,
    policy: resolved,
    plan,
    deleted,
    failed,
    deletedDocs: deleted.reduce((n, d) => n + d.docs, 0),
  };
}
