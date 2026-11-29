// 戻り先URL（認証後のリダイレクト先）の正規化・検査のテスト。
import { describe, it, expect } from "vitest";
import { toBrowserPath, safeRedirectTo, redirectPathFromRequest, SPACE_PATH_RE } from "../routing";

describe("toBrowserPath", () => {
  it("単一フェッチの .data を落とす", () => {
    expect(toBrowserPath("/spaces.data")).toBe("/spaces");
    expect(toBrowserPath("/spaces/abc.data")).toBe("/spaces/abc");
  });

  it("末尾スラッシュ由来の /_.data はスラッシュに戻す", () => {
    expect(toBrowserPath("/_.data")).toBe("/");
    expect(toBrowserPath("/spaces/_.data")).toBe("/spaces/");
  });

  it("_routes は落とし、アプリのクエリは残す", () => {
    expect(toBrowserPath("/spaces.data?_routes=routes%2Fspaces&hpage=2")).toBe("/spaces?hpage=2");
    expect(toBrowserPath("/spaces?hpage=2")).toBe("/spaces?hpage=2");
  });

  it("通常のパスは変えない", () => {
    expect(toBrowserPath("/spaces")).toBe("/spaces");
    // ".data" を含んでいても末尾でなければ触らない
    expect(toBrowserPath("/spaces/my.data.room")).toBe("/spaces/my.data.room");
  });
});

describe("safeRedirectTo", () => {
  it("自サイト内の絶対パスは通し、.data は落とす", () => {
    expect(safeRedirectTo("/spaces")).toBe("/spaces");
    expect(safeRedirectTo("/spaces.data")).toBe("/spaces");
    expect(safeRedirectTo("/spaces.data?_routes=routes%2Fspaces")).toBe("/spaces");
    expect(safeRedirectTo("/spaces/abc123")).toBe("/spaces/abc123");
  });

  it("外部URL・プロトコル相対・バックスラッシュは弾く（オープンリダイレクト対策）", () => {
    expect(safeRedirectTo("https://evil.example/")).toBe("/spaces");
    expect(safeRedirectTo("//evil.example/")).toBe("/spaces");
    expect(safeRedirectTo("/\\evil.example/")).toBe("/spaces");
    expect(safeRedirectTo("javascript:alert(1)")).toBe("/spaces");
  });

  it("空・型違い・長すぎ・制御文字は fallback", () => {
    expect(safeRedirectTo("")).toBe("/spaces");
    expect(safeRedirectTo(null)).toBe("/spaces");
    expect(safeRedirectTo(undefined)).toBe("/spaces");
    expect(safeRedirectTo(123)).toBe("/spaces");
    expect(safeRedirectTo(`/spaces?x=${"a".repeat(600)}`)).toBe("/spaces");
    expect(safeRedirectTo("/spaces\nSet-Cookie: x=1")).toBe("/spaces");
  });

  it("認証系へは戻さない（フローがループするため）", () => {
    expect(safeRedirectTo("/auth/twitter")).toBe("/spaces");
    expect(safeRedirectTo("/auth/twitter/callback.data")).toBe("/spaces");
  });

  it("fallback は指定できる", () => {
    expect(safeRedirectTo("//evil.example", "/")).toBe("/");
  });
});

describe("redirectPathFromRequest", () => {
  it("単一フェッチのローダー URL からでも人が開けるパスを作る", () => {
    const req = new Request("https://example.test/spaces.data?_routes=routes%2Fspaces&hpage=1");
    expect(redirectPathFromRequest(req)).toBe("/spaces?hpage=1");
  });

  it("通常の document リクエストはそのまま", () => {
    expect(redirectPathFromRequest(new Request("https://example.test/spaces"))).toBe("/spaces");
  });

  it("戻り先が SPACE_PATH_RE 判定と噛み合う（ゲスト直通判定が .data で壊れない）", () => {
    const req = new Request("https://example.test/spaces/abc.data");
    const path = redirectPathFromRequest(req);
    expect(path).toBe("/spaces/abc");
    expect(SPACE_PATH_RE.test(path)).toBe(true);
  });
});
