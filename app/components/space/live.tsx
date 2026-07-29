// app/components/space/live.tsx
//
// スペース画面の「ライブルーム」系コンポーネント（LiveKit のコンテキスト/データチャネルに
// 依存する部分）。ルート本体（spaces.$id.tsx）から切り出したもの。挙動は変えていない
// （移設＋import＋props 型付けのみ。ParticipantList は space を loader 直読みから prop 受け取りへ）。

import * as React from "react";
import { useFetcher } from "react-router";
import { useParticipants, useLocalParticipant, useRoomContext } from "@livekit/components-react";
import { ConnectionState } from "livekit-client";
import { EyeIcon, XMarkIcon, MicrophoneIcon, MusicalNoteIcon, PlayIcon, StopIcon } from "@heroicons/react/24/outline";
import { CheckBadgeIcon as CheckBadgeIconSolid } from "@heroicons/react/24/solid";
import { useAlert } from "~/components/alert";
import { isAdminIdentity, ADMIN_DISPLAY_NAME } from "~/utils/participants";
import { compareMessages, makeMsgId } from "~/utils/message-format";
import { playTone, startBgm, stopBgm, syncBgm, isBgmPlaying, BGM_TRACK_OPTIONS, type BgmTrackId } from "~/components/space/audio";

// リアクションで使う絵文字一覧（全体リアクションと、参加者への名指しリアクションで共有）。
const REACTION_EMOJIS = ['🍑', '🐰', '🐭', '🍡', '🦷', '🚗', '⭐', '🥖', '🚲', '😡', '😆', '😭', '🥺', '🤔', '👋', '👏', '❤️', '❓', '💯', '👎', '👍'];

// 全体リアクションを参加者アイコンに出しておく時間。
const REACTION_DISPLAY_MS = 3000;

// 前のリアクションからこの時間内に次が来たら「連打」と見なし、コンボを 1 段上げる。
// 表示時間（3秒）より短くしているのは、ゆっくり押し続けただけで加速しないようにするため。
const REACTION_COMBO_WINDOW_MS = 1200;

// コンボ段階ごとの見せ方。押すほどバウンスが速くなる。
// 先頭が通常（1回だけ押した状態）で、以降が加速段階。最終段が上限。
// 大きさは変えない（連打で絵文字が膨らんで隣のアイコンに被るのを避けるため、
// 加速はバウンスの速さだけで表現する）。
const REACTION_COMBO_STEPS = [
  { bounceMs: 1000 },
  { bounceMs: 700 },
  { bounceMs: 480 },
  { bounceMs: 330 },
  { bounceMs: 220 },
];

// コンボ段によらず一定の表示サイズ。
const REACTION_FONT_SIZE = "1.5rem";

// コンボ数に対応する inline style。animate-bounce の 1 周期を上書きして加速させる。
export function reactionComboStyle(combo: number): React.CSSProperties {
  const step = REACTION_COMBO_STEPS[Math.min(Math.max(combo, 1), REACTION_COMBO_STEPS.length) - 1];
  return { animationDuration: `${step.bounceMs}ms`, fontSize: REACTION_FONT_SIZE };
}

// identity → 表示中のリアクション。
// seq: 消去タイマーの世代識別子。combo: 連打段数。at: 最後に受け取った時刻（コンボ判定用）。
export type ReactionMap = Record<string, { emoji: string; seq: number; combo: number; at: number }>;

// 全体リアクションの表示状態を一元管理するフック。
// 連打対策：identity ごとに消去タイマーを保持し、新しいリアクションが来たら古いタイマーを
// 破棄して 3 秒を測り直す。以前は setTimeout を積むだけだったため、先に積まれたタイマーが
// 最新のリアクションまで消してしまい、連打すると出た直後に消える／表示が飛ぶ状態になっていた。
export function useReactions() {
  const [reactions, setReactions] = React.useState<ReactionMap>({});
  const timersRef = React.useRef<Record<string, ReturnType<typeof setTimeout>>>({});
  const seqRef = React.useRef(0);

  const showReaction = React.useCallback((identity?: string, emoji?: string) => {
    if (!identity || !emoji) return;
    const timers = timersRef.current;
    if (timers[identity]) clearTimeout(timers[identity]);
    const seq = ++seqRef.current;
    const at = Date.now();
    setReactions((prev) => {
      const last = prev[identity];
      // 連打中（前回から一定時間内）ならコンボを積み増し、間が空いていたら 1 に戻す。
      const combo = last && at - last.at <= REACTION_COMBO_WINDOW_MS
        ? Math.min(last.combo + 1, REACTION_COMBO_STEPS.length)
        : 1;
      return { ...prev, [identity]: { emoji, seq, combo, at } };
    });
    timers[identity] = setTimeout(() => {
      delete timers[identity];
      setReactions((prev) => {
        // 自分が予約したときの表示がまだ残っている場合だけ消す（世代が違えば新しい表示を尊重）。
        if (prev[identity]?.seq !== seq) return prev;
        const next = { ...prev };
        delete next[identity];
        return next;
      });
    }, REACTION_DISPLAY_MS);
  }, []);

  // 退出・アンマウント時に未発火のタイマーを片付ける。
  React.useEffect(() => () => {
    for (const t of Object.values(timersRef.current)) clearTimeout(t);
    timersRef.current = {};
  }, []);

  return { reactions, showReaction };
}

