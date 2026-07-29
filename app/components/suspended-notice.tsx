// app/components/suspended-notice.tsx
//
// 凍結されたアカウントに表示する画面。/spaces・/spaces/:id・/account の各ガードから共通で使う。

import { Form, Link } from "react-router";
import { NoSymbolIcon, ArrowRightStartOnRectangleIcon } from "@heroicons/react/24/outline";
import { OPERATOR } from "~/content/legal";

export function SuspendedNotice({ reason }: { reason?: string | null }) {
  return (
    <div className="min-h-[100dvh] bg-slate-900 text-white flex items-center justify-center p-4">
      <div className="w-full max-w-md bg-slate-800 border border-rose-900/60 rounded-2xl p-6 sm:p-8 text-center space-y-4">
        <NoSymbolIcon className="w-10 h-10 mx-auto text-rose-400" aria-hidden="true" />
        <h1 className="text-xl font-bold">アカウントが凍結されています</h1>
        <p className="text-sm text-slate-400 leading-relaxed">
          このアカウントは現在、サーバー管理者によって利用を停止されています。スペースの作成・入室はできません。
        </p>
        {reason && (
          <p className="text-sm text-rose-300 bg-rose-950/30 border border-rose-900/60 rounded-lg px-4 py-3 wrap-break-word">
            理由: {reason}
          </p>
        )}
        <p className="text-xs text-slate-500 wrap-break-word">
          心当たりがない場合や、解除を希望する場合は {OPERATOR.contactEmail} までお問い合わせください。
        </p>
        <Form method="post" action="/auth/signout">
          <button
            type="submit"
            className="w-full inline-flex items-center justify-center gap-2 bg-slate-700 hover:bg-slate-600 py-3 rounded-xl font-bold transition-colors"
          >
            <ArrowRightStartOnRectangleIcon className="w-5 h-5 shrink-0" aria-hidden="true" />
            サインアウト
          </button>
        </Form>
        <Link to="/terms" className="block text-xs text-slate-500 hover:text-slate-300">利用規約を確認する</Link>
      </div>
    </div>
  );
}
