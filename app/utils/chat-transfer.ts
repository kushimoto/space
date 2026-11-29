// app/utils/chat-transfer.ts
//
// チャットを LiveKit のデータチャネルで運ぶための下ごしらえ（画像の縮小・チャンク分割・履歴の整形）。
//
// ⚠️ なぜ縮小と分割が必要か（大きい画像で壊れた事故の再発防止）
//   reliable なデータチャネルには 1 パケット 64,000 バイトの上限があり、さらに送信バッファ
//   （SCTP）が溢れると RTCDataChannel 自体が壊れる。壊れると publishData が以後ずっと失敗する
//   ので、その端末はチャットの送信も受信もできなくなる（＝「送信側がバグる」）。
//   受け手側も、途中のチャンクが届かないと「画像を受信中...」のまま永久に残る。
//   → ① 送る前に上限まで縮小して総量を抑える（prepareChatImage）
//     ② 小さく割って 1 つずつ送る（splitIntoChunks + 呼び出し側で 1 チャンクずつ await。
//        publishData は送信バッファが空くまで待ってくれるので、await が背圧になる）
//     ③ 壊れた／途切れた受信は必ず終わらせる（isValidImageChunk と受信タイムアウト）
//   の3点で守る。ここに置くのは①③の判断と純粋関数で、②の送信ループは呼び出し側（live.tsx）。

/** 1 チャンクの文字数。LiveKit 自身のバイトストリームと同じ 15,000（1 パケット上限 64,000 に対して十分小さい）。 */
export const IMAGE_CHUNK_SIZE = 15_000;

/** 送信する data URL の上限（文字数）。base64 は実体の約 4/3 なので、画像として約 450KB 相当。 */
export const MAX_IMAGE_DATA_URL_LENGTH = 600_000;

/** 読み込む元ファイルの上限。これを超えるものは縮小を試みる前に断る（デコードで固まらせない）。 */
export const MAX_SOURCE_FILE_BYTES = 25 * 1024 * 1024;

/** 受信側が受け付けるチャンク総数の上限（異常値でメモリを掘られないための歯止め）。 */
export const MAX_IMAGE_CHUNKS = 2_000;

/** 次のチャンクがこの時間来なかったら、その画像の受信は失敗として打ち切る。 */
export const IMAGE_RECEIVE_TIMEOUT_MS = 30_000;

/** 同時に組み立て中の画像の上限（超えた分は無視する）。 */
export const MAX_CONCURRENT_IMAGE_RECEIVES = 8;

/** 1 チャンクの送信がこの時間で終わらなければ諦める（送信バッファが空かないまま無限に待たない）。 */
export const CHUNK_SEND_TIMEOUT_MS = 15_000;

/** 履歴（HISTORY_CHUNK）の 1 チャンクの文字数。 */
export const HISTORY_CHUNK_SIZE = 30_000;

/** 履歴として送る JSON の上限（文字数）。画像を含むと膨らむので、古い画像から落として収める。 */
export const MAX_HISTORY_PAYLOAD_LENGTH = 2_000_000;

/** 履歴から画像を落としたメッセージに入れる本文。 */
export const HISTORY_IMAGE_OMITTED_TEXT = "（古い画像は履歴に含まれません）";

/** ユーザーにそのまま見せてよいメッセージを持つエラー。 */
export class ChatImageError extends Error {}

// GIF は再エンコードするとアニメーションが失われるので、その旨を送信者に伝えるために覚えておく。
const ANIMATABLE_TYPES = new Set(["image/gif"]);

// 縮小の段階。上から試して、上限に収まった最初のものを採用する。
const SHRINK_STEPS: Array<{ maxEdge: number; quality: number }> = [
  { maxEdge: 1600, quality: 0.82 },
  { maxEdge: 1280, quality: 0.75 },
  { maxEdge: 1024, quality: 0.7 },
  { maxEdge: 800, quality: 0.65 },
  { maxEdge: 640, quality: 0.6 },
  { maxEdge: 480, quality: 0.5 },
];

export type PreparedChatImage = {
  /** 送信する data URL。 */
  dataUrl: string;
  /** 縮小・再エンコードしたか（元のまま送れたときは false）。 */
  resized: boolean;
  /** アニメーションが静止画になったか（GIF を再エンコードしたとき）。 */
  animationDropped: boolean;
};

