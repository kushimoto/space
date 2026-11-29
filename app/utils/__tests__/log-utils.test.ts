// 監査ログ基盤の純粋関数テスト（DB・ネットワーク不要）。
// 対象: access-log.server.js（isLoggablePath / resolveIp）, opensearch.server.js（isValidIp）。
import { describe, it, expect } from "vitest";
import { isLoggablePath, resolveIp } from "../access-log.server.js";
import { isValidIp, buildActionFilter } from "../opensearch.server.js";

describe("isLoggablePath", () => {
  it("通常のドキュメント/データ経路は記録対象", () => {
    expect(isLoggablePath("/spaces")).toBe(true);
    expect(isLoggablePath("/spaces/abc")).toBe(true);
    expect(isLoggablePath("/admin/logs.data")).toBe(true);
    expect(isLoggablePath("/")).toBe(true);
  });

  it("静的アセット・アイコン・SW・manifest は対象外", () => {
    expect(isLoggablePath("/assets/app-abc.js")).toBe(false);
    expect(isLoggablePath("/favicon.svg")).toBe(false);
    expect(isLoggablePath("/icon-192.png")).toBe(false);
    expect(isLoggablePath("/sw.js")).toBe(false);
    expect(isLoggablePath("/manifest.webmanifest")).toBe(false);
  });

  it("dev フラグ時のみ Vite 内部リクエストを除外する", () => {
    expect(isLoggablePath("/@vite/client", { dev: true })).toBe(false);
    expect(isLoggablePath("/node_modules/.vite/deps/react.js", { dev: true })).toBe(false);
    expect(isLoggablePath("/app/root.tsx", { dev: true })).toBe(false);
    // dev フラグなしでは Vite 内部パス除外は効かない（本番では該当リクエストが来ない前提）
    expect(isLoggablePath("/app/root.tsx")).toBe(true);
  });
});

describe("resolveIp", () => {
  it("X-Forwarded-For の先頭（クライアントに最も近い）を採用", () => {
    expect(resolveIp({ "x-forwarded-for": "203.0.113.5, 10.0.0.1" }, "10.0.0.9")).toBe("203.0.113.5");
  });

  it("XFF が無ければ socket のリモートアドレスにフォールバック", () => {
    expect(resolveIp({}, "198.51.100.7")).toBe("198.51.100.7");
  });

  it("IPv4-mapped IPv6 を IPv4 へ正規化", () => {
    expect(resolveIp({}, "::ffff:192.168.1.1")).toBe("192.168.1.1");
  });

  it("解決不能なら unknown", () => {
    expect(resolveIp({}, undefined)).toBe("unknown");
  });
});

describe("buildActionFilter", () => {
  it("単一の action は term で完全一致", () => {
    expect(buildActionFilter("space.join")).toEqual({ term: { action: "space.join" } });
  });

  it("カンマ区切りは terms（入退室だけを見る用途）", () => {
    expect(buildActionFilter("space.join,space.leave")).toEqual({ terms: { action: ["space.join", "space.leave"] } });
  });

  it("末尾 * は前方一致（auth 系すべて）", () => {
    expect(buildActionFilter("auth.*")).toEqual({ prefix: { action: "auth." } });
  });

  it("完全一致と前方一致の併用は should で OR", () => {
    expect(buildActionFilter("space.join, admin.*")).toEqual({
      bool: {
        should: [{ term: { action: "space.join" } }, { prefix: { action: "admin." } }],
        minimum_should_match: 1,
      },
    });
  });

  it("空・空白・非文字列・* だけは絞り込まない（null）", () => {
    expect(buildActionFilter("")).toBeNull();
    expect(buildActionFilter("   ")).toBeNull();
    expect(buildActionFilter(",,")).toBeNull();
    expect(buildActionFilter("*")).toBeNull();
    expect(buildActionFilter(undefined)).toBeNull();
    expect(buildActionFilter(null)).toBeNull();
  });

  it("前後の空白は無視する（コピペした値でも効く）", () => {
    expect(buildActionFilter(" space.join , space.leave ")).toEqual({ terms: { action: ["space.join", "space.leave"] } });
  });
});

describe("isValidIp", () => {
  it("正当な IPv4 を受理", () => {
    expect(isValidIp("203.0.113.5")).toBe(true);
    expect(isValidIp("255.255.255.255")).toBe(true);
    expect(isValidIp("0.0.0.0")).toBe(true);
  });

  it("IPv6（短縮・mapped 含む）を受理", () => {
    expect(isValidIp("::1")).toBe(true);
    expect(isValidIp("fe80::1")).toBe(true);
    expect(isValidIp("::ffff:1.2.3.4")).toBe(true);
  });

  it("不正値・センチネルを拒否（ip 型マッピング保護の要）", () => {
    expect(isValidIp("unknown")).toBe(false);
    expect(isValidIp("")).toBe(false);
    expect(isValidIp("999.1.1.1")).toBe(false);
    expect(isValidIp(null)).toBe(false);
    expect(isValidIp(undefined)).toBe(false);
    expect(isValidIp(12345)).toBe(false);
  });
});
