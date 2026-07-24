// app/utils/log.server.ts
//
// 電気通信事業者としての届出／記録保存に耐えうる水準を目標としたログ基盤（アプリ側 API）。
//
//  ログは3ジャンルを OpenSearch に集約する:
//    system    … サーバー内部イベント・エラー（起動 / 例外 / 外部連携失敗 等）
//    operation … ユーザー / 管理者による「操作」（誰が・いつ・どこから・何をしたか）
//    access    … HTTP アクセス（全リクエスト）
//
//  - アクセスログは全リクエストを漏れなく記録するため、最エッジ（server.js の Express
//    ミドルウェア）で記録する。リダイレクト(3xx)・404・500 も含めて必ず接続元IPを残す。
//    （React Router の entry.server はレンダリング経路しか通らず、loader のリダイレクトを
//     取りこぼすため、アクセスログの主経路には使わない。）
//  - system / operation はアプリのアクション/ローダー内からこのモジュール経由で記録する。
//  - すべてのログに接続元IPを必ず記録し、IP・アカウント名(userId/xId/username)で
//    横断照合できる共通スキーマで格納する。
//  - 送信は fire-and-forget。OpenSearch 障害時もリクエスト処理を止めない。
//
//  OpenSearch への低レベル送信・検索は opensearch.server.js に集約（server.js と共用）。

import crypto from "crypto";
import { getSession } from "./session.server";
import { shipDoc, searchLogs, logHealth } from "./opensearch.server.js";
import type { LogType } from "./opensearch.server.js";

export type { LogType } from "./opensearch.server.js";
export { searchLogs, logHealth } from "./opensearch.server.js";
export type { SearchParams, SearchResult, LogHit } from "./opensearch.server.js";

export type LogLevel = "debug" | "info" | "warn" | "error";
export type Outcome = "success" | "failure" | "denied" | "attempt";

export interface Actor {
  authenticated: boolean;
  userId: string | null; // ホスト User.id（DB主キー）
  xId: string | null; // X のユーザーID
  username: string | null; // X スクリーンネーム
  name: string | null; // 表示名
  isAdmin: boolean; // サーバー管理者セッション
  adminId: string | null; // 管理者セッションの識別子
}

const EMPTY_ACTOR: Actor = {
  authenticated: false,
  userId: null,
  xId: null,
  username: null,
  name: null,
  isAdmin: false,
  adminId: null,
};

// ───────────────────────────────────────────────────────────────────────────
// リクエスト由来の情報抽出
// ───────────────────────────────────────────────────────────────────────────

/**
 * 接続元 IP を可能な限り正確に解決する。
 * リバースプロキシ配下を前提に転送ヘッダを優先し、先頭（クライアントに最も近い）を採用。
 */
export function getClientIp(request: Request): string {
  const xff = request.headers.get("x-forwarded-for");
  if (xff) {
    const first = xff.split(",")[0]?.trim();
    if (first) return normalizeIp(first);
  }
  const singleHeaders = ["x-real-ip", "cf-connecting-ip", "true-client-ip", "fly-client-ip", "x-client-ip"];
  for (const h of singleHeaders) {
    const v = request.headers.get(h);
    if (v) return normalizeIp(v.trim());
  }
  return "unknown";
}

function getIpChain(request: Request): string | null {
  const xff = request.headers.get("x-forwarded-for");
  return xff ? xff.trim() : null;
}

function normalizeIp(ip: string): string {
  const m = ip.match(/^::ffff:(\d+\.\d+\.\d+\.\d+)$/i);
  if (m) return m[1];
  const p = ip.match(/^(\d+\.\d+\.\d+\.\d+):\d+$/);
  if (p) return p[1];
  return ip;
}

