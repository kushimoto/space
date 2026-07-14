import { type RouteConfig, index, route } from "@react-router/dev/routes";

export default [
    index("routes/spaces.index.tsx"),
    route("spaces/:id", "routes/spaces.$id.tsx"),
    route("auth/twitter", "routes/auth.twitter.tsx"),
    route("auth/twitter/callback", "routes/auth.twitter.callback.tsx"),
    route("signup", "routes/signup.tsx"),
    route("signup/complete", "routes/signup.complete.tsx"),
    route("auth/signout", "routes/auth.signout.tsx"),
    route("auth/verify-admin", "routes/auth.verify-admin.tsx"),
    route("spaces", "routes/spaces.tsx"),
] satisfies RouteConfig;
