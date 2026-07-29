import * as React from "react";
import { redirect, useLoaderData, useSearchParams, Link, Form } from "react-router";
import {
  ShieldExclamationIcon,
  ArrowLeftIcon,
  MagnifyingGlassIcon,
  ServerStackIcon,
  CursorArrowRaysIcon,
  GlobeAltIcon,
  FunnelIcon,
  ArrowPathIcon,
  ChevronLeftIcon,
  ChevronRightIcon,
  ExclamationTriangleIcon,
  CheckCircleIcon,
  XCircleIcon,
  NoSymbolIcon,
  UserIcon,
  MapPinIcon,
  ClockIcon,
} from "@heroicons/react/24/outline";
import { getSessionFromRequest } from "~/utils/session.server";
import { searchLogs, logHealth, type LogType } from "~/utils/log.server";
import { formatJst } from "~/utils/datetime";
import type { Route } from "./+types/admin.logs";

const PAGE_SIZE = 50;

// datetime-local（JST運用前提）を ISO(UTC) に変換。
function jstLocalToIso(value: string | null): string | undefined {
  if (!value) return undefined;
  const d = new Date(`${value}:00+09:00`);
  return isNaN(d.getTime()) ? undefined : d.toISOString();
}

// 日時は共通ユーティリティ formatJst（JST固定）へ委譲する。ログ表示は秒まで出す。
const fmtJst = (value: string | null | undefined) => formatJst(value, { seconds: true });

export async function loader({ request }: Route.LoaderArgs) {
  const session = await getSessionFromRequest(request);
  if (session.get("isAdmin") !== true) {
    throw redirect("/admin");
  }

  const url = new URL(request.url);
  const p = url.searchParams;
  const typeParam = (p.get("type") || "all") as LogType | "all";
  const page = Math.max(parseInt(p.get("page") || "0", 10) || 0, 0);

  const filters = {
    type: typeParam,
    q: p.get("q") || undefined,
    ip: p.get("ip") || undefined,
    account: p.get("account") || undefined,
    outcome: p.get("outcome") || undefined,
    level: p.get("level") || undefined,
    from: jstLocalToIso(p.get("from")),
    to: jstLocalToIso(p.get("to")),
    page,
    size: PAGE_SIZE,
  };

  const [result, health] = await Promise.all([searchLogs(filters), logHealth()]);

  return {
    health,
    result,
    page,
    pageSize: PAGE_SIZE,
    // フォームの初期値復元用（生の入力値）
    values: {
      type: typeParam,
      q: p.get("q") || "",
      ip: p.get("ip") || "",
      account: p.get("account") || "",
      outcome: p.get("outcome") || "",
      level: p.get("level") || "",
      from: p.get("from") || "",
      to: p.get("to") || "",
    },
  };
}

