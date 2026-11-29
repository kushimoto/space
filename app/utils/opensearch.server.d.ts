// 型定義（実体は opensearch.server.js）。

export type LogType = "system" | "operation" | "access";

export const opensearchConfigured: boolean;
export const indexBase: string;

export function ensureTemplate(): Promise<void>;
export function osFetch(path: string, init?: RequestInit, timeoutMs?: number): Promise<Response | null>;
export function shipDoc(type: LogType, doc: Record<string, unknown>): Promise<void>;
export function isValidIp(v: unknown): boolean;
export function buildActionFilter(action: unknown): Record<string, any> | null;

export interface SearchParams {
  type?: LogType | "all";
  q?: string;
  ip?: string;
  account?: string;
  /** 完全一致 / カンマ区切りの複数指定 / 末尾 * の前方一致（例: "space.join,space.leave", "auth.*"） */
  action?: string;
  /** 操作対象のID（`target.id`。スペースIDを渡すとそのスペースのログだけに絞れる） */
  target?: string;
  outcome?: string;
  level?: string;
  from?: string;
  to?: string;
  page?: number;
  size?: number;
}

export interface LogHit {
  id: string;
  index: string;
  source: Record<string, any>;
}

export interface SearchResult {
  ok: boolean;
  total: number;
  hits: LogHit[];
  error?: string;
}

export function searchLogs(params: SearchParams): Promise<SearchResult>;
export function logHealth(): Promise<{ configured: boolean; reachable: boolean; error?: string }>;
