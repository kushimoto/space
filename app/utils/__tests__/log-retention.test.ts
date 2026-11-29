// ログ保存期間管理の純粋関数テスト（DB・ネットワーク不要）。
// 対象: log-retention.server.js
//   - 保存期間ポリシーの解決（環境変数・範囲外・法令上の下限警告）
//   - index 名の解釈と削除ガード（ワイルドカード事故の防止）
//   - 削除計画（境界の1日・保全ホールドによる除外）
//   - スイープ時刻の計算（JST固定）
import { describe, it, expect } from "vitest";
import {
  resolveRetentionPolicy,
  retentionSweepEnabled,
  retentionSweepHourJst,
  parseLogIndexName,
  isDeletableLogIndexName,
  planRetentionSweep,
  holdCoversDay,
  isHoldActive,
  toDayNumber,
  msUntilNextJstHour,
  presenceCutoff,
  DEFAULT_RETENTION_DAYS,
  MIN_RETENTION_DAYS,
  MAX_RETENTION_DAYS,
} from "../log-retention.server.js";

const BASE = process.env.OPENSEARCH_LOG_INDEX || "space-logs";

describe("resolveRetentionPolicy", () => {
  it("未設定なら既定値（access 90 / operation 180 / system 30 / presence 180）", () => {
    const p = resolveRetentionPolicy({});
    expect(p.access.days).toBe(90);
    expect(p.operation.days).toBe(180);
    expect(p.system.days).toBe(30);
    expect(p.presence.days).toBe(180);
    expect(p.access.source).toBe("default");
    expect(p.access.warning).toBeNull();
  });

  it("環境変数で上書きできる", () => {
    const p = resolveRetentionPolicy({ LOG_RETENTION_DAYS_ACCESS: "120" });
    expect(p.access.days).toBe(120);
    expect(p.access.source).toBe("env");
    expect(p.operation.days).toBe(DEFAULT_RETENTION_DAYS.operation);
  });

  it("範囲外は丸めて理由を残す（黙って無期限保存/即削除にしない）", () => {
    const low = resolveRetentionPolicy({ LOG_RETENTION_DAYS_SYSTEM: "1" });
    expect(low.system.days).toBe(MIN_RETENTION_DAYS);
    expect(low.system.warning).toContain("範囲");

    const high = resolveRetentionPolicy({ LOG_RETENTION_DAYS_SYSTEM: "99999" });
    expect(high.system.days).toBe(MAX_RETENTION_DAYS);
    expect(high.system.warning).toContain("範囲");
  });

  it("数値として解釈できない値は既定値へフォールバックする", () => {
    const p = resolveRetentionPolicy({ LOG_RETENTION_DAYS_ACCESS: "とても長く" });
    expect(p.access.days).toBe(DEFAULT_RETENTION_DAYS.access);
    expect(p.access.warning).toContain("解釈できない");
  });

  it("開示請求に応じられない短さには警告を出す（強制はしない）", () => {
    const p = resolveRetentionPolicy({ LOG_RETENTION_DAYS_ACCESS: "30" });
    expect(p.access.days).toBe(30);
    expect(p.access.warning).toContain("開示請求");
  });
});

describe("retentionSweepEnabled / retentionSweepHourJst", () => {
  it("明示的な off を尊重する", () => {
    expect(retentionSweepEnabled({ LOG_RETENTION_SWEEP_ENABLED: "false" })).toBe(false);
    expect(retentionSweepEnabled({ LOG_RETENTION_SWEEP_ENABLED: "0" })).toBe(false);
    expect(retentionSweepEnabled({ LOG_RETENTION_SWEEP_ENABLED: "off" })).toBe(false);
  });

  it("実行時刻は 0〜23 の整数のみ採用し、それ以外は既定 4時", () => {
    expect(retentionSweepHourJst({ LOG_RETENTION_SWEEP_HOUR_JST: "3" })).toBe(3);
    expect(retentionSweepHourJst({ LOG_RETENTION_SWEEP_HOUR_JST: "0" })).toBe(0);
    expect(retentionSweepHourJst({ LOG_RETENTION_SWEEP_HOUR_JST: "24" })).toBe(4);
    expect(retentionSweepHourJst({ LOG_RETENTION_SWEEP_HOUR_JST: "x" })).toBe(4);
    expect(retentionSweepHourJst({})).toBe(4);
  });
});

