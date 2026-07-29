// crypto.server の暗号化テスト（SESSION_SECRET フォールバック鍵で実行）。
import { describe, it, expect } from "vitest";
import { encryptSecret, decryptSecret } from "../crypto.server";

describe("encryptSecret / decryptSecret", () => {
  it("往復で元に戻る", () => {
    const secret = "my-smtp-app-password-1234";
    const enc = encryptSecret(secret);
    expect(enc).not.toContain(secret); // 平文が混ざらない
    expect(enc.split(".").length).toBe(3); // iv.tag.ct
    expect(decryptSecret(enc)).toBe(secret);
  });

  it("空文字も往復できる", () => {
    expect(decryptSecret(encryptSecret(""))).toBe("");
  });

  it("日本語/記号も往復できる", () => {
    const s = "パスワード!@#$%^&*()_+ 🔐";
    expect(decryptSecret(encryptSecret(s))).toBe(s);
  });

  it("毎回異なる暗号文になる（ランダムIV）", () => {
    expect(encryptSecret("same")).not.toBe(encryptSecret("same"));
  });

  it("改ざんされた暗号文は復号で例外", () => {
    const enc = encryptSecret("secret");
    const [iv, tag, ct] = enc.split(".");
    // ciphertext を1バイト書き換える
    const tampered = Buffer.from(ct, "base64");
    tampered[0] = tampered[0] ^ 0xff;
    const bad = [iv, tag, tampered.toString("base64")].join(".");
    expect(() => decryptSecret(bad)).toThrow();
  });

  it("不正な形式は例外", () => {
    expect(() => decryptSecret("not-a-valid-format")).toThrow();
  });
});
