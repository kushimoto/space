// app/utils/log-retention-sweeper.server.ts
//
// 保存期間スイープの実行層（DB を伴う部分）。純粋ロジックは log-retention.server.js を参照。
//
// ここが担うこと:
//   1. 保全ホールド（LogPreservationHold）の読み出し・作成・解除
//      → 刑事訴訟法197条3項の保全要請や発信者情報開示請求の対象期間を「消さない」ための仕組み。
//   2. OpenSearch のログ index のスイープ（log-retention.server.js へ委譲）
//   3. DB 側の入退室記録（SpacePresenceEvent）のスイープ
//      → OpenSearch の operation ログと同じ内容が DB にも残るため、片方だけ消しても意味がない。
//   4. 実行記録（LogRetentionSweep）の保存
//      → 「いつ・何を消したか」を、保存期間で消えない場所（DB）に残す。system ログにだけ書くと
//        その記録自体が30日で消え、ポリシーを守っている証跡が残らない。
//   5. 1日1回のスケジューラ（サーバー起動時にキャッチアップ実行 → 以後毎日 JST 4時）

import { db } from "./db.server";
import { logSystem } from "./log.server";
import {
  resolveRetentionPolicy,
  retentionSweepEnabled,
  retentionSweepHourJst,
  msUntilNextJstHour,
  presenceCutoff,
  sweepLogIndices,
  isHoldActive,
  listLogIndices,
  planRetentionSweep,
  MIN_RETENTION_DAYS,
  MAX_RETENTION_DAYS,
  ADVISED_MIN_DAYS,
  type RetentionPolicy,
  type RetentionPlan,
} from "./log-retention.server.js";

export type SweepTrigger = "scheduled" | "manual";

export interface SweepReport {
  ok: boolean;
  configured: boolean;
  dryRun: boolean;
  trigger: SweepTrigger;
  policy: RetentionPolicy;
  plan: RetentionPlan | null;
  deletedIndices: string[];
  deletedDocs: number;
  heldIndices: string[];
  failed: Array<{ index: string; error?: string }>;
  presence: DbSweepResult;
  visits: DbSweepResult;
  error?: string;
}

/** 有効な保全ホールド（未解除・未失効）。 */
export async function getActiveHolds(now = new Date()) {
  const rows = await db.logPreservationHold.findMany({
    where: { releasedAt: null, expiresAt: { gt: now } },
    orderBy: { createdAt: "desc" },
  });
  // DB 条件と判定ロジックを二重化しておく（境界の解釈は純粋関数側を正とする）。
  return rows.filter((h) => isHoldActive(h, now));
}

/** すべてのホールド（画面表示用。失効・解除済みも履歴として見せる）。 */
export async function listHolds(limit = 50) {
  return db.logPreservationHold.findMany({ orderBy: { createdAt: "desc" }, take: limit });
}

export interface CreateHoldInput {
  reason: string;
  kind?: string; // "preservation" | "disclosure" | "other"
  requestedBy?: string | null;
  targetFrom?: Date | null;
  targetTo?: Date | null;
  expiresAt: Date;
  createdByAdminId?: string | null;
}

export async function createHold(input: CreateHoldInput) {
  return db.logPreservationHold.create({
    data: {
      reason: input.reason,
      kind: input.kind ?? "preservation",
      requestedBy: input.requestedBy ?? null,
      targetFrom: input.targetFrom ?? null,
      targetTo: input.targetTo ?? null,
      expiresAt: input.expiresAt,
      createdByAdminId: input.createdByAdminId ?? null,
    },
  });
}

/** ホールドの解除。解除した瞬間から、対象期間のログは次のスイープで削除され得る。 */
export async function releaseHold(id: string) {
  const res = await db.logPreservationHold.updateMany({
    where: { id, releasedAt: null },
    data: { releasedAt: new Date() },
  });
  return res.count > 0;
}

type ActiveHolds = Awaited<ReturnType<typeof getActiveHolds>>;

/** 全期間ホールド（対象期間を指定していない＝何も消してはいけない）が有効か。 */
function hasBlanketHold(holds: ActiveHolds): boolean {
  return holds.some((h) => h.targetFrom == null && h.targetTo == null);
}

/** 期間指定ホールドの対象期間を除外する Prisma の NOT 条件（対象は日時カラム名で指定）。 */
function holdWindows(holds: ActiveHolds, field: string): Array<Record<string, unknown>> {
  return holds.map((h) => ({
    [field]: {
      ...(h.targetFrom ? { gte: h.targetFrom } : {}),
      ...(h.targetTo ? { lte: h.targetTo } : {}),
    },
  }));
}

export interface DbSweepResult {
  cutoff: string;
  deleted: number;
  skippedByHold: boolean;
}

/**
 * DB 側の入退室記録（SpacePresenceEvent）のスイープ。
 * 保全ホールドの対象期間に入る記録は除外する（ホールドが全期間なら1件も消さない）。
 */
