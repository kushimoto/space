// 日時ユーティリティの純粋関数テスト。
// jstDayKey は訪問者カウンター（§6.2）の日次集計キーなので、日付の切り替わりが JST で
// 起きること（＝UTC 15:00 で翌日になる）を固定しておく。サーバーの TZ 設定に依存しない。
import { describe, it, expect } from "vitest";
import { jstDayKey, formatJst } from "../datetime";

describe("jstDayKey", () => {
  it("JST の暦日を返す（UTC ではない）", () => {
    // 2026-08-03T00:00Z = JST 09:00 → 同日
    expect(jstDayKey("2026-08-03T00:00:00Z")).toBe("2026-08-03");
    // 2026-08-03T14:59Z = JST 23:59 → まだ同日
    expect(jstDayKey("2026-08-03T14:59:59Z")).toBe("2026-08-03");
    // 2026-08-03T15:00Z = JST 翌日 00:00 → 日付が変わる
    expect(jstDayKey("2026-08-03T15:00:00Z")).toBe("2026-08-04");
  });

  it("UTC 深夜は JST では既に翌日（カウンターが1日ズレないことの確認）", () => {
    expect(jstDayKey("2026-08-03T23:30:00Z")).toBe("2026-08-04");
  });

  it("Date / ミリ秒 / 文字列のいずれでも同じ結果", () => {
    const iso = "2026-12-31T15:00:00Z"; // JST 2027-01-01 00:00
    expect(jstDayKey(iso)).toBe("2027-01-01");
    expect(jstDayKey(new Date(iso))).toBe("2027-01-01");
    expect(jstDayKey(new Date(iso).getTime())).toBe("2027-01-01");
  });

  it("不正な値は空文字（例外で画面を落とさない）", () => {
    expect(jstDayKey("not-a-date")).toBe("");
  });
});

describe("formatJst", () => {
  it("JST 固定で整形する（SSR とクライアントで一致させるため）", () => {
    expect(formatJst("2026-08-03T15:00:00Z")).toBe("2026/08/04 00:00");
    expect(formatJst("2026-08-03T15:00:00Z", { seconds: true })).toBe("2026/08/04 00:00:00");
  });

  it("空値は空文字", () => {
    expect(formatJst(null)).toBe("");
    expect(formatJst(undefined)).toBe("");
  });
});
