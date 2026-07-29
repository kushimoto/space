// isValidEmail の正規化・妥当性テスト（純粋関数・DB 不要）。
import { describe, it, expect } from "vitest";
import { isValidEmail } from "../email-verification.server";

describe("isValidEmail", () => {
  it("正規化（trim + lowercase）して返す", () => {
    expect(isValidEmail("  Foo.Bar@Example.COM ")).toBe("foo.bar@example.com");
  });

  it("妥当なアドレスを受理", () => {
    expect(isValidEmail("a@b.co")).toBe("a@b.co");
    expect(isValidEmail("user+tag@sub.domain.jp")).toBe("user+tag@sub.domain.jp");
  });

  it("無効なものは null", () => {
    expect(isValidEmail(null)).toBeNull();
    expect(isValidEmail(undefined)).toBeNull();
    expect(isValidEmail("")).toBeNull();
    expect(isValidEmail("no-at-sign")).toBeNull();
    expect(isValidEmail("no@domain")).toBeNull(); // ドット無し
    expect(isValidEmail("a b@c.com")).toBeNull(); // 空白
    expect(isValidEmail("@c.com")).toBeNull();
    expect(isValidEmail("a@@c.com")).toBeNull();
  });

  it("長すぎるアドレスは null", () => {
    expect(isValidEmail("a".repeat(250) + "@b.com")).toBeNull();
  });
});
