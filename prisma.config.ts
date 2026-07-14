// prisma.config.ts
import "dotenv/config"; // .envファイルを明示的に読み込む
import { defineConfig, env } from "@prisma/config";

export default defineConfig({
  // スキーマファイルの場所を指定
  schema: "prisma/schema.prisma",
  
  // 💡 接続URLの設定はここに集約されました
  datasource: {
    url: env("DATABASE_URL"),
  },
});