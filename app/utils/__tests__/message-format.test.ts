// スペース画面の純粋関数テスト（formatDuration / compareMessages）。
import { describe, it, expect } from "vitest";
import { formatDuration, compareMessages } from "../message-format";

describe("formatDuration", () => {
  it("1時間未満は MM:SS", () => {
    expect(formatDuration(0)).toBe("00:00");
    expect(formatDuration(5)).toBe("00:05");
    expect(formatDuration(65)).toBe("01:05");
    expect(formatDuration(3599)).toBe("59:59");
  });

  it("1時間以上は H:MM:SS", () => {
    expect(formatDuration(3600)).toBe("1:00:00");
    expect(formatDuration(3661)).toBe("1:01:01");
  });

  it("負値・端数は 0 方向へ丸める", () => {
    expect(formatDuration(-10)).toBe("00:00");
    expect(formatDuration(5.9)).toBe("00:05");
  });
});

describe("compareMessages", () => {
  it("timestamp 昇順で並ぶ", () => {
    const a = { id: "x", timestamp: "2026-01-01T00:00:00.000Z" };
    const b = { id: "y", timestamp: "2026-01-01T00:00:01.000Z" };
    expect(compareMessages(a, b)).toBeLessThan(0);
    expect(compareMessages(b, a)).toBeGreaterThan(0);
  });

  it("同一 timestamp のときは id を第2キーに決定的整列", () => {
    const a = { id: "aaa", timestamp: "2026-01-01T00:00:00.000Z" };
    const b = { id: "bbb", timestamp: "2026-01-01T00:00:00.000Z" };
    expect(compareMessages(a, b)).toBeLessThan(0);
    expect(compareMessages(a, a)).toBe(0);
  });

  it("timestamp 欠落でも例外を投げない", () => {
    expect(() => compareMessages({ id: "a" }, { id: "b" })).not.toThrow();
  });
});
