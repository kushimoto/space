// app/utils/access-log.server.js
//
// 「アクセスログ」（全 HTTP リクエスト）を最エッジで記録するための共有ロジック。
// 本番は Express(server.js)、開発は Vite dev server(vite.config.ts) の
// それぞれ最エッジ・ミドルウェアから呼び出す（=どちらでも記録漏れが起きない）。
//
// 二重定義を避けるため、接続元IPの解決・アクター(セッション)復元・ログ整形を
// ここに集約する。実送信は opensearch.server.js を共用する。
// react-router 非依存の plain JS（vite.config.ts からも import できるようにするため）。

import { createCookieSessionStorage } from "react-router";
import { shipDoc } from "./opensearch.server.js";
import { SESSION_COOKIE } from "./session-config.server.js";

// アクター復元用のセッションデコーダ。Cookie 設定は session-config.server.js が単一の真実
// （session.server.ts と共用。食い違うと署名検証＝actor 復元が壊れる）。
const { getSession } = createCookieSessionStorage({ cookie: SESSION_COOKIE });

const EMPTY_ACTOR = {
  authenticated: false,
  userId: null,
  xId: null,
  username: null,
  name: null,
  isAdmin: false,
  adminId: null,
};

export async function actorFromCookie(cookieHeader) {
  try {
    const session = await getSession(cookieHeader || "");
    const userId = session.get("userId") ?? null;
    const xUser = session.get("xUser") ?? null;
    const isAdmin = session.get("isAdmin") === true;
    const adminId = session.get("adminId") ?? null;
    return {
      authenticated: Boolean(userId) || isAdmin,
      userId,
      xId: xUser?.xId ?? null,
      username: xUser?.username ?? null,
      name: xUser?.name ?? null,
      isAdmin,
      adminId,
    };
  } catch {
    return { ...EMPTY_ACTOR };
  }
}

function normalizeIp(ip) {
  const m = ip.match(/^::ffff:(\d+\.\d+\.\d+\.\d+)$/i);
  return m ? m[1] : ip;
}

// req.ip が使えない環境（Vite の connect req 等）向け。XFF 先頭 → socket の順に解決する。
export function resolveIp(headers, socketRemote) {
  const xff = headers["x-forwarded-for"];
  if (xff) {
    const first = String(xff).split(",")[0]?.trim();
    if (first) return normalizeIp(first);
  }
  return normalizeIp(socketRemote || "unknown");
}

// 静的アセット等はアクセスログの対象外（ノイズ・大量になるため）。
// ドキュメント/データ(.data)リクエストのみ記録する。
const STATIC_EXT = /\.(?:js|mjs|css|map|png|jpe?g|gif|svg|ico|webp|avif|woff2?|ttf|eot|webmanifest|txt|xml)$/i;
// 開発時のみ: Vite の内部リクエスト（HMR・モジュール変換・ソース配信）を除外する。
const DEV_INTERNAL = /^\/(?:@|node_modules\/|__|\.vite\/|app\/|src\/)/;

export function isLoggablePath(pathname, { dev = false } = {}) {
  if (pathname.startsWith("/assets/")) return false;
  if (pathname === "/sw.js" || pathname === "/manifest.webmanifest") return false;
  if (STATIC_EXT.test(pathname)) return false;
  if (dev && DEV_INTERNAL.test(pathname)) return false;
  return true;
}

/**
 * 1 リクエストぶんのアクセスログを送信する。fire-and-forget。
 * 呼び出し側でフレームワーク固有の値（IP・protocol 等）を解決して渡す。
 */
export async function logEdgeAccess({
  method,
  url, // originalUrl（pathname + query）
  host,
  protocol,
  referer,
  userAgent,
  statusCode,
  durationMs,
  ip,
  ipChain,
  cookieHeader,
  dev = false,
}) {
  try {
    const u = new URL(url, `http://${host || "localhost"}`);
    if (!isLoggablePath(u.pathname, { dev })) return;
    const actor = await actorFromCookie(cookieHeader);
    await shipDoc("access", {
      "@timestamp": new Date().toISOString(),
      type: "access",
      kind: "http",
      method,
      path: u.pathname,
      query: u.search || null,
      host: host || null,
      protocol,
      referer: referer || null,
      userAgent: userAgent || null,
      statusCode,
      durationMs,
      ip,
      ipChain: ipChain || null,
      actor,
    });
  } catch {
    /* アクセスログ失敗はレスポンスに影響させない */
  }
}