export default function AdminLogs() {
  const { health, result, page, pageSize, values } = useLoaderData<typeof loader>();
  const [params] = useSearchParams();
  const total = result.total;
  const totalPages = Math.max(Math.ceil(total / pageSize), 1);

  const buildPageLink = (target: number) => {
    const next = new URLSearchParams(params);
    next.set("page", String(target));
    return `?${next.toString()}`;
  };

  return (
    <div className="min-h-screen bg-slate-900 text-white p-4 sm:p-8">
      <div className="max-w-6xl mx-auto space-y-6">
        {/* ヘッダー */}
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 border-b border-slate-700 pb-5">
          <div>
            <h1 className="text-xl sm:text-2xl font-bold inline-flex items-center gap-2">
              <ShieldExclamationIcon className="w-6 h-6 shrink-0 text-indigo-400" aria-hidden="true" />
              監査ログ
            </h1>
            <p className="text-xs text-slate-400 mt-1">
              接続元IP・アカウントを横断照合できます。システム／操作／アクセスの全記録。
            </p>
          </div>
          <div className="flex flex-wrap items-center gap-3">
            <HealthBadge health={health} />
            <Link
              to="/admin"
              className="inline-flex items-center gap-1.5 text-xs px-3 py-2 rounded-full border border-slate-700 bg-slate-800 hover:bg-slate-700 text-slate-300 transition-colors shrink-0"
            >
              <ArrowLeftIcon className="w-4 h-4 shrink-0" aria-hidden="true" />
              ダッシュボード
            </Link>
          </div>
        </div>

        {/* フィルタ */}
        <Form method="get" className="bg-slate-800 border border-slate-700 rounded-xl p-4 space-y-3">
          <div className="flex items-center gap-2 text-sm font-semibold text-slate-300">
            <FunnelIcon className="w-4 h-4 shrink-0" aria-hidden="true" />
            絞り込み
          </div>
          <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-3">
            <Field label="種別">
              <select name="type" defaultValue={values.type} className={selectCls}>
                <option value="all">すべて</option>
                <option value="system">システム</option>
                <option value="operation">操作</option>
                <option value="access">アクセス</option>
              </select>
            </Field>
            <Field label="キーワード（本文/UA/パス等）">
              <input name="q" defaultValue={values.q} placeholder="例: login, /spaces" className={inputCls} />
            </Field>
            <Field label="接続元IP（完全一致 / CIDR）">
              <input name="ip" defaultValue={values.ip} placeholder="例: 203.0.113.5" className={inputCls} inputMode="text" />
            </Field>
            <Field label="アカウント（xId / username / userId）">
              <input name="account" defaultValue={values.account} placeholder="例: kusshie" className={inputCls} />
            </Field>
            <Field label="結果 (operation)">
              <select name="outcome" defaultValue={values.outcome} className={selectCls}>
                <option value="">すべて</option>
                <option value="success">成功</option>
                <option value="failure">失敗</option>
                <option value="denied">拒否</option>
                <option value="attempt">試行</option>
              </select>
            </Field>
            <Field label="レベル (system)">
              <select name="level" defaultValue={values.level} className={selectCls}>
                <option value="">すべて</option>
                <option value="info">info</option>
                <option value="warn">warn</option>
                <option value="error">error</option>
              </select>
            </Field>
            <Field label="開始日時 (JST)">
              <input type="datetime-local" name="from" defaultValue={values.from} className={inputCls} />
            </Field>
            <Field label="終了日時 (JST)">
              <input type="datetime-local" name="to" defaultValue={values.to} className={inputCls} />
            </Field>
          </div>
          <div className="flex items-center gap-2">
            <button
              type="submit"
              className="inline-flex items-center gap-1.5 bg-indigo-600 hover:bg-indigo-500 text-white font-bold px-4 py-2 rounded-lg transition-colors text-sm active:scale-[0.99]"
            >
              <MagnifyingGlassIcon className="w-4 h-4 shrink-0" aria-hidden="true" />
              検索
            </button>
            <Link
              to="/admin/logs"
              className="inline-flex items-center gap-1.5 px-4 py-2 rounded-lg border border-slate-600 bg-slate-900 hover:bg-slate-700 text-slate-300 text-sm transition-colors"
            >
              <ArrowPathIcon className="w-4 h-4 shrink-0" aria-hidden="true" />
              リセット
            </Link>
          </div>
        </Form>

        {/* 結果サマリ */}
        <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-slate-400">
          <span className="min-w-0">
            {result.ok ? (
              <>該当 <strong className="text-slate-200">{total.toLocaleString()}</strong> 件（{page * pageSize + 1}–{Math.min((page + 1) * pageSize, total)} を表示）</>
            ) : (
              <span className="text-rose-400 inline-flex items-center gap-1">
                <ExclamationTriangleIcon className="w-4 h-4 shrink-0" aria-hidden="true" />
                検索エラー: {result.error}
              </span>
            )}
          </span>
          {totalPages > 1 && (
            <div className="flex items-center gap-2">
              {page > 0 ? (
                <Link to={buildPageLink(page - 1)} className="inline-flex items-center gap-1 px-2 py-1 rounded border border-slate-700 bg-slate-800 hover:bg-slate-700"><ChevronLeftIcon className="w-4 h-4" aria-hidden="true" />前</Link>
              ) : (
                <span className="inline-flex items-center gap-1 px-2 py-1 rounded border border-slate-800 text-slate-600"><ChevronLeftIcon className="w-4 h-4" aria-hidden="true" />前</span>
              )}
              <span>{page + 1} / {totalPages}</span>
              {page + 1 < totalPages ? (
                <Link to={buildPageLink(page + 1)} className="inline-flex items-center gap-1 px-2 py-1 rounded border border-slate-700 bg-slate-800 hover:bg-slate-700">次<ChevronRightIcon className="w-4 h-4" aria-hidden="true" /></Link>
              ) : (
                <span className="inline-flex items-center gap-1 px-2 py-1 rounded border border-slate-800 text-slate-600">次<ChevronRightIcon className="w-4 h-4" aria-hidden="true" /></span>
              )}
            </div>
          )}
        </div>

        {/* 結果一覧 */}
        {result.hits.length === 0 ? (
          <div className="text-center text-slate-500 text-sm py-16 border border-dashed border-slate-700 rounded-xl">
            {result.ok ? "該当するログはありません。" : "ログを取得できませんでした。"}
          </div>
        ) : (
          <ul className="space-y-2">
            {result.hits.map((h) => (
              <LogRow key={`${h.index}/${h.id}`} source={h.source} />
            ))}
          </ul>
        )}
      </div>
    </div>
  );
}

