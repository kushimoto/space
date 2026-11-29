// app/routes/admin.retention.tsx
//
// 管理者用「ログ保存期間」画面（§6.10）。
//   - いま適用されている保存期間（ジャンル別）と、その法的な位置づけ
//   - 各ログ index の残り日数 / 削除予定 / 保全ホールドで保持中の内訳
//   - 保全ホールド（刑訴197条3項の保全要請・発信者情報開示請求）の登録と解除
//   - 手動スイープ（通常は毎日 JST 4時に自動実行される）
//   - 過去のスイープ実行記録（何をいつ消したかの証跡）
//
// 保存期間そのものは環境変数で設定する（画面から変更させない）。運用者が意図せず
// 「無期限保存」や「即削除」に倒せてしまうのを避け、変更をデプロイの記録に残すため。

import * as React from "react";
import { redirect, data, useLoaderData, useActionData, Form, Link } from "react-router";
import {
  ShieldExclamationIcon,
  ArrowLeftIcon,
  ClockIcon,
  TrashIcon,
  LockClosedIcon,
  LockOpenIcon,
  PlusIcon,
  ExclamationTriangleIcon,
  CheckCircleIcon,
  ScaleIcon,
  ServerStackIcon,
  CursorArrowRaysIcon,
  GlobeAltIcon,
  UsersIcon,
  DocumentMagnifyingGlassIcon,
} from "@heroicons/react/24/outline";
import { getSessionFromRequest } from "~/utils/session.server";
import { useConfirm } from "~/components/alert";
import { useSubmit } from "react-router";
import { logOperation } from "~/utils/log.server";
import { formatJst } from "~/utils/datetime";
// ⚠️ 保存期間の定数（MIN/MAX/ADVISED_MIN）は log-retention.server.js から直接 import しない。
//   この画面のコンポーネントが参照すると「Server-only module referenced by client」で
//   本番ビルドが落ちる（loader/action 以外はクライアントへバンドルされるため）。
//   値は loader が返す overview.limits から受け取る。
import {
  getRetentionOverview,
  runRetentionSweep,
  createHold,
  releaseHold,
} from "~/utils/log-retention-sweeper.server";
import type { Route } from "./+types/admin.retention";

export async function loader({ request }: Route.LoaderArgs) {
  const session = await getSessionFromRequest(request);
  if (session.get("isAdmin") !== true) throw redirect("/admin");
  const overview = await getRetentionOverview();
  return { overview };
}

/** date 入力（JST運用前提）を、その日の 00:00 JST / 23:59:59.999 JST として解釈する。 */
function jstDateToIso(value: string, edge: "start" | "end"): Date | null {
  if (!value) return null;
  const d = new Date(edge === "start" ? `${value}T00:00:00+09:00` : `${value}T23:59:59.999+09:00`);
  return isNaN(d.getTime()) ? null : d;
}

