// app/utils/session.server.ts
import { createCookieSessionStorage } from "react-router";
import crypto from "crypto";
import { SESSION_COOKIE } from "./session-config.server.js";

// Cookie 設定は session-config.server.js が単一の真実（access-log.server.js と共用）。
export const sessionStorage = createCookieSessionStorage({ cookie: SESSION_COOKIE });

export const { getSession, commitSession, destroySession } = sessionStorage;

// リクエストの Cookie ヘッダからセッションを復元する定型（全ルートで重複していた
// `getSession(request.headers.get("Cookie"))` を1箇所に集約）。返すのは従来と同じ Session。
export function getSessionFromRequest(request: Request) {
  return getSession(request.headers.get("Cookie"));
}

// 🔒 X OAuth2.0 (PKCE) 用の暗号化ユーティリティ
export function generateCodeVerifier() {
  return crypto.randomBytes(32).toString("base64url");
}

export function generateCodeChallenge(verifier: string) {
  return crypto.createHash("sha256").update(verifier).digest("base64url");
}