const inputCls =
  "w-full bg-slate-900 border border-slate-600 rounded-lg px-3 py-2 text-sm text-white placeholder-slate-600 focus:outline-none focus:ring-2 focus:ring-indigo-500";
const selectCls =
  "w-full bg-slate-900 border border-slate-600 rounded-lg px-3 py-2 text-sm text-white focus:outline-none focus:ring-2 focus:ring-indigo-500";

function Field({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <label className="block space-y-1">
      <span className="text-[11px] text-slate-400">{label}</span>
      {children}
    </label>
  );
}

function HealthBadge({ health }: { health: { configured: boolean; reachable: boolean; error?: string } }) {
  let cls = "border-emerald-700 bg-emerald-900/40 text-emerald-300";
  let label = "OpenSearch 接続OK";
  if (!health.configured) {
    cls = "border-slate-600 bg-slate-700/40 text-slate-400";
    label = "未設定";
  } else if (!health.reachable) {
    cls = "border-rose-800 bg-rose-900/40 text-rose-300";
    label = "接続不可";
  }
  return (
    <span className={`inline-flex items-center gap-1.5 text-[11px] font-bold px-2.5 py-1 rounded-full border ${cls}`} title={health.error}>
      <ServerStackIcon className="w-3.5 h-3.5 shrink-0" aria-hidden="true" />
      {label}
    </span>
  );
}

function TypeBadge({ type }: { type: string }) {
  const map: Record<string, { label: string; cls: string; Icon: typeof ServerStackIcon }> = {
    system: { label: "システム", cls: "border-sky-700 bg-sky-900/40 text-sky-300", Icon: ServerStackIcon },
    operation: { label: "操作", cls: "border-violet-700 bg-violet-900/40 text-violet-300", Icon: CursorArrowRaysIcon },
    access: { label: "アクセス", cls: "border-teal-700 bg-teal-900/40 text-teal-300", Icon: GlobeAltIcon },
  };
  const m = map[type] ?? { label: type, cls: "border-slate-600 bg-slate-700/40 text-slate-300", Icon: ServerStackIcon };
  const Icon = m.Icon;
  return (
    <span className={`inline-flex items-center gap-1 text-[11px] font-bold px-2 py-0.5 rounded-full border shrink-0 ${m.cls}`}>
      <Icon className="w-3.5 h-3.5 shrink-0" aria-hidden="true" />
      {m.label}
    </span>
  );
}

function OutcomeBadge({ outcome }: { outcome?: string }) {
  if (!outcome) return null;
  const map: Record<string, { cls: string; Icon: typeof CheckCircleIcon }> = {
    success: { cls: "text-emerald-400", Icon: CheckCircleIcon },
    failure: { cls: "text-rose-400", Icon: XCircleIcon },
    denied: { cls: "text-amber-400", Icon: NoSymbolIcon },
    attempt: { cls: "text-slate-400", Icon: ClockIcon },
  };
  const m = map[outcome] ?? { cls: "text-slate-400", Icon: ClockIcon };
  const Icon = m.Icon;
  return (
    <span className={`inline-flex items-center gap-1 text-[11px] font-bold ${m.cls}`}>
      <Icon className="w-3.5 h-3.5 shrink-0" aria-hidden="true" />
      {outcome}
    </span>
  );
}

