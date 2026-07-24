// app/routes/auth.signout.tsx
import { redirect } from "react-router";
import { getSessionFromRequest, destroySession } from "~/utils/session.server";
import { logOperation } from "~/utils/log.server";
import type { Route } from "./+types/auth.signout";

// 🔒 安全のために POST リクエスト（Form）でログアウトを処理します
export async function action({ request }: Route.ActionArgs) {
  const session = await getSessionFromRequest(request);

  // ログアウト操作を記録（セッション破棄前にアクターを解決する）
  await logOperation({
    request,
    action: "auth.logout",
    outcome: "success",
  });

  // セッションを完全に破棄して、トップページ（またはスペース一覧など）にリダイレクト
  return redirect("/spaces", {
    headers: {
      "Set-Cookie": await destroySession(session),
    },
  });
}

// 万が一、直接URLを叩いてGETアクセスされた場合は一覧に逃がす
export async function loader() {
  return redirect("/spaces");
}