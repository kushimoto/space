// 型定義（実体は log-retention.server.js）。

export type RetentionKey = "system" | "operation" | "access" | "presence";

export const LOG_TYPES: readonly ["system", "operation", "access"];
export const DEFAULT_RETENTION_DAYS: Record<RetentionKey, number>;
export const ENV_KEYS: Record<RetentionKey, string>;
export const MIN_RETENTION_DAYS: number;
export const MAX_RETENTION_DAYS: number;
export const ADVISED_MIN_DAYS: Record<RetentionKey, number>;

export interface RetentionRule {
  days: number;
  source: "default" | "env";
  envKey: string;
  /** 設定値の問題や法令上の注意（画面とログに出す）。問題なしなら null。 */
  warning: string | null;
}

export type RetentionPolicy = Record<RetentionKey, RetentionRule>;

export function resolveRetentionPolicy(env?: NodeJS.ProcessEnv): RetentionPolicy;
export function retentionSweepEnabled(env?: NodeJS.ProcessEnv): boolean;
export function retentionSweepHourJst(env?: NodeJS.ProcessEnv): number;

export function toDayNumber(value: Date | string | null | undefined): number | null;
export function dayNumberToIsoDate(dayNumber: number): string;
export function msUntilNextJstHour(hourJst: number, now?: Date): number;

export interface ParsedLogIndex {
  type: "system" | "operation" | "access";
  date: string; // YYYY-MM-DD (UTC)
  dayNumber: number;
}
export function parseLogIndexName(name: unknown): ParsedLogIndex | null;
export function isDeletableLogIndexName(name: unknown): boolean;

export interface PreservationHoldLike {
  id: string;
  reason?: string | null;
  targetFrom?: Date | string | null;
  targetTo?: Date | string | null;
  expiresAt?: Date | string | null;
  releasedAt?: Date | string | null;
}
export function holdCoversDay(hold: PreservationHoldLike, dayNumber: number): boolean;
export function isHoldActive(hold: PreservationHoldLike, now?: Date): boolean;

export interface IndexListEntry {
  index: string;
  docs?: number;
  size?: string | null;
}

export interface PlanItem {
  index: string;
  type: "system" | "operation" | "access";
  date: string;
  docs: number;
  size: string | null;
  retentionDays: number;
  ageDays: number;
  /** この日（UTC）以降に削除可能になる */
  deletableOn: string;
  /** 削除可能になるまでの残り日数（0以下＝削除可能） */
  remainingDays: number;
  holds?: Array<{ id: string; reason?: string | null; expiresAt?: Date | string | null }>;
  error?: string;
}

export interface RetentionPlan {
  toDelete: PlanItem[];
  held: PlanItem[];
  keep: PlanItem[];
  unknown: Array<{ index: string; reason: string }>;
}

export function planRetentionSweep(args: {
  indices?: Array<IndexListEntry | string>;
  policy: RetentionPolicy;
  now?: Date;
  holds?: PreservationHoldLike[];
}): RetentionPlan;

export function presenceCutoff(policy: RetentionPolicy, now?: Date): Date;

export function listLogIndices(): Promise<{
  ok: boolean;
  configured: boolean;
  indices: IndexListEntry[];
  error?: string;
}>;

export function deleteLogIndex(name: string): Promise<{ ok: boolean; error?: string }>;

export interface SweepIndicesResult {
  ok: boolean;
  configured: boolean;
  dryRun?: boolean;
  policy: RetentionPolicy;
  plan: RetentionPlan | null;
  deleted: PlanItem[];
  failed: PlanItem[];
  deletedDocs?: number;
  error?: string;
}

export function sweepLogIndices(args?: {
  now?: Date;
  holds?: PreservationHoldLike[];
  dryRun?: boolean;
  policy?: RetentionPolicy;
}): Promise<SweepIndicesResult>;