/** data URL が画像のものか（受信したチャンクを繋げた結果の健全性チェックにも使う）。 */
export function isImageDataUrl(value: unknown): value is string {
  return typeof value === "string" && /^data:image\/[a-z0-9.+-]+;base64,[A-Za-z0-9+/=]+$/i.test(value);
}

/** 文字列を size 文字ずつに分割する。空文字なら空配列（送るものが無い）。 */
export function splitIntoChunks(text: string, size: number = IMAGE_CHUNK_SIZE): string[] {
  const chunks: string[] = [];
  for (let i = 0; i < text.length; i += size) chunks.push(text.substring(i, i + size));
  return chunks;
}

/**
 * 受信した IMAGE_CHUNK が組み立てに使える形か。
 * index/total が壊れていると、配列の穴埋めが狂って「受信中のまま」や壊れた画像になるので入口で弾く。
 * chunk 長は自分の IMAGE_CHUNK_SIZE ではなくパケット上限で見る（送信側の分割幅が違っても受けられるように）。
 */
export function isValidImageChunk(data: any): boolean {
  return (
    !!data &&
    typeof data.id === "string" &&
    data.id.length > 0 &&
    data.id.length <= 128 &&
    Number.isInteger(data.total) &&
    data.total > 0 &&
    data.total <= MAX_IMAGE_CHUNKS &&
    Number.isInteger(data.index) &&
    data.index >= 0 &&
    data.index < data.total &&
    typeof data.chunk === "string" &&
    data.chunk.length > 0 &&
    data.chunk.length <= 64_000
  );
}

/** 受信した HISTORY_CHUNK が組み立てに使える形か。 */
export function isValidHistoryChunk(data: any): boolean {
  return (
    !!data &&
    Number.isInteger(data.total) &&
    data.total > 0 &&
    data.total <= MAX_IMAGE_CHUNKS &&
    Number.isInteger(data.index) &&
    data.index >= 0 &&
    data.index < data.total &&
    typeof data.chunk === "string" &&
    data.chunk.length <= 64_000
  );
}

/**
 * 履歴として配る JSON を作る。
 *  - 受信途中／失敗のメッセージは中身が無いので配らない（新規入室者の画面に「受信中...」が残るのを防ぐ）。
 *  - 送信中フラグは手元だけの状態なので落とす。
 *  - 上限を超えるときは古い画像から順に落とす（本文と時刻は残す）。画像を全部載せると数MBになり、
 *    履歴の配信自体が送信バッファを溢れさせる原因になる。
 * messages は timestamp 昇順で渡すこと（先頭から落とす＝古い順に落とす）。
 */
export function buildHistoryPayload(messages: any[], maxLength: number = MAX_HISTORY_PAYLOAD_LENGTH): string {
  const shareable = (messages ?? [])
    .filter((m) => m && !m.isPending && !m.isFailed)
    .map((m) => {
      const { isSending: _isSending, ...rest } = m;
      return rest;
    });

  const full = JSON.stringify(shareable);
  if (full.length <= maxLength) return full;

  // 画像 1 枚あたりの文字数ぶんだけ縮むと見積もり、超過分が消えるまで古い方から落とす。
  let excess = full.length - maxLength;
  for (const m of shareable) {
    if (excess <= 0) break;
    if (typeof m.image !== "string") continue;
    excess -= m.image.length;
    omitImage(m);
  }
  const trimmed = JSON.stringify(shareable);
  if (trimmed.length <= maxLength) return trimmed;

  // 見積もりが甘くまだ超えている場合は、残りの画像も全部落とす（履歴の配信を止めないことを優先）。
  for (const m of shareable) omitImage(m);
  return JSON.stringify(shareable);
}

function omitImage(m: any) {
  if (typeof m.image !== "string") return;
  delete m.image;
  if (!m.text) m.text = HISTORY_IMAGE_OMITTED_TEXT;
}

/** 一定時間で諦める。publishData が送信バッファの空きを待ったまま返ってこない場合の保険。 */
export function withTimeout<T>(promise: Promise<T>, ms: number, message: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(message)), ms);
  });
  return Promise.race([promise, timeout]).finally(() => {
    if (timer) clearTimeout(timer);
  }) as Promise<T>;
}

