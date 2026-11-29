// app/routes/auth.twitter.callback.tsx
import { redirect, data } from "react-router";
import { getSessionFromRequest, commitSession } from "~/utils/session.server";
import { SPACE_PATH_RE, safeRedirectTo } from "~/utils/routing";
import { db } from "~/utils/db.server";
import { logOperation, logSystem } from "~/utils/log.server";
import type { Route } from "./+types/auth.twitter.callback";

export async function loader({ request }: Route.LoaderArgs) {
  const url = new URL(request.url);
  const code = url.searchParams.get("code");
  const state = url.searchParams.get("state");

  const session = await getSessionFromRequest(request);
  const savedState = session.get("oauth_state");
  const codeVerifier = session.get("oauth_code_verifier");

  if (!code || !state || state !== savedState || !codeVerifier) {
    await logOperation({
      request,
      action: "auth.callback",
      outcome: "failure",
      message: "OAuth state 不一致またはセッション欠落（code/state/codeVerifier 検証失敗）",
    });
    throw data("認証セッションがタイムアウトしたか、不正なリクエストです。", { status: 400 });
  }

  const credentials = Buffer.from(`${process.env.TWITTER_CLIENT_ID}:${process.env.TWITTER_CLIENT_SECRET}`).toString("base64");

  // fetch 自体のネットワーク例外（DNS/接続断など）は未捕捉だと unhandled.error になるため、
  // ここで捕まえて 502 + system ログに落とす（HTTP エラーは下の .ok チェックで扱う）。
  let tokenResponse: Response;
  try {
    tokenResponse = await fetch("https://api.twitter.com/2/oauth2/token", {
      method: "POST",
      headers: {
        "Content-Type": "application/x-www-form-urlencoded",
        Authorization: `Basic ${credentials}`,
      },
      body: new URLSearchParams({
        code,
        grant_type: "authorization_code",
        redirect_uri: process.env.TWITTER_CALLBACK_URL!,
        code_verifier: codeVerifier,
      }),
    });
  } catch (e) {
    logSystem({ level: "error", event: "auth.twitter.token.network", error: e, request });
    throw data("Xとの通信に失敗しました。時間をおいて再度お試しください。", { status: 502 });
  }

  const tokenData = await tokenResponse.json();
  if (!tokenResponse.ok) throw data("Xのトークン取得に失敗しました。", { status: 500 });

  let userResponse: Response;
  try {
    userResponse = await fetch("https://api.twitter.com/2/users/me?user.fields=profile_image_url", {
      headers: { Authorization: `Bearer ${tokenData.access_token}` },
    });
  } catch (e) {
    logSystem({ level: "error", event: "auth.twitter.userinfo.network", error: e, request });
    throw data("Xとの通信に失敗しました。時間をおいて再度お試しください。", { status: 502 });
  }

  const userData = await userResponse.json();
  if (!userResponse.ok) throw data("Xのユーザー情報取得に失敗しました。", { status: 500 });

  // 200 でもボディ形状が想定外なら弾く（従来は userData.data.id で未捕捉クラッシュしていた）。
  if (!userData?.data?.id) {
    logSystem({ level: "error", event: "auth.twitter.userinfo.malformed", request, detail: { hasData: !!userData?.data } });
    throw data("Xのユーザー情報が取得できませんでした。", { status: 502 });
  }

  const xId = userData.data.id;

  const xUser = {
    xId: xId,
    username: userData.data.username,
    name: userData.data.name,
    profileImageUrl: userData.data.profile_image_url,
  };

  // セッションにXユーザー情報を格納
  session.set("xUser", xUser);

  // 🔑【追加】後で手動更新ボタンを押した時に使うため、アクセストークンをセッションに握らせる
  session.set("accessToken", tokenData.access_token);

  // 🔍 既にDBに存在するユーザー（既存ホスト）か確認
  const existingUser = await db.user.findUnique({
    where: { xId: xId },
  });

  session.unset("oauth_state");
  session.unset("oauth_code_verifier");

  // 本来ユーザーが行きたかった遷移先URLを取得（読むときも検査する：`/spaces.data` のような
  // 単一フェッチの内部 URL を掴んだままの古い Cookie でも、ここで人が開ける URL に直る）
  const redirectTo = safeRedirectTo(session.get("auth_redirect_to"));

  if (existingUser) {
    // 👑 1. 既存のホスト：裏でアカウント情報を最新にしてそのまま通過
    const user = await db.user.update({
      where: { xId: xId },
      data: {
        name: xUser.name,
        username: xUser.username,
        profileImageUrl: xUser.profileImageUrl,
      },
    });
    session.set("userId", user.id);
    session.unset("auth_redirect_to");

    await logOperation({
      request,
      action: "auth.login",
      outcome: "success",
      target: { type: "user", id: user.id, name: user.username },
    });

    return redirect(redirectTo, {
      headers: { "Set-Cookie": await commitSession(session) },
    });

  } else {
    // 👥 2. 新規ユーザーの場合：
    session.unset("userId"); 

    // 💡【超精密判定】URLが「/spaces/任意の文字列」になっているかチェック
    // 例: "/spaces/123" や "/spaces/my-room" など、特定の個別スペースへ向かっている場合
    const isGoingToSpecificSpace = SPACE_PATH_RE.test(redirectTo);

    if (isGoingToSpecificSpace) {
      // 🎧 一般ゲスト確定：パスワード登録画面を完全にスキップして、参加したかったスペースへ直行！
      session.unset("auth_redirect_to");

      await logOperation({
        request,
        action: "auth.guest",
        outcome: "success",
        detail: { path: redirectTo },
      });

      return redirect(redirectTo, {
        headers: { "Set-Cookie": await commitSession(session) },
      });
    } else {
      // 👑 管理者登録の可能性大（特定の部屋ではなく、ログイン画面や一覧から新しく入ってきた）
      // パスワード入力（新規ホスト登録）画面へ誘導します
      await logOperation({
        request,
        action: "auth.host-candidate",
        outcome: "attempt",
      });
      return redirect("/auth/verify-admin", {
        headers: { "Set-Cookie": await commitSession(session) },
      });
    }
  }
}