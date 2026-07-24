// 開発サーバー(Vite)は .env を process.env へ自動注入しないため、ここで明示的に読み込む。
// これにより dev の loader/action でも process.env.SERVER_ADMIN_PASSWORD 等が参照できる。
// （dotenv は既存の process.env を上書きしないので、シェルで指定済みの値が優先される）
import "dotenv/config";
import { reactRouter } from "@react-router/dev/vite";
import tailwindcss from "@tailwindcss/vite";
import { defineConfig, type Plugin } from "vite";
import { logEdgeAccess, resolveIp } from "./app/utils/access-log.server.js";

// 開発サーバー(Vite)は本番の server.js を通らないため、アクセスログが記録されない。
// dev の最エッジ・ミドルウェアで本番と同じ logEdgeAccess を呼び、OpenSearch へ送る。
// dev フラグを立てて Vite 内部リクエスト(@vite・HMR・モジュール変換)は除外する。
function devAccessLog(): Plugin {
  return {
    name: "dev-access-log",
    apply: "serve",
    configureServer(server) {
      server.middlewares.use((req, res, next) => {
        const startedAt = process.hrtime.bigint();
        res.on("finish", () => {
          const durationMs = Number(process.hrtime.bigint() - startedAt) / 1e6;
          void logEdgeAccess({
            method: req.method ?? "GET",
            url: req.url ?? "/",
            host: req.headers.host,
            protocol: "http",
            referer: req.headers.referer,
            userAgent: req.headers["user-agent"],
            statusCode: res.statusCode,
            durationMs,
            ip: resolveIp(req.headers, req.socket?.remoteAddress),
            ipChain: req.headers["x-forwarded-for"] as string | undefined,
            cookieHeader: req.headers.cookie,
            dev: true,
          });
        });
        next();
      });
    },
  };
}

export default defineConfig({
  plugins: [devAccessLog(), tailwindcss(), reactRouter()],
  resolve: {
    tsconfigPaths: true,
  },
  server: {
    host: "0.0.0.0",
    // "app" は docker-compose のサービス名。LiveKit コンテナが webhook を
    // http://app:5173/livekit/webhook へ POST できるように許可する。
    allowedHosts: ["space.kusshie.com", "app"]
  }
});
