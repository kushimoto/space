// app/routes/signup.tsx
import { Link } from "react-router";
import { LinkIcon } from "@heroicons/react/24/outline";

export default function SignupIndex() {
  return (
    <div className="flex min-h-[100dvh] items-center justify-center bg-slate-900 text-white p-4">
      <div className="w-full max-w-md p-6 sm:p-8 bg-slate-800 rounded-xl shadow-xl text-center space-y-6">
        <h2 className="text-2xl font-bold">サーバーアカウント登録</h2>
        <p className="text-slate-400 text-sm">
          当サーバーでスペースを作成・入室するには、まずX（旧Twitter）アカウントとの連携が必要です。
        </p>

        {/* 🟢 このリンクを押すとXの認証へ移ります */}
        <Link
          to="/auth/twitter"
          className="inline-flex items-center justify-center gap-2 w-full py-3 bg-sky-500 hover:bg-sky-400 text-white font-bold rounded-lg transition-all shadow-md"
        >
          <LinkIcon className="w-5 h-5 shrink-0" aria-hidden="true" />
          X（旧Twitter）アカウントと連携
        </Link>
      </div>
    </div>
  );
}