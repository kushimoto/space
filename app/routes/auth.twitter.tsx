// app/routes/auth.twitter.tsx
import { redirect } from "react-router";
import { getSession, commitSession, generateCodeVerifier, generateCodeChallenge } from "~/utils/session.server";
import crypto from "crypto";
import type { Route } from "./+types/auth.twitter";

export async function loader({ request }: Route.LoaderArgs) {
  const url = new URL(request.url);
  // 🟢 どこから飛ばされたか（戻り先URL）を取得
  const redirectTo = url.searchParams.get("redirectTo");

  const session = await getSession(request.headers.get("Cookie"));

  const state = crypto.randomBytes(16).toString("hex");
  const codeVerifier = generateCodeVerifier();

  session.set("oauth_state", state);
  session.set("oauth_code_verifier", codeVerifier);
  
  // 🟢 戻り先URLがあればセッションに一時保存しておく
  if (redirectTo) {
    session.set("auth_redirect_to", redirectTo);
  }

  const twitterUrl = new URL("https://twitter.com/i/oauth2/authorize");
  twitterUrl.searchParams.append("response_type", "code");
  twitterUrl.searchParams.append("client_id", process.env.TWITTER_CLIENT_ID!);
  twitterUrl.searchParams.append("redirect_uri", process.env.TWITTER_CALLBACK_URL!);
  twitterUrl.searchParams.append("scope", "users.read tweet.read follows.read");
  twitterUrl.searchParams.append("state", state);
  twitterUrl.searchParams.append("code_challenge", generateCodeChallenge(codeVerifier));
  twitterUrl.searchParams.append("code_challenge_method", "S256");

  return redirect(twitterUrl.toString(), {
    headers: { "Set-Cookie": await commitSession(session) },
  });
}