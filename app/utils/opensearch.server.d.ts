// 型定義（実体は opensearch.server.js）。

export type LogType = "system" | "operation" | "access";

export const opensearchConfigured: boolean;
export const indexBase: string;

export function ensureTemplate(): Promise<void>;
export function shipDoc(type: LogType, doc: Record<string, unknown>): Promise<void>;
export function isValidIp(v: unknown): boolean;

export interface SearchParams {
  type?: LogType | "all";
  q?: string;
  ip?: string;
  account?: string;
  action?: string;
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