export async function action({ request }: Route.ActionArgs) {
  const session = await getSessionFromRequest(request);
  if (session.get("isAdmin") !== true) throw redirect("/admin");
  const adminId = (session.get("adminId") as string | undefined) ?? null;

  const formData = await request.formData();
  const intent = formData.get("intent");

  if (intent === "sweep-now") {
    const report = await runRetentionSweep({ trigger: "manual", adminId });
    await logOperation({
      request,
      action: "admin.log-retention.sweep",
      outcome: report.ok ? "success" : "failure",
      detail: {
        deletedIndices: report.deletedIndices,
        heldIndices: report.heldIndices,
        presenceDeleted: report.presence.deleted,
        visitsDeleted: report.visits.deleted,
        error: report.error ?? null,
      },
    });
    return data({
      ok: report.ok,
      swept: {
        deleted: report.deletedIndices.length,
        docs: report.deletedDocs,
        held: report.heldIndices.length,
        presence: report.presence.deleted,
        visits: report.visits.deleted,
        error: report.error ?? (report.failed.length ? report.failed.map((f) => `${f.index}: ${f.error}`).join(" / ") : null),
      },
    });
  }

  if (intent === "hold-create") {
    const reason = String(formData.get("reason") || "").trim();
    const kind = String(formData.get("kind") || "preservation");
    const requestedBy = String(formData.get("requestedBy") || "").trim();
    const expiresAtRaw = String(formData.get("expiresAt") || "").trim();
    const targetFromRaw = String(formData.get("targetFrom") || "").trim();
    const targetToRaw = String(formData.get("targetTo") || "").trim();

    if (!reason) return data({ error: "保全の理由を入力してください（後から要請内容を確認できるように）。" }, { status: 400 });
    const expiresAt = jstDateToIso(expiresAtRaw, "end");
    if (!expiresAt) return data({ error: "ホールドの失効日を入力してください（無期限のホールドは作れません）。" }, { status: 400 });
    if (expiresAt.getTime() <= Date.now()) return data({ error: "失効日が過去です。未来の日付を指定してください。" }, { status: 400 });

    const targetFrom = targetFromRaw ? jstDateToIso(targetFromRaw, "start") : null;
    const targetTo = targetToRaw ? jstDateToIso(targetToRaw, "end") : null;
    if (targetFrom && targetTo && targetFrom > targetTo) {
      return data({ error: "対象期間の開始が終了より後になっています。" }, { status: 400 });
    }

    const hold = await createHold({ reason, kind, requestedBy: requestedBy || null, targetFrom, targetTo, expiresAt, createdByAdminId: adminId });
    await logOperation({
      request,
      action: "admin.log-retention.hold.create",
      outcome: "success",
      target: { type: "logPreservationHold", id: hold.id, name: reason },
      detail: { kind, requestedBy: requestedBy || null, targetFrom, targetTo, expiresAt },
    });
    return data({ ok: true, message: "保全ホールドを登録しました。対象期間のログは自動削除されません。" });
  }

  if (intent === "hold-release") {
    const id = String(formData.get("id") || "");
    const released = await releaseHold(id);
    await logOperation({
      request,
      action: "admin.log-retention.hold.release",
      outcome: released ? "success" : "failure",
      target: { type: "logPreservationHold", id },
    });
    if (!released) return data({ error: "解除できませんでした（既に解除済みか、存在しません）。" }, { status: 400 });
    return data({ ok: true, message: "保全ホールドを解除しました。対象期間のログは次回のスイープで削除され得ます。" });
  }

  return data({ error: "不明な操作です" }, { status: 400 });
}

const GENRE_META: Record<string, { label: string; note: string; Icon: typeof ServerStackIcon; cls: string }> = {
  access: {
    label: "アクセスログ",
    note: "全 HTTP リクエスト（接続元IPを含む通信履歴）",
    Icon: GlobeAltIcon,
    cls: "text-teal-300",
  },
  operation: {
    label: "操作ログ",
    note: "ユーザー/管理者の操作（登録・入退室・審査など）",
    Icon: CursorArrowRaysIcon,
    cls: "text-violet-300",
  },
  system: {
    label: "システムログ",
    note: "サーバー内部イベント・例外（障害調査用）",
    Icon: ServerStackIcon,
    cls: "text-sky-300",
  },
  presence: {
    label: "入退室記録（DB）",
    note: "SpacePresenceEvent。スペース画面の入退室記録の実体",
    Icon: UsersIcon,
    cls: "text-amber-300",
  },
};