describe("parseLogIndexName / isDeletableLogIndexName", () => {
  it("日次ローテーション名を種別と日付に分解する", () => {
    expect(parseLogIndexName(`${BASE}-access-2026.05.01`)).toMatchObject({ type: "access", date: "2026-05-01" });
    expect(parseLogIndexName(`${BASE}-operation-2026.12.31`)).toMatchObject({ type: "operation", date: "2026-12-31" });
  });

  it("ワイルドカード・別index・エイリアス・部分一致は削除対象にしない", () => {
    for (const bad of [
      `${BASE}-*`,
      `${BASE}-access-*`,
      `${BASE}-access-2026.05.01,${BASE}-access-2026.05.02`,
      `${BASE}-unknown-2026.05.01`,
      `${BASE}-access-2026.5.1`,
      `${BASE}-access`,
      "other-index-2026.05.01",
      `prefix-${BASE}-access-2026.05.01`,
      "*",
      "",
      null,
      undefined,
    ]) {
      expect(isDeletableLogIndexName(bad as unknown as string)).toBe(false);
    }
    expect(isDeletableLogIndexName(`${BASE}-access-2026.05.01`)).toBe(true);
  });
});

describe("planRetentionSweep", () => {
  const policy = resolveRetentionPolicy({});
  const now = new Date("2026-08-03T10:00:00Z");
  const idx = (type: string, date: string, docs = 10) => ({ index: `${BASE}-${type}-${date}`, docs, size: "1mb" });

  it("保存期間内は残し、超過分だけ削除対象にする（access=90日）", () => {
    const plan = planRetentionSweep({
      indices: [
        idx("access", "2026.08.02"), // 1日前 → 保持
        idx("access", "2026.05.06"), // 89日前 → 保持
        idx("access", "2026.04.01"), // 124日前 → 削除
      ],
      policy,
      now,
    });
    expect(plan.keep.map((i) => i.date)).toEqual(["2026-05-06", "2026-08-02"]);
    expect(plan.toDelete.map((i) => i.date)).toEqual(["2026-04-01"]);
  });

  it("境界では index 全体が保存期間を過ぎるまで削除しない（末尾ドキュメントを巻き込まない）", () => {
    // system=30日。2026-07-04 の index は最新ドキュメントが 07-04T23:59Z なので、
    // 30日を満たすのは 08-03T23:59Z 以降 → 08-04 になるまで削除しない。
    const at0803 = planRetentionSweep({ indices: [idx("system", "2026.07.04")], policy, now });
    expect(at0803.toDelete).toHaveLength(0);
    expect(at0803.keep[0].remainingDays).toBe(1);

    const at0804 = planRetentionSweep({
      indices: [idx("system", "2026.07.04")],
      policy,
      now: new Date("2026-08-04T00:05:00Z"),
    });
    expect(at0804.toDelete.map((i) => i.date)).toEqual(["2026-07-04"]);
  });

  it("命名規則外の index は削除対象にせず unknown に振り分ける", () => {
    const plan = planRetentionSweep({
      indices: [{ index: ".opensearch-observability", docs: 1 }, { index: `${BASE}-legacy`, docs: 1 }],
      policy,
      now,
    });
    expect(plan.toDelete).toHaveLength(0);
    expect(plan.unknown.map((u) => u.index)).toEqual([".opensearch-observability", `${BASE}-legacy`]);
  });

  it("保全ホールドの対象期間は保存期間を過ぎても削除しない（刑訴197条3項）", () => {
    const holds = [
      {
        id: "h1",
        reason: "◯◯署からの保全要請",
        targetFrom: new Date("2026-03-01T00:00:00Z"),
        targetTo: new Date("2026-04-30T23:59:59Z"),
        expiresAt: new Date("2026-09-01T00:00:00Z"),
        releasedAt: null,
      },
    ];
    const plan = planRetentionSweep({
      indices: [idx("access", "2026.04.01"), idx("access", "2026.02.10")],
      policy,
      now,
      holds,
    });
    expect(plan.held.map((i) => i.date)).toEqual(["2026-04-01"]);
    expect(plan.held[0].holds?.[0].id).toBe("h1");
    expect(plan.toDelete.map((i) => i.date)).toEqual(["2026-02-10"]); // 対象期間外は通常どおり削除
  });

  it("対象期間を指定しないホールドは全期間を保全する", () => {
    const holds = [{ id: "all", reason: "全期間保全", targetFrom: null, targetTo: null, expiresAt: new Date("2026-09-01T00:00:00Z"), releasedAt: null }];
    const plan = planRetentionSweep({ indices: [idx("access", "2026.01.01"), idx("system", "2026.02.02")], policy, now, holds });
    expect(plan.toDelete).toHaveLength(0);
    expect(plan.held).toHaveLength(2);
  });

  it("失効・解除済みのホールドは保全しない", () => {
    const expired = { id: "e", reason: "失効", targetFrom: null, targetTo: null, expiresAt: new Date("2026-07-01T00:00:00Z"), releasedAt: null };
    const released = { id: "r", reason: "解除", targetFrom: null, targetTo: null, expiresAt: new Date("2026-09-01T00:00:00Z"), releasedAt: new Date("2026-07-15T00:00:00Z") };
    const plan = planRetentionSweep({ indices: [idx("access", "2026.01.01")], policy, now, holds: [expired, released] });
    expect(plan.held).toHaveLength(0);
    expect(plan.toDelete).toHaveLength(1);
  });
});

