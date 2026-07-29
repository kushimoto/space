// app/components/legal-document.tsx
//
// 利用規約・プライバシーポリシーの共通レンダラ。本文は app/content/legal.ts が単一の真実で、
// /terms と /privacy はどちらもこのコンポーネントで描画する（体裁を揃えるため）。

import { Link } from "react-router";
import { ArrowLeftIcon, ExclamationTriangleIcon } from "@heroicons/react/24/outline";
import { LEGAL_VERSION, OPERATOR_IS_PLACEHOLDER, type LegalDocument } from "~/content/legal";

export function LegalDocumentView({ doc, backTo = "/spaces" }: { doc: LegalDocument; backTo?: string }) {
  return (
    <div className="min-h-screen bg-slate-900 text-white p-4 sm:p-8">
      <div className="max-w-3xl mx-auto space-y-6">
        <div className="flex items-center justify-between gap-3 border-b border-slate-700 pb-5">
          <h1 className="text-xl sm:text-2xl font-bold">{doc.title}</h1>
          <Link to={backTo} className="shrink-0 text-slate-400 hover:text-indigo-400 text-sm inline-flex items-center gap-1.5">
            <ArrowLeftIcon className="w-5 h-5 shrink-0" aria-hidden="true" />
            戻る
          </Link>
        </div>

        {/* 運営者情報が未設定のまま公開されるのを防ぐための警告（本番で出たら差し替え漏れ）。 */}
        {OPERATOR_IS_PLACEHOLDER && (
          <div className="flex items-start gap-2 bg-amber-900/30 border border-amber-700 text-amber-200 text-xs rounded-lg px-4 py-3">
            <ExclamationTriangleIcon className="w-5 h-5 shrink-0 mt-0.5" aria-hidden="true" />
            <span>
              運営者情報が未設定です（<code className="font-mono">app/content/legal.ts</code> の <code className="font-mono">OPERATOR</code>）。
              個人情報保護法32条により、氏名・住所・連絡先の記載が必要です。公開前に差し替えてください。
            </span>
          </div>
        )}

        <p className="text-sm text-slate-300 leading-relaxed wrap-break-word">{doc.lead}</p>

        <div className="space-y-8">
          {doc.sections.map((section) => (
            <section key={section.heading} className="space-y-3">
              <h2 className="text-base font-bold text-indigo-300 wrap-break-word">{section.heading}</h2>
              {section.body.map((block, i) =>
                Array.isArray(block) ? (
                  <ul key={i} className="list-disc pl-5 space-y-1.5 text-sm text-slate-300 leading-relaxed marker:text-slate-600">
                    {block.map((item, j) => (
                      <li key={j} className="wrap-break-word">{item}</li>
                    ))}
                  </ul>
                ) : (
                  <p key={i} className="text-sm text-slate-300 leading-relaxed wrap-break-word">{block}</p>
                )
              )}
            </section>
          ))}
        </div>

        <p className="text-xs text-slate-500 border-t border-slate-800 pt-5">制定・最終改定：{LEGAL_VERSION}</p>
      </div>
    </div>
  );
}

/** 各画面の下部に置く、規約類への導線。ゲストは「利用をもって同意」のため、常に到達できる場所に出す。 */
export function LegalFooter({ className = "" }: { className?: string }) {
  return (
    <footer className={`flex flex-wrap items-center justify-center gap-x-4 gap-y-1 text-xs text-slate-500 ${className}`}>
      <Link to="/terms" className="hover:text-slate-300 transition-colors">利用規約</Link>
      <Link to="/privacy" className="hover:text-slate-300 transition-colors">プライバシーポリシー</Link>
      <span className="text-slate-600">本サービスの利用をもって、これらに同意したものとみなされます。</span>
    </footer>
  );
}