/** セッション Cookie からアクター（誰の操作か）を復元する。DB アクセスはしない。 */
export async function getActor(request: Request): Promise<Actor> {
  try {
    const session = await getSession(request.headers.get("Cookie"));
    const userId = (session.get("userId") as string | undefined) ?? null;
    const xUser = (session.get("xUser") as { xId?: string; username?: string; name?: string } | undefined) ?? null;
    const isAdmin = session.get("isAdmin") === true;
    const adminId = (session.get("adminId") as string | undefined) ?? null;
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

function requestMeta(request: Request) {
  const url = safeUrl(request.url);
  return {
    method: request.method,
    path: url?.pathname ?? request.url,
    query: url?.search ? url.search : null,
    host: url?.host ?? request.headers.get("host") ?? null,
    protocol: url?.protocol?.replace(":", "") ?? null,
    referer: request.headers.get("referer"),
    userAgent: request.headers.get("user-agent"),
    ip: getClientIp(request),
    ipChain: getIpChain(request),
  };
}

function safeUrl(u: string): URL | null {
  try {
    return new URL(u);
  } catch {
    return null;
  }
}

function baseDoc(type: LogType, extra: Record<string, unknown>): Record<string, unknown> {
  return { "@timestamp": new Date().toISOString(), type, ...extra };
}

// ───────────────────────────────────────────────────────────────────────────
// 公開 API
// ───────────────────────────────────────────────────────────────────────────

export interface OperationArgs {
  request: Request;
  action: string; // 例: "space.create", "auth.login", "admin.token.generate"
  outcome?: Outcome;
  target?: { type?: string; id?: string | null; name?: string | null };
  message?: string;
  detail?: Record<string, unknown>;
  requestId?: string;
  actor?: Actor;
}

/**
 * 操作ログ。await 可能だが失敗は内部で握りつぶすため、アクション側で
 * `await logOperation(...)` してよい（結果に影響しない）。
 */
export async function logOperation(args: OperationArgs): Promise<void> {
  const { request, action, outcome = "success", target, message, detail, requestId } = args;
  const meta = requestMeta(request);
  const actor = args.actor ?? (await getActor(request));
  await shipDoc(
    "operation",
    baseDoc("operation", {
      ...meta,
      action,
      outcome,
      target: target ?? null,
      message: message ?? null,
      detail: detail ?? null,
      requestId: requestId ?? null,
      actor,
    })
  );
}

export interface SystemArgs {
  level?: LogLevel;
  event: string; // 例: "server.start", "unhandled.error", "push.send.failed"
  message?: string;
  error?: unknown;
  detail?: Record<string, unknown>;
  request?: Request; // あれば IP / アクターも記録
}

/** システムログ。fire-and-forget。 */
export function logSystem(args: SystemArgs): void {
  const { level = "info", event, message, error, detail, request } = args;
  void (async () => {
    const meta = request ? requestMeta(request) : {};
    const actor = request ? await getActor(request) : undefined;
    const errObj =
      error instanceof Error
        ? { name: error.name, message: error.message, stack: error.stack?.slice(0, 4000) }
        : error != null
        ? { message: String(error) }
        : null;
    await shipDoc(
      "system",
      baseDoc("system", {
        ...meta,
        level,
        event,
        message: message ?? errObj?.message ?? null,
        error: errObj,
        detail: detail ?? null,
        actor,
      })
    );
  })();
}

export interface RoomEventArgs {
  action: string; // 例: "space.join", "space.leave", "space.room-finished"
  spaceId: string;
  spaceName?: string | null;
  identity?: string | null; // LiveKit identity（= X のユーザーID）
  username?: string | null; // X のスクリーンネーム（@以降）。IP/アカウント横断照合に使う。
  name?: string | null; // 表示名
  ip?: string | null; // 参加者の接続元IP（loader 時に控えたもの。webhook 自体には含まれない）
  outcome?: Outcome;
  detail?: Record<string, unknown>;
}

/**
 * ルーム（スペース）イベントのログ。LiveKit webhook のようにリクエスト(Cookie)を
 * 伴わないサーバ発イベント用。webhook 自体は接続元IPを持たないため、IP は呼び出し側が
 * （本人のページ読込時に控えた値を）渡す。fire-and-forget。
 */
export function logRoomEvent(args: RoomEventArgs): void {
  const { action, spaceId, spaceName, identity, username, name, ip, outcome = "success", detail } = args;
  const actor: Actor = {
    authenticated: Boolean(identity),
    userId: null,
    xId: identity ?? null,
    username: username ?? null,
    name: name ?? null,
    isAdmin: false,
    adminId: null,
  };
  void shipDoc(
    "operation",
    baseDoc("operation", {
      action,
      outcome,
      target: { type: "space", id: spaceId, name: spaceName ?? null },
      message: null,
      detail: detail ?? null,
      requestId: null,
      actor,
      ip: ip ?? null, // webhook 自体はIPを持たない。本人のページ読込時に控えた値があれば記録。
    })
  );
}

/** 相関用のリクエストIDを払い出す。 */
export function newRequestId(): string {
  return crypto.randomUUID();
}
