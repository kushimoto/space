import { PassThrough } from "node:stream";

import type { EntryContext, RouterContextProvider } from "react-router";
import { createReadableStreamFromReadable } from "@react-router/node";
import { ServerRouter, isRouteErrorResponse } from "react-router";
import { isbot } from "isbot";
import type { RenderToPipeableStreamOptions } from "react-dom/server";
import { renderToPipeableStream } from "react-dom/server";
import { logSystem } from "./utils/log.server";
import { startRetentionScheduler } from "./utils/log-retention-sweeper.server";

export const streamTimeout = 5_000;

// ログの保存期間スイープ（§6.10）を開始する。
// このモジュールはサーバービルドの読み込み時に一度だけ評価されるため、ここが「起動フック」になる
// （本番は server.js の `import("./build/server/index.js")` 時点、開発は初回リクエスト時）。
// 二重起動と OpenSearch 未設定は startRetentionScheduler 側で弾く。
startRetentionScheduler();

export default function handleRequest(
  request: Request,
  responseStatusCode: number,
  responseHeaders: Headers,
  routerContext: EntryContext,
  loadContext: RouterContextProvider,
) {
  // https://httpwg.org/specs/rfc9110.html#HEAD
  if (request.method.toUpperCase() === "HEAD") {
    return new Response(null, {
      status: responseStatusCode,
      headers: responseHeaders,
    });
  }

  return new Promise((resolve, reject) => {
    let shellRendered = false;
    let userAgent = request.headers.get("user-agent");

    // Ensure requests from bots and SPA Mode renders wait for all content to load before responding
    // https://react.dev/reference/react-dom/server/renderToPipeableStream#waiting-for-all-content-to-load-for-crawlers-and-static-generation
    let readyOption: keyof RenderToPipeableStreamOptions =
      (userAgent && isbot(userAgent)) || routerContext.isSpaMode
        ? "onAllReady"
        : "onShellReady";

    // Abort the rendering stream after the `streamTimeout` so it has time to
    // flush down the rejected boundaries
    let timeoutId: ReturnType<typeof setTimeout> | undefined = setTimeout(
      () => abort(),
      streamTimeout + 1000,
    );

    const { pipe, abort } = renderToPipeableStream(
      <ServerRouter context={routerContext} url={request.url} />,
      {
        [readyOption]() {
          shellRendered = true;
          const body = new PassThrough({
            final(callback) {
              // Clear the timeout to prevent retaining the closure and memory leak
              clearTimeout(timeoutId);
              timeoutId = undefined;
              callback();
            },
          });
          const stream = createReadableStreamFromReadable(body);

          responseHeaders.set("Content-Type", "text/html");

          pipe(body);

          resolve(
            new Response(stream, {
              headers: responseHeaders,
              status: responseStatusCode,
            }),
          );
        },
        onShellError(error: unknown) {
          reject(error);
        },
        onError(error: unknown) {
          responseStatusCode = 500;
          // Log streaming rendering errors from inside the shell.  Don't log
          // errors encountered during initial shell rendering since they'll
          // reject and get logged in handleDocumentRequest.
          if (shellRendered) {
            console.error(error);
          }
        },
      },
    );
  });
}

// loader/action 内で捕捉されずに投げられたサーバーエラーをシステムログへ。
// （アクセスログ自体は最エッジ server.js のミドルウェアで全リクエストを記録する。）
export function handleError(error: unknown, { request }: { request: Request }) {
  // 中断（クライアント切断）はノイズなので記録しない。
  if (request.signal.aborted) return;
  // 404/403 等のルーティング系レスポンス（No route matches 等）はアクセスログ側で
  // ステータス付きで記録済みなので、system エラーとしては重複記録しない。5xx のみ残す。
  if (isRouteErrorResponse(error) && error.status < 500) return;
  // OpenSearch(system) を正とし、console への二重出力はしない（docs/logging-policy.md）。
  logSystem({ level: "error", event: "unhandled.error", error, request });
}
