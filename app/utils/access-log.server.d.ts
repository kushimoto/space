// 型定義（実体は access-log.server.js）。

import type { LogType } from "./opensearch.server.js";

export interface Actor {
  authenticated: boolean;
  userId: string | null;
  xId: string | null;
  username: string | null;
  name: string | null;
  isAdmin: boolean;
  adminId: string | null;
}

export function actorFromCookie(cookieHeader?: string | null): Promise<Actor>;

export function resolveIp(
  headers: Record<string, string | string[] | undefined>,
  socketRemote?: string | null
): string;

export function isLoggablePath(pathname: string, opts?: { dev?: boolean }): boolean;

export interface EdgeAccessArgs {
  method: string;
  url: string;
  host?: string | null;
  protocol: string;
  referer?: string | null;
  userAgent?: string | null;
  statusCode: number;
  durationMs: number;
  ip: string;
  ipChain?: string | null;
  cookieHeader?: string | null;
  dev?: boolean;
}

export function logEdgeAccess(args: EdgeAccessArgs): Promise<void>;
