// app/utils/db.server.ts
import { PrismaPg } from "@prisma/adapter-pg";
import pg from "pg";
// 🟢 1. @prisma/client ではなく、手元に生成されたクライアントからインポートする
import { PrismaClient } from "../../generated/prisma/client"; 

let db: PrismaClient;

declare global {
  var __db__: PrismaClient | undefined;
}

// 🟢 2. Prisma 7 では、自前でデータベース接続（Pool）を作ってアダプターに渡す必要があります
const connectionString = process.env.DATABASE_URL;
const pool = new pg.Pool({ connectionString });
const adapter = new PrismaPg(pool);

if (process.env.NODE_ENV === "production") {
  // 🟢 3. インスタンス化の際に adapter を引数で渡すのが必須になりました
  db = new PrismaClient({ adapter }); 
} else {
  // 開発環境でのホットリロード対策
  if (!global.__db__) {
    global.__db__ = new PrismaClient({ adapter });
  }
  db = global.__db__;
  
  // 💡 Prisma 7ではアダプター側が接続管理を行うため、手動の `$connect()` は不要（削除）になりました
}

export { db };