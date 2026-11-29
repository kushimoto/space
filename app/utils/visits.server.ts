// app/utils/visits.server.ts
//
// スペース一覧（/spaces）の訪問者カウンター（§6.2）。
//
//  - 一覧は X 認証必須（§6.2）なので、ここに来る訪問者は必ず認証済み。未認証・クローラーは
//    loader のゲートで弾かれるため、そもそも記録されない。
//  - 数えるのは「人数」なので、記録は `SpaceListVisit`（xId × JSTの暦日でユニーク）へ丸める。
//    同じ人が1日に何度開いても1人。回数は visits に持つ（参考値）。
//  - 記録は個人データ（xId ＋ 訪問時刻）。アクセスログと同じ保存期間で自動削除する
//    （log-retention-sweeper.server.ts が担当。§6.10）。

import { db } from "./db.server";
import { jstDayKey } from "./datetime";
import { logSystem } from "./log.server";

/** 「直近◯分の訪問者」の窓（分）。UI の表記もこの値を使う。 */
export const VISIT_WINDOW_MINUTES = 10;

/**
 * 一覧の訪問を記録する（1人1日1行の upsert）。
 *
 * ⚠️ 同一人物の同時アクセスで upsert が unique 制約に衝突しうる（Prisma の upsert は
 *   read→write なので競合する）。カウンターのためにページを落とすのは本末転倒なので、
 *   衝突時は素の update へフォールバックする。
 */
export async function recordSpaceListVisit(xId: string, now: Date = new Date()): Promise<void> {
  const day = jstDayKey(now);
  try {
    await db.spaceListVisit.upsert({
      where: { xId_day: { xId, day } },
      create: { xId, day, firstSeenAt: now, lastSeenAt: now },
      update: { lastSeenAt: now, visits: { increment: 1 } },
    });
  } catch {
    // 競合（同一 xId/day の同時挿入）は既存行の更新で決着させる。行が無ければ 0件更新で無害。
    await db.spaceListVisit
      .updateMany({ where: { xId, day }, data: { lastSeenAt: now, visits: { increment: 1 } } })
      .catch((e) => logSystem({ level: "warn", event: "space.list.visit.record.failed", error: e }));
  }
}

export interface VisitStats {
  /** 直近 windowMinutes 分に一覧を訪れた人数（重複排除済み） */
  recent: number;
  /** その日（JST）に一覧を訪れた人数 */
  today: number;
  /** 集計対象の暦日（JST, "YYYY-MM-DD"） */
  day: string;
  windowMinutes: number;
}

/**
 * 訪問者カウンターの集計。
 * カウンターのために一覧を落とさないため、失敗時は null を返す（画面側は表示を省く）。
 */
export async function getSpaceListVisitStats(now: Date = new Date()): Promise<VisitStats | null> {
  const day = jstDayKey(now);
  const cutoff = new Date(now.getTime() - VISIT_WINDOW_MINUTES * 60 * 1000);
  try {
    const [recentRows, today] = await Promise.all([
      // ⚠️ 日付をまたぐ10分窓（例: 23:57 と 00:01）では同一人物が2行持ちうるので、
      //   行数ではなく xId で重複排除してから数える。
      db.spaceListVisit.groupBy({ by: ["xId"], where: { lastSeenAt: { gt: cutoff } } }),
      // 1行 = 1人1日なので、その日の行数がそのまま人数。
      db.spaceListVisit.count({ where: { day } }),
    ]);
    return { recent: recentRows.length, today, day, windowMinutes: VISIT_WINDOW_MINUTES };
  } catch (e) {
    logSystem({ level: "warn", event: "space.list.visit.stats.failed", error: e });
    return null;
  }
}
