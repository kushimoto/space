// app/utils/session.server.ts
import { createCookieSessionStorage } from "react-router";
import crypto from "crypto";

export const sessionStorage = createCookieSessionStorage({
  cookie: {
    name: "__x_space_session",
    sameSite: "lax",
    path: "/",
    httpOnly: true,
    secrets: [process.env.SESSION_SECRET || "super-secret-key-1234"],
    secure: process.env.NODE_ENV === "production",
  },
});

export const { getSession, commitSession, destroySession } = sessionStorage;

// 🔒 X OAuth2.0 (PKCE) 用の暗号化ユーティリティ
export function generateCodeVerifier() {
  return crypto.randomBytes(32).toString("base64url");
}

export function generateCodeChallenge(verifier: string) {
  return crypto.createHash("sha256").update(verifier).digest("base64url");
}