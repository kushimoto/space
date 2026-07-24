// app/components/space/live.tsx
//
// スペース画面の「ライブルーム」系コンポーネント（LiveKit のコンテキスト/データチャネルに
// 依存する部分）。ルート本体（spaces.$id.tsx）から切り出したもの。挙動は変えていない
// （移設＋import＋props 型付けのみ。ParticipantList は space を loader 直読みから prop 受け取りへ）。

import * as React from "react";
import { useFetcher } from "react-router";
import { useParticipants, useLocalParticipant, useRoomContext } from "@livekit/components-react";
import { ConnectionState } from "livekit-client";
import { EyeSlashIcon, XMarkIcon, MicrophoneIcon } from "@heroicons/react/24/outline";
import { CheckBadgeIcon as CheckBadgeIconSolid } from "@heroicons/react/24/solid";
import { useAlert } from "~/components/alert";
import { compareMessages, makeMsgId } from "~/utils/message-format";
import { playTone } from "~/components/space/audio";

// リアクションで使う絵文字一覧（全体リアクションと、参加者への名指しリアクションで共有）。
const REACTION_EMOJIS = ['🍑', '🔔', '🐰', '🐭', '🫛', '🍡', '🦷', '🚗', '⭐', '🥖', '🚲', '😡', '😆', '🥺', '🤔', '👏', '❤️', '❓', '💯', '👎', '👍'];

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

export function RoomEventListener({ setMessages, messagesRef, setReactions, setToasts }: any) {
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
          if (!identity) return;
          setReactions((prev: any) => ({ ...prev, [identity]: data.emoji }));
          setTimeout(() => setReactions((prev: any) => {
            const next = { ...prev };
            delete next[identity];
            return next;
          }), 3000);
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
  }, [room, room.state, setMessages, messagesRef, setReactions, setToasts, requestHistory]);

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
        <p className="inline-flex items-center justify-center gap-1 w-full text-[11px] text-slate-500 italic text-center py-1"><EyeSlashIcon className="w-3.5 h-3.5 shrink-0" aria-hidden="true" />不可視で閲覧中のためチャットは送信できません（受信・閲覧のみ）。</p>
      ) : (
        <div className="flex gap-2">
          <input type="file" accept="image/*" ref={fileInputRef} onChange={sendImage} className="hidden" />
          <button onClick={() => fileInputRef.current?.click()} className="text-slate-400 border border-slate-600 px-2 rounded">+</button>
          <input value={text} onChange={(e) => setText(e.target.value)} onKeyDown={(e) => e.key === 'Enter' && sendChat()} onPaste={handlePaste} placeholder="メッセージ...（画像を貼り付けできます）" className="flex-1 bg-slate-800 border border-slate-600 rounded px-2 py-1 text-sm outline-none" />
          <button onClick={sendChat} className="bg-indigo-600 px-3 py-1 rounded text-xs font-bold">送信</button>
        </div>
      )}
      {modalImage && (
        <div className="fixed inset-0 bg-black/80 flex items-center justify-center z-50" onClick={() => setModalImage(null)}>
          <img src={modalImage} className="max-w-[90%] max-h-[90%] object-contain" />
        </div>
      )}
    </div>
  );
}

export function ReactionController({ setReactions }: { setReactions: any }) {
  const room = useRoomContext();
  const { localParticipant } = useLocalParticipant();
  const sendReaction = (emoji: string) => {
    setReactions((prev: any) => ({ ...prev, [localParticipant.identity]: emoji }));
    setTimeout(() => setReactions((prev: any) => { const next = { ...prev }; delete next[localParticipant.identity]; return next; }), 3000);
    room.localParticipant.publishData(new TextEncoder().encode(JSON.stringify({ type: 'REACTION', emoji, senderId: localParticipant.identity })), { reliable: true });
  };
  return <div className="flex flex-wrap justify-center gap-2 sm:gap-4">{REACTION_EMOJIS.map((e) => <button key={e} onClick={() => sendReaction(e)} className="text-2xl hover:scale-125 transition-transform bg-slate-800 p-2 rounded-full">{e}</button>)}</div>;
}

// space は loader から親が受け取って渡す（ホスト判定 space.user.xId のみ使用）。
export function ParticipantList({ reactions, spy, space }: { reactions: any, spy?: boolean, space: { user: { xId: string } } }) {
  const allParticipants = useParticipants();
  const room = useRoomContext();
  const { localParticipant } = useLocalParticipant();
  // スパイ（不可視）は自分自身を一覧に出さない（他人には元々見えない）。
  const participants = spy ? allParticipants.filter((p) => p.identity !== localParticipant?.identity) : allParticipants;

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

        return (
          <button
            type="button"
            key={p.sid}
            onClick={spy ? undefined : () => setTarget({ identity: p.identity, name: p.name || "参加者" })}
            title={spy ? (p.name || "参加者") : `${p.name || "参加者"} さんにリアクションを送る`}
            className={`p-2 rounded-xl flex flex-col items-center border transition-colors ${spy ? "cursor-default" : "cursor-pointer"} ${p.isSpeaking ? "bg-slate-800 border-emerald-500" : "bg-slate-800/40 border-slate-700 hover:border-indigo-500 hover:bg-slate-800"}`}
          >
            <div className="relative">
              <img src={profileImageUrl} className="w-12 h-12 rounded-full object-cover" alt="" />

              {/* ホストの王冠 */}
              {isHost && <CheckBadgeIconSolid className="absolute -top-2 -left-2 w-5 h-5 text-amber-400 z-10" aria-label="ホスト" />}

              {/* リアクション */}
              {reactions[p.identity] && <div className="absolute -top-3 -right-3 text-2xl animate-bounce z-20">{reactions[p.identity]}</div>}

              {/* マイク状態 */}
              <div className={`absolute -bottom-1 -right-1 w-4 h-4 rounded-full border-2 border-slate-900 ${p.isMicrophoneEnabled ? "bg-emerald-500" : "bg-rose-500"}`} />
            </div>
            <p className="text-[10px] truncate w-full text-center mt-2 font-bold">{p.name}</p>
          </button>
        );
      })}

      {/* 🎉 名指しリアクションのモーダル：絵文字をタップすると対象者にトースト通知が届く */}
      {target && (
        <div className="fixed inset-0 bg-black/70 z-50 flex items-center justify-center p-4" onClick={() => setTarget(null)}>
          <div className="bg-slate-800 border border-slate-700 rounded-2xl p-5 w-full max-w-sm shadow-2xl" onClick={(e) => e.stopPropagation()}>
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
                  className="text-2xl bg-slate-900/60 hover:bg-slate-700 rounded-lg p-2 transition-transform hover:scale-110 active:scale-95"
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
