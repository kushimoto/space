import type { Config } from "@react-router/dev/config";

export default {
  // SSR を有効化（本アプリは認証・OGP・SEO のためサーバーレンダリング前提）。
  ssr: true,
} satisfies Config;
