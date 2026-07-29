// app/utils/mail.server.ts
//
// メール送信基盤（nodemailer）。接続情報は DB の SmtpConfig（/admin/smtp で設定）から読む。
// push.server.ts と同じく「未設定なら no-op（送信スキップ）」の遅延初期化パターン。
// transporter は SmtpConfig.updatedAt をキーにキャッシュし、設定変更時のみ作り直す。

import nodemailer from "nodemailer";
import { db } from "./db.server";
import { decryptSecret } from "./crypto.server";
import { logSystem } from "./log.server";

let cached: { transporter: nodemailer.Transporter; key: string } | null = null;

async function ensureTransport(): Promise<{ transporter: nodemailer.Transporter; from: string } | null> {
  const cfg = await db.smtpConfig.findUnique({ where: { id: "singleton" } });
  if (!cfg || !cfg.host || !cfg.fromAddress) return null; // 未設定 → 送信しない

  const key = String(cfg.updatedAt.getTime());
  if (!cached || cached.key !== key) {
    let pass: string | undefined;
    if (cfg.username && cfg.passwordEnc) {
      try {
        pass = decryptSecret(cfg.passwordEnc);
      } catch (e) {
        // SESSION_SECRET 変更等で復号できない場合は送信不能（要再設定）。
        logSystem({ level: "error", event: "mail.config.decrypt_failed", error: e });
        return null;
      }
    }
    const transporter = nodemailer.createTransport({
      host: cfg.host,
      port: cfg.port,
      secure: cfg.secure, // false=STARTTLS(587) / true=implicit TLS(465)
      auth: cfg.username ? { user: cfg.username, pass: pass ?? "" } : undefined,
    });
    cached = { transporter, key };
  }

  const fromName = cfg.fromName?.trim();
  const from = fromName ? `${fromName} <${cfg.fromAddress}>` : cfg.fromAddress;
  return { transporter: cached.transporter, from };
}

function escapeHtml(s: string): string {
  return s.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]!));
}

export type SendResult = { ok: boolean; reason?: "unconfigured" | "error"; error?: string };

export async function sendMail(args: {
  to: string;
  subject: string;
  html?: string;
  text?: string;
}): Promise<SendResult> {
  const t = await ensureTransport();
  if (!t) return { ok: false, reason: "unconfigured" };
  try {
    await t.transporter.sendMail({
      from: t.from,
      to: args.to,
      subject: args.subject,
      html: args.html,
      text: args.text,
    });
    return { ok: true };
  } catch (e) {
    logSystem({ level: "error", event: "mail.send.failed", error: e, detail: { to: args.to } });
    return { ok: false, reason: "error", error: e instanceof Error ? e.message : String(e) };
  }
}

// ホスト登録の確認メール（60分有効のリンク）。
export async function sendVerificationEmail(to: string, link: string): Promise<SendResult> {
  const subject = "【Space】メールアドレスの確認";
  const text =
    `Space のホスト登録を完了するには、次のリンクを開いてください（60分間有効）：\n\n` +
    `${link}\n\n` +
    `心当たりがない場合は、このメールを破棄してください。`;
  const safe = escapeHtml(link);
  const html =
    `<div style="font-family:sans-serif;line-height:1.7;color:#0f172a">` +
    `<p>Space のホスト登録を完了するには、下のボタンから確認してください（60分間有効）。</p>` +
    `<p><a href="${safe}" style="display:inline-block;background:#4f46e5;color:#fff;padding:10px 20px;border-radius:8px;text-decoration:none;font-weight:bold">メールアドレスを確認する</a></p>` +
    `<p style="font-size:12px;color:#64748b">ボタンが押せない場合はこのURLを開いてください：<br><a href="${safe}">${safe}</a></p>` +
    `<p style="font-size:12px;color:#94a3b8">心当たりがない場合は、このメールを破棄してください。</p>` +
    `</div>`;
  return sendMail({ to, subject, text, html });
}

// 管理画面の「テスト送信」用。
export async function sendTestEmail(to: string): Promise<SendResult> {
  return sendMail({
    to,
    subject: "【Space】SMTP設定テスト",
    text: "このメールが届いていれば、SMTP 設定は正常です。",
    html: `<p>このメールが届いていれば、SMTP 設定は正常です。✅</p>`,
  });
}
