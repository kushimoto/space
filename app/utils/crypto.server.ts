// app/utils/crypto.server.ts
//
// 保存用シークレット（SMTP パスワード等）の対称暗号化。AES-256-GCM。
// 鍵は SESSION_SECRET から scrypt で導出する（固定 salt で決定的）。
// ⚠️ SESSION_SECRET を変更すると既存の暗号文は復号できなくなる（=SMTPパスワード再入力が必要）。
//    dev のフォールバック値は session-config.server.js と揃える。

import crypto from "crypto";

const KEY = crypto.scryptSync(
  process.env.SESSION_SECRET || "super-secret-key-1234",
  "smtp-config-v1",
  32
);

// 出力形式: base64(iv).base64(authTag).base64(ciphertext)
//   base64 標準アルファベットに "." は含まれないため区切りに使える。
export function encryptSecret(plain: string): string {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv("aes-256-gcm", KEY, iv);
  const ct = Buffer.concat([cipher.update(plain, "utf8"), cipher.final()]);
  const tag = cipher.getAuthTag();
  return [iv.toString("base64"), tag.toString("base64"), ct.toString("base64")].join(".");
}

// 改ざん（GCM 認証失敗）や鍵不一致では例外を投げる。呼び出し側で catch すること。
export function decryptSecret(enc: string): string {
  const parts = enc.split(".");
  if (parts.length !== 3) throw new Error("invalid ciphertext format");
  const [ivB, tagB, ctB] = parts;
  const iv = Buffer.from(ivB, "base64");
  const tag = Buffer.from(tagB, "base64");
  const ct = Buffer.from(ctB, "base64");
  const decipher = crypto.createDecipheriv("aes-256-gcm", KEY, iv);
  decipher.setAuthTag(tag);
  return Buffer.concat([decipher.update(ct), decipher.final()]).toString("utf8");
}