export default function AdminRetention() {
  const { overview } = useLoaderData<typeof loader>();
  const actionData = useActionData<typeof action>() as
    | {
        ok?: boolean;
        error?: string;
        message?: string;
        swept?: { deleted: number; docs: number; held: number; presence: number; visits: number; error: string | null };
      }
    | undefined;
  const submit = useSubmit();
  const confirmDialog = useConfirm();

  const confirmSubmit = (message: string, opts?: { title?: string; confirmLabel?: string }) => async (e: React.SyntheticEvent<HTMLFormElement>) => {
    e.preventDefault();
    const form = e.currentTarget;
    if (await confirmDialog(message, { variant: "error", ...opts })) submit(form);
  };

  const { policy, limits, plan, holds, sweeps, presence, visits, sweepEnabled, sweepHourJst, indices } = overview;
  const activeHolds = holds.filter((h) => !h.releasedAt && new Date(h.expiresAt) > new Date());
  const warnings = Object.entries(policy).filter(([, v]) => v.warning);

  return (
    <div className="min-h-screen bg-slate-900 text-white p-4 sm:p-8">
      <div className="max-w-6xl mx-auto space-y-6">
        {/* ヘッダー */}
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 border-b border-slate-700 pb-5">
          <div>
            <h1 className="text-xl sm:text-2xl font-bold inline-flex items-center gap-2">
              <ClockIcon className="w-6 h-6 shrink-0 text-indigo-400" aria-hidden="true" />
              ログ保存期間
            </h1>
            <p className="text-xs text-slate-400 mt-1">
              保存期間を過ぎたログを自動削除します。保全要請の対象期間はホールドで削除から除外します。
            </p>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <span
              className={`inline-flex items-center gap-1.5 text-[11px] font-bold px-2.5 py-1 rounded-full border ${
                sweepEnabled
                  ? "border-emerald-700 bg-emerald-900/40 text-emerald-300"
                  : "border-slate-600 bg-slate-700/40 text-slate-400"
              }`}
            >
              <ClockIcon className="w-3.5 h-3.5 shrink-0" aria-hidden="true" />
              {sweepEnabled ? `自動削除 有効（毎日 JST ${sweepHourJst}時）` : "自動削除 停止中"}
            </span>
            <Link
              to="/admin/logs"
              className="inline-flex items-center gap-1.5 text-xs px-3 py-2 rounded-full border border-slate-700 bg-slate-800 hover:bg-slate-700 text-slate-300 transition-colors shrink-0"
            >
              <DocumentMagnifyingGlassIcon className="w-4 h-4 shrink-0" aria-hidden="true" />
              監査ログ
            </Link>
            <Link
              to="/admin"
              className="inline-flex items-center gap-1.5 text-xs px-3 py-2 rounded-full border border-slate-700 bg-slate-800 hover:bg-slate-700 text-slate-300 transition-colors shrink-0"
            >
              <ArrowLeftIcon className="w-4 h-4 shrink-0" aria-hidden="true" />
              ダッシュボード
            </Link>
          </div>
        </div>

        {/* 実行結果 / エラー */}
        {actionData?.error && (
          <p className="text-sm text-rose-300 bg-rose-900/30 border border-rose-800 rounded-lg px-4 py-3 inline-flex items-start gap-2">
            <ExclamationTriangleIcon className="w-5 h-5 shrink-0 mt-0.5" aria-hidden="true" />
            {actionData.error}
          </p>
        )}
        {actionData?.message && (
          <p className="text-sm text-emerald-300 bg-emerald-900/30 border border-emerald-800 rounded-lg px-4 py-3 inline-flex items-start gap-2">
            <CheckCircleIcon className="w-5 h-5 shrink-0 mt-0.5" aria-hidden="true" />
            {actionData.message}
          </p>
        )}
        {actionData?.swept && (
          <div className="text-sm bg-slate-800 border border-slate-700 rounded-lg px-4 py-3 space-y-1">
            <p className="font-bold text-slate-200 inline-flex items-center gap-2">
              <TrashIcon className="w-4 h-4 shrink-0" aria-hidden="true" />
              スイープを実行しました
            </p>
            <p className="text-xs text-slate-400">
              index {actionData.swept.deleted} 件（{actionData.swept.docs.toLocaleString()} レコード）を削除 / 保全ホールドで
              {actionData.swept.held} 件を保持 / 入退室記録 {actionData.swept.presence.toLocaleString()} 件・訪問記録{" "}
              {actionData.swept.visits.toLocaleString()} 件を削除
            </p>
            {actionData.swept.error && <p className="text-xs text-rose-400">エラー: {actionData.swept.error}</p>}
          </div>
        )}

        {/* 保存期間ポリシー */}
        <section className="bg-slate-800 border border-slate-700 rounded-xl p-4 space-y-3">
          <h2 className="text-sm font-semibold text-slate-300">適用中の保存期間</h2>
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
            {(["access", "operation", "system", "presence"] as const).map((key) => {
              const rule = policy[key];
              const meta = GENRE_META[key];
              const Icon = meta.Icon;
              return (
                <div key={key} className="bg-slate-900 border border-slate-700 rounded-lg p-3">
                  <div className="flex items-center justify-between gap-2">
                    <span className={`inline-flex items-center gap-1.5 text-sm font-bold ${meta.cls}`}>
                      <Icon className="w-4 h-4 shrink-0" aria-hidden="true" />
                      {meta.label}
                    </span>
                    <span className="text-lg font-bold text-slate-100">
                      {rule.days}
                      <span className="text-xs text-slate-400 font-normal ml-1">日</span>
                    </span>
                  </div>
                  <p className="text-[11px] text-slate-500 mt-1">{meta.note}</p>
                  <p className="text-[11px] text-slate-500 mt-1 font-mono">
                    {rule.envKey}
                    {rule.source === "default" && <span className="text-slate-600">（未設定 → 既定値）</span>}
                  </p>
                  {rule.warning && (
                    <p className="text-[11px] text-amber-400 mt-1.5 inline-flex items-start gap-1">
                      <ExclamationTriangleIcon className="w-3.5 h-3.5 shrink-0 mt-px" aria-hidden="true" />
                      {rule.warning}
                    </p>
                  )}
                </div>
              );
            })}
          </div>
          <p className="text-[11px] text-slate-500">
            保存期間は環境変数で設定します（{limits.minDays}〜{limits.maxDays}日。変更後は再起動が必要）。
            アクセスログ・操作ログを {limits.advisedMinDays.access} 日より短くすると、発信者情報開示請求や捜査照会に応じられなくなる可能性があります。
          </p>
        </section>

        {/* 法的な位置づけ */}
        <section className="bg-slate-800/60 border border-slate-700 rounded-xl p-4 space-y-2">
          <h2 className="text-sm font-semibold text-slate-300 inline-flex items-center gap-2">
            <ScaleIcon className="w-4 h-4 shrink-0 text-indigo-400" aria-hidden="true" />
            この設定の法的な位置づけ（日本）
          </h2>
          <ul className="text-[11px] text-slate-400 space-y-1 list-disc list-inside">
            <li>
              <strong className="text-slate-300">消す義務</strong>：電気通信事業法4条（通信の秘密）および総務省ガイドラインは、通信履歴を
              「業務の遂行上必要な範囲で、保存期間を定めて」記録することを求めます。個人情報保護法22条は、必要がなくなった個人データの遅滞ない消去を求めます。
            </li>
            <li>
              <strong className="text-slate-300">残す必要</strong>：情報流通プラットフォーム対処法（旧プロバイダ責任制限法）に基づく発信者情報開示請求や、
              警察・裁判所からの照会に応じるには、接続元IPを含む記録が残っている必要があります（実務上の目安は3ヶ月以上）。
            </li>
            <li>
              <strong className="text-slate-300">消してはいけない場合</strong>：刑事訴訟法197条3項の保全要請（30日以内・延長で最長60日）を受けた記録は、
              保存期間を過ぎても消去できません。該当期間は下の「保全ホールド」に登録してください。
            </li>
            <li>本画面の実装は自動削除の仕組みであり、法令適合性の最終判断ではありません。実際の要請対応は法律専門家の確認を受けてください。</li>
          </ul>
        </section>

        {/* 保全ホールド */}
        <section className="bg-slate-800 border border-slate-700 rounded-xl p-4 space-y-4">
          <div className="flex items-center justify-between gap-2">
            <h2 className="text-sm font-semibold text-slate-300 inline-flex items-center gap-2">
              <LockClosedIcon className="w-4 h-4 shrink-0 text-amber-400" aria-hidden="true" />
              保全ホールド
              <span className="text-[11px] text-slate-500 font-normal">有効 {activeHolds.length} 件</span>
            </h2>
          </div>

          <Form method="post" className="bg-slate-900 border border-slate-700 rounded-lg p-3 space-y-3">
            <input type="hidden" name="intent" value="hold-create" />
            <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-3">
              <Field label="種別">
                <select name="kind" defaultValue="preservation" className={selectCls}>
                  <option value="preservation">保全要請（刑訴197条3項）</option>
                  <option value="disclosure">発信者情報開示請求・訴訟対応</option>
                  <option value="other">その他</option>
                </select>
              </Field>
              <Field label="理由（必須）">
                <input name="reason" required placeholder="例: ◯◯警察署からの保全要請" className={inputCls} />
              </Field>
              <Field label="要請元">
                <input name="requestedBy" placeholder="例: ◯◯警察署 生活安全課" className={inputCls} />
              </Field>
              <Field label="対象期間の開始（空欄 = 最古から）">
                <input type="date" name="targetFrom" className={inputCls} />
              </Field>
              <Field label="対象期間の終了（空欄 = 現在まで）">
                <input type="date" name="targetTo" className={inputCls} />
              </Field>
              <Field label="ホールドの失効日（必須）">
                <input type="date" name="expiresAt" required className={inputCls} />
              </Field>
            </div>
            <p className="text-[11px] text-slate-500">
              刑訴197条3項の保全要請は最長60日です。失効日は要請の期限に合わせてください（過ぎると自動的に無効になり、通常の保存期間に戻ります）。
              対象期間を空欄にすると全期間が保全され、その間はログが一切削除されません。
            </p>
            <button
              type="submit"
              className="inline-flex items-center gap-1.5 bg-amber-600 hover:bg-amber-500 text-white font-bold px-4 py-2 rounded-lg transition-colors text-sm active:scale-[0.99]"
            >
              <PlusIcon className="w-4 h-4 shrink-0" aria-hidden="true" />
              ホールドを登録
            </button>
          </Form>

          {holds.length === 0 ? (
            <p className="text-xs text-slate-500 text-center py-6 border border-dashed border-slate-700 rounded-lg">
              保全ホールドはありません。
            </p>
          ) : (
            <ul className="space-y-2">
              {holds.map((h) => {
                const active = !h.releasedAt && new Date(h.expiresAt) > new Date();
                return (
                  <li key={h.id} className="bg-slate-900 border border-slate-700 rounded-lg p-3 flex flex-col sm:flex-row sm:items-center gap-3">
                    <div className="min-w-0 flex-1 space-y-1">
                      <div className="flex flex-wrap items-center gap-2">
                        <span
                          className={`text-[11px] font-bold px-2 py-0.5 rounded-full border shrink-0 ${
                            active
                              ? "border-amber-700 bg-amber-900/40 text-amber-300"
                              : "border-slate-600 bg-slate-700/40 text-slate-400"
                          }`}
                        >
                          {active ? "有効" : h.releasedAt ? "解除済み" : "失効"}
                        </span>
                        <span className="text-[11px] text-slate-400">{holdKindLabel(h.kind)}</span>
                        <span className="text-sm text-slate-100 break-words min-w-0">{h.reason}</span>
                      </div>
                      <p className="text-[11px] text-slate-500">
                        対象期間: {h.targetFrom ? formatJst(h.targetFrom) : "最古"} 〜 {h.targetTo ? formatJst(h.targetTo) : "現在"}
                        {" ／ "}失効: {formatJst(h.expiresAt)}
                        {h.requestedBy && <> ／ 要請元: {h.requestedBy}</>}
                        {h.releasedAt && <> ／ 解除: {formatJst(h.releasedAt)}</>}
                      </p>
                    </div>
                    {active && (
                      <Form
                        method="post"
                        onSubmit={confirmSubmit(
                          "この保全ホールドを解除しますか？\n\n解除すると、対象期間のログは次回のスイープで削除され得ます。保全要請の期間中は解除しないでください。",
                          { title: "保全ホールドの解除", confirmLabel: "解除する" }
                        )}
                      >
                        <input type="hidden" name="intent" value="hold-release" />
                        <input type="hidden" name="id" value={h.id} />
                        <button
                          type="submit"
                          className="inline-flex items-center gap-1.5 text-xs px-3 py-1.5 rounded-full border border-slate-600 bg-slate-800 hover:bg-slate-700 text-slate-300 transition-colors shrink-0"
                        >
                          <LockOpenIcon className="w-4 h-4 shrink-0" aria-hidden="true" />
                          解除
                        </button>
                      </Form>
                    )}
                  </li>
                );
              })}
            </ul>
          )}
        </section>

        {/* index の状況 */}
        <section className="bg-slate-800 border border-slate-700 rounded-xl p-4 space-y-3">
          <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2">
            <h2 className="text-sm font-semibold text-slate-300">ログ index の状況</h2>
            <Form
              method="post"
              onSubmit={confirmSubmit(
                `保存期間を過ぎたログをいま削除しますか？\n\n削除対象: index ${plan?.toDelete.length ?? 0} 件 ／ 入退室記録 ${presence.expiring.toLocaleString()} 件 ／ 訪問記録 ${visits.expiring.toLocaleString()} 件\nこの操作は取り消せません。`,
                { title: "保存期間スイープの実行", confirmLabel: "削除する" }
              )}
            >
              <input type="hidden" name="intent" value="sweep-now" />
              <button
                type="submit"
                className="inline-flex items-center gap-1.5 bg-rose-700 hover:bg-rose-600 text-white font-bold px-4 py-2 rounded-lg transition-colors text-sm active:scale-[0.99]"
              >
                <TrashIcon className="w-4 h-4 shrink-0" aria-hidden="true" />
                いまスイープを実行
              </button>
            </Form>
          </div>

          {!indices.configured ? (
            <p className="text-xs text-slate-500">OpenSearch が未設定のため、index の保存期間管理は対象外です（入退室記録のみ削除されます）。</p>
          ) : !indices.ok ? (
            <p className="text-xs text-rose-400 inline-flex items-center gap-1">
              <ExclamationTriangleIcon className="w-4 h-4 shrink-0" aria-hidden="true" />
              index 一覧を取得できませんでした: {indices.error}
            </p>
          ) : plan == null ? null : (
            <>
              <div className="flex flex-wrap gap-2 text-[11px]">
                <Stat label="削除対象" value={plan.toDelete.length} cls="text-rose-300" />
                <Stat label="ホールドで保持" value={plan.held.length} cls="text-amber-300" />
                <Stat label="保存期間内" value={plan.keep.length} cls="text-emerald-300" />
                {plan.unknown.length > 0 && <Stat label="対象外（命名規則外）" value={plan.unknown.length} cls="text-slate-400" />}
              </div>
              <div className="overflow-x-auto">
                <table className="w-full text-[11px] min-w-[560px]">
                  <thead className="text-slate-500 text-left">
                    <tr>
                      <th className="py-1.5 pr-3 font-medium">index</th>
                      <th className="py-1.5 pr-3 font-medium">日付 (UTC)</th>
                      <th className="py-1.5 pr-3 font-medium text-right">件数</th>
                      <th className="py-1.5 pr-3 font-medium text-right">サイズ</th>
                      <th className="py-1.5 pr-3 font-medium">状態</th>
                    </tr>
                  </thead>
                  <tbody className="text-slate-300">
                    {[
                      ...plan.toDelete.map((i) => ({ ...i, state: "delete" as const })),
                      ...plan.held.map((i) => ({ ...i, state: "held" as const })),
                      ...plan.keep.map((i) => ({ ...i, state: "keep" as const })),
                    ].map((i) => (
                      <tr key={i.index} className="border-t border-slate-700/60">
                        <td className="py-1.5 pr-3 font-mono break-all">{i.index}</td>
                        <td className="py-1.5 pr-3 whitespace-nowrap">{i.date}</td>
                        <td className="py-1.5 pr-3 text-right">{i.docs.toLocaleString()}</td>
                        <td className="py-1.5 pr-3 text-right text-slate-500">{i.size ?? "-"}</td>
                        <td className="py-1.5 pr-3 whitespace-nowrap">
                          {i.state === "delete" && <span className="text-rose-400 font-bold">削除対象（{i.retentionDays}日超過）</span>}
                          {i.state === "held" && <span className="text-amber-400 font-bold">保全ホールドで保持</span>}
                          {i.state === "keep" && (
                            <span className="text-slate-400">
                              残り {i.remainingDays} 日（{i.deletableOn} 以降に削除）
                            </span>
                          )}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
              {plan.unknown.length > 0 && (
                <p className="text-[11px] text-slate-500">
                  命名規則に一致しない index は安全のため削除しません:{" "}
                  <span className="font-mono">{plan.unknown.map((u) => u.index).join(", ")}</span>
                </p>
              )}
            </>
          )}

          <div className="border-t border-slate-700 pt-3 space-y-1 text-[11px] text-slate-400">
            <p>
              入退室記録（DB）: 全 {presence.total.toLocaleString()} 件のうち{" "}
              <strong className="text-slate-200">{presence.expiring.toLocaleString()}</strong> 件が保存期間（{presence.days}日）を超過
              <span className="text-slate-500">（境界: {formatJst(presence.cutoff, { seconds: true })} 以前）</span>
            </p>
            <p>
              一覧の訪問記録（DB）: 全 {visits.total.toLocaleString()} 件のうち{" "}
              <strong className="text-slate-200">{visits.expiring.toLocaleString()}</strong> 件が保存期間（{visits.days}日・アクセスログと同じ）を超過
              <span className="text-slate-500">（境界: {formatJst(visits.cutoff, { seconds: true })} 以前）</span>
            </p>
          </div>
        </section>

        {/* スイープ実行記録 */}
        <section className="bg-slate-800 border border-slate-700 rounded-xl p-4 space-y-3">
          <h2 className="text-sm font-semibold text-slate-300">スイープ実行記録（削除の証跡）</h2>
          {sweeps.length === 0 ? (
            <p className="text-xs text-slate-500 text-center py-6 border border-dashed border-slate-700 rounded-lg">
              まだ削除は行われていません。
            </p>
          ) : (
            <ul className="space-y-2">
              {sweeps.map((s) => (
                <li key={s.id} className="bg-slate-900 border border-slate-700 rounded-lg p-3 space-y-1">
                  <div className="flex flex-wrap items-center gap-2 text-[11px]">
                    <span className="text-slate-500 inline-flex items-center gap-1">
                      <ClockIcon className="w-3.5 h-3.5 shrink-0" aria-hidden="true" />
                      {formatJst(s.at, { seconds: true })}
                    </span>
                    <span className="text-slate-400">{s.trigger === "manual" ? "手動" : "自動"}</span>
                    {!s.ok && <span className="text-rose-400 font-bold">エラー</span>}
                    <span className="text-slate-300">
                      index {s.deletedIndices.length} 件 / {s.deletedDocs.toLocaleString()} レコード / 入退室{" "}
                      {s.presenceDeleted.toLocaleString()} 件 / 訪問 {s.visitsDeleted.toLocaleString()} 件
                    </span>
                    {s.heldIndices.length > 0 && <span className="text-amber-400">ホールド保持 {s.heldIndices.length} 件</span>}
                  </div>
                  <p className="text-[11px] text-slate-500 font-mono break-all">保存期間: {s.policyJson}</p>
                  {s.deletedIndices.length > 0 && (
                    <details>
                      <summary className="text-[11px] text-slate-500 hover:text-slate-300 cursor-pointer select-none">削除した index</summary>
                      <p className="text-[11px] text-slate-400 font-mono break-all mt-1">{s.deletedIndices.join(", ")}</p>
                    </details>
                  )}
                  {s.error && <p className="text-[11px] text-rose-400 break-words">{s.error}</p>}
                </li>
              ))}
            </ul>
          )}
        </section>

        <p className="text-[11px] text-slate-600 inline-flex items-start gap-1.5">
          <ShieldExclamationIcon className="w-4 h-4 shrink-0 mt-px" aria-hidden="true" />
          自動削除は毎日 JST {sweepHourJst} 時（およびサーバー起動の1分後）に実行されます。削除は日次 index 単位なので、
          保存期間の境界では最大1日ぶん長く残ることがあります（保存期間内のログを巻き込まないための安全側の丸めです）。
        </p>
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

function Stat({ label, value, cls }: { label: string; value: number; cls: string }) {
  return (
    <span className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full border border-slate-700 bg-slate-900">
      <span className="text-slate-500">{label}</span>
      <strong className={cls}>{value}</strong>
    </span>
  );
}

function holdKindLabel(kind: string): string {
  if (kind === "preservation") return "保全要請";
  if (kind === "disclosure") return "開示請求";
  return "その他";
}
