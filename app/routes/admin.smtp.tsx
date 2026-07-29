// app/routes/admin.smtp.tsx
//
// 管理者用 SMTP 設定画面。接続情報を DB(SmtpConfig 単一行) に保存し、テスト送信できる。
// パスワードは crypto.server で暗号化して保存（クライアントには絶対に返さない）。
// ⚠️ SESSION_SECRET を変更すると保存済みパスワードは復号できなくなり、再入力が必要。

import * as React from "react";
import { redirect, data, useLoaderData, useActionData, Form, Link } from "react-router";
import {
  Cog6ToothIcon,
  EnvelopeIcon,
  PaperAirplaneIcon,
  ArrowLeftIcon,
  CheckCircleIcon,
  ExclamationTriangleIcon,
  LockClosedIcon,
} from "@heroicons/react/24/outline";
import { getSessionFromRequest } from "~/utils/session.server";
import { db } from "~/utils/db.server";
import { encryptSecret } from "~/utils/crypto.server";
import { sendTestEmail } from "~/utils/mail.server";
import { logOperation } from "~/utils/log.server";
import type { Route } from "./+types/admin.smtp";

export async function loader({ request }: Route.LoaderArgs) {
  const session = await getSessionFromRequest(request);
  if (session.get("isAdmin") !== true) throw redirect("/admin");

  const cfg = await db.smtpConfig.findUnique({ where: { id: "singleton" } });
  // ⚠️ passwordEnc は返さない。設定済みかどうかのフラグのみ。
  return {
    configured: !!cfg,
    host: cfg?.host ?? "",
    port: cfg?.port ?? 587,
    secure: cfg?.secure ?? false,
    username: cfg?.username ?? "",
    fromAddress: cfg?.fromAddress ?? "",
    fromName: cfg?.fromName ?? "",
    hasPassword: !!cfg?.passwordEnc,
  };
}

export async function action({ request }: Route.ActionArgs) {
  const session = await getSessionFromRequest(request);
  if (session.get("isAdmin") !== true) throw redirect("/admin");

  const formData = await request.formData();
  const intent = formData.get("intent");

  if (intent === "save") {
    const host = String(formData.get("host") || "").trim();
    const port = parseInt(String(formData.get("port") || ""), 10);
    const secure = formData.get("secure") === "on";
    const username = String(formData.get("username") || "").trim();
    const password = String(formData.get("password") || "");
    const fromAddress = String(formData.get("fromAddress") || "").trim();
    const fromName = String(formData.get("fromName") || "").trim();

    if (!host) return data({ error: "SMTPホストを入力してください" }, { status: 400 });
    if (!port || port < 1 || port > 65535) return data({ error: "ポート番号が不正です（1〜65535）" }, { status: 400 });
    if (!fromAddress) return data({ error: "差出人アドレス（From）を入力してください" }, { status: 400 });

    // パスワード欄が空のときは既存の暗号化値を維持する（消さない）。入力があれば暗号化して更新。
    const passwordEnc = password ? encryptSecret(password) : undefined;

    await db.smtpConfig.upsert({
      where: { id: "singleton" },
      update: {
        host,
        port,
        secure,
        username: username || null,
        fromAddress,
        fromName: fromName || null,
        ...(passwordEnc !== undefined ? { passwordEnc } : {}),
      },
      create: {
        id: "singleton",
        host,
        port,
        secure,
        username: username || null,
        passwordEnc: passwordEnc ?? null,
        fromAddress,
        fromName: fromName || null,
      },
    });
    await logOperation({
      request,
      action: "admin.smtp.save",
      outcome: "success",
      detail: { host, port, secure, hasAuth: !!username },
    });
    return data({ ok: true, saved: true });
  }

  if (intent === "test") {
    const to = String(formData.get("testTo") || "").trim();
    if (!to) return data({ error: "テスト送信先のメールアドレスを入力してください" }, { status: 400 });
    const res = await sendTestEmail(to);
    await logOperation({
      request,
      action: "admin.smtp.test",
      outcome: res.ok ? "success" : "failure",
      detail: { to, reason: res.reason ?? null },
    });
    if (!res.ok) {
      const msg =
        res.reason === "unconfigured"
          ? "SMTP が未設定です。先に設定を保存してください。"
          : `送信に失敗しました: ${res.error ?? "不明なエラー"}`;
      return data({ error: msg }, { status: 400 });
    }
    return data({ ok: true, tested: true, testTo: to });
  }

  return data({ error: "不明な操作です" }, { status: 400 });
}