describe("holdCoversDay / isHoldActive", () => {
  const day = (s: string) => toDayNumber(s)!;

  it("開始のみ指定（それ以降を保全）", () => {
    const h = { id: "x", targetFrom: new Date("2026-05-10T00:00:00Z"), targetTo: null, expiresAt: null };
    expect(holdCoversDay(h, day("2026-05-09"))).toBe(false);
    expect(holdCoversDay(h, day("2026-05-10"))).toBe(true);
    expect(holdCoversDay(h, day("2026-06-01"))).toBe(true);
  });

  it("終了のみ指定（それ以前を保全）", () => {
    const h = { id: "x", targetFrom: null, targetTo: new Date("2026-05-10T23:59:59Z"), expiresAt: null };
    expect(holdCoversDay(h, day("2026-05-10"))).toBe(true);
    expect(holdCoversDay(h, day("2026-05-11"))).toBe(false);
  });

  it("失効日を過ぎたホールドは無効", () => {
    const now = new Date("2026-08-03T00:00:00Z");
    expect(isHoldActive({ id: "a", expiresAt: new Date("2026-08-04T00:00:00Z") }, now)).toBe(true);
    expect(isHoldActive({ id: "b", expiresAt: new Date("2026-08-02T00:00:00Z") }, now)).toBe(false);
  });
});

describe("msUntilNextJstHour", () => {
  it("同日の JST 4時（= 19:00Z 前日基準）へ正しく進む", () => {
    // 2026-08-03T18:00Z = 2026-08-04 03:00 JST → 次の 4時 JST は 1時間後
    expect(msUntilNextJstHour(4, new Date("2026-08-03T18:00:00Z"))).toBe(60 * 60 * 1000);
  });

  it("ちょうど目標時刻のときは翌日へ回す（0ms 連射を防ぐ）", () => {
    // 2026-08-03T19:00Z = 2026-08-04 04:00 JST
    expect(msUntilNextJstHour(4, new Date("2026-08-03T19:00:00Z"))).toBe(24 * 60 * 60 * 1000);
  });

  it("サーバーのタイムゾーンに依存せず 24時間以内に収まる", () => {
    for (const hour of [0, 4, 9, 23]) {
      const ms = msUntilNextJstHour(hour, new Date("2026-08-03T12:34:56Z"));
      expect(ms).toBeGreaterThan(0);
      expect(ms).toBeLessThanOrEqual(24 * 60 * 60 * 1000);
    }
  });
});

describe("プライバシーポリシーの掲示との整合", () => {
  it("掲示している保存期間が実装の既定値と一致する（片方だけ変えたら落ちる）", async () => {
    // 掲示より長く保存している状態は、ポリシー §9 の説明と食い違う（個人情報保護法上の説明責任）。
    const { RETENTION_DISCLOSURE_DAYS } = await import("~/content/legal");
    expect({ ...RETENTION_DISCLOSURE_DAYS }).toEqual({
      access: DEFAULT_RETENTION_DAYS.access,
      operation: DEFAULT_RETENTION_DAYS.operation,
      system: DEFAULT_RETENTION_DAYS.system,
      presence: DEFAULT_RETENTION_DAYS.presence,
    });
  });
});

describe("presenceCutoff", () => {
  it("入退室記録の削除境界は now - presence日数", () => {
    const policy = resolveRetentionPolicy({ LOG_RETENTION_DAYS_PRESENCE: "90" });
    const cutoff = presenceCutoff(policy, new Date("2026-08-03T00:00:00Z"));
    expect(cutoff.toISOString()).toBe("2026-05-05T00:00:00.000Z");
  });
});