// LiveKit から切断された事実だけを親に通知する。切断後の遷移先はサーバ状態の再検証で決める（親側）。
export function KickHandler({ onDisconnected }: { onDisconnected: () => void }) {
  const room = useRoomContext();
  React.useEffect(() => {
    const handler = () => onDisconnected();
    room.on("disconnected", handler);
    return () => { room.off("disconnected", handler); };
  }, [room, onDisconnected]);
  return null;
}

// 入室した本人をサーバに登録する（合計参加人数の集計用）。接続完了後に一度だけ送信。
// userId・表示情報はサーバ側でセッションから採用するため、ここでは intent のみ送る。
export function ParticipantRegistrar() {
  const room = useRoomContext();
  const { localParticipant } = useLocalParticipant();
  const fetcher = useFetcher();
  const doneRef = React.useRef(false);
  React.useEffect(() => {
    if (doneRef.current) return;
    if (room.state !== ConnectionState.Connected) return;
    if (!localParticipant?.identity) return;
    doneRef.current = true;
    fetcher.submit({ intent: "register-participant" }, { method: "post" });
  }, [room.state, localParticipant?.identity, fetcher]);
  return null;
}

export function RoomContextWrapper({ setMessages, messages, spy }: any) {
  const room = useRoomContext();
  const { localParticipant } = useLocalParticipant();
  return <ChatBox messages={messages} setMessages={setMessages} room={room} localParticipant={localParticipant} spy={spy} />
}

