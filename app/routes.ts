import { type RouteConfig, index, route } from "@react-router/dev/routes";

export default [
    index("routes/spaces.index.tsx"),
    route("spaces/:id", "routes/spaces.$id.tsx"),
    route("auth/twitter", "routes/auth.twitter.tsx"),
    route("auth/twitter/callback", "routes/auth.twitter.callback.tsx"),
    route("auth/verify-email", "routes/auth.verify-email.tsx"),
    route("signup", "routes/signup.tsx"),
    route("signup/complete", "routes/signup.complete.tsx"),
    route("auth/signout", "routes/auth.signout.tsx"),
    route("auth/verify-admin", "routes/auth.verify-admin.tsx"),
    route("spaces", "routes/spaces.tsx"),
    route("following", "routes/following.tsx"),
    route("account", "routes/account.tsx"),
    route("admin", "routes/admin.tsx"),
    route("admin/logs", "routes/admin.logs.tsx"),
    route("admin/retention", "routes/admin.retention.tsx"),
    route("admin/smtp", "routes/admin.smtp.tsx"),
    route("admin/emoji", "routes/admin.emoji.tsx"),
    // 静的な "request" が動的な ":name" より優先される（絵文字名 "request" は予約語として拒否）
    route("emoji/request", "routes/emoji.request.tsx"),
    route("emoji/:name", "routes/emoji.$name.tsx"),
    route("terms", "routes/terms.tsx"),
    route("privacy", "routes/privacy.tsx"),
    route("livekit/webhook", "routes/livekit.webhook.tsx"),
] satisfies RouteConfig;