async function sweepPresenceEvents(
  policy: RetentionPolicy,
  holds: ActiveHolds,
  now: Date,
  dryRun: boolean
): Promise<DbSweepResult> {
  const cutoff = presenceCutoff(policy, now);
  if (hasBlanketHold(holds)) return { cutoff: cutoff.toISOString(), deleted: 0, skippedByHold: true };

  const excluded = holdWindows(holds, "at");
  const where = {
    at: { lt: cutoff },
    ...(excluded.length > 0 ? { NOT: excluded } : {}),
  };

  if (dryRun) {
    const count = await db.spacePresenceEvent.count({ where });
    return { cutoff: cutoff.toISOString(), deleted: count, skippedByHold: holds.length > 0 };
  }
  const res = await db.spacePresenceEvent.deleteMany({ where });
  return { cutoff: cutoff.toISOString(), deleted: res.count, skippedByHold: holds.length > 0 };
}

/**
 * DB 側の一覧訪問記録（SpaceListVisit）のスイープ。
 * 実質アクセス記録（xId ＋ 訪問時刻）なので、access ログと同じ保存期間で消す。
 * ⚠️ カウンターの値は過去分が消えれば当然変わる（「今日」「直近10分」の表示には影響しない）。
 */
async function sweepListVisits(
  policy: RetentionPolicy,
  holds: ActiveHolds,
  now: Date,
  dryRun: boolean
): Promise<DbSweepResult> {
  const cutoff = new Date(now.getTime() - policy.access.days * 86_400_000);
  if (hasBlanketHold(holds)) return { cutoff: cutoff.toISOString(), deleted: 0, skippedByHold: true };

  const excluded = holdWindows(holds, "lastSeenAt");
  const where = {
    lastSeenAt: { lt: cutoff },
    ...(excluded.length > 0 ? { NOT: excluded } : {}),
  };

  if (dryRun) {
    const count = await db.spaceListVisit.count({ where });
    return { cutoff: cutoff.toISOString(), deleted: count, skippedByHold: holds.length > 0 };
  }
  const res = await db.spaceListVisit.deleteMany({ where });
  return { cutoff: cutoff.toISOString(), deleted: res.count, skippedByHold: holds.length > 0 };
}

/**
 * 保存期間スイープを1回実行する。
 * dryRun=true なら何も削除せず「消える予定のもの」を返す（管理画面のプレビュー）。
 */
export async function runRetentionSweep({
  trigger = "scheduled",
  dryRun = false,
  adminId = null,
  now = new Date(),
}: { trigger?: SweepTrigger; dryRun?: boolean; adminId?: string | null; now?: Date } = {}): Promise<SweepReport> {
  const policy = resolveRetentionPolicy();
  const holds = await getActiveHolds(now);
  const indexResult = await sweepLogIndices({ now, holds, dryRun, policy });

  // OpenSearch が未設定/到達不能でも、DB 側（入退室記録・訪問記録）のスイープは実行する。
  const presence = await sweepPresenceEvents(policy, holds, now, dryRun);
  const visits = await sweepListVisits(policy, holds, now, dryRun);

  const deletedIndices = (dryRun ? indexResult.plan?.toDelete ?? [] : indexResult.deleted).map((d) => d.index);
  const heldIndices = (indexResult.plan?.held ?? []).map((d) => d.index);
  const deletedDocs = (dryRun ? indexResult.plan?.toDelete ?? [] : indexResult.deleted).reduce((n, d) => n + d.docs, 0);

  const report: SweepReport = {
    ok: indexResult.ok,
    configured: indexResult.configured,
    dryRun,
    trigger,
    policy,
    plan: indexResult.plan,
    deletedIndices,
    deletedDocs,
    heldIndices,
    failed: indexResult.failed.map((f) => ({ index: f.index, error: f.error })),
    presence,
    visits,
    error: indexResult.error,
  };

  // 実行記録を残す（証跡）。何も起きなかった定期実行は行を作らない（毎日の no-op で埋めない）。
  const worthRecording =
    !dryRun &&
    (trigger === "manual" ||
      deletedIndices.length > 0 ||
      heldIndices.length > 0 ||
      presence.deleted > 0 ||
      visits.deleted > 0 ||
      !report.ok);
  if (worthRecording) {
    try {
      await db.logRetentionSweep.create({
        data: {
          trigger,
          dryRun,
          policyJson: JSON.stringify(
            Object.fromEntries(Object.entries(policy).map(([k, v]) => [k, v.days]))
          ),
          deletedIndices,
          deletedDocs,
          heldIndices,
          presenceDeleted: presence.deleted,
          visitsDeleted: visits.deleted,
          ok: report.ok,
          error: report.error ?? (report.failed.length > 0 ? report.failed.map((f) => `${f.index}: ${f.error}`).join(" / ") : null),
          adminId,
        },
      });
    } catch (e) {
      logSystem({ level: "error", event: "log.retention.record.failed", error: e });
    }
  }

  if (!dryRun) {
    logSystem({
      level: report.ok ? "info" : "error",
      event: "log.retention.sweep",
      message: report.configured
        ? `保存期間スイープ完了: index ${deletedIndices.length}件削除 / ${heldIndices.length}件は保全ホールドで保持 / 入退室記録 ${presence.deleted}件削除 / 訪問記録 ${visits.deleted}件削除`
        : "保存期間スイープ: OpenSearch 未設定のため index は対象外（DB の入退室記録・訪問記録のみ実施）",
      detail: {
        trigger,
        retentionDays: Object.fromEntries(Object.entries(policy).map(([k, v]) => [k, v.days])),
        deletedIndices,
        heldIndices,
        presenceDeleted: presence.deleted,
        visitsDeleted: visits.deleted,
        failed: report.failed,
        error: report.error ?? null,
      },
    });
  }

  return report;
}