export function RoomEventListener({ setMessages, messagesRef, showReaction, setToasts }: any) {
  const room = useRoomContext();
  const chunksRef = React.useRef<Record<string, { sender: string, timestamp: string, parts: string[] }>>({});
  const historyChunksRef = React.useRef<string[]>([]);
  const syncTimeoutRef = React.useRef<NodeJS.Timeout | null>(null);
  // 履歴リクエストは接続後に一度だけ。入退室の自己申告で messages が非空になっても取得がスキップされないよう、
  // メッセージ件数ではなく「要求済みか」で判定する。
  const requestedHistoryRef = React.useRef(false);

  const requestHistory = React.useCallback(() => {
    if (room.localParticipant?.publishData) {
      room.localParticipant.publishData(new TextEncoder().encode(JSON.stringify({ type: 'REQUEST_HISTORY' })), { reliable: true });
    }
  }, [room]);

  // 他の参加者が入室したとき、既存メンバー側で低めの控えめな通知音を鳴らす。
  // participantConnected は「自分より後に入室した人」に対してのみ発火するので、入室した本人には鳴らない。
  React.useEffect(() => {
    if (!room) return;
    const onJoin = () => playTone({ freqs: [294], gain: 0.10, duration: 0.5 }); // D4・控えめ
    room.on("participantConnected", onJoin);
    return () => { room.off("participantConnected", onJoin); };
  }, [room]);

  React.useEffect(() => {
    if (!room) return;

    const listener = (payload: Uint8Array, participant?: any) => {
      try {
        const data = JSON.parse(new TextDecoder().decode(payload));

        if (data.type === 'REACTION') {
          // 送信元は dataReceived の participant から特定（無ければペイロードのフォールバック）
          const identity = participant?.identity || data.senderId;
          showReaction?.(identity, data.emoji);
          return;
        }

        if (data.type === 'DIRECT_REACTION') {
          // 名指しリアクション：宛先が自分のときだけ、送り主付きのトースト通知を出す。
          const myId = room.localParticipant?.identity;
          if (!data.targetId || data.targetId !== myId) return;
          const senderName = data.senderName || "誰か";
          const id = `dr-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
          setToasts?.((prev: any[]) => [...prev, { id, message: `${senderName} さんからリアクション`, emoji: data.emoji }]);
          return;
        }

        if (data.type === 'IMAGE_CHUNK') {
          if (data.sender === room.localParticipant?.name) return;
          if (!chunksRef.current[data.id]) {
            chunksRef.current[data.id] = { sender: data.sender, timestamp: data.timestamp, parts: [] };
            setMessages((prev: any[]) => {
              const next = [...prev, { id: data.id, sender: data.sender, timestamp: data.timestamp, isPending: true }].sort(compareMessages);
              messagesRef.current = next;
              return next;
            });
          }
          chunksRef.current[data.id].parts[data.index] = data.chunk;
          if (data.index === data.total - 1) {
            const fullImage = chunksRef.current[data.id].parts.join('');
            setMessages((prev: any[]) => {
              const next = prev.map(m => m.id === data.id ? { ...m, image: fullImage, isPending: false } : m);
              messagesRef.current = next;
              return next;
            });
            delete chunksRef.current[data.id];
          }
          return;
        }

        if (data.type === 'HISTORY_CHUNK') {
          historyChunksRef.current[data.index] = data.chunk;
          if (data.index === data.total - 1) {
            const fullHistory = JSON.parse(historyChunksRef.current.join(''));
            // 全置換すると、履歴取得後～適用の間に増えた自分の発言や、複数人からの
            // 履歴応答で古いスナップショットに巻き戻り、直前のコメントが消える。
            // → id で名寄せマージし（手元の状態を優先して削除/画像確定を保持）、timestamp順に整列。
            setMessages((prev: any[]) => {
              const byId = new Map<any, any>();
              for (const m of fullHistory) byId.set(m.id, m);
              for (const m of prev) byId.set(m.id, m);
              return Array.from(byId.values()).sort(compareMessages);
            });
            historyChunksRef.current = [];
            window.dispatchEvent(new CustomEvent("sync-status", { detail: { syncing: false } }));
            if (syncTimeoutRef.current) clearTimeout(syncTimeoutRef.current);
          }
          return;
        }

        if (data.type === 'CHAT') {
          setMessages((prev: any[]) => {
            const next = [...prev, { id: data.id, sender: data.sender, text: data.text, timestamp: data.timestamp }].sort(compareMessages);
            messagesRef.current = next;
            return next;
          });
        }
        else if (data.type === 'DELETE_CHAT') {
          setMessages((prev: any[]) => {
            const next = prev.map(m => m.id === data.id ? { ...m, text: "削除されました", image: undefined, isDeleted: true } : m);
            messagesRef.current = next;
            return next;
          });
        }
        else if (data.type === 'REQUEST_HISTORY') {
          if (room.localParticipant?.publishData && messagesRef.current.length > 0) {
            const jsonStr = JSON.stringify(messagesRef.current);
            const CHUNK_SIZE = 30000;
            const total = Math.ceil(jsonStr.length / CHUNK_SIZE);
            // 履歴はリクエストした本人にだけ返す。ブロードキャストすると、既存参加者全員の
            // 一覧が他人のスナップショットで上書きされ、直近発言が消える原因になる。
            const requesterId = participant?.identity;
            const opts = requesterId ? { reliable: true as const, destinationIdentities: [requesterId] } : { reliable: true as const };
            for (let i = 0; i < total; i++) {
              room.localParticipant.publishData(new TextEncoder().encode(JSON.stringify({ type: 'HISTORY_CHUNK', index: i, total, chunk: jsonStr.substring(i * CHUNK_SIZE, (i + 1) * CHUNK_SIZE) })), opts);
            }
          }
        }
      } catch (e) { console.error(e); }
    };

    room.on("dataReceived", listener);

    // 接続完了時に一度だけ履歴をリクエストする（入退室の自己申告で messages が非空になっても取得を飛ばさない）。
    if (room.state === ConnectionState.Connected && !requestedHistoryRef.current) {
      requestedHistoryRef.current = true;
      window.dispatchEvent(new CustomEvent("sync-status", { detail: { syncing: true } }));
      setTimeout(requestHistory, 1500);
      syncTimeoutRef.current = setTimeout(() => { window.dispatchEvent(new CustomEvent("sync-status", { detail: { syncing: false } })); }, 5000);
    }

    return () => {
      room.off("dataReceived", listener);
      if (syncTimeoutRef.current) clearTimeout(syncTimeoutRef.current);
    };
  }, [room, room.state, setMessages, messagesRef, showReaction, setToasts, requestHistory]);

  return null;
}

export function ChatBox({ messages, setMessages, room, localParticipant, spy }: { messages: any[], setMessages: any, room: any, localParticipant: any, spy?: boolean }) {
  const [text, setText] = React.useState("");
  const [modalImage, setModalImage] = React.useState<string | null>(null);
  const [isSyncing, setIsSyncing] = React.useState(false);
  const fileInputRef = React.useRef<HTMLInputElement>(null);
  const scrollRef = React.useRef<HTMLDivElement>(null);
  const myName = localParticipant?.name || "Unknown";

  // URLをリンクに変換するためのヘルパー関数
  const renderTextWithLinks = (text: string) => {
    const urlRegex = /(https?:\/\/[^\s]+)/g;
    return text.split(urlRegex).map((part, index) => {
      if (part.match(urlRegex)) {
        return (
          <a
            key={index}
            href={part}
            target="_blank"
            rel="noopener noreferrer"
            className="text-indigo-300 underline break-all"
          >
            {part}
          </a>
        );
      }
      return part;
    });
  };

  React.useEffect(() => {
    const handler = (e: any) => setIsSyncing(e.detail.syncing);
    window.addEventListener("sync-status", handler);
    return () => window.removeEventListener("sync-status", handler);
  }, []);

  React.useEffect(() => { if (scrollRef.current) scrollRef.current.scrollTop = scrollRef.current.scrollHeight; }, [messages]);

  const sendChat = () => {
    if (!text.trim() || !room?.localParticipant?.publishData) return;
    const msg = { id: makeMsgId(), sender: myName, text: text, timestamp: new Date().toISOString() };
    setMessages((prev: any) => [...prev, msg].sort(compareMessages));
    room.localParticipant.publishData(new TextEncoder().encode(JSON.stringify({ type: 'CHAT', ...msg })), { reliable: true });
    setText("");
  };

  // 1枚の画像ファイルをチャンク分割して送信する（ファイル選択・クリップボード貼り付けで共通）。
  const sendImageFile = (file: File) => {
    if (!file || !room?.localParticipant?.publishData) return;
    const reader = new FileReader();
    reader.onload = (event) => {
      const base64 = event.target?.result as string;
      const id = makeMsgId();
      const timestamp = new Date().toISOString();
      const CHUNK_SIZE = 8000;
      const total = Math.ceil(base64.length / CHUNK_SIZE);
      setMessages((prev: any) => [...prev, { id, sender: myName, timestamp, isPending: true }].sort(compareMessages));
      for (let i = 0; i < total; i++) {
        const chunk = base64.substring(i * CHUNK_SIZE, (i + 1) * CHUNK_SIZE);
        room.localParticipant.publishData(new TextEncoder().encode(JSON.stringify({ type: 'IMAGE_CHUNK', id, index: i, total, chunk, sender: myName, timestamp })), { reliable: true });
      }
      setMessages((prev: any) => prev.map((m: any) => m.id === id ? { ...m, image: base64, isPending: false } : m ));
    };
    reader.readAsDataURL(file);
  };

  const sendImage = (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (file) sendImageFile(file);
    if (fileInputRef.current) fileInputRef.current.value = "";
  };

  // クリップボードに画像があれば貼り付けで送信する（複数枚可）。テキストの貼り付けは従来どおり。
  const handlePaste = (e: React.ClipboardEvent<HTMLInputElement>) => {
    const items = e.clipboardData?.items;
    if (!items) return;
    const images = Array.from(items).filter((it) => it.kind === "file" && it.type.startsWith("image/"));
    if (images.length === 0) return; // 画像が無ければ通常のテキスト貼り付けに任せる
    e.preventDefault();
    for (const it of images) {
      const file = it.getAsFile();
      if (file) sendImageFile(file);
    }
  };

  const deleteChat = (id: string) => {
    if (!room?.localParticipant?.publishData) return;
    setMessages((prev: any) => prev.map((m: any) => m.id === id ? { ...m, text: "削除されました", image: undefined, isDeleted: true } : m));
    room.localParticipant.publishData(new TextEncoder().encode(JSON.stringify({ type: 'DELETE_CHAT', id })), { reliable: true });
  };

  return (
    <div className="bg-slate-900 rounded-lg p-3 border border-slate-700">
      <div ref={scrollRef} className="h-32 overflow-y-auto space-y-2 mb-3 text-xs pr-2 relative">
        {isSyncing ? (
          <div className="h-full flex items-center justify-center text-slate-500 italic animate-pulse">履歴を読み込み中...</div>
        ) : (
          messages.filter((m) => !m.kind || m.kind === "chat").map((m) => (
            <div key={m.id} className="wrap-break-word">
              <span className="text-indigo-400 font-bold">{m.sender === myName ? "自分" : m.sender}:</span>
              {m.isDeleted ? <span className="text-rose-500 ml-1 italic">削除されました</span> : m.isPending ? (
                <span className="text-amber-500 ml-1 italic">画像を受信中...</span>
              ) : (
                <>
                  {m.image ? (
                    <button onClick={() => setModalImage(m.image)} className="text-indigo-300 ml-1 underline">画像を見る</button>
                  ) : (
                    <span className="text-slate-200 ml-1">{renderTextWithLinks(m.text)}</span>
                  )}
                  {m.sender === myName && <button onClick={() => deleteChat(m.id)} className="ml-2 text-[10px] text-slate-500 hover:text-rose-400 underline">削除</button>}
                </>
              )}
              <span className="text-slate-500 text-[10px] ml-1">{m.timestamp ? new Date(m.timestamp).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }) : ""}</span>
            </div>
          ))
        )}
      </div>
      {spy ? (
        <p className="inline-flex items-center justify-center gap-1 w-full text-[11px] text-slate-500 italic text-center py-1"><EyeIcon className="w-3.5 h-3.5 shrink-0" aria-hidden="true" />管理者として確認中のためチャットは送信できません（受信・閲覧のみ）。</p>
      ) : (
        <div className="flex gap-2">
          <input type="file" accept="image/*" ref={fileInputRef} onChange={sendImage} className="hidden" />
          <button onClick={() => fileInputRef.current?.click()} className="shrink-0 text-slate-400 border border-slate-600 px-3 py-2 rounded">+</button>
          <input value={text} onChange={(e) => setText(e.target.value)} onKeyDown={(e) => e.key === 'Enter' && sendChat()} onPaste={handlePaste} placeholder="メッセージ...（画像を貼り付けできます）" className="flex-1 min-w-0 bg-slate-800 border border-slate-600 rounded px-2 py-1 text-sm outline-none" />
          <button onClick={sendChat} className="shrink-0 bg-indigo-600 px-3 py-1 rounded text-xs font-bold">送信</button>
        </div>
      )}
      {modalImage && (
        <div className="fixed inset-0 bg-black/80 flex items-center justify-center z-50 p-4" onClick={() => setModalImage(null)}>
          <img src={modalImage} className="max-w-full max-h-[85dvh] object-contain" />
        </div>
      )}
    </div>
  );
}

export function ReactionController({ showReaction }: { showReaction: (identity?: string, emoji?: string) => void }) {
  const room = useRoomContext();
  const { localParticipant } = useLocalParticipant();
  const sendReaction = (emoji: string) => {
    // 自分の画面には即時反映（送信のラウンドトリップを待たない）。
    showReaction(localParticipant.identity, emoji);
    room.localParticipant.publishData(new TextEncoder().encode(JSON.stringify({ type: 'REACTION', emoji, senderId: localParticipant.identity })), { reliable: true });
  };
  return <div className="flex flex-wrap justify-center gap-1.5 sm:gap-4">{REACTION_EMOJIS.map((e) => <button key={e} onClick={() => sendReaction(e)} className="font-emoji text-xl sm:text-2xl hover:scale-125 transition-transform bg-slate-800 p-1.5 sm:p-2 rounded-full">{e}</button>)}</div>;
}

// 🎵 BGM の状態はサーバ（Space.bgmStartedAt）が唯一の真実。
//  - null = 停止中、値あり = その時刻から再生中。部屋の作成時に自動 ON（サーバ側で now が入る）。
//  - 各端末は loader の再検証（約5秒周期）で BgmSync がこの値に追従する。データチャネルの
//    合図は使わないので、ホストが不在でも新規入室者に流れ、再入室したホストも状態を取り戻せる。
//  - 再生位置も (サーバ現在時刻 - bgmStartedAt) mod ループ長 で全員が同じ小節を聞く。
//
// 「手元で止めたのに、まだ反映前の古い loader 値で再開してしまう」競合を防ぐための控え。
// これより古い開始時刻の再生指示は無視する（サーバ時計基準のミリ秒）。
const _bgmLocalStop = { atServerMs: 0 };
// クライアント時計 → サーバ時計の補正値（BgmSync が loader のたびに測り直す）。
// BgmController の手元停止でも「サーバ時計でのいま」を出すために共有する。
const _bgmClock = { offsetMs: 0 };
const bgmServerNow = () => Date.now() + _bgmClock.offsetMs;

// 全参加者（管理者の確認入室も含む）に置く、BGM のサーバ状態への追従係。表示は持たない。
//  - 誰かが話し始めたら手元で即停止（サーバ反映を待たない）。サーバへの反映は話者自身の
//    端末だけが行う（全員が POST すると束になるため。話せる人は必ず入室資格があるので権限も揃う）。
export function BgmSync({ startedAtMs, serverNowMs, trackId }: { startedAtMs: number | null; serverNowMs: number; trackId: BgmTrackId }) {
  const room = useRoomContext();
  const { localParticipant } = useLocalParticipant();
  const participants = useParticipants();
  const fetcher = useFetcher();

  // クライアント時計 → サーバ時計の補正値。loader が返るたびに測り直す（転送遅延ぶんの誤差は許容）。
  React.useEffect(() => { _bgmClock.offsetMs = serverNowMs - Date.now(); }, [serverNowMs]);

  // イベントハンドラから最新値を参照するための控え。
  const startedAtRef = React.useRef(startedAtMs);
  startedAtRef.current = startedAtMs;
  const submitRef = React.useRef(fetcher.submit);
  submitRef.current = fetcher.submit;
  // 自動停止の POST は同じ開始時刻に対して一度だけ。
  const postedStopForRef = React.useRef<number | null>(null);

  // サーバ状態への追従。再検証のたびに走り、途中入室は途中の位置から、ずれていれば合わせ直す。
  React.useEffect(() => {
    if (startedAtMs == null) { stopBgm(); return; }
    if (startedAtMs <= _bgmLocalStop.atServerMs) return; // 手元停止より古い開始情報（反映待ちの間の残像）
    const elapsedSec = (bgmServerNow() - startedAtMs) / 1000;
    // syncBgm は曲違いの掛け替えとズレ補正の両方を面倒みる。
    if (isBgmPlaying()) syncBgm(trackId, elapsedSec);
    else startBgm(trackId, elapsedSec);
  }, [startedAtMs, serverNowMs, trackId]);

  // 手元で即時停止し、責任者（マイクを入れた/話した本人）ならサーバへも反映する共通処理。
  const autoStop = React.useCallback((isResponsible: boolean) => {
    if (isBgmPlaying()) {
      _bgmLocalStop.atServerMs = bgmServerNow();
      stopBgm();
    }
    const startedAt = startedAtRef.current;
    if (isResponsible && startedAt != null && postedStopForRef.current !== startedAt) {
      postedStopForRef.current = startedAt;
      submitRef.current({ intent: "bgm-stop" }, { method: "post" });
    }
  }, []);

  // 誰かのマイクが ON になったら自動 OFF。「話し始めたら」の実用的な入口はここ
  // （発話検知は声量や VAD の閾値に左右されるが、マイク ON は確実に拾える）。
  // サーバへの反映はマイクを入れた本人の端末が行う。
  // OFF→ON の「遷移」だけで発火させる（初回マウント時のマイク状態では止めない。
  // ホストがマイク ON のまま流し直した状態で新規入室した人まで止まってしまうため）。
  const anyMicOn = participants.some((p) => p.isMicrophoneEnabled && !isAdminIdentity(p.identity));
  const selfMicOn = !!localParticipant?.isMicrophoneEnabled;
  const prevMicRef = React.useRef(anyMicOn);
  React.useEffect(() => {
    const was = prevMicRef.current;
    prevMicRef.current = anyMicOn;
    if (!was && anyMicOn) autoStop(selfMicOn);
  }, [anyMicOn, selfMicOn, autoStop]);

  // 実際に声が出たときも自動 OFF（マイク ON 検知の取りこぼしに対する保険）。
  React.useEffect(() => {
    if (!room) return;
    const onSpeakers = (speakers: any[]) => {
      if (speakers.length === 0) return;
      autoStop(speakers.some((s) => s?.identity === localParticipant?.identity));
    };
    room.on("activeSpeakersChanged", onSpeakers);
    return () => { room.off("activeSpeakersChanged", onSpeakers); };
  }, [room, localParticipant, autoStop]);

  // 退出・アンマウント時は手元の再生を止める（部屋の状態はサーバに残る）。
  React.useEffect(() => {
    if (!room) return;
    room.on("disconnected", stopBgm);
    return () => { room.off("disconnected", stopBgm); };
  }, [room]);
  React.useEffect(() => () => { stopBgm(); }, []);

  return null;
}

// 「BGM が鳴っているように見えるか」の表示用共有フック。サーバ値（bgmStartedAt）を基本に、
// 発話やマイク ON による自動即時停止（BgmSync が手元で行う）へ表示を追随させる。
// サーバに反映されて startedAtMs が変われば上書きは解除される。
function useBgmDisplayPlaying(startedAtMs: number | null): boolean {
  const room = useRoomContext();
  const participants = useParticipants();
  const [stoppedLocally, setStoppedLocally] = React.useState(false);
  React.useEffect(() => { setStoppedLocally(false); }, [startedAtMs]);
  React.useEffect(() => {
    if (!room) return;
    const onSpeakers = (speakers: unknown[]) => { if (speakers.length > 0) setStoppedLocally(true); };
    room.on("activeSpeakersChanged", onSpeakers);
    return () => { room.off("activeSpeakersChanged", onSpeakers); };
  }, [room]);
  // マイク ON（OFF→ON の遷移）でも表示を止まった側へ倒す（BgmSync の自動停止と同じ条件）。
  const anyMicOn = participants.some((p) => p.isMicrophoneEnabled && !isAdminIdentity(p.identity));
  const prevMicRef = React.useRef(anyMicOn);
  React.useEffect(() => {
    const was = prevMicRef.current;
    prevMicRef.current = anyMicOn;
    if (!was && anyMicOn) setStoppedLocally(true);
  }, [anyMicOn]);
  return startedAtMs != null && !stoppedLocally;
}

// 🎵 BGM が流れていることを示す小さなバッジ（全参加者向け）。ホスト以外は操作パネルを
// 持たないので、これが「いま BGM が鳴っている」ことの視覚的な手がかりになる。
export function BgmIndicator({ startedAtMs, trackId }: { startedAtMs: number | null; trackId: BgmTrackId }) {
  const playing = useBgmDisplayPlaying(startedAtMs);
  if (!playing) return null;
  const label = BGM_TRACK_OPTIONS.find((o) => o.id === trackId)?.label ?? "BGM";
  return (
    <span
      role="status"
      className="inline-flex items-center gap-1.5 text-[10px] font-bold text-emerald-300 bg-emerald-500/10 border border-emerald-500/20 px-2 py-0.5 rounded-full min-w-0"
    >
      <MusicalNoteIcon className="w-3.5 h-3.5 shrink-0 animate-pulse" aria-hidden="true" />
      <span className="truncate">BGM：{label}</span>
    </span>
  );
}

// 🎵 BGM 操作ボタン（ホストの画面にだけ出す）。実際の再生・同期は BgmSync が行い、
// ここは action への反映とボタン表示だけを受け持つ。
export function BgmController({ startedAtMs, trackId }: { startedAtMs: number | null; trackId: BgmTrackId }) {
  const fetcher = useFetcher();

  // 選択中の曲。サーバ値を初期値に、ホストの操作で切り替える（再生中の切り替えは即掛け替え）。
  const [selected, setSelected] = React.useState<BgmTrackId>(trackId);
  React.useEffect(() => { setSelected(trackId); }, [trackId]);

  const displayPlaying = useBgmDisplayPlaying(startedAtMs);
  // 表示は 楽観値（送信中の intent）→ 手元の自動停止を含む表示値 の順で決める。
  const optimistic = fetcher.formData?.get("intent") as string | undefined;
  const playing = optimistic ? optimistic === "bgm-start" : displayPlaying;

  // 開始（曲の掛け替えを含む）。手元は即鳴らし、開始時刻・曲はサーバが記録して他の端末が追従する。
  const start = (track: BgmTrackId) => {
    stopBgm(); // 再生中の掛け替えでは前の曲を止めてから
    startBgm(track, 0);
    fetcher.submit({ intent: "bgm-start", track }, { method: "post" });
  };

  const toggle = () => {
    if (playing) {
      // 手元は即止める。他の端末はサーバ反映後の再検証（≦5秒）で追従する。
      _bgmLocalStop.atServerMs = bgmServerNow();
      stopBgm();
      fetcher.submit({ intent: "bgm-stop" }, { method: "post" });
    } else {
      start(selected);
    }
  };

  const fmtLoop = (sec: number) =>
    sec >= 60 ? `${Math.floor(sec / 60)}分${Math.round(sec % 60)}秒` : `約${Math.round(sec)}秒`;

  return (
    <div>
      <div className="flex items-center justify-between gap-2">
        <p className="text-sm font-bold text-white">BGM</p>
        {playing ? (
          <span className="inline-flex items-center gap-1.5 text-[10px] font-bold text-emerald-300 bg-emerald-500/10 border border-emerald-500/20 px-2 py-0.5 rounded-full">
            <span className="w-1.5 h-1.5 rounded-full bg-emerald-400 animate-pulse" aria-hidden="true" />
            再生中
          </span>
        ) : (
          <span className="text-[10px] font-bold text-slate-500 bg-slate-700/40 px-2 py-0.5 rounded-full">停止中</span>
        )}
      </div>
      <p className="text-xs text-slate-400 mt-0.5 mb-3">
        オルゴールの曲を参加者全員にループ再生します。誰かが話し始めると自動で止まります。
      </p>

      {/* 曲の選択（カード型ラジオ）。再生中に別の曲を選ぶとその場で掛け替わる。 */}
      <div role="radiogroup" aria-label="BGMの曲を選ぶ" className="space-y-2">
        {BGM_TRACK_OPTIONS.map((o) => {
          const isSelected = selected === o.id;
          const isPlayingThis = playing && trackId === o.id;
          return (
            <button
              key={o.id}
              type="button"
              role="radio"
              aria-checked={isSelected}
              onClick={() => {
                setSelected(o.id);
                if (playing && o.id !== trackId) start(o.id);
              }}
              className={`w-full text-left rounded-xl border px-3 py-2.5 transition-colors ${
                isSelected
                  ? "border-indigo-500 bg-indigo-500/10"
                  : "border-slate-700 bg-slate-900/40 hover:border-slate-500 hover:bg-slate-800/60"
              }`}
            >
              <span className="flex items-center justify-between gap-2">
                <span className="flex items-center gap-2.5 min-w-0">
                  <span
                    className={`w-3.5 h-3.5 shrink-0 rounded-full border-2 ${isSelected ? "border-indigo-400 bg-indigo-400" : "border-slate-500"}`}
                    aria-hidden="true"
                  />
                  <span className="min-w-0">
                    <span className={`block text-xs font-bold truncate ${isSelected ? "text-white" : "text-slate-200"}`}>{o.label}</span>
                    <span className="block text-[10px] text-slate-400 truncate">{o.description}・1周{fmtLoop(o.loopSec)}</span>
                  </span>
                </span>
                {isPlayingThis && <MusicalNoteIcon className="w-4 h-4 shrink-0 text-emerald-300 animate-pulse" aria-hidden="true" />}
              </span>
            </button>
          );
        })}
      </div>

      <button
        type="button"
        onClick={toggle}
        aria-pressed={playing}
        className={`mt-3 w-full inline-flex items-center justify-center gap-1.5 text-xs font-bold px-3 py-2 rounded-lg transition-colors ${
          playing ? "bg-slate-700 hover:bg-slate-600 text-slate-100" : "bg-indigo-600 hover:bg-indigo-500 text-white"
        }`}
      >
        {playing
          ? <><StopIcon className="w-4 h-4 shrink-0" aria-hidden="true" />停止する</>
          : <><PlayIcon className="w-4 h-4 shrink-0" aria-hidden="true" />流す</>}
      </button>
    </div>
  );
}

// 管理者が確認のために入室しているとき、全参加者に知らせるバナー。
// 管理者は hidden ではない通常の参加者として入室するため、参加者一覧から検出できる。
export function AdminPresenceBanner() {
  const participants = useParticipants();
  const admins = participants.filter((p) => isAdminIdentity(p.identity));
  if (admins.length === 0) return null;
  return (
    <div
      role="status"
      className="flex items-start gap-2 bg-amber-950/40 border border-amber-700/60 text-amber-200 text-xs rounded-lg px-4 py-3 mb-4"
    >
      <EyeIcon className="w-4 h-4 shrink-0 mt-0.5" aria-hidden="true" />
      <span>
        <strong className="font-bold">サーバー管理者が確認のためこのスペースに入室しています。</strong>
        <span className="block mt-0.5 text-amber-200/80">
          管理者は発言・チャット・リアクションを行わず、音声とチャットの確認のみを行います。参加人数には数えられません。
        </span>
      </span>
    </div>
  );
}

// space は loader から親が受け取って渡す（ホスト判定 space.user.xId のみ使用）。
export function ParticipantList({ reactions, spy, space }: { reactions: ReactionMap, spy?: boolean, space: { user: { xId: string } } }) {
  const participants = useParticipants();
  const room = useRoomContext();
  const { localParticipant } = useLocalParticipant();

  // 名指しリアクションの送信先（アイコンをタップした参加者）。null なら閉じている。
  const [target, setTarget] = React.useState<{ identity: string; name: string } | null>(null);

  // 選んだ絵文字を、対象の参加者にだけ送る（相手側にトースト通知で表示される）。
  const sendDirectReaction = (emoji: string) => {
    if (!target || !room?.localParticipant?.publishData) { setTarget(null); return; }
    const payload = {
      type: 'DIRECT_REACTION',
      emoji,
      targetId: target.identity,
      senderId: localParticipant?.identity,
      senderName: localParticipant?.name || "誰か",
    };
    room.localParticipant.publishData(
      new TextEncoder().encode(JSON.stringify(payload)),
      { reliable: true, destinationIdentities: [target.identity] }
    );
    setTarget(null);
  };

  return (
    <div className="grid grid-cols-3 sm:grid-cols-5 md:grid-cols-6 lg:grid-cols-8 gap-3">
      {participants.map((p) => {
        let profileImageUrl = "/default-avatar.svg";
        try { if (p.metadata) profileImageUrl = JSON.parse(p.metadata).profileImageUrl || profileImageUrl; } catch (e) { }
        const isHost = p.identity === space.user.xId;
        // 確認のために入室している管理者。名指しリアクションの送信先にはしない。
        const isAdmin = isAdminIdentity(p.identity);
        const isSelf = p.identity === localParticipant?.identity;
        const reaction = reactions[p.identity];
        const label = isAdmin ? ADMIN_DISPLAY_NAME : p.name || "参加者";
        const clickable = !spy && !isAdmin && !isSelf;

        return (
          <button
            type="button"
            key={p.sid}
            onClick={clickable ? () => setTarget({ identity: p.identity, name: p.name || "参加者" }) : undefined}
            title={isAdmin ? "サーバー管理者が確認のため入室しています" : clickable ? `${label} さんにリアクションを送る` : label}
            className={`p-2 rounded-xl flex flex-col items-center border transition-colors ${clickable ? "cursor-pointer" : "cursor-default"} ${isAdmin ? "bg-amber-950/30 border-amber-700/60" : p.isSpeaking ? "bg-slate-800 border-emerald-500" : `bg-slate-800/40 border-slate-700 ${clickable ? "hover:border-indigo-500 hover:bg-slate-800" : ""}`}`}
          >
            <div className="relative">
              {isAdmin ? (
                <span className="w-12 h-12 rounded-full bg-amber-900/40 border border-amber-700/60 flex items-center justify-center">
                  <EyeIcon className="w-6 h-6 text-amber-300" aria-hidden="true" />
                </span>
              ) : (
                <img src={profileImageUrl} className="w-12 h-12 rounded-full object-cover" alt="" />
              )}

              {/* ホストの王冠 */}
              {isHost && <CheckBadgeIconSolid className="absolute -top-2 -left-2 w-5 h-5 text-amber-400 z-10" aria-label="ホスト" />}

              {/* リアクション：連打するとコンボが上がり、バウンスが速く・絵文字が大きくなる。
                  key は絵文字なので、同じ絵文字の連打ではアニメーションを途切れさせずそのまま加速し、
                  別の絵文字に変わったときだけ作り直して最初から跳ねさせる。 */}
              {reaction && (
                <div
                  key={reaction.emoji}
                  style={reactionComboStyle(reaction.combo)}
                  className="font-emoji absolute -top-3 -right-3 animate-bounce z-20 leading-none"
                >
                  {reaction.emoji}
                </div>
              )}

              {/* マイク状態（管理者は発言できないので出さない） */}
              {!isAdmin && (
                <div className={`absolute -bottom-1 -right-1 w-4 h-4 rounded-full border-2 border-slate-900 ${p.isMicrophoneEnabled ? "bg-emerald-500" : "bg-rose-500"}`} />
              )}
            </div>
            <p className={`text-[10px] truncate w-full text-center mt-2 font-bold ${isAdmin ? "text-amber-300" : ""}`}>{label}</p>
          </button>
        );
      })}

      {/* 🎉 名指しリアクションのモーダル：絵文字をタップすると対象者にトースト通知が届く */}
      {target && (
        <div className="fixed inset-0 bg-black/70 z-50 flex items-center justify-center p-4" onClick={() => setTarget(null)}>
          <div className="bg-slate-800 border border-slate-700 rounded-2xl p-5 w-full max-w-sm max-h-[85dvh] overflow-y-auto shadow-2xl" onClick={(e) => e.stopPropagation()}>
            <div className="flex items-center justify-between mb-4 gap-2">
              <h3 className="text-sm font-bold text-slate-200 min-w-0">
                <span className="text-indigo-300 wrap-break-word">{target.name}</span> さんにリアクション
              </h3>
              <button type="button" onClick={() => setTarget(null)} className="text-slate-400 hover:text-white shrink-0" aria-label="閉じる"><XMarkIcon className="w-4 h-4" aria-hidden="true" /></button>
            </div>
            <div className="grid grid-cols-5 gap-2">
              {REACTION_EMOJIS.map((e) => (
                <button
                  key={e}
                  type="button"
                  onClick={() => sendDirectReaction(e)}
                  className="font-emoji text-2xl bg-slate-900/60 hover:bg-slate-700 rounded-lg p-2 transition-transform hover:scale-110 active:scale-95"
                >
                  {e}
                </button>
              ))}
            </div>
          </div>
        </div>
      )}
    </div>
  );
}

export function AudioController() {
  const { localParticipant } = useLocalParticipant();
  const showAlert = useAlert();
  const isMuted = !localParticipant.isMicrophoneEnabled;
  const toggleMic = async () => {
    try { await localParticipant.setMicrophoneEnabled(isMuted); } catch (e) { showAlert("マイクの許可が必要です。", { variant: "error" }); }
  };
  return (
    <button onClick={toggleMic} className={`inline-flex items-center justify-center gap-2 px-6 py-3 rounded-full font-bold text-sm ${isMuted ? "bg-slate-700" : "bg-emerald-500 animate-pulse"}`}>
      <MicrophoneIcon className="w-5 h-5 shrink-0" aria-hidden="true" />
      {isMuted ? "マイクをON" : "話すのをやめる"}
    </button>
  );
}