/**
 * 画像ファイルを「データチャネルで安全に流せる大きさ」の data URL にする。
 * 上限に収まっていればそのまま（GIF のアニメーションも保たれる）、超えていれば長辺と画質を
 * 段階的に落として JPEG に再エンコードする。ブラウザ専用（canvas を使う）。
 */
export async function prepareChatImage(file: File): Promise<PreparedChatImage> {
  if (!file || !file.type.startsWith("image/")) throw new ChatImageError("画像ファイルを選んでください。");
  if (file.size > MAX_SOURCE_FILE_BYTES) {
    throw new ChatImageError(`画像が大きすぎます（${Math.floor(MAX_SOURCE_FILE_BYTES / 1024 / 1024)}MB まで）。`);
  }

  // 明らかに上限を超えるものは読み込まずに縮小へ回す（base64 は実体の約 4/3）。
  const estimatedLength = Math.ceil(file.size / 3) * 4 + 64;
  if (estimatedLength <= MAX_IMAGE_DATA_URL_LENGTH) {
    const original = await readFileAsDataUrl(file);
    if (!isImageDataUrl(original)) throw new ChatImageError("画像として読み込めませんでした。");
    if (original.length <= MAX_IMAGE_DATA_URL_LENGTH) {
      return { dataUrl: original, resized: false, animationDropped: false };
    }
  }

  const dataUrl = await shrinkToLimit(file);
  return { dataUrl, resized: true, animationDropped: ANIMATABLE_TYPES.has(file.type) };
}

function readFileAsDataUrl(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result ?? ""));
    reader.onerror = () => reject(new ChatImageError("画像を読み込めませんでした。"));
    reader.readAsDataURL(file);
  });
}

async function shrinkToLimit(file: File): Promise<string> {
  const decoded = await decodeImage(file);
  try {
    for (const step of SHRINK_STEPS) {
      const dataUrl = drawToJpeg(decoded.image, step.maxEdge, step.quality);
      if (dataUrl.length <= MAX_IMAGE_DATA_URL_LENGTH) return dataUrl;
    }
  } finally {
    decoded.release();
  }
  throw new ChatImageError("画像を送信できる大きさまで縮小できませんでした。");
}

async function decodeImage(file: File): Promise<{ image: ImageBitmap | HTMLImageElement; release: () => void }> {
  if (typeof createImageBitmap === "function") {
    try {
      const bitmap = await createImageBitmap(file);
      return { image: bitmap, release: () => bitmap.close() };
    } catch {
      // createImageBitmap が扱えない形式でも <img> なら読めることがあるので落ちない。
    }
  }
  const url = URL.createObjectURL(file);
  try {
    const image = await new Promise<HTMLImageElement>((resolve, reject) => {
      const el = new Image();
      el.onload = () => resolve(el);
      el.onerror = () => reject(new ChatImageError("画像をデコードできませんでした。"));
      el.src = url;
    });
    return { image, release: () => URL.revokeObjectURL(url) };
  } catch (e) {
    URL.revokeObjectURL(url);
    throw e;
  }
}

function drawToJpeg(image: ImageBitmap | HTMLImageElement, maxEdge: number, quality: number): string {
  const sw = "naturalWidth" in image ? image.naturalWidth : image.width;
  const sh = "naturalHeight" in image ? image.naturalHeight : image.height;
  if (!sw || !sh) throw new ChatImageError("画像の大きさを読み取れませんでした。");
  const scale = Math.min(1, maxEdge / Math.max(sw, sh));
  const w = Math.max(1, Math.round(sw * scale));
  const h = Math.max(1, Math.round(sh * scale));
  const canvas = document.createElement("canvas");
  canvas.width = w;
  canvas.height = h;
  const ctx = canvas.getContext("2d");
  if (!ctx) throw new ChatImageError("画像を変換できませんでした。");
  // JPEG は透明を扱えない。下地を敷かずに描くと透明部分が黒く沈むので白で埋める。
  ctx.fillStyle = "#ffffff";
  ctx.fillRect(0, 0, w, h);
  ctx.drawImage(image, 0, 0, w, h);
  return canvas.toDataURL("image/jpeg", quality);
}