export default function AdminSmtp() {
  const cfg = useLoaderData<typeof loader>();
  const actionData = useActionData<typeof action>() as
    | { error?: string; saved?: boolean; tested?: boolean; testTo?: string }
    | undefined;

  const [host, setHost] = React.useState(cfg.host);
  const [port, setPort] = React.useState(String(cfg.port));
  const [secure, setSecure] = React.useState(cfg.secure);
  const [username, setUsername] = React.useState(cfg.username);
  const [fromAddress, setFromAddress] = React.useState(cfg.fromAddress);
  const [fromName, setFromName] = React.useState(cfg.fromName);

  const applyGmailPreset = () => {
    setHost("smtp.gmail.com");
    setPort("587");
    setSecure(false);
  };

  const inputCls =
    "w-full bg-slate-900/60 border border-slate-600 rounded-lg px-3 py-2 text-sm text-white focus:outline-none focus:border-indigo-500 focus:ring-1 focus:ring-indigo-500";
  const labelCls = "block text-xs font-bold text-slate-400 mb-1";

  return (
    <div className="min-h-screen bg-slate-900 text-white p-4 sm:p-8">
      <div className="max-w-2xl mx-auto space-y-6">
        <div className="flex flex-col-reverse sm:flex-row sm:items-center justify-between gap-2">
          <Link to="/admin" className="inline-flex items-center gap-1 text-sm text-slate-400 hover:text-indigo-400">
            <ArrowLeftIcon className="w-4 h-4 shrink-0" aria-hidden="true" />管理ダッシュボード
          </Link>
          <span className="inline-flex items-center gap-1.5 text-sm font-bold text-slate-200">
            <Cog6ToothIcon className="w-5 h-5 shrink-0 text-indigo-400" aria-hidden="true" />SMTP（メール送信）設定
          </span>
        </div>

        <p className="text-xs text-slate-400 leading-relaxed">
          メール確認によるホスト登録・各種確認メールの送信に使う SMTP を設定します。Gmail はアプリパスワードを使い、
          <span className="text-slate-300 font-semibold"> smtp.gmail.com / 587 / STARTTLS</span> で接続します
          （「Gmail設定を入力」ボタンで自動入力）。
        </p>

        {/* フィードバック */}
        {actionData?.error && (
          <div className="flex items-start gap-2 bg-rose-900/30 border border-rose-800 text-rose-300 text-sm rounded-lg px-4 py-3">
            <ExclamationTriangleIcon className="w-5 h-5 shrink-0 mt-0.5" aria-hidden="true" />
            <span>{actionData.error}</span>
          </div>
        )}
        {actionData?.saved && (
          <div className="flex items-center gap-2 bg-emerald-900/30 border border-emerald-800 text-emerald-300 text-sm rounded-lg px-4 py-3">
            <CheckCircleIcon className="w-5 h-5 shrink-0" aria-hidden="true" />SMTP 設定を保存しました。
          </div>
        )}
        {actionData?.tested && (
          <div className="flex items-center gap-2 bg-emerald-900/30 border border-emerald-800 text-emerald-300 text-sm rounded-lg px-4 py-3">
            <CheckCircleIcon className="w-5 h-5 shrink-0" aria-hidden="true" />
            {actionData.testTo} へテストメールを送信しました。受信箱を確認してください。
          </div>
        )}

        {/* 設定フォーム */}
        <Form method="post" className="bg-slate-800/60 border border-slate-700 rounded-xl p-5 space-y-4">
          <input type="hidden" name="intent" value="save" />
          <div className="flex justify-between items-center">
            <h2 className="text-sm font-bold text-slate-200">接続設定</h2>
            <button
              type="button"
              onClick={applyGmailPreset}
              className="text-xs font-bold px-3 py-1.5 rounded-lg border border-slate-600 bg-slate-700 hover:bg-slate-600 transition-colors"
            >
              Gmail設定を入力
            </button>
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
            <div className="sm:col-span-2">
              <label className={labelCls}>SMTPホスト</label>
              <input name="host" value={host} onChange={(e) => setHost(e.target.value)} placeholder="smtp.gmail.com" className={inputCls} />
            </div>
            <div>
              <label className={labelCls}>ポート</label>
              <input name="port" value={port} onChange={(e) => setPort(e.target.value)} inputMode="numeric" placeholder="587" className={inputCls} />
            </div>
          </div>

          <label className="flex items-start sm:items-center gap-2 cursor-pointer">
            <input type="checkbox" name="secure" checked={secure} onChange={(e) => setSecure(e.target.checked)} className="shrink-0 mt-1 sm:mt-0 accent-indigo-500" />
            {/* 狭い画面では本文と注記を縦に積む（横並びのままだと本文が3行に折れて読みにくい） */}
            <span className="flex flex-col sm:flex-row sm:items-center sm:gap-2">
              <span className="text-sm text-slate-200">SSL/TLS（暗黙TLS・ポート465）を使う</span>
              <span className="text-xs text-slate-500">※オフ=STARTTLS(587/Gmail)</span>
            </span>
          </label>

          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
            <div>
              <label className={labelCls}>ユーザー名（任意）</label>
              <input name="username" value={username} onChange={(e) => setUsername(e.target.value)} placeholder="you@gmail.com" autoComplete="off" className={inputCls} />
            </div>
            <div>
              <label className={labelCls}>
                <span className="inline-flex items-center gap-1"><LockClosedIcon className="w-3.5 h-3.5" aria-hidden="true" />パスワード / アプリパスワード</span>
              </label>
              <input
                name="password"
                type="password"
                placeholder={cfg.hasPassword ? "（設定済み・変更する場合のみ入力）" : "アプリパスワード"}
                autoComplete="new-password"
                className={inputCls}
              />
            </div>
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
            <div>
              <label className={labelCls}>差出人アドレス（From）</label>
              <input name="fromAddress" value={fromAddress} onChange={(e) => setFromAddress(e.target.value)} placeholder="no-reply@example.com" className={inputCls} />
            </div>
            <div>
              <label className={labelCls}>差出人名（任意）</label>
              <input name="fromName" value={fromName} onChange={(e) => setFromName(e.target.value)} placeholder="Space" className={inputCls} />
            </div>
          </div>

          <button type="submit" className="w-full bg-indigo-600 hover:bg-indigo-500 py-3 rounded-xl font-bold transition-colors inline-flex items-center justify-center gap-2">
            <EnvelopeIcon className="w-5 h-5 shrink-0" aria-hidden="true" />設定を保存
          </button>
        </Form>

        {/* テスト送信（保存済みの設定を使って送る） */}
        <Form method="post" className="bg-slate-800/60 border border-slate-700 rounded-xl p-5 space-y-3">
          <input type="hidden" name="intent" value="test" />
          <h2 className="text-sm font-bold text-slate-200">テスト送信</h2>
          <p className="text-xs text-slate-500">保存済みの設定でテストメールを送ります。先に「設定を保存」してください。</p>
          <div className="flex flex-col sm:flex-row gap-2">
            <input name="testTo" type="email" placeholder="送信先アドレス" className={`${inputCls} sm:flex-1`} />
            <button type="submit" className="shrink-0 justify-center bg-slate-700 hover:bg-slate-600 px-4 py-2 rounded-lg font-bold text-sm transition-colors inline-flex items-center gap-2">
              <PaperAirplaneIcon className="w-4 h-4 shrink-0" aria-hidden="true" />送信
            </button>
          </div>
        </Form>
      </div>
    </div>
  );
}