function LogRow({ source }: { source: Record<string, any> }) {
  const type = source.type as string;
  const actor = source.actor ?? {};
  const accountLabel =
    actor.username ? `@${actor.username}` : actor.xId ? `X:${actor.xId}` : actor.userId ? `id:${actor.userId}` : actor.isAdmin ? "管理者" : "匿名";

  // 主タイトル：ログ種別ごとに一番意味のある1行を組み立てる。
  let headline: string;
  if (type === "access") {
    headline = `${source.method ?? ""} ${source.path ?? ""}`.trim();
  } else if (type === "operation") {
    headline = source.action ?? "operation";
  } else {
    headline = source.event ?? "system";
  }

  const level = source.level as string | undefined;
  const levelCls =
    level === "error" ? "text-rose-400" : level === "warn" ? "text-amber-400" : "text-slate-400";

  return (
    <li className="bg-slate-800 border border-slate-700 rounded-xl p-3 sm:p-4">
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1.5">
        <TypeBadge type={type} />
        <span className="font-mono text-sm text-slate-100 break-all min-w-0">{headline}</span>
        {type === "access" && source.statusCode != null && (
          <StatusPill status={source.statusCode} />
        )}
        {type === "operation" && <OutcomeBadge outcome={source.outcome} />}
        {type === "system" && level && (
          <span className={`text-[11px] font-bold uppercase ${levelCls}`}>{level}</span>
        )}
        <span className="text-[11px] text-slate-500 inline-flex items-center gap-1 ml-auto">
          <ClockIcon className="w-3.5 h-3.5 shrink-0" aria-hidden="true" />
          {fmtJst(source["@timestamp"])}
        </span>
      </div>

      <div className="mt-2 flex flex-wrap items-center gap-x-4 gap-y-1 text-[11px] text-slate-400">
        <span className="inline-flex items-center gap-1">
          <MapPinIcon className="w-3.5 h-3.5 shrink-0 text-slate-500" aria-hidden="true" />
          <span className="font-mono text-slate-300">{source.ip ?? "unknown"}</span>
        </span>
        <span className="inline-flex items-center gap-1">
          <UserIcon className="w-3.5 h-3.5 shrink-0 text-slate-500" aria-hidden="true" />
          <span className="text-slate-300">{accountLabel}</span>
          {actor.isAdmin && <span className="text-indigo-400 font-bold">[admin]</span>}
        </span>
        {source.durationMs != null && <span>{Math.round(source.durationMs)}ms</span>}
        {source.kind && <span className="text-slate-500">{source.kind}</span>}
      </div>

      {(source.message || source.target?.name || source.error?.message) && (
        <p className="mt-2 text-xs text-slate-300 break-words">
          {source.message || source.error?.message}
          {source.target?.name && <span className="text-slate-500"> → {source.target.type}: {source.target.name}</span>}
        </p>
      )}

      <details className="mt-2 group">
        <summary className="text-[11px] text-slate-500 hover:text-slate-300 cursor-pointer select-none">詳細（生データ）</summary>
        <pre className="mt-2 text-[11px] text-slate-400 bg-slate-900 border border-slate-700 rounded-lg p-3 overflow-x-auto">
          {JSON.stringify(source, null, 2)}
        </pre>
      </details>
    </li>
  );
}

function StatusPill({ status }: { status: number }) {
  const cls =
    status >= 500
      ? "border-rose-800 bg-rose-900/40 text-rose-300"
      : status >= 400
      ? "border-amber-800 bg-amber-900/30 text-amber-300"
      : status >= 300
      ? "border-sky-800 bg-sky-900/30 text-sky-300"
      : "border-emerald-800 bg-emerald-900/30 text-emerald-300";
  return <span className={`text-[11px] font-bold px-1.5 py-0.5 rounded border shrink-0 ${cls}`}>{status}</span>;
}
