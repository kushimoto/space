// 型定義（実体は session-config.server.js）。
// createCookieSessionStorage の cookie オプションとして渡せるよう sameSite はリテラル型にする。

export const SESSION_COOKIE: {
  name: string;
  sameSite: "lax";
  path: string;
  httpOnly: boolean;
  secrets: string[];
  secure: boolean;
};