/** 管理画面用のまとめ（ポリシー・現在の index 状況・ホールド・直近の実行記録）。 */
export async function getRetentionOverview(now = new Date()) {
  const policy = resolveRetentionPolicy();
  const [holds, sweeps, listed] = await Promise.all([listHolds(), db.logRetentionSweep.findMany({ orderBy: { at: "desc" }, take: 20 }), listLogIndices()]);
  const activeHolds = holds.filter((h) => isHoldActive(h, now));
  const plan = listed.ok ? planRetentionSweep({ indices: listed.indices, policy, now, holds: activeHolds }) : null;
  const visitCutoff = new Date(now.getTime() - policy.access.days * 86_400_000);
  const [presenceTotal, presenceExpiring, visitsTotal, visitsExpiring] = await Promise.all([
    db.spacePresenceEvent.count(),
    db.spacePresenceEvent.count({ where: { at: { lt: presenceCutoff(policy, now) } } }),
    db.spaceListVisit.count(),
    db.spaceListVisit.count({ where: { lastSeenAt: { lt: visitCutoff } } }),
  ]);

  return {
    policy,
    // 設定可能な範囲と法令上の下限目安。画面はこの値を loader 経由で受け取る
    // （⚠️ 画面から log-retention.server.js を直接 import すると、コンポーネントが
    //   サーバー専用モジュールを参照することになり本番ビルドが dot-server チェックで落ちる）。
    limits: { minDays: MIN_RETENTION_DAYS, maxDays: MAX_RETENTION_DAYS, advisedMinDays: ADVISED_MIN_DAYS },
    sweepEnabled: retentionSweepEnabled(),
    sweepHourJst: retentionSweepHourJst(),
    indices: { ok: listed.ok, configured: listed.configured, error: listed.error ?? null },
    plan,
    holds,
    sweeps,
    presence: {
      total: presenceTotal,
      expiring: presenceExpiring,
      cutoff: presenceCutoff(policy, now).toISOString(),
      days: policy.presence.days,
    },
    // 一覧の訪問記録（§6.2）。アクセス記録と同じ位置づけなので access の保存期間で消える。
    visits: {
      total: visitsTotal,
      expiring: visitsExpiring,
      cutoff: visitCutoff.toISOString(),
      days: policy.access.days,
    },
  };
}

// ───────────────────────────────────────────────────────────────────────────
// スケジューラ
// ───────────────────────────────────────────────────────────────────────────

declare global {
  // 開発時の HMR / 複数回 import で二重起動しないためのフラグ。
  var __logRetentionSchedulerStarted__: boolean | undefined;
}

/**
 * 1日1回のスイープを開始する（サーバー起動時に1回だけ呼ぶ）。
 *
 * - 起動から1分後に1回実行する（キャッチアップ。毎日 JST 4時にサーバーが動いている保証はなく、
 *   デプロイのタイミング次第で永久にスイープされない事故を避けるため）。
 * - 以後は毎日 JST の指定時刻（既定4時）に実行する。
 * - タイマーは unref するので、プロセス終了を妨げない。
 */
export function startRetentionScheduler(): void {
  if (globalThis.__logRetentionSchedulerStarted__) return;
  if (!retentionSweepEnabled()) {
    // OpenSearch 未設定の環境（ログ出力自体が no-op）ではスケジューラも動かさない。
    return;
  }
  globalThis.__logRetentionSchedulerStarted__ = true;

  const hour = retentionSweepHourJst();
  const policy = resolveRetentionPolicy();

  const sweep = () => {
    void runRetentionSweep({ trigger: "scheduled" }).catch((e) =>
      logSystem({ level: "error", event: "log.retention.sweep.failed", error: e })
    );
  };

  const scheduleNext = () => {
    const t = setTimeout(() => {
      sweep();
      scheduleNext();
    }, msUntilNextJstHour(hour));
    t.unref?.();
  };

  const boot = setTimeout(sweep, 60_000);
  boot.unref?.();
  scheduleNext();

  const warnings = Object.entries(policy)
    .filter(([, v]) => v.warning)
    .map(([k, v]) => `${k}: ${v.warning}`);
  logSystem({
    level: warnings.length > 0 ? "warn" : "info",
    event: "log.retention.scheduler.start",
    message: `ログ保存期間スイープを開始（毎日 JST ${hour}時）`,
    detail: {
      retentionDays: Object.fromEntries(Object.entries(policy).map(([k, v]) => [k, v.days])),
      warnings,
    },
  });
}
