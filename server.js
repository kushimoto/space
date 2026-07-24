// server.js
//
// 本番サーバー（`npm start` / Docker から起動）。
// 標準の `react-router-serve` を置き換え、Express の最エッジで「アクセスログ」を
// 全リクエストぶん記録する。ここは全レスポンス（3xx リダイレクト・404・500 を含む）が
// 必ず通過する唯一の地点なので、接続元IPの記録漏れが起きない（電気通信事業者の
// 届出水準を意識した設計）。
//
// system / operation ログはアプリ内（app/utils/log.server.ts）から記録する。
// OpenSearch への送信は app/utils/opensearch.server.js を共用する（単一実装）。

// .env を process.env へ読み込む（本番でオーケストレータが環境変数を注入する場合は
// dotenv は既存値を上書きしないため、注入値が優先される）。
import "dotenv/config";
import compression from "compression";
import express from "express";
import { createRequestHandler } from "@react-router/express";
import { shipDoc, ensureTemplate } from "./app/utils/opensearch.server.js";
import { logEdgeAccess } from "./app/utils/access-log.server.js";

const PORT = Number.parseInt(process.env.PORT || "3000", 10);
const HOST = process.env.HOST || "0.0.0.0";
const MODE = process.env.NODE_ENV || "production";

const build = await import("./build/server/index.js");

const app = express();
app.disable("x-powered-by");
// リバースプロキシ(Nginx 等)配下で X-Forwarded-* を信頼し、接続元IPを正しく取得する。
app.set("trust proxy", true);

app.use(compression());

// アクセスログ・ミドルウェア（全リクエストを最初に捕捉。完了時に記録）。
app.use((req, res, next) => {
  const startedAt = process.hrtime.bigint();
  res.on("finish", () => {
    const durationMs = Number(process.hrtime.bigint() - startedAt) / 1e6;
    const rawIp = req.ip || req.socket?.remoteAddress || "unknown";
    void logEdgeAccess({
      method: req.method,
      url: req.originalUrl,
      host: req.headers.host,
      protocol: req.protocol,
      referer: req.headers.referer,
      userAgent: req.headers["user-agent"],
      statusCode: res.statusCode,
      durationMs,
      ip: rawIp.replace(/^::ffff:/, ""),
      ipChain: req.headers["x-forwarded-for"],
      cookieHeader: req.headers.cookie,
    });
  });
  next();
});

// 静的アセット配信（ハッシュ付きは長期キャッシュ、それ以外は短め）。
app.use(
  "/assets",
  express.static("build/client/assets", { immutable: true, maxAge: "1y" })
);
app.use(express.static("build/client", { maxAge: "1h" }));

// React Router 本体（SSR）。Express 5 のため app.use で全パスに適用する。
app.use(createRequestHandler({ build, mode: MODE }));

// index テンプレートを起動時に用意（best-effort）。
ensureTemplate();

app.listen(PORT, HOST, () => {
  console.log(`[server] listening on http://${HOST}:${PORT} (${MODE})`);
  // システムログ（起動）。
  void shipDoc("system", {
    "@timestamp": new Date().toISOString(),
    type: "system",
    level: "info",
    event: "server.start",
    message: `Space server started on ${HOST}:${PORT} (env=${MODE})`,
  });
});
