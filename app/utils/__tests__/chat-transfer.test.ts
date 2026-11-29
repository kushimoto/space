// チャット転送の純粋関数テスト（チャンク分割・受信チャンクの検証・履歴ペイロードの整形）。
// prepareChatImage は canvas/FileReader を使うためここでは対象外（ブラウザ側の関数）。
import { describe, it, expect } from "vitest";
import {
  splitIntoChunks,
  isValidImageChunk,
  isValidHistoryChunk,
  isImageDataUrl,
  buildHistoryPayload,
  withTimeout,
  HISTORY_IMAGE_OMITTED_TEXT,
  MAX_IMAGE_CHUNKS,
} from "../chat-transfer";

const validChunk = { id: "abc", index: 0, total: 3, chunk: "x" };

describe("splitIntoChunks", () => {
  it("size 文字ずつに割り、連結すると元に戻る", () => {
    const text = "abcdefghij";
    expect(splitIntoChunks(text, 4)).toEqual(["abcd", "efgh", "ij"]);
    expect(splitIntoChunks(text, 4).join("")).toBe(text);
  });

  it("ちょうど割り切れるときに空チャンクを作らない", () => {
    expect(splitIntoChunks("abcd", 2)).toEqual(["ab", "cd"]);
  });

  it("空文字は空配列（送るものが無い）", () => {
    expect(splitIntoChunks("", 4)).toEqual([]);
  });
});

describe("isValidImageChunk", () => {
  it("正常なチャンクは通す", () => {
    expect(isValidImageChunk(validChunk)).toBe(true);
  });

  it("index が範囲外・非整数のものは弾く（配列の穴埋めが狂うため）", () => {
    expect(isValidImageChunk({ ...validChunk, index: 3 })).toBe(false);
    expect(isValidImageChunk({ ...validChunk, index: -1 })).toBe(false);
    expect(isValidImageChunk({ ...validChunk, index: 1.5 })).toBe(false);
  });

  it("total が 0・過大・非整数のものは弾く", () => {
    expect(isValidImageChunk({ ...validChunk, total: 0 })).toBe(false);
    expect(isValidImageChunk({ ...validChunk, index: 0, total: MAX_IMAGE_CHUNKS + 1 })).toBe(false);
    expect(isValidImageChunk({ ...validChunk, total: "3" })).toBe(false);
  });

  it("id・chunk が欠けているものは弾く", () => {
    expect(isValidImageChunk({ ...validChunk, id: "" })).toBe(false);
    expect(isValidImageChunk({ ...validChunk, chunk: undefined })).toBe(false);
    expect(isValidImageChunk({ ...validChunk, chunk: "" })).toBe(false);
    expect(isValidImageChunk(null)).toBe(false);
  });
});

describe("isValidHistoryChunk", () => {
  it("空文字のチャンクは許す（履歴は空文字の末尾チャンクが出うる）", () => {
    expect(isValidHistoryChunk({ index: 0, total: 1, chunk: "" })).toBe(true);
  });

  it("index/total が壊れているものは弾く", () => {
    expect(isValidHistoryChunk({ index: 1, total: 1, chunk: "a" })).toBe(false);
    expect(isValidHistoryChunk({ index: 0, total: 0, chunk: "a" })).toBe(false);
  });
});

describe("isImageDataUrl", () => {
  it("画像の data URL だけを通す", () => {
    expect(isImageDataUrl("data:image/jpeg;base64,AAAA")).toBe(true);
    expect(isImageDataUrl("data:image/png;base64,AAAA==")).toBe(true);
    expect(isImageDataUrl("data:text/plain;base64,AAAA")).toBe(false);
    // 途中のチャンクが欠けて壊れた連結結果（末尾が切れている等）を弾けること
    expect(isImageDataUrl("base64,AAAA")).toBe(false);
    expect(isImageDataUrl("data:image/jpeg;base64,")).toBe(false);
    expect(isImageDataUrl(undefined)).toBe(false);
  });
});

describe("buildHistoryPayload", () => {
  const msg = (id: string, extra: Record<string, unknown> = {}): Record<string, any> => ({
    id,
    sender: "a",
    timestamp: `2026-01-01T00:00:0${id}.000Z`,
    ...extra,
  });

  it("上限に収まるならそのまま JSON にする", () => {
    const messages = [msg("1", { text: "hello" })];
    expect(JSON.parse(buildHistoryPayload(messages))).toEqual(messages);
  });

  it("受信途中・失敗のメッセージは配らない（新規入室者に「受信中...」を残さない）", () => {
    const payload = JSON.parse(buildHistoryPayload([
      msg("1", { text: "ok" }),
      msg("2", { isPending: true }),
      msg("3", { isFailed: true, text: "画像を受信できませんでした" }),
    ]));
    expect(payload.map((m: any) => m.id)).toEqual(["1"]);
  });

  it("送信中フラグは手元の状態なので落とす", () => {
    const payload = JSON.parse(buildHistoryPayload([msg("1", { image: "data:image/jpeg;base64,AA", isSending: true })]));
    expect(payload[0].isSending).toBeUndefined();
    expect(payload[0].image).toBe("data:image/jpeg;base64,AA");
  });

  it("上限を超えるときは古い画像から落とし、本文で補う", () => {
    const big = `data:image/jpeg;base64,${"A".repeat(500)}`;
    const messages = [
      msg("1", { image: big }),
      msg("2", { image: big }),
      msg("3", { image: big, text: "最新" }),
    ];
    const payload = JSON.parse(buildHistoryPayload(messages, 900));
    expect(payload[0].image).toBeUndefined();
    expect(payload[0].text).toBe(HISTORY_IMAGE_OMITTED_TEXT);
    // 新しいものは残る（1枚落とせば上限に収まる）
    expect(payload[2].image).toBe(big);
    // 元の配列は書き換えない
    expect(messages[0].image).toBe(big);
  });

  it("どれだけ落としても収まらない場合も画像を全部落として返す（履歴配信を止めない）", () => {
    const big = `data:image/jpeg;base64,${"A".repeat(500)}`;
    const payload = JSON.parse(buildHistoryPayload([msg("1", { image: big }), msg("2", { image: big })], 10));
    expect(payload.every((m: any) => m.image === undefined)).toBe(true);
    expect(payload).toHaveLength(2);
  });

  it("空・null 混じりでも例外を投げない", () => {
    expect(buildHistoryPayload([])).toBe("[]");
    expect(buildHistoryPayload([null as any, msg("1", { text: "x" })])).toContain('"text":"x"');
  });
});

describe("withTimeout", () => {
  it("期限内に解決すればその値を返す", async () => {
    await expect(withTimeout(Promise.resolve("ok"), 50, "too slow")).resolves.toBe("ok");
  });

  it("解決しない Promise は期限で失敗させる（送信バッファ待ちで固まらない）", async () => {
    await expect(withTimeout(new Promise(() => {}), 10, "too slow")).rejects.toThrow("too slow");
  });
});
