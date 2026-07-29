// app/components/legal-consent.tsx
//
// ホストアカウント登録フォームに置く同意チェックボックス。
// ⚠️ このチェックはクライアント側で外せるため、UI だけに頼らないこと。
//   サーバー側（registration.server.ts / email-verification.server.ts）でも必ず検証している。

import { Link } from "react-router";
import { LEGAL_VERSION } from "~/content/legal";

/** 同意チェックボックスの name。サーバー側の検証と揃える。 */
export const CONSENT_FIELD = "agreeTerms";

/** チェックされているか（フォーム値の判定を1か所に集約） */
export function isConsentChecked(value: FormDataEntryValue | null): boolean {
  return value === "on" || value === "true";
}

export function LegalConsentCheckbox({ error }: { error?: string }) {
  return (
    <div className="space-y-1.5">
      <label className="flex items-start gap-2 cursor-pointer">
        <input
          type="checkbox"
          name={CONSENT_FIELD}
          required
          className="shrink-0 mt-0.5 accent-indigo-500"
        />
        <span className="text-xs text-slate-300 leading-relaxed">
          <Link to="/terms" target="_blank" rel="noopener noreferrer" className="text-indigo-400 hover:underline">利用規約</Link>
          {" と "}
          <Link to="/privacy" target="_blank" rel="noopener noreferrer" className="text-indigo-400 hover:underline">プライバシーポリシー</Link>
          {" に同意します。"}
          <span className="block text-[11px] text-slate-500 mt-0.5">
            運営者が安全確認のためスペースの音声・チャットを確認する場合があること（その際は参加者全員に表示されます）、および
            X・プッシュ通知配信事業者など国外の事業者へ情報が送信されることを含みます（版: {LEGAL_VERSION}）。
          </span>
        </span>
      </label>
      {error && <p className="text-xs text-rose-400">{error}</p>}
    </div>
  );
}
