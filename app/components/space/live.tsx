// app/components/space/live.tsx
//
// スペース画面の「ライブルーム」系コンポーネント（LiveKit のコンテキスト/データチャネルに
// 依存する部分）。ルート本体（spaces.$id.tsx）から切り出したもの。挙動は変えていない
// （移設＋import＋props 型付けのみ。ParticipantList は space を loader 直読みから prop 受け取りへ）。

import * as React from "react";
import { useFetcher } from "react-router";
import { useParticipants, useLocalParticipant, useRoomContext, useAudioPlayback, useConnectionState, useTracks, VideoTrack } from "@livekit/components-react";
import { ConnectionState, ParticipantEvent, Track, VideoPreset, VideoQuality, getBrowser } from "livekit-client";
import { EyeIcon, XMarkIcon, MicrophoneIcon, MusicalNoteIcon, PlayIcon, StopIcon, FaceSmileIcon, SpeakerWaveIcon, SpeakerXMarkIcon, NoSymbolIcon, ComputerDesktopIcon, ArrowsPointingOutIcon, ArrowsPointingInIcon, ChevronDownIcon, ChevronUpIcon } from "@heroicons/react/24/outline";
// バッジのように小さく置くものは塗りのほうが形が読めるので solid を使う。
import { CheckBadgeIcon as CheckBadgeIconSolid, MicrophoneIcon as MicrophoneIconSolid, MoonIcon as MoonIconSolid } from "@heroicons/react/24/solid";
import { useAlert } from "~/components/alert";
import { isAdminIdentity, ADMIN_DISPLAY_NAME } from "~/utils/participants";
import { compareMessages, makeMsgId } from "~/utils/message-format";
import { playTone, startBgm, stopBgm, syncBgm, isBgmPlaying, unlockAudio, setAudioSessionType, startBackgroundKeepAlive, resumeBackgroundAudio, setMediaSessionResumeHandler, BGM_TRACK_OPTIONS, type BgmTrackId } from "~/components/space/audio";
import {
  prepareChatImage, splitIntoChunks, isValidImageChunk, isValidHistoryChunk, isImageDataUrl, buildHistoryPayload, withTimeout,
  ChatImageError, IMAGE_RECEIVE_TIMEOUT_MS, MAX_CONCURRENT_IMAGE_RECEIVES, CHUNK_SEND_TIMEOUT_MS, HISTORY_CHUNK_SIZE,
  type PreparedChatImage,
} from "~/utils/chat-transfer";
import { Avatar } from "~/components/avatar";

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

// 🔈 「音声を聞く」ボタン本体。クリックハンドラの中で room.startAudio() を呼ぶのが肝。
// startAudio() は自動再生ブロックの解錠（attach 済み要素の unmute と play）を行う LiveKit 公式の
// 手順で、クリックハンドラ内（ジェスチャの同期文脈）で呼ぶのが iOS 系含め最も確実。
// かつて webAudioMix 使用時に「ボタンを押しても無音」事案が起きたのはこの呼び出しが
// 無かったため。webAudioMix 自体はエコー事案で撤去済みだが、要素再生でも解錠は必要なので残す。
// ※ このボタンは LiveKitRoom の内側に置くこと（room コンテキストが必要）。
export function StartListeningButton({ onStarted, title }: { onStarted: () => void; title?: string }) {
  const room = useRoomContext();
  return (
    <button
      onClick={() => {
        // 接続前でも安全（AudioContext の生成と resume だけが走る）。
        // 失敗しても overlay は閉じる：以後は AudioPlaybackGuard が復帰ボタンを出す。
        room.startAudio().catch(() => { /* AudioPlaybackGuard に委ねる */ });
        // BGM・通知音用の共有 AudioContext もこのジェスチャの中で解錠しておく。
        // （BGM の開始は effect＝ジェスチャ外で届くため、iOS 系はここで解錠しないと無音になる）
        unlockAudio();
        // 📱 スマホ: 聴くだけの参加をスリープ中でも鳴らし続けるための2点セット
        // （音声セッション種別の明示＋キープアライブのループ）。ジェスチャの中で開始する必要がある。
        setAudioSessionType(false);
        startBackgroundKeepAlive(title);
        onStarted();
      }}
      className="w-full inline-flex items-center justify-center gap-2 bg-indigo-600 hover:bg-indigo-500 py-4 rounded-xl font-bold transition-all text-lg"
    >
      <SpeakerWaveIcon className="w-6 h-6 shrink-0" aria-hidden="true" />音声を聞く
    </button>
  );
}

// 🔇 再生ブロックからの復帰導線。「音声を聞く」を押した後に再生不可へ落ちた場合
// （resume 失敗・タブ復帰・モバイルの音声割り込みなど）に画面下部へボタンを出し、
// タップ（＝新しいユーザー操作）で startAudio を呼び直す。正常時は何も描画しない。
export function AudioPlaybackGuard({ started }: { started: boolean }) {
  const room = useRoomContext();
  const { canPlayAudio, startAudio } = useAudioPlayback(room);
  if (!started || canPlayAudio) return null;
  return (
    <button
      type="button"
      onClick={() => { startAudio().catch(() => { /* 次のタップで再試行 */ }); }}
      className="fixed bottom-4 left-1/2 -translate-x-1/2 z-50 inline-flex items-center gap-2 bg-rose-600 hover:bg-rose-500 text-white text-sm font-bold px-4 py-3 rounded-full shadow-2xl animate-pulse"
    >
      <SpeakerXMarkIcon className="w-5 h-5 shrink-0" aria-hidden="true" />
      音声が停止しています。タップして再開
    </button>
  );
}

// 📱 スリープ・バックグラウンド聴取対策の番人。
//  - 音声セッション種別を実際のマイク状態に追従させる（ONの瞬間は AudioController が
//    ジェスチャ内で先に切り替えるが、OFFに戻したときや他経路の変更はここが拾う）。
//    判定は isMicrophoneEnabled ではなく「マイクのトラックが生きているか」で行う:
//    LiveKit は既定でミュートしてもマイクを掴んだままなので、ミュート中に "playback" を
//    宣言すると録音を伴う前提の iOS のエコーキャンセラが外れ、話し始めた瞬間に
//    スピーカーの音が相手へ回り込む（拡声器のように聞こえる）。
//  - スリープ・タブ復帰時に通話音声とキープアライブを鳴らし直す。iOS は音声セッションの
//    割り込み後に audio 要素を paused のまま放置することがあり、その場合 LiveKit の
//    canPlayAudio は true のままなので AudioPlaybackGuard も出ない＝復帰手段が無くなる。
//  - ⚠️ 「BGM は聞こえるのに声だけ聞こえない」に効く3手。BGM は AudioContext での合成なので
//    割り込みを越えて鳴り続けるが、通話音声は LiveKit が DOM に置く audio 要素の再生であり、
//    止められたら誰かが鳴らし直さないと戻らない（＝BGM だけが聞こえる状態になる）:
//    ① 要素の pause を拾って即座に play をやり直す（画面に戻るのを待たない）
//    ② 接続確立（＝再接続直後を含む）でも鳴らし直す（要素が作り直されているため）
//    ③ ロック画面/通知パネルの再生ボタンからも復帰させる（画面を開けない場面の救済）
// ⚠️ キープアライブの停止はここでは行わない。再接続では LiveKitRoom の key を進めて
//    サブツリーを作り直すため、ここで止めるとキープアライブが道連れになる。再開は
//    「音声を聞く」クリックの中でしか行わない（＝二度と張り直されない）ので、スリープ明けに
//    繋ぎ直した後の次のスリープで再び無音に落ちる。停止は部屋の外（画面を離れるとき）で行う。
export function BackgroundListeningKeeper() {
  const room = useRoomContext();
  const { microphoneTrack } = useLocalParticipant();
  const micTrackLive = microphoneTrack?.track?.mediaStreamTrack?.readyState === "live";
  React.useEffect(() => { setAudioSessionType(micTrackLive); }, [micTrackLive]);

  React.useEffect(() => {
    if (!room) return;
    const resume = () => {
      if (document.visibilityState !== "visible") return;
      resumeBackgroundAudio();
      // startAudio() は attach 済みの全要素の unmute と play をやり直す。
      // 失敗したときは AudioPlaybackGuard が復帰ボタンを出す（＝次のタップで再試行）。
      room.startAudio().catch(() => { /* AudioPlaybackGuard に委ねる */ });
    };
    document.addEventListener("visibilitychange", resume);
    window.addEventListener("pageshow", resume);
    window.addEventListener("focus", resume);
    return () => {
      document.removeEventListener("visibilitychange", resume);
      window.removeEventListener("pageshow", resume);
      window.removeEventListener("focus", resume);
    };
  }, [room]);

  // 🎛 ロック画面・通知パネルの再生ボタンからも戻せるようにする（画面を開けない場面の救済）。
  React.useEffect(() => {
    if (!room) return;
    setMediaSessionResumeHandler(() => { room.startAudio().catch(() => { /* 次の操作で再試行 */ }); });
    return () => setMediaSessionResumeHandler(null);
  }, [room]);

  // 🔊 通話音声の要素が止められたら、その場で鳴らし直す（＝画面に戻るのを待たない）。
  // BGM は AudioContext で合成しているので割り込みを越えて鳴り続けるが、通話音声は audio 要素の
  // 再生なので paused のまま取り残されると「BGM だけ聞こえる」状態になる。
  // pause はバブルしないのでキャプチャで拾う。キープアライブの要素は DOM に付けていないため
  // ここには飛んでこない（＝取り違えない）。
  React.useEffect(() => {
    if (!room) return;
    let lastTryMs = 0;
    const onPause = (e: Event) => {
      const el = e.target;
      if (!(el instanceof HTMLMediaElement) || el.ended) return;
      const now = Date.now();
      if (now - lastTryMs < 2000) return; // 「再生失敗 → pause → 再試行」の往復を避ける
      lastTryMs = now;
      el.play().catch(() => { room.startAudio().catch(() => { /* AudioPlaybackGuard に委ねる */ }); });
    };
    document.addEventListener("pause", onPause, true);
    return () => document.removeEventListener("pause", onPause, true);
  }, [room]);

  // 🔁 接続が確立したら鳴らし直す。バックグラウンド中の再接続では audio 要素が作り直されており、
  // 画面に戻るまで無音のままになることがある（visibilitychange 頼みでは間に合わない）。
  const connectionState = useConnectionState();
  React.useEffect(() => {
    if (connectionState !== ConnectionState.Connected) return;
    resumeBackgroundAudio();
    room.startAudio().catch(() => { /* 未解錠なら入室オーバーレイ／AudioPlaybackGuard に委ねる */ });
  }, [connectionState, room]);

  return null;
}

// 🔌 接続状態の見張り。繋がった／繋がっていないを親に知らせる（自動リトライ回数の戻しと、
// 接続失敗（onError）を「回線断」と見なしてよいかの判定に使う）。
// room.state を直接読むと LiveKit 側の状態変化ではこのコンポーネントが再レンダーされず、
// 親が別の理由で再描画するまで気づけないため、購読してくれる useConnectionState を使う。
export function ConnectionWatcher({ onConnectedChange }: { onConnectedChange: (connected: boolean) => void }) {
  const state = useConnectionState();
  React.useEffect(() => { onConnectedChange(state === ConnectionState.Connected); }, [state, onConnectedChange]);
  return null;
}

// LiveKit から切断された事実だけを親に通知する。切断後の遷移先はサーバ状態の再検証で決める（親側）。
// 😴 スリープ状態の申告。自分の participant attributes に sleeping を立て、
// 全参加者の一覧に💤を出す（attributes は途中入室者にも自動で届く）。
//
// 判定は「画面が見えない状態（visibilitychange の hidden）が SLEEP_AFTER_HIDDEN_MS 続いたら
// スリープとみなす」遅延方式。hidden はタブ切替や別アプリの一瞬の確認でも起きるため、
// 即時に付けると誤検知だらけになる。しきい値を置くことで「ロック/スリープして放置」だけを拾う。
// （Idle Detection API なら画面ロックを直接検知できるが、権限プロンプトが必要なので不採用）
//
// 深いスリープでタブごと凍結した場合は接続自体が切れて退室扱いになるため、このバッジの
// 守備範囲は「接続が生きている間だけ」。この画面は通話音声が動いておりタブのタイマーは
// 凍結されないので、hidden 中でもこのしきい値タイマーは動く。
// 再接続すると attributes は新しいセッションで空に戻るので、connected でも現状を送り直す。
const SLEEP_AFTER_HIDDEN_MS = 60_000;
export function SleepReporter() {
  const room = useRoomContext();
  React.useEffect(() => {
    let timer: ReturnType<typeof setTimeout> | null = null;
    let sleeping = false;
    const send = () => {
      if (room.state !== ConnectionState.Connected) return;
      // 空文字を送るとその属性は削除される（= バッジが消える）。
      room.localParticipant.setAttributes({ sleeping: sleeping ? "1" : "" }).catch(() => {
        /* 属性が送れなくても通話は継続 */
      });
    };
    const onVisibility = () => {
      if (document.visibilityState === "hidden") {
        if (timer || sleeping) return;
        timer = setTimeout(() => {
          timer = null;
          sleeping = true;
          send();
        }, SLEEP_AFTER_HIDDEN_MS);
      } else {
        if (timer) {
          clearTimeout(timer);
          timer = null;
        }
        if (sleeping) {
          sleeping = false;
          send();
        }
      }
    };
    onVisibility(); // マウント時点で既に hidden ならタイマーを開始する
    send(); // 接続直後の現状申告（再接続で attributes が空に戻った直後も含む）
    document.addEventListener("visibilitychange", onVisibility);
    room.on("connected", send);
    return () => {
      if (timer) clearTimeout(timer);
      document.removeEventListener("visibilitychange", onVisibility);
      room.off("connected", send);
    };
  }, [room]);
  return null;
}

// 参加者の sleeping 属性を購読する。attributes の変化は再レンダリングを起こさないので、
// AttributesChanged を自前で購読して state に写す。
type ParticipantLike = { attributes?: Record<string, string>; on: any; off: any };
function useSleeping(p: ParticipantLike) {
  const [sleeping, setSleeping] = React.useState(p.attributes?.sleeping === "1");
  React.useEffect(() => {
    const update = () => setSleeping(p.attributes?.sleeping === "1");
    update();
    p.on(ParticipantEvent.AttributesChanged, update);
    return () => { p.off(ParticipantEvent.AttributesChanged, update); };
  }, [p]);
  return sleeping;
}

// 🌙 スリープ中の参加者のアイコンに掛ける暗いオーバーレイ。
// 絵文字（💤）は青系でグレーの上では沈むため、色を選べる SVG の月アイコンを琥珀色で置く
// （暗所でも読める色は「明るい暖色」。マイクの emerald・音量の amber と同じ系統のトーン）。
// 参加者一覧の map の中はコンポーネントではないため、フックはここに閉じ込める。
function SleepBadge({ participant }: { participant: ParticipantLike }) {
  const sleeping = useSleeping(participant);
  if (!sleeping) return null;
  return (
    <span
      className="absolute inset-0 rounded-full bg-slate-950/75 flex items-center justify-center z-10"
      title="スリープ中（画面から離れています）"
      aria-label="スリープ中"
    >
      <MoonIconSolid className="w-6 h-6 text-amber-300 drop-shadow-[0_0_4px_rgba(0,0,0,0.9)]" aria-hidden="true" />
    </span>
  );
}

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

export function RoomContextWrapper({ setMessages, messages, spy, customEmojis }: any) {
  const room = useRoomContext();
  const { localParticipant } = useLocalParticipant();
  return <ChatBox messages={messages} setMessages={setMessages} room={room} localParticipant={localParticipant} spy={spy} customEmojis={customEmojis} />
}

// 💬 チャットメッセージへのリアクション（Slack風）。
// メッセージオブジェクトの reactions（絵文字キー → 付けたユーザー配列）に1件適用する。
// add は同一ユーザーの重複を許さず（先に自分の分を除いてから積む＝冪等）、remove は自分の分だけ外す。
// 0人になった絵文字キーは消して空チップを残さない。絵文字キーは Unicode 絵文字そのもの、
// またはカスタム絵文字の ":name:"。reactions はメッセージと一緒に履歴同期（HISTORY_CHUNK）へ載る。
type ChatReactionUser = { id: string; name: string };
function applyChatReaction(m: any, emoji: string, user: ChatReactionUser, op: "add" | "remove") {
  const reactions: Record<string, ChatReactionUser[]> = { ...(m.reactions ?? {}) };
  const users = (reactions[emoji] ?? []).filter((u) => u.id !== user.id);
  if (op === "add") users.push(user);
  if (users.length === 0) delete reactions[emoji];
  else reactions[emoji] = users;
  return { ...m, reactions };
}

// 組み立て中の受信画像。parts は index 位置に入れ、received が total に達したら完成とみなす。
// 「最後の index が届いたら完成」では、1つでも欠けたまま完成扱いになって壊れた画像になり、
// 逆に最後の index を落とすと永久に「受信中...」で固まる（＝大きい画像で実際に起きた事故）。
// timer は「続きが来ない転送」を打ち切るための番人。
type ImageAssembly = { total: number; received: number; parts: string[]; timer: ReturnType<typeof setTimeout> | null };

export function RoomEventListener({ setMessages, messagesRef, showReaction, setToasts }: any) {
  const room = useRoomContext();
  const chunksRef = React.useRef<Record<string, ImageAssembly>>({});
  const historyRef = React.useRef<{ total: number; received: number; parts: string[] } | null>(null);
  const syncTimeoutRef = React.useRef<NodeJS.Timeout | null>(null);
  // 履歴リクエストは接続後に一度だけ。入退室の自己申告で messages が非空になっても取得がスキップされないよう、
  // メッセージ件数ではなく「要求済みか」で判定する。
  const requestedHistoryRef = React.useRef(false);

  const requestHistory = React.useCallback(() => {
    if (room.localParticipant?.publishData) {
      room.localParticipant.publishData(new TextEncoder().encode(JSON.stringify({ type: 'REQUEST_HISTORY' })), { reliable: true })
        .catch(() => { /* 失敗しても他の参加者の発言で追いつける（syncing は5秒で解除される） */ });
    }
  }, [room]);

  // 受信できなかった画像は「受信中...」のままにせず、失敗として畳む（組み立て中の破片も捨てる）。
  const failImage = React.useCallback((id: string) => {
    const entry = chunksRef.current[id];
    if (entry?.timer) clearTimeout(entry.timer);
    delete chunksRef.current[id];
    setMessages((prev: any[]) => {
      const next = prev.map((m: any) => m.id === id ? { ...m, isPending: false, isFailed: true, text: "画像を受信できませんでした" } : m);
      messagesRef.current = next;
      return next;
    });
  }, [setMessages, messagesRef]);

  // 履歴の応答。1チャンクずつ await して送信バッファの空きを待つ（まとめて投げると
  // データチャネルが壊れ、以後この端末はチャットを送受信できなくなる）。
  const respondHistory = React.useCallback(async (requesterId?: string) => {
    if (!room.localParticipant?.publishData) return;
    if (!messagesRef.current?.length) return;
    const jsonStr = buildHistoryPayload(messagesRef.current);
    const total = Math.ceil(jsonStr.length / HISTORY_CHUNK_SIZE);
    if (total === 0) return;
    // 履歴はリクエストした本人にだけ返す。ブロードキャストすると、既存参加者全員の
    // 一覧が他人のスナップショットで上書きされ、直近発言が消える原因になる。
    const opts = requesterId ? { reliable: true as const, destinationIdentities: [requesterId] } : { reliable: true as const };
    for (let i = 0; i < total; i++) {
      const payload = { type: 'HISTORY_CHUNK', index: i, total, chunk: jsonStr.substring(i * HISTORY_CHUNK_SIZE, (i + 1) * HISTORY_CHUNK_SIZE) };
      await withTimeout(
        room.localParticipant.publishData(new TextEncoder().encode(JSON.stringify(payload)), opts),
        CHUNK_SEND_TIMEOUT_MS,
        "history chunk send timeout",
      );
    }
  }, [room, messagesRef]);

  // 画面を離れるときに、組み立て途中の画像の打ち切りタイマーを片付ける。
  React.useEffect(() => () => {
    for (const entry of Object.values(chunksRef.current)) if (entry.timer) clearTimeout(entry.timer);
    chunksRef.current = {};
  }, []);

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

        if (data.type === 'CHAT_REACTION') {
          // メッセージへのリアクション（トグル）。絵文字キーはテキスト描画（未登録の :name: は文字のまま）
          // なので任意文字列でも安全だが、異常値だけは弾いておく。
          if (typeof data.emoji !== "string" || !data.emoji || data.emoji.length > 64) return;
          if (data.op !== "add" && data.op !== "remove") return;
          const user = { id: participant?.identity || data.userId || "unknown", name: data.userName || participant?.name || "誰か" };
          setMessages((prev: any[]) => {
            const next = prev.map((m: any) => m.id === data.msgId ? applyChatReaction(m, data.emoji, user, data.op) : m);
            messagesRef.current = next;
            return next;
          });
          return;
        }

        if (data.type === 'IMAGE_CHUNK') {
          if (data.sender === room.localParticipant?.name) return;
          if (!isValidImageChunk(data)) return; // 壊れた index/total で穴埋めが狂うのを防ぐ
          const store = chunksRef.current;
          let entry = store[data.id];
          if (!entry) {
            // 完成済み・削除済みの画像に対する再送は無視する（同じ id の行が二重に増えるのを防ぐ）。
            if (messagesRef.current?.some((m: any) => m.id === data.id)) return;
            if (Object.keys(store).length >= MAX_CONCURRENT_IMAGE_RECEIVES) return;
            entry = store[data.id] = { total: data.total, received: 0, parts: new Array(data.total), timer: null };
            setMessages((prev: any[]) => {
              const next = [...prev, { id: data.id, sender: data.sender, timestamp: data.timestamp, isPending: true }].sort(compareMessages);
              messagesRef.current = next;
              return next;
            });
          }
          if (entry.total !== data.total) return; // 途中で total が変わるのは異常
          if (entry.parts[data.index] === undefined) {
            entry.parts[data.index] = data.chunk;
            entry.received += 1;
          }
          // 続きが来ないまま放置しない（「画像を受信中...」で永久に固まるのを防ぐ）。
          // チャンクが届くたびに測り直すので、遅い回線でも進んでいる限り打ち切られない。
          if (entry.timer) clearTimeout(entry.timer);
          entry.timer = setTimeout(() => failImage(data.id), IMAGE_RECEIVE_TIMEOUT_MS);
          if (entry.received < entry.total) return;

          clearTimeout(entry.timer);
          delete store[data.id];
          const fullImage = entry.parts.join('');
          if (!isImageDataUrl(fullImage)) { failImage(data.id); return; }
          setMessages((prev: any[]) => {
            const next = prev.map(m => m.id === data.id ? { ...m, image: fullImage, isPending: false } : m);
            messagesRef.current = next;
            return next;
          });
          return;
        }

        if (data.type === 'HISTORY_CHUNK') {
          if (!isValidHistoryChunk(data)) return;
          let h = historyRef.current;
          // total が変わったら別の応答なので作り直す（前の受信途中は捨てる）。
          if (!h || h.total !== data.total) h = historyRef.current = { total: data.total, received: 0, parts: new Array(data.total) };
          if (h.parts[data.index] === undefined) {
            h.parts[data.index] = data.chunk;
            h.received += 1;
          }
          if (h.received < h.total) return; // 全部揃ってから組み立てる（最後の index 頼みにしない）
          historyRef.current = null;
          let fullHistory: any[] = [];
          try {
            const parsed = JSON.parse(h.parts.join(''));
            if (Array.isArray(parsed)) fullHistory = parsed;
          } catch { /* 壊れた履歴は捨てる（手元の表示はそのまま使う） */ }
          // 全置換すると、履歴取得後～適用の間に増えた自分の発言や、複数人からの
          // 履歴応答で古いスナップショットに巻き戻り、直前のコメントが消える。
          // → id で名寄せマージし（手元の状態を優先して削除/画像確定を保持）、timestamp順に整列。
          if (fullHistory.length > 0) {
            setMessages((prev: any[]) => {
              const byId = new Map<any, any>();
              for (const m of fullHistory) byId.set(m.id, m);
              for (const m of prev) byId.set(m.id, m);
              const next = Array.from(byId.values()).sort(compareMessages);
              messagesRef.current = next;
              return next;
            });
          }
          window.dispatchEvent(new CustomEvent("sync-status", { detail: { syncing: false } }));
          if (syncTimeoutRef.current) clearTimeout(syncTimeoutRef.current);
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
          respondHistory(participant?.identity).catch((e) => console.error("履歴の送信に失敗", e));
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
  }, [room, room.state, setMessages, messagesRef, showReaction, setToasts, requestHistory, respondHistory, failImage]);

  return null;
}

export function ChatBox({ messages, setMessages, room, localParticipant, spy, customEmojis }: { messages: any[], setMessages: any, room: any, localParticipant: any, spy?: boolean, customEmojis?: Array<{ name: string; src: string }> }) {
  const [text, setText] = React.useState("");
  const [modalImage, setModalImage] = React.useState<string | null>(null);
  const [isSyncing, setIsSyncing] = React.useState(false);
  const [showEmojiPicker, setShowEmojiPicker] = React.useState(false);
  const fileInputRef = React.useRef<HTMLInputElement>(null);
  const textInputRef = React.useRef<HTMLInputElement>(null);
  const scrollRef = React.useRef<HTMLDivElement>(null);
  const myName = localParticipant?.name || "Unknown";
  const showAlert = useAlert();

  // カスタム絵文字の対応表（loader から渡された一覧。:name: → 画像URL）。
  const emojiMap = React.useMemo(() => new Map((customEmojis ?? []).map((e) => [e.name, e.src])), [customEmojis]);

  // :name: を登録済みのカスタム絵文字画像に展開する。未登録のコードは文字のまま残す（Slackと同じ）。
  // メッセージ本文はデータチャネル上ずっとプレーンテキストなので、絵文字を知らない参加者にも壊れず届く。
  const renderCustomEmojis = (part: string, keyBase: string) => {
    const pieces = part.split(/(:[a-z0-9_-]{1,32}:)/g);
    if (pieces.length === 1) return part;
    return pieces.map((p, i) => {
      const m = p.match(/^:([a-z0-9_-]{1,32}):$/);
      const src = m ? emojiMap.get(m[1]) : undefined;
      if (!src) return p;
      return <img key={`${keyBase}-${i}`} src={src} alt={p} title={p} className="inline-block h-5 w-5 object-contain align-text-bottom mx-0.5" />;
    });
  };

  // URLをリンクに、:name: をカスタム絵文字に変換するためのヘルパー関数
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
      return renderCustomEmojis(part, String(index));
    });
  };

  // 🙂 メッセージへのリアクション（Slack風）。id は表示名でなく LiveKit identity（xId）を使い、
  // 同名参加者がいても自分の分だけを正しくトグルできるようにする。
  const myId = localParticipant?.identity || myName;
  const [reactTarget, setReactTarget] = React.useState<string | null>(null);

  // 👀 「誰が押したか」の一覧。PC はチップの title（ホバー）で読めるが、スマホにはホバーが
  // 無いので長押しで開く。チップは狭くて名前を並べる余地がないため、他の詳細表示（参加者
  // モーダルなど）と同じくモーダルで見せる（チャット欄は overflow-y-auto なので、中に
  // 吹き出しを置くと切れてしまう）。
  // 保持するのは「どのメッセージのどの絵文字か」だけ。名前は開いている間も messages から
  // 引き直すので、表示中に誰かが付け外ししてもその場で追随する。
  const [reactionUsers, setReactionUsers] = React.useState<{ msgId: string; emoji: string } | null>(null);
  const reactionUserList: ChatReactionUser[] = reactionUsers
    ? (messages.find((m) => m.id === reactionUsers.msgId)?.reactions?.[reactionUsers.emoji] ?? [])
    : [];
  // 長押し判定。発火したら直後の click（＝トグル）は捨てる。指を動かした（スクロール）・
  // 離した場合は取り消す。マウスは従来どおりホバーの title で読めるので touch/pen だけを見る。
  const longPress = React.useRef<{ timer: ReturnType<typeof setTimeout> | null; fired: boolean }>({ timer: null, fired: false });
  const cancelLongPress = () => {
    if (longPress.current.timer) clearTimeout(longPress.current.timer);
    longPress.current.timer = null;
  };
  const startLongPress = (e: React.PointerEvent, msgId: string, emoji: string) => {
    if (e.pointerType === "mouse") return;
    cancelLongPress();
    longPress.current.fired = false;
    longPress.current.timer = setTimeout(() => {
      longPress.current.fired = true;
      // 指を離す前にモーダルが指の下に出るため、そのまま長押し選択が続いて「コピペ待ち」の
      // 見た目になる。開く時点で選択を解除し、モーダル側も select-none にしておく。
      try { window.getSelection()?.removeAllRanges(); } catch { /* 解除できなくても表示は続ける */ }
      setReactionUsers({ msgId, emoji });
    }, 450);
  };
  React.useEffect(() => cancelLongPress, []);

  // 同じ絵文字をもう一度押すと外れる（トグル）。自分の画面に即時反映してから配信する。
  const toggleMsgReaction = (msgId: string, emoji: string) => {
    if (!room?.localParticipant?.publishData) return;
    const msg = messages.find((m) => m.id === msgId);
    if (!msg || msg.isDeleted || msg.isPending || msg.isFailed || msg.isSending) return;
    const op: "add" | "remove" = msg.reactions?.[emoji]?.some((u: any) => u.id === myId) ? "remove" : "add";
    setMessages((prev: any[]) => prev.map((m: any) => m.id === msgId ? applyChatReaction(m, emoji, { id: myId, name: myName }, op) : m));
    // publishData は Promise を返す（送信バッファが空くまで待つ）。await しない呼び出しは
    // catch を付けないと unhandled rejection になるので、失敗は握って握りっぱなしにしない。
    room.localParticipant.publishData(new TextEncoder().encode(JSON.stringify({ type: 'CHAT_REACTION', msgId, emoji, userId: myId, userName: myName, op })), { reliable: true })
      .catch((e: unknown) => console.error("リアクションの送信に失敗", e));
  };

  // リアクションチップの絵文字表示：カスタム絵文字（:name:）は画像、Unicode 絵文字は文字のまま。
  // どちらも font-size で明示する（チップの text-[10px] を継承すると画像より小さくなる）。
  // カスタムは 19px、文字絵文字は 15px：絵文字フォントの字面は指定サイズいっぱいに描かれるため、
  // 同じ値だと画像（余白を含む正方形）より大きく見えてしまう。
  const renderEmojiKey = (key: string) => {
    const m = key.match(/^:([a-z0-9_-]{1,32}):$/);
    const src = m ? emojiMap.get(m[1]) : undefined;
    if (src) return <img src={src} alt={key} title={key} className="inline-block h-[19px] w-[19px] object-contain" />;
    return <span className="font-emoji text-[15px] leading-none">{key}</span>;
  };

  // 🙋 カスタム絵文字の登録申請（一般ユーザー → 管理者）。ピッカー内のフォームから
  // /emoji/request へ multipart POST する。ショートコードの最終決定は管理者。
  const emojiRequestFetcher = useFetcher<{ ok?: boolean; error?: string }>();
  const requestFileRef = React.useRef<HTMLInputElement>(null);
  const [requestName, setRequestName] = React.useState("");
  const requestBusy = emojiRequestFetcher.state !== "idle";
  const submitEmojiRequest = () => {
    const file = requestFileRef.current?.files?.[0];
    if (!file) return;
    const fd = new FormData();
    fd.set("file", file);
    fd.set("suggestedName", requestName.trim().toLowerCase());
    emojiRequestFetcher.submit(fd, { method: "post", action: "/emoji/request", encType: "multipart/form-data" });
  };
  // 申請が受理されたらフォームを空に戻す。
  React.useEffect(() => {
    if (emojiRequestFetcher.state === "idle" && emojiRequestFetcher.data?.ok) {
      if (requestFileRef.current) requestFileRef.current.value = "";
      setRequestName("");
    }
  }, [emojiRequestFetcher.state, emojiRequestFetcher.data]);

  // ピッカーで選んだ絵文字のショートコードを、カーソル位置に挿入する。
  const insertEmojiCode = (name: string) => {
    const code = `:${name}:`;
    const el = textInputRef.current;
    const start = el?.selectionStart ?? text.length;
    const end = el?.selectionEnd ?? text.length;
    setText(text.slice(0, start) + code + text.slice(end));
    setShowEmojiPicker(false);
    // モーダルを閉じたあと入力欄へフォーカスを返し、挿入した直後にカーソルを置く。
    requestAnimationFrame(() => {
      el?.focus();
      el?.setSelectionRange(start + code.length, start + code.length);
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
    room.localParticipant.publishData(new TextEncoder().encode(JSON.stringify({ type: 'CHAT', ...msg })), { reliable: true })
      .catch((e: unknown) => console.error("メッセージの送信に失敗", e));
    setText("");
  };

  // 🖼 1枚の画像をチャットに流す（ファイル選択・クリップボード貼り付けで共通）。
  // ⚠️ 大きい画像をそのまま一気に publishData すると、データチャネルの送信バッファが溢れて
  //    チャネル自体が壊れ、以後この端末はチャットの送受信ができなくなる（受け手も「画像を受信中...」
  //    のまま固まる）。なので次の3点を必ず守る:
  //      ① 送る前に上限まで縮小する（prepareChatImage）
  //      ② 1チャンクずつ await する。publishData は送信バッファが空くまで待つので、これが背圧になる
  //      ③ 失敗しても投げっぱなしにせず、自分の画面に失敗を出して打ち切る
  //    複数枚を貼り付けたときも 1 枚ずつ直列に流す（同時に流すと ② の効果が薄れる）。
  const sendQueueRef = React.useRef<Promise<void>>(Promise.resolve());
  const sendImageFile = (file: File) => {
    if (!file || !room?.localParticipant?.publishData) return;
    sendQueueRef.current = sendQueueRef.current
      .then(() => publishImage(file))
      .catch((e) => { console.error("画像の送信に失敗", e); });
  };

  const publishImage = async (file: File) => {
    let prepared: PreparedChatImage;
    try {
      prepared = await prepareChatImage(file);
    } catch (e) {
      showAlert(e instanceof ChatImageError ? e.message : "画像を読み込めませんでした。別の画像でお試しください。", { variant: "error" });
      return;
    }
    const id = makeMsgId();
    const timestamp = new Date().toISOString();
    const chunks = splitIntoChunks(prepared.dataUrl);
    // 自分の画面には先に出す（送信完了を待たない）。送信中はその旨を添える。
    setMessages((prev: any) => [...prev, { id, sender: myName, timestamp, image: prepared.dataUrl, isSending: true }].sort(compareMessages));
    try {
      for (let i = 0; i < chunks.length; i++) {
        const payload = { type: 'IMAGE_CHUNK', id, index: i, total: chunks.length, chunk: chunks[i], sender: myName, timestamp };
        await withTimeout(
          room.localParticipant.publishData(new TextEncoder().encode(JSON.stringify(payload)), { reliable: true }),
          CHUNK_SEND_TIMEOUT_MS,
          "image chunk send timeout",
        );
      }
      setMessages((prev: any) => prev.map((m: any) => m.id === id ? { ...m, isSending: false } : m));
      if (prepared.animationDropped) {
        showAlert("サイズが大きかったため縮小して送信しました（アニメーションは静止画になります）。");
      }
    } catch (e) {
      setMessages((prev: any) => prev.map((m: any) => m.id === id ? { ...m, image: undefined, isSending: false, isFailed: true, text: "画像を送信できませんでした" } : m));
      showAlert("画像を送信できませんでした。通信状況を確認して、もう一度お試しください。", { variant: "error" });
      throw e;
    }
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
    room.localParticipant.publishData(new TextEncoder().encode(JSON.stringify({ type: 'DELETE_CHAT', id })), { reliable: true })
      .catch((e: unknown) => console.error("削除の送信に失敗", e));
  };

  return (
    <div className="bg-slate-900 rounded-lg p-3 border border-slate-700">
      {/* 本文は 14px（＝入力欄の text-sm と揃う）。高さは 15.5rem（旧 12rem の約1.3倍）。 */}
      <div ref={scrollRef} className="h-62 overflow-y-auto space-y-2 mb-3 text-sm pr-2 relative">
        {isSyncing ? (
          <div className="h-full flex items-center justify-center text-slate-500 italic animate-pulse">履歴を読み込み中...</div>
        ) : (
          messages.filter((m) => !m.kind || m.kind === "chat").map((m) => (
            <div key={m.id} className="wrap-break-word">
              <span className="text-indigo-400 font-bold">{m.sender === myName ? "自分" : m.sender}:</span>
              {m.isDeleted ? <span className="text-rose-500 ml-1 italic">削除されました</span> : (
                <>
                  {/* 送受信に失敗した画像は「受信中...」で固めず、失敗として畳む（本文に理由が入っている）。 */}
                  {m.isFailed ? (
                    <span className="text-rose-400 ml-1 italic">{m.text || "画像を受信できませんでした"}</span>
                  ) : m.isPending ? (
                    <span className="text-amber-500 ml-1 italic">画像を受信中...</span>
                  ) : m.image ? (
                    <button onClick={() => setModalImage(m.image)} className="text-indigo-300 ml-1 underline">画像を見る</button>
                  ) : (
                    <span className="text-slate-200 ml-1">{renderTextWithLinks(String(m.text ?? ""))}</span>
                  )}
                  {m.isSending && <span className="text-amber-500 ml-1 italic text-[11px]">送信中…</span>}
                  {m.sender === myName && !m.isPending && <button onClick={() => deleteChat(m.id)} className="ml-2 text-[10px] text-slate-500 hover:text-rose-400 underline">削除</button>}
                </>
              )}
              <span className="text-slate-500 text-[10px] ml-1">{m.timestamp ? new Date(m.timestamp).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }) : ""}</span>
              {/* リアクション追加ボタン（管理者の確認入室では送信系UIは出さない） */}
              {!spy && !m.isDeleted && !m.isPending && !m.isFailed && !m.isSending && (
                <button type="button" onClick={() => setReactTarget(m.id)} className="ml-1.5 text-slate-500 hover:text-indigo-300 align-middle" aria-label="リアクションをつける">
                  <FaceSmileIcon className="w-3.5 h-3.5 inline" aria-hidden="true" />
                </button>
              )}
              {/* リアクションチップ：人数付き。自分が付けたものは強調され、タップで外れる（Slack風）。
                  誰が押したかは PC はホバー（title）、スマホは長押しでモーダル表示。 */}
              {!m.isDeleted && m.reactions && Object.keys(m.reactions).length > 0 && (
                <div className="flex flex-wrap gap-1 mt-1">
                  {Object.entries(m.reactions as Record<string, Array<{ id: string; name: string }>>).map(([emoji, users]) => (
                    <button
                      key={emoji}
                      type="button"
                      onClick={() => {
                        // 長押しで一覧を出した直後の click はトグルにしない。
                        if (longPress.current.fired) { longPress.current.fired = false; return; }
                        if (!spy) toggleMsgReaction(m.id, emoji);
                      }}
                      onPointerDown={(e) => startLongPress(e, m.id, emoji)}
                      onPointerUp={cancelLongPress}
                      onPointerLeave={cancelLongPress}
                      onPointerCancel={cancelLongPress}
                      // 長押しで OS の選択・共有メニューが割り込むのを防ぐ。
                      onContextMenu={(e) => e.preventDefault()}
                      title={users.map((u) => u.name).join("、")}
                      aria-label={`${emoji} ${users.length}人。長押しで押した人を表示`}
                      className={`inline-flex items-center gap-1 px-1.5 py-0.5 rounded-full border text-[10px] leading-none transition-colors select-none [-webkit-touch-callout:none] ${
                        users.some((u) => u.id === myId)
                          ? "bg-indigo-900/60 border-indigo-500 text-indigo-200"
                          : "bg-slate-800 border-slate-600 text-slate-300 hover:border-slate-400"
                      } ${spy ? "cursor-default" : ""}`}
                    >
                      {renderEmojiKey(emoji)}
                      <span>{users.length}</span>
                    </button>
                  ))}
                </div>
              )}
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
          <button onClick={() => setShowEmojiPicker(true)} className="shrink-0 text-slate-400 border border-slate-600 px-2.5 py-2 rounded" aria-label="カスタム絵文字を挿入"><FaceSmileIcon className="w-4 h-4" aria-hidden="true" /></button>
          <input ref={textInputRef} value={text} onChange={(e) => setText(e.target.value)} onKeyDown={(e) => e.key === 'Enter' && sendChat()} onPaste={handlePaste} placeholder="メッセージ...（画像を貼り付けできます）" className="flex-1 min-w-0 bg-slate-800 border border-slate-600 rounded px-2 py-1 text-sm outline-none" />
          <button onClick={sendChat} className="shrink-0 bg-indigo-600 px-3 py-1 rounded text-xs font-bold">送信</button>
        </div>
      )}
      {/* 🙂 カスタム絵文字ピッカー：タップで :name: をカーソル位置に挿入する。手打ちの :name: も同様に展開される。 */}
      {showEmojiPicker && (
        <div className="fixed inset-0 bg-black/70 z-50 flex items-center justify-center p-4" onClick={() => setShowEmojiPicker(false)}>
          <div className="bg-slate-800 border border-slate-700 rounded-2xl p-5 w-full max-w-sm max-h-[85dvh] overflow-y-auto shadow-2xl" onClick={(e) => e.stopPropagation()}>
            <div className="flex items-center justify-between mb-4 gap-2">
              <h3 className="text-sm font-bold text-slate-200">カスタム絵文字</h3>
              <button type="button" onClick={() => setShowEmojiPicker(false)} className="text-slate-400 hover:text-white shrink-0" aria-label="閉じる"><XMarkIcon className="w-4 h-4" aria-hidden="true" /></button>
            </div>
            {emojiMap.size === 0 ? (
              <p className="text-xs text-slate-500">カスタム絵文字はまだありません。下のフォームから追加を申請できます。</p>
            ) : (
              <div className="grid grid-cols-5 gap-2">
                {(customEmojis ?? []).map((e) => (
                  <button
                    key={e.name}
                    type="button"
                    onClick={() => insertEmojiCode(e.name)}
                    title={`:${e.name}:`}
                    className="bg-slate-900/60 hover:bg-slate-700 rounded-lg p-2 transition-transform hover:scale-110 active:scale-95 flex items-center justify-center"
                  >
                    <img src={e.src} alt={`:${e.name}:`} className="w-7 h-7 object-contain" />
                  </button>
                ))}
              </div>
            )}

            {/* 🙋 登録申請フォーム。画像は管理者が審査し、ショートコードも管理者が最終決定する */}
            <div className="mt-4 pt-4 border-t border-slate-700">
              <p className="text-xs font-bold text-slate-400 mb-1">新しい絵文字を申請</p>
              <p className="text-[11px] text-slate-500 mb-2">
                GIF / PNG / WebP / JPEG（256KBまで）。管理者が審査し、ショートコードは管理者が決定します。
              </p>
              <div className="flex flex-col gap-2">
                <input
                  type="file"
                  accept="image/gif,image/png,image/webp,image/jpeg"
                  ref={requestFileRef}
                  className="w-full text-xs text-slate-400 file:mr-2 file:px-2.5 file:py-1.5 file:rounded file:border-0 file:bg-slate-700 file:text-slate-200 file:text-[11px] file:font-bold hover:file:bg-slate-600 file:cursor-pointer"
                />
                <div className="flex gap-2">
                  <input
                    value={requestName}
                    onChange={(e) => setRequestName(e.target.value)}
                    placeholder="希望ショートコード（任意）"
                    autoComplete="off"
                    className="flex-1 min-w-0 bg-slate-900/60 border border-slate-600 rounded px-2 py-1.5 text-xs font-mono outline-none focus:border-indigo-500"
                  />
                  <button
                    type="button"
                    onClick={submitEmojiRequest}
                    disabled={requestBusy}
                    className="shrink-0 bg-indigo-600 hover:bg-indigo-500 disabled:opacity-50 px-3 py-1.5 rounded text-xs font-bold transition-colors"
                  >
                    {requestBusy ? "送信中..." : "申請"}
                  </button>
                </div>
                {emojiRequestFetcher.data?.error && <p className="text-[11px] text-rose-400">{emojiRequestFetcher.data.error}</p>}
                {emojiRequestFetcher.data?.ok && <p className="text-[11px] text-emerald-400">申請しました。管理者の承認をお待ちください。</p>}
              </div>
            </div>
          </div>
        </div>
      )}
      {/* 💬 メッセージへのリアクションのピッカー：定型の絵文字＋カスタム絵文字から選ぶ。
          既に付けている絵文字を選ぶと外れる（トグル）。 */}
      {reactTarget && (
        <div className="fixed inset-0 bg-black/70 z-50 flex items-center justify-center p-4" onClick={() => setReactTarget(null)}>
          <div className="bg-slate-800 border border-slate-700 rounded-2xl p-5 w-full max-w-sm max-h-[85dvh] overflow-y-auto shadow-2xl" onClick={(e) => e.stopPropagation()}>
            <div className="flex items-center justify-between mb-4 gap-2">
              <h3 className="text-sm font-bold text-slate-200">メッセージにリアクション</h3>
              <button type="button" onClick={() => setReactTarget(null)} className="text-slate-400 hover:text-white shrink-0" aria-label="閉じる"><XMarkIcon className="w-4 h-4" aria-hidden="true" /></button>
            </div>
            <div className="grid grid-cols-5 gap-2">
              {REACTION_EMOJIS.map((e) => (
                <button
                  key={e}
                  type="button"
                  onClick={() => { toggleMsgReaction(reactTarget, e); setReactTarget(null); }}
                  className="font-emoji text-2xl bg-slate-900/60 hover:bg-slate-700 rounded-lg p-2 transition-transform hover:scale-110 active:scale-95"
                >
                  {e}
                </button>
              ))}
              {(customEmojis ?? []).map((e) => (
                <button
                  key={e.name}
                  type="button"
                  onClick={() => { toggleMsgReaction(reactTarget, `:${e.name}:`); setReactTarget(null); }}
                  title={`:${e.name}:`}
                  className="bg-slate-900/60 hover:bg-slate-700 rounded-lg p-2 transition-transform hover:scale-110 active:scale-95 flex items-center justify-center"
                >
                  {/* 通常絵文字（text-2xl=24px）と同じ大きさに揃える */}
                  <img src={e.src} alt={`:${e.name}:`} className="w-6 h-6 object-contain" />
                </button>
              ))}
            </div>
          </div>
        </div>
      )}
      {/* 👀 リアクションを押した人の一覧（チップの長押しで開く。ホバーの無いスマホ向け）。
          指を離す前に指の下へ出るので、長押し選択がそのまま乗り移らないよう選択不可にする。 */}
      {reactionUsers && (
        <div className="fixed inset-0 bg-black/70 z-50 flex items-center justify-center p-4 select-none [-webkit-touch-callout:none]" onClick={() => setReactionUsers(null)}>
          <div className="bg-slate-800 border border-slate-700 rounded-2xl p-5 w-full max-w-xs max-h-[85dvh] overflow-y-auto shadow-2xl" onClick={(e) => e.stopPropagation()}>
            <div className="flex items-center justify-between mb-3 gap-2">
              <h3 className="flex items-center gap-1.5 text-sm font-bold text-slate-200 min-w-0">
                {renderEmojiKey(reactionUsers.emoji)}
                <span className="truncate">を押した人（{reactionUserList.length}）</span>
              </h3>
              <button type="button" onClick={() => setReactionUsers(null)} className="text-slate-400 hover:text-white shrink-0" aria-label="閉じる"><XMarkIcon className="w-4 h-4" aria-hidden="true" /></button>
            </div>
            {reactionUserList.length === 0 ? (
              <p className="text-xs text-slate-500 italic">このリアクションは外されました。</p>
            ) : (
              <ul className="space-y-1.5">
                {reactionUserList.map((u) => (
                  <li key={u.id} className={`text-xs truncate ${u.id === myId ? "text-indigo-300 font-bold" : "text-slate-300"}`}>
                    {u.id === myId ? `${u.name}（自分）` : u.name}
                  </li>
                ))}
              </ul>
            )}
          </div>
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
    room.localParticipant.publishData(new TextEncoder().encode(JSON.stringify({ type: 'REACTION', emoji, senderId: localParticipant.identity })), { reliable: true })
      .catch((e: unknown) => console.error("リアクションの送信に失敗", e));
  };
  return <div className="flex flex-wrap justify-center gap-1.5 sm:gap-4">{REACTION_EMOJIS.map((e) => <button key={e} onClick={() => sendReaction(e)} className="font-emoji text-xl sm:text-2xl hover:scale-125 transition-transform bg-slate-800 p-1.5 sm:p-2 rounded-full">{e}</button>)}</div>;
}

// 🎵 BGM の状態はサーバ（Space.bgmStartedAt）が唯一の真実。持たせるのは「ホストが流しているか」
// という意思だけで、会話中の中断は各端末が手元で判断する（useBgmSuspended）。
//  - null = ホストが止めている、値あり = その時刻を基準に流している。部屋の作成時に自動 ON（サーバ側で now が入る）。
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

// 🔇 BGM の一時中断（手元だけの判断・サーバへは何も送らない）。
// 誰かがマイクを ON にしている間は黙らせ、全員がミュートに戻ったら鳴らし直す。
// 🖥 画面配信中も同様に黙らせる（配信されている画面の音声に BGM が重なるのを防ぐ。
//    音声を含まない画面共有でも、そのときの参加者の関心は画面にあるので一律で止める）。
//  - サーバの bgmStartedAt は「ホストが BGM を流しているか」という意思だけを持たせる。
//    会話中の中断でこれを null にしてしまうと、全員がミュートに戻っても再開できない
//    （ホストが押し直すまで無音になる）。なので中断は各端末の内側だけで行う。
//  - 参加者のマイク状態は LiveKit 経由で全員が同じものを見ているので、各端末が同じ判断を
//    すれば足並みは揃う（「誰が代表してサーバへ反映するか」の調整も不要になる）。
//  - 再生位置は常にサーバの bgmStartedAt 基準なので、再開しても全員が同じ小節に揃う。
// 管理者の確認入室（聴取専用）はマイクを持たないので判定から外す。
function useBgmSuspended(): boolean {
  const room = useRoomContext();
  const participants = useParticipants();
  const anyMicOn = participants.some((p) => p.isMicrophoneEnabled && !isAdminIdentity(p.identity));
  // 画面配信はホストしか行えない（トークンで制限）ので、送り主を絞らずに「誰かが流しているか」で判定できる。
  // useParticipants はトラックの公開/解除でも更新されるため、開始・停止に追随する。
  const anyScreenShare = participants.some((p) => p.isScreenShareEnabled);
  const shouldSuspend = anyMicOn || anyScreenShare;
  const [suspended, setSuspended] = React.useState(shouldSuspend);
  React.useEffect(() => { setSuspended(shouldSuspend); }, [shouldSuspend]);

  // 実際に声が出たときも中断する（マイク ON 検知の取りこぼしに対する保険）。
  // 解除は上の「全員ミュート」に任せる：発話が止まっただけで戻すと、話の合間で鳴り出してうるさい。
  React.useEffect(() => {
    if (!room) return;
    const onSpeakers = (speakers: unknown[]) => { if (speakers.length > 0) setSuspended(true); };
    room.on("activeSpeakersChanged", onSpeakers);
    return () => { room.off("activeSpeakersChanged", onSpeakers); };
  }, [room]);

  return suspended;
}

// 全参加者（管理者の確認入室も含む）に置く、BGM のサーバ状態への追従係。表示は持たない。
// 会話中の中断・全員ミュートでの再開は useBgmSuspended に任せ、ここは「サーバの意思 ∧ 中断していない」
// を再生に落とすだけ。
export function BgmSync({ startedAtMs, serverNowMs, trackId }: { startedAtMs: number | null; serverNowMs: number; trackId: BgmTrackId }) {
  const room = useRoomContext();
  const suspended = useBgmSuspended();

  // クライアント時計 → サーバ時計の補正値。loader が返るたびに測り直す（転送遅延ぶんの誤差は許容）。
  React.useEffect(() => { _bgmClock.offsetMs = serverNowMs - Date.now(); }, [serverNowMs]);

  // サーバ状態への追従。再検証のたびに走り、途中入室は途中の位置から、ずれていれば合わせ直す。
  // 中断が解けたときもここが走り（suspended が依存にある）、そのときの正しい位置から鳴り出す。
  React.useEffect(() => {
    if (startedAtMs == null || suspended) { stopBgm(); return; }
    if (startedAtMs <= _bgmLocalStop.atServerMs) return; // ホストの手元停止より古い開始情報（反映待ちの間の残像）
    const elapsedSec = (bgmServerNow() - startedAtMs) / 1000;
    // syncBgm は曲違いの掛け替えとズレ補正の両方を面倒みる。
    if (isBgmPlaying()) syncBgm(trackId, elapsedSec);
    else startBgm(trackId, elapsedSec);
  }, [startedAtMs, serverNowMs, trackId, suspended]);

  // 退出・アンマウント時は手元の再生を止める（部屋の状態はサーバに残る）。
  React.useEffect(() => {
    if (!room) return;
    room.on("disconnected", stopBgm);
    return () => { room.off("disconnected", stopBgm); };
  }, [room]);
  React.useEffect(() => () => { stopBgm(); }, []);

  return null;
}

// 🎵 BGM が流れていることを示す小さなバッジ（全参加者向け）。ホスト以外は操作パネルを
// 持たないので、これが「いま BGM が鳴っている」ことの視覚的な手がかりになる。
// 会話中の中断ぶんも隠す（＝聞こえているものと表示を一致させる。全員ミュートで戻る）。
export function BgmIndicator({ startedAtMs, trackId }: { startedAtMs: number | null; trackId: BgmTrackId }) {
  const suspended = useBgmSuspended();
  if (startedAtMs == null || suspended) return null;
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

  const suspended = useBgmSuspended();
  // ボタンが映すのは「ホストが流しているか」（＝サーバの意思）。会話中の中断はここに混ぜず
  // 「一時停止中」として別に見せる：中断を「停止中」と出すと、押し直しても鳴らないので混乱する。
  // 表示は 楽観値（送信中の intent）→ サーバ値 の順で決める。
  const optimistic = fetcher.formData?.get("intent") as string | undefined;
  const playing = optimistic ? optimistic === "bgm-start" : startedAtMs != null;
  // いま実際に音が出ているか（会話中は出ていない）。
  const audible = playing && !suspended;

  // 開始（曲の掛け替えを含む）。手元は即鳴らし、開始時刻・曲はサーバが記録して他の端末が追従する。
  const start = (track: BgmTrackId) => {
    stopBgm(); // 再生中の掛け替えでは前の曲を止めてから
    // 会話中は鳴らさない（全員ミュートに戻った時点で BgmSync が正しい位置から鳴らし直す）。
    if (!suspended) startBgm(track, 0);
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
        {!playing ? (
          <span className="text-[10px] font-bold text-slate-500 bg-slate-700/40 px-2 py-0.5 rounded-full">停止中</span>
        ) : audible ? (
          <span className="inline-flex items-center gap-1.5 text-[10px] font-bold text-emerald-300 bg-emerald-500/10 border border-emerald-500/20 px-2 py-0.5 rounded-full">
            <span className="w-1.5 h-1.5 rounded-full bg-emerald-400 animate-pulse" aria-hidden="true" />
            再生中
          </span>
        ) : (
          <span className="text-[10px] font-bold text-amber-200 bg-amber-500/10 border border-amber-500/20 px-2 py-0.5 rounded-full">会話・画面配信中は一時停止</span>
        )}
      </div>
      <p className="text-xs text-slate-400 mt-0.5 mb-3">
        曲を参加者全員にループ再生します。誰かが話し始めたとき・画面配信中は自動で一時停止し、それが終わると再開します（停止するまで続きます）。
      </p>

      {/* 曲の選択（カード型ラジオ）。再生中に別の曲を選ぶとその場で掛け替わる。 */}
      <div role="radiogroup" aria-label="BGMの曲を選ぶ" className="space-y-2">
        {BGM_TRACK_OPTIONS.map((o) => {
          const isSelected = selected === o.id;
          const isPlayingThis = audible && trackId === o.id;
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
          管理者は発言・チャット・リアクションを行わず、音声・チャット・画面配信の確認のみを行います。参加人数には数えられません。
        </span>
      </span>
    </div>
  );
}

// 🖥 画面配信（画面共有）— ホストだけが流せる。
//
// 権限はサーバ側（createJoinToken の canPublishSources）で担保している。非ホストのトークンには
// SCREEN_SHARE が入っていないので、クライアントを改造しても LiveKit が公開を拒否する。
// ここは「ホストの画面にだけ操作 UI を出す」「全員に映像を見せる」という表示側の担当。
//
// ⚠️ 音声の経路には手を出さない。画面の音声（タブ音声など）は LiveKit が
// ScreenShareAudio トラックとして流し、既に置いてある RoomAudioRenderer が audio 要素で
// 鳴らす（マイク音声と同じ経路＝AEC の参照に入る。BGM のような WebAudio 合成は挟まない）。
// 受信音量も RemoteParticipant.setVolume（useSpeakerVolumes）がそのまま効く。

// 🖥 配信画質のプリセット（＝ホストが送る映像の上限）。
//
// 画面共有では「文字の読みやすさ（解像度・輪郭のくっきりさ）」と「動きのなめらかさ（fps）」が
// 同じ帯域を取り合うので、どちらを優先するかはホストに選ばせるしかない（自動では決められない）。
//  - contentHint はブラウザのエンコーダへの指示（W3C mst-content-hint）。'text' / 'detail' は
//    輪郭を保つ＝文字が滲まない、'motion' はコマ数を保つ＝動きが途切れない。
//  - maxBitrate は上限にすぎない（中身が静止していれば実際はこれを大きく下回る）。
//
// 🪜 lowerLayers = simulcast の下の段（＝視聴者の回線が細いとき SFU が落とす先）。原寸を含めず
// 低い順に書く（livekit-client が原寸を最上段として足す）。**明示しないと既定では
// computeDefaultScreenShareSimulcastPresets が半分の解像度を1段作るだけ**で、少しでも帯域が
// 足りない視聴者はいきなり原寸→半分へ落ちる。1080p から 540p への落差は文字が読めなくなる
// レベルなので、間に 720p を挟んで段差を埋める。
// ビットレートは livekit-client と同じ考え方（原寸 ÷ 縮小率²）で置く。
export type ScreenShareQualityId = "text" | "balanced" | "motion" | "light";
export const SCREEN_SHARE_QUALITY_OPTIONS = [
  { id: "text",     label: "文字重視", description: "コードや資料の共有",   width: 1920, height: 1080, fps: 5,  maxBitrate: 1_500_000, contentHint: "text",
    lowerLayers: [{ width: 960, height: 540, maxBitrate: 375_000 }, { width: 1280, height: 720, maxBitrate: 670_000 }] },
  { id: "balanced", label: "バランス", description: "ふだんはこれ",         width: 1920, height: 1080, fps: 15, maxBitrate: 2_500_000, contentHint: "detail",
    lowerLayers: [{ width: 960, height: 540, maxBitrate: 625_000 }, { width: 1280, height: 720, maxBitrate: 1_100_000 }] },
  { id: "motion",   label: "動き重視", description: "動画やデモの共有",     width: 1280, height: 720,  fps: 30, maxBitrate: 2_500_000, contentHint: "motion",
    lowerLayers: [{ width: 640, height: 360, maxBitrate: 625_000 }, { width: 960, height: 540, maxBitrate: 1_100_000 }] },
  // 軽量は原寸自体が細いので中間段を作らない（600kbps を3分割しても どの段も使い物にならない）。
  { id: "light",    label: "軽量",     description: "回線が細いとき",       width: 1280, height: 720,  fps: 5,  maxBitrate: 600_000,   contentHint: "text",
    lowerLayers: [{ width: 640, height: 360, maxBitrate: 150_000 }] },
] as const satisfies ReadonlyArray<{
  id: ScreenShareQualityId; label: string; description: string;
  width: number; height: number; fps: number; maxBitrate: number;
  contentHint: "text" | "detail" | "motion";
  lowerLayers: ReadonlyArray<{ width: number; height: number; maxBitrate: number }>;
}>;
type ScreenShareQualityOption = (typeof SCREEN_SHARE_QUALITY_OPTIONS)[number];

const DEFAULT_SCREEN_SHARE_QUALITY: ScreenShareQualityId = "balanced";
const SCREEN_SHARE_QUALITY_KEY = "screenShareQuality";
const screenShareQualityOption = (id: ScreenShareQualityId): ScreenShareQualityOption =>
  SCREEN_SHARE_QUALITY_OPTIONS.find((o) => o.id === id) ?? SCREEN_SHARE_QUALITY_OPTIONS[1];

// 画質の好みはこのブラウザだけに保存する（配信のたびに選び直させない）。サーバへは送らない：
// これは「送信のエンコード設定」であって部屋の状態ではなく、参加者が知る必要もない。
// 読み込みは必ずマウント後（SSR に localStorage は無く、初期描画で分岐すると不一致になる）。
function useStoredChoice<T extends string>(key: string, fallback: T, isValid: (v: string) => v is T) {
  const [value, setValue] = React.useState<T>(fallback);
  React.useEffect(() => {
    try {
      const v = localStorage.getItem(key);
      if (v !== null && isValid(v)) setValue(v);
    } catch { /* プライベートモード等では既定値のまま */ }
  }, [key]);
  const choose = React.useCallback((v: T) => {
    setValue(v);
    try { localStorage.setItem(key, v); } catch { /* 保存できなくても動作は継続 */ }
  }, [key]);
  return [value, choose] as const;
}
const isScreenShareQualityId = (v: string): v is ScreenShareQualityId =>
  SCREEN_SHARE_QUALITY_OPTIONS.some((o) => o.id === v);

// 配信中のトラックに画質を反映する。⚠️ getDisplayMedia は必ずピッカーを出すので、配信中の
// 変更で撮り直し（setScreenShareEnabled のやり直し）はしない。代わりに既にあるトラックへ
//   ・contentHint の書き換え（エンコーダへの指示。即時反映）
//   ・applyConstraints（キャプチャの解像度・fps の上限）
// を当てる。ビットレート上限（screenShareEncoding）は公開時にしか渡せないので、これだけは
// 次回の配信開始まで持ち越す（fps を絞れば実効ビットレートは下がるので実用上の影響は小さい）。
// 戻り値 = 解像度・fps まで反映できたか（false ならブラウザが applyConstraints を拒否した）。
async function applyScreenShareQualityToLiveTrack(
  localParticipant: ReturnType<typeof useLocalParticipant>["localParticipant"],
  q: ScreenShareQualityOption,
): Promise<boolean> {
  const mst = localParticipant.getTrackPublication(Track.Source.ScreenShare)?.videoTrack?.mediaStreamTrack;
  if (!mst) return false;
  mst.contentHint = q.contentHint;
  try {
    await mst.applyConstraints({ width: { max: q.width }, height: { max: q.height }, frameRate: { max: q.fps } });
    return true;
  } catch {
    return false;
  }
}

// 🖥 受信画質（＝視聴する人が手元で選ぶ）。配信側の画質とは役割が別で、
// こちらは「自分の通信量・バッテリーをどこまで使うか」の設定。他の参加者には影響しない。
// さらに落としたいときは「隠す」で受信そのものを止められる（＝高 → 低 → 停止の3段）。
type ReceiveQuality = "high" | "low";
const RECEIVE_QUALITY_KEY = "screenShareReceiveQuality";
const isReceiveQuality = (v: string): v is ReceiveQuality => v === "high" || v === "low";

// ⚠️ 段の値をハードコードしてはいけない。どの rid が存在するかは配信画質のプリセット次第で
// 変わる（lowerLayers を2つ渡すプリセットは q/h/f の3段、軽量は q/f の2段）。かつては
// 既定任せで2段しかなく、VideoQuality.HIGH を渡すと最上位へ丸められず低い段に張り付いて
// 「配信側は綺麗なのに視聴側だけ画質が低い」状態になった（実際にこれで踏んだ）。
// → publication が広告しているレイヤーから最高・最低を採る。段が1つしかない
//   （simulcast が効いていない）ときは選ばせない。
// なお中間段（3段のときの h）は SFU の自動降格の落とし所として効くだけで、UI では選ばせない。
function screenShareLayerQualities(publication: unknown): { high: VideoQuality; low: VideoQuality } | null {
  const layers = (publication as { trackInfo?: { layers?: Array<{ quality: number }> } } | undefined)?.trackInfo?.layers;
  if (!layers) return null;
  const qualities = layers
    .map((l) => l.quality)
    .filter((q) => q === VideoQuality.LOW || q === VideoQuality.MEDIUM || q === VideoQuality.HIGH);
  if (qualities.length < 2) return null;
  return { high: Math.max(...qualities) as VideoQuality, low: Math.min(...qualities) as VideoQuality };
}

// いま流れている画面のトラック。配信できるのは部屋で1人だけなので、見つかった最初の1本を返す。
//
// ⚠️ 「1人だけ」を担保しているのはここではなくサーバ側（Space.screenSharerId の枠と、
//   それに応じた LiveKit の canPublishSources）。ここで identity を絞る必要はもう無い
//   ——絞ってしまうと、枠を持っている参加者の画面が誰にも映らなくなる。
//   ただし万一2本流れた場合に表示が飛び回らないよう、identity 順で安定させる。
//
// onlySubscribed:false ＝ 購読していない間も publication を見失わない。これは折りたたみ中の
// 購読解除（下記）と噛み合わせるために必要で、見失うと「畳む → トラックが消える → 表示ごと
// 消える → 購読が戻る」の往復になってしまう。「配信中か」は publication の有無で判定し、
// 「映像が届いているか」は publication.track の有無で判定する。
function useActiveScreenShare() {
  const tracks = useTracks([Track.Source.ScreenShare], { onlySubscribed: false });
  return [...tracks].sort((a, b) => a.participant.identity.localeCompare(b.participant.identity))[0];
}

// 🖥 画面配信中を示す小さなバッジ（LIVE / BGM バッジの隣に並べる）。
// 映像を折りたたんでいる・下までスクロールしていない参加者への手がかりになる。
export function ScreenShareIndicator() {
  const track = useActiveScreenShare();
  if (!track) return null;
  return (
    <span
      role="status"
      className="inline-flex items-center gap-1.5 text-[10px] font-bold text-sky-300 bg-sky-500/10 border border-sky-500/20 px-2 py-0.5 rounded-full min-w-0"
    >
      <ComputerDesktopIcon className="w-3.5 h-3.5 shrink-0 animate-pulse" aria-hidden="true" />
      <span className="truncate">画面配信中</span>
    </span>
  );
}

// 🖥 画面配信の表示（全参加者・ホスト自身のプレビューも兼ねる）。誰も流していなければ何も出さない。
//
// レスポンシブの方針:
//  - 横幅は常に親いっぱい。高さは 16:9 を基準にしつつ `max-h-[70svh]` で上限を切る
//    （スマホの横向きで映像だけが画面を埋め、チャットや退出導線に届かなくなるのを防ぐ）。
//    はみ出しぶんは object-contain の黒帯で受ける（＝映像は絶対に切り取らない）。
//  - 小さい画面では文字を読むのがつらいので、全画面ボタンを用意する。div の全画面に対応しない
//    iOS Safari では video 要素の独自 API（webkitEnterFullscreen）へ落とす。
//  - 音声だけ聞きたい人（通信量・バッテリー）のために折りたたみを付ける。畳んでいる間は映像の
//    購読自体を切るので実際に通信が止まる（＝ただ隠すだけにしない）。画面の音声は別トラック
//    なので鳴り続ける。
//  - ほかの作業をしながら見たい人のために PiP（ピクチャーインピクチャー）を付ける。全画面と違い
//    ブラウザ／タブを離れても small window が残るので、資料を見ながら手を動かす用途に効く。
//    ⚠️ 折りたたみと同時には成立しない（畳む＝購読を切るので PiP の映像が死ぬ）。PiP 中は
//    折りたたみボタンを出さない。
export function ScreenShareView() {
  const track = useActiveScreenShare();
  // 配信者の表示名はトラックの持ち主から取る（ホストとは限らないため loader からは渡せない）。
  const sharerName = track?.participant.name || track?.participant.identity || "";
  const boxRef = React.useRef<HTMLDivElement>(null);
  const [collapsed, setCollapsed] = React.useState(false);
  const [isFullscreen, setIsFullscreen] = React.useState(false);
  const [canFullscreen, setCanFullscreen] = React.useState(false);
  const [isPip, setIsPip] = React.useState(false);
  const [canPip, setCanPip] = React.useState(false);

  // 折りたたみ中は購読を切る（通信量・バッテリーの節約）。ホスト自身の配信は購読の概念が無い
  // ローカル publication なので、setSubscribed を持つリモートのときだけ効かせる。
  const publication = track?.publication;
  React.useEffect(() => {
    const pub = publication as { setSubscribed?: (subscribed: boolean) => void } | undefined;
    if (typeof pub?.setSubscribed !== "function") return;
    pub.setSubscribed(!collapsed);
  }, [publication, collapsed]);

  // 映像が実際に届いているか（購読を戻した直後は publication だけがあり track はまだ無い）。
  const hasVideo = !!track?.publication?.track;

  // 🖥 受信画質（このブラウザだけの設定）。ホスト自身のプレビューはローカル publication なので
  // setVideoQuality を持たない＝選択肢を出さない（自分が送っている画質は下のパネルで決める）。
  const [receiveQuality, setReceiveQuality] = useStoredChoice<ReceiveQuality>(RECEIVE_QUALITY_KEY, "high", isReceiveQuality);
  const remotePub = publication as { setVideoQuality?: (q: VideoQuality) => void } | undefined;
  const layerQualities = screenShareLayerQualities(publication);
  const canChooseReceiveQuality = typeof remotePub?.setVideoQuality === "function" && layerQualities !== null;
  // 「高画質」は既定のまま＝一度も下げていなければ何も送らない（既定は最上位レイヤーなので、
  // 余計な指定をしないのが一番安全）。下げたあとに戻すときだけ、実在する最上位を明示する。
  const loweredRef = React.useRef(false);
  const highQuality = layerQualities?.high;
  const lowQuality = layerQualities?.low;
  // publication が差し替わっても（ホストが配信を止めて再開しても）選んだ画質を当て直す。
  // 折りたたみ中は購読を切っているので当てる意味がなく、開いたときに改めて適用する。
  React.useEffect(() => {
    if (typeof remotePub?.setVideoQuality !== "function" || collapsed) return;
    if (highQuality === undefined || lowQuality === undefined) return; // 段が無い＝選択の意味がない
    if (receiveQuality === "low") {
      loweredRef.current = true;
      remotePub.setVideoQuality(lowQuality);
    } else if (loweredRef.current) {
      remotePub.setVideoQuality(highQuality);
    }
  }, [remotePub, receiveQuality, collapsed, highQuality, lowQuality]);

  // 全画面は ESC やブラウザ UI からも解除されるので、状態はイベントで追う（ボタン押下だけでは追えない）。
  React.useEffect(() => {
    const onChange = () => setIsFullscreen(!!document.fullscreenElement);
    document.addEventListener("fullscreenchange", onChange);
    return () => document.removeEventListener("fullscreenchange", onChange);
  }, []);

  // 全画面が使えるかは端末とブラウザ次第（iframe の許可も絡む）。押しても何も起きないボタンは
  // 出さないよう、実際に呼べる API があるかをマウント後に確かめる。
  React.useEffect(() => {
    const box = boxRef.current;
    const video = box?.querySelector("video") as (HTMLVideoElement & { webkitEnterFullscreen?: () => void }) | null;
    setCanFullscreen(
      (!!document.fullscreenEnabled && typeof box?.requestFullscreen === "function") ||
      typeof video?.webkitEnterFullscreen === "function"
    );
  }, [hasVideo, collapsed]);

  const toggleFullscreen = () => {
    if (document.fullscreenElement) { document.exitFullscreen?.(); return; }
    const box = boxRef.current;
    if (typeof box?.requestFullscreen === "function") { box.requestFullscreen().catch(() => { /* 端末が拒否したら等倍のまま */ }); return; }
    // iOS Safari: div は全画面にできないため video 要素のネイティブプレイヤーに任せる。
    const video = box?.querySelector("video") as (HTMLVideoElement & { webkitEnterFullscreen?: () => void }) | null;
    video?.webkitEnterFullscreen?.();
  };

  // 🖼 PiP（ピクチャーインピクチャー）。
  //
  // 対応は端末とブラウザでばらける（Firefox は独自 UI を持つだけで API が無い、iOS Safari は
  // 標準 API の代わりに webkitSetPresentationMode を持つ）ので、全画面と同じく「実際に呼べる
  // API があるか」をマウント後に確かめてからボタンを出す。押しても何も起きないボタンは故障に見える。
  const pipVideo = () =>
    boxRef.current?.querySelector("video") as
      | (HTMLVideoElement & { webkitSetPresentationMode?: (m: string) => void; webkitPresentationMode?: string })
      | null;

  React.useEffect(() => {
    const video = pipVideo();
    setCanPip(
      (document.pictureInPictureEnabled === true && typeof video?.requestPictureInPicture === "function" && !video.disablePictureInPicture) ||
      typeof video?.webkitSetPresentationMode === "function"
    );
  }, [hasVideo, collapsed]);

  // PiP はブラウザ側の小窓の×からも閉じられるので、状態は要素のイベントで追う。
  // ⚠️ トラックが差し替わると video 要素ごと作り直されるため、hasVideo で張り直す。
  React.useEffect(() => {
    const video = pipVideo();
    if (!video) { setIsPip(false); return; }
    const onEnter = () => setIsPip(true);
    const onLeave = () => setIsPip(false);
    video.addEventListener("enterpictureinpicture", onEnter);
    video.addEventListener("leavepictureinpicture", onLeave);
    setIsPip(document.pictureInPictureElement === video);
    return () => {
      video.removeEventListener("enterpictureinpicture", onEnter);
      video.removeEventListener("leavepictureinpicture", onLeave);
    };
  }, [hasVideo, collapsed]);

  // 配信が終わって表示ごと消えるとき、小窓だけが取り残されて死んだ映像を映し続けるのを防ぐ。
  React.useEffect(() => () => {
    if (document.pictureInPictureElement) void document.exitPictureInPicture().catch(() => { /* 既に閉じていれば何もしない */ });
  }, []);

  const togglePip = async () => {
    const video = pipVideo();
    if (!video) return;
    try {
      if (document.pictureInPictureElement) { await document.exitPictureInPicture(); return; }
      // iOS Safari: 標準 API が無く独自 API だけがある。標準があるならそちらを優先する。
      if (typeof video.requestPictureInPicture !== "function" && typeof video.webkitSetPresentationMode === "function") {
        video.webkitSetPresentationMode(video.webkitPresentationMode === "picture-in-picture" ? "inline" : "picture-in-picture");
        setIsPip(video.webkitPresentationMode === "picture-in-picture");
        return;
      }
      await video.requestPictureInPicture();
    } catch {
      // ユーザー操作が足りない・端末が拒否した等。等倍のままにするだけで、エラーは出さない。
    }
  };

  if (!track) return null;

  return (
    <section className="mb-6 rounded-xl border border-sky-800/60 bg-slate-900/60 overflow-hidden" aria-label="画面配信">
      {/* 見出し行：狭い画面では名前を truncate し、操作ボタンだけは必ず残す */}
      <div className="flex items-center gap-2 px-3 py-2 bg-sky-950/40 border-b border-sky-900/60">
        <ComputerDesktopIcon className="w-4 h-4 shrink-0 text-sky-300" aria-hidden="true" />
        <p className="min-w-0 flex-1 text-xs font-bold text-sky-100 truncate">
          {sharerName} さんが画面配信中
        </p>
        {canPip && !collapsed && hasVideo && (
          <button
            type="button"
            onClick={togglePip}
            aria-pressed={isPip}
            className="shrink-0 inline-flex items-center gap-1 text-[11px] font-bold text-sky-200 hover:text-white bg-sky-900/50 hover:bg-sky-800/60 border border-sky-800/60 px-2 py-1 rounded-lg transition-colors"
            aria-label={isPip ? "小窓表示を終了" : "小窓で見る（ピクチャーインピクチャー）"}
          >
            {/* PiP の標準的なグリフ（枠の右下に小さい枠）。heroicons に該当が無いので直接描く。 */}
            <svg className="w-3.5 h-3.5 shrink-0" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2} aria-hidden="true">
              <rect x="3" y="5" width="18" height="14" rx="2" />
              <rect x="12" y="12" width="7" height="5" rx="1" fill="currentColor" stroke="none" />
            </svg>
            <span className="hidden sm:inline">{isPip ? "小窓を終了" : "小窓"}</span>
          </button>
        )}
        {canFullscreen && !collapsed && hasVideo && (
          <button
            type="button"
            onClick={toggleFullscreen}
            className="shrink-0 inline-flex items-center gap-1 text-[11px] font-bold text-sky-200 hover:text-white bg-sky-900/50 hover:bg-sky-800/60 border border-sky-800/60 px-2 py-1 rounded-lg transition-colors"
            aria-label={isFullscreen ? "全画面を終了" : "全画面で見る"}
          >
            {isFullscreen
              ? <><ArrowsPointingInIcon className="w-3.5 h-3.5 shrink-0" aria-hidden="true" /><span className="hidden sm:inline">全画面を終了</span></>
              : <><ArrowsPointingOutIcon className="w-3.5 h-3.5 shrink-0" aria-hidden="true" /><span className="hidden sm:inline">全画面</span></>}
          </button>
        )}
        {/* ⚠️ PiP 中は折りたたませない。畳む＝購読を切るので、小窓の映像が死ぬ。 */}
        {!isPip && (
          <button
            type="button"
            onClick={() => setCollapsed((c) => !c)}
            aria-expanded={!collapsed}
            className="shrink-0 inline-flex items-center gap-1 text-[11px] font-bold text-sky-200 hover:text-white bg-sky-900/50 hover:bg-sky-800/60 border border-sky-800/60 px-2 py-1 rounded-lg transition-colors"
          >
            {collapsed
              ? <><ChevronDownIcon className="w-3.5 h-3.5 shrink-0" aria-hidden="true" />表示</>
              : <><ChevronUpIcon className="w-3.5 h-3.5 shrink-0" aria-hidden="true" />隠す</>}
          </button>
        )}
      </div>

      {collapsed ? (
        <p className="px-3 py-2 text-[11px] text-slate-400">映像を隠しています（受信も止めています。音声はそのまま聞こえています）。</p>
      ) : (
        <>
          <div
            ref={boxRef}
            className={`relative w-full bg-black ${isFullscreen ? "h-full" : "aspect-video max-h-[70svh]"}`}
          >
            {hasVideo ? (
              <VideoTrack
                trackRef={track}
                // 画面共有は文字が主役なので絶対に切り取らない（contain＝はみ出しは黒帯で受ける）。
                className="absolute inset-0 w-full h-full object-contain"
              />
            ) : (
              <p className="absolute inset-0 flex items-center justify-center text-xs text-slate-400 animate-pulse">映像を受信しています...</p>
            )}
            {/* PiP 中はブラウザが元の video を空にする（何も知らせないと「消えた」に見える）。 */}
            {isPip && (
              <p className="absolute inset-0 flex items-center justify-center gap-1.5 bg-slate-900/85 text-xs text-slate-300 text-center px-4">
                小窓で再生中です。閉じるとここに戻ります。
              </p>
            )}
          </div>
          {/* 受信画質と補足。狭い画面では縦に折り返す（ヘッダーは混み合うのでここに置く） */}
          <div className="flex flex-wrap items-center gap-x-3 gap-y-1.5 px-3 py-2">
            {canChooseReceiveQuality && (
              <div className="flex items-center gap-2 shrink-0">
                <span className="text-[10px] font-bold text-slate-400">受信画質</span>
                {/* 出すのは最上段と最下段だけ。中間段があっても手動では選ばせない
                    （手動で選ぶ動機は「通信量を抑えたい」で、それには最下段が答えになる） */}
                <div role="radiogroup" aria-label="受信画質（自分にだけ適用）" className="inline-flex rounded-lg border border-slate-600 overflow-hidden">
                  {([
                    { id: "high" as const, label: "高画質", hint: "原寸で受信します" },
                    { id: "low" as const, label: "低画質", hint: "解像度を半分に落とし通信量を抑えます" },
                  ]).map((o) => (
                    <button
                      key={o.id}
                      type="button"
                      role="radio"
                      aria-checked={receiveQuality === o.id}
                      title={o.hint}
                      onClick={() => setReceiveQuality(o.id)}
                      className={`px-2.5 py-1 text-[11px] font-bold transition-colors ${
                        receiveQuality === o.id ? "bg-sky-600 text-white" : "bg-slate-800 text-slate-300 hover:bg-slate-700"
                      }`}
                    >
                      {o.label}
                    </button>
                  ))}
                </div>
              </div>
            )}
            <p className="min-w-0 flex-1 text-[10px] text-slate-500">
              {canChooseReceiveQuality
                ? "受信画質はあなたにしか効きません（配信そのものの画質はホストが決めます）。さらに抑えたいときは「隠す」で受信を止められます。"
                : "あなたが配信している画面のプレビューです。画質は下の「画面配信」パネルで変更できます。"}
            </p>
          </div>
        </>
      )}
    </section>
  );
}

// 🖥 いま自分が画面を公開できる権限を持っているか。
//
// livekit-client は publish の直前に自分でも同じ判定をしていて（hasPermissionsToPublish）、
// 権限が無ければ getDisplayMedia のあとに 403 で落とす。つまり権限が届く前に配信を始めると
// 「ピッカーで画面を選ばせたのに失敗する」という最悪の見え方になる。開始前に必ず確認する。
// canPublishSources が空 = 制限なし（LiveKit の仕様）。
function canPublishScreenShare(p: { permissions?: { canPublishSources: number[] } }): boolean {
  const sources = p.permissions?.canPublishSources;
  if (!sources) return false;
  return sources.length === 0 || sources.map(Track.sourceFromProto).includes(Track.Source.ScreenShare);
}

// 枠の取得（サーバ）が成功しても、LiveKit の権限更新はシグナリング経由で少し遅れて届く。
// 届くまで待つ。timeout したら false（＝枠は取れたのに配信できない状態なので呼び出し側で返す）。
function waitForScreenSharePermission(
  localParticipant: ReturnType<typeof useLocalParticipant>["localParticipant"],
  timeoutMs = 5000,
): Promise<boolean> {
  if (canPublishScreenShare(localParticipant)) return Promise.resolve(true);
  return new Promise((resolve) => {
    const finish = (ok: boolean) => {
      clearTimeout(timer);
      localParticipant.off(ParticipantEvent.ParticipantPermissionsChanged, onChange);
      resolve(ok);
    };
    const onChange = () => { if (canPublishScreenShare(localParticipant)) finish(true); };
    const timer = setTimeout(() => finish(false), timeoutMs);
    localParticipant.on(ParticipantEvent.ParticipantPermissionsChanged, onChange);
  });
}

// 🖥 画面配信の操作パネル（管理者の確認入室を除く全員に出す）。
//
// 配信できるのは部屋で1人だけ。枠はサーバが持っていて（Space.screenSharerId）、枠を取れた人に
// だけ LiveKit の SCREEN_SHARE 権限が付く。したがって開始は必ず
//   claim（サーバ） → 権限の到着を待つ → getDisplayMedia + publish
// の順になる。UI で押せなくするのは親切のためであって、抑止しているのはサーバ側。
//
// - 開始は必ずユーザー操作の中で行う（getDisplayMedia はジェスチャが必要）。claim の往復を
//   挟むが、ブラウザのユーザー操作の有効期間（transient activation, 概ね5秒）に十分収まる。
// - 途中でやめた場合（ピッカーを閉じた・失敗した）は必ず枠を返す。返さないと本人が退室する
//   まで誰も配信できなくなる。
// - ブラウザ側の「共有を停止」バーで止められた場合も livekit-client がトラックの ended を拾って
//   公開を解除するので、isScreenShareEnabled が false に戻り表示は自然に追随する。枠は下の
//   effect で返す（クラッシュなどで届かない場合は LiveKit webhook 側が後始末する）。
// - 📱 スマホのブラウザ（iOS Safari / Android Chrome）は getDisplayMedia を持たないため画面配信
//   できない。押せないボタンを黙って置くと故障に見えるので、非対応であることを明示する。
//   判定は必ずマウント後（SSR に navigator は無く、初期描画で分岐するとハイドレーション不一致になる）。
export function ScreenShareController({ isHost }: { isHost: boolean }) {
  const { localParticipant, isScreenShareEnabled } = useLocalParticipant();
  const showAlert = useAlert();
  const claim = useFetcher<{ ok?: boolean; error?: string }>();
  const release = useFetcher();
  // 他の人が配信中か（＝枠が埋まっているか）。トラックの有無で見るので反映は即時。
  const active = useActiveScreenShare();
  const othersSharing = !!active && !active.participant.isLocal;
  const otherSharerName = othersSharing ? (active.participant.name || active.participant.identity) : "";
  // 何をしている最中かを持つ（null=待機）。開始/停止と画質変更を区別しないと、画質を変えた
  // だけでボタンが「停止中...」に化ける。
  const [busy, setBusy] = React.useState<null | "toggle" | "quality">(null);
  // パネルの開閉。既定は閉じる（下記 return のコメント参照）。
  const [open, setOpen] = React.useState(false);
  // null = 判定前（SSR・マウント直後）。false と区別して「非対応」表示を出さない。
  const [supported, setSupported] = React.useState<boolean | null>(null);
  React.useEffect(() => {
    setSupported(typeof navigator.mediaDevices?.getDisplayMedia === "function");
  }, []);

  // 配信画質。配信中に変えたときは撮り直さずに反映する（ピッカーを再度出さないため）。
  const [quality, setQuality] = useStoredChoice<ScreenShareQualityId>(SCREEN_SHARE_QUALITY_KEY, DEFAULT_SCREEN_SHARE_QUALITY, isScreenShareQualityId);
  // 配信中の変更がブラウザに拒否されたとき（applyConstraints 非対応）だけ、やり直しを促す。
  const [needsRestart, setNeedsRestart] = React.useState(false);

  const startShare = async (id: ScreenShareQualityId) => {
    const q = screenShareQualityOption(id);
    // ⚠️ Safari は getDisplayMedia に resolution を渡すと極端に低解像度でキャプチャされる
    //    WebKit のバグがあるため渡さない（livekit-client 自身も既定の resolution をこの条件で
    //    外している。https://bugs.webkit.org/show_bug.cgi?id=263015）。解像度は開始後の
    //    applyConstraints で合わせるので、結果は他のブラウザと揃う。
    const isSafari = getBrowser()?.name === "Safari";
    const capture = {
      contentHint: q.contentHint,
      ...(isSafari ? {} : { resolution: { width: q.width, height: q.height, frameRate: q.fps } }),
    };
    // ⚠️ screenShareSimulcastLayers は公開時にしか渡せない（配信中の画質変更では反映されない）。
    //    段の解像度は「プリセットの原寸」ではなく実際のキャプチャ実寸から縮小率が計算されるので、
    //    ホストが小さいウィンドウを共有した場合は段が潰れる（＝上下が同じ解像度になる）が、
    //    ビットレートの段としては機能するので害はない。
    const publish = {
      screenShareEncoding: { maxBitrate: q.maxBitrate, maxFramerate: q.fps },
      screenShareSimulcastLayers: q.lowerLayers.map((l) => new VideoPreset(l.width, l.height, l.maxBitrate, q.fps)),
    };
    try {
      // 画面の音声（タブ音声など）も一緒に流す。
      await localParticipant.setScreenShareEnabled(true, { ...capture, audio: true }, publish);
    } catch (e) {
      // 音声付きの取得に対応していないブラウザ（Firefox・Safari など）では映像だけで再試行する。
      // ユーザーがピッカーを閉じただけのときは再試行しない（もう一度ピッカーが出てしまう）。
      if (isDisplayMediaCancel(e)) throw e;
      await localParticipant.setScreenShareEnabled(true, { ...capture, audio: false }, publish);
    }
    // Safari だけは resolution を渡せていないので、ここで解像度・fps を合わせる。
    // ⚠️ 他のブラウザでは呼ばない。getDisplayMedia に渡した resolution で既に効いており、
    //    重ねて applyConstraints を当てるとキャプチャを余計に縮める危険があるだけ。
    if (isSafari) await applyScreenShareQualityToLiveTrack(localParticipant, q);
    setNeedsRestart(false);
  };

  // 枠を返す。「開始に失敗した」「途中でやめた」経路から明示的に呼ぶ。
  const giveBackSlot = () => { release.submit({ intent: "release-screen-share" }, { method: "post" }); };

  // 🖥 claim の結果を受けて配信を開始する。
  //   fetcher の結果はレンダーを挟まないと読めないので、クリックハンドラの中で待つことは
  //   できない。「どの画質で開始したかったか」を ref に預けてここで拾う。
  const pendingQualityRef = React.useRef<ScreenShareQualityId | null>(null);
  React.useEffect(() => {
    if (claim.state !== "idle" || !claim.data) return;
    const wanted = pendingQualityRef.current;
    if (!wanted) return; // 自分が投げた claim ではない（再マウント時の残りなど）
    pendingQualityRef.current = null;

    if (!claim.data.ok) {
      // 枠が取れなかった（他の人が配信中／入室が許可されていない等）。枠は握っていないので返さない。
      showAlert(claim.data.error ?? "画面配信を開始できませんでした。", { variant: "error" });
      setBusy(null);
      return;
    }

    void (async () => {
      try {
        if (!(await waitForScreenSharePermission(localParticipant))) {
          showAlert("配信の許可が反映されませんでした。少し待ってからもう一度お試しください。", { variant: "error" });
          giveBackSlot();
          return;
        }
        await startShare(wanted);
      } catch (e) {
        // ピッカーを閉じた／共有しなかったのはユーザー自身の操作なのでアラートは出さない。
        // ただし枠は必ず返す：握ったままだと本人が退室するまで誰も配信できなくなる。
        if (!isDisplayMediaCancel(e)) {
          showAlert("画面配信を開始できませんでした。ブラウザやOSの画面共有の許可を確認してください。", { variant: "error" });
        }
        giveBackSlot();
      } finally {
        setBusy(null);
      }
    })();
    // claim の結果だけを見て動く。startShare / localParticipant を依存に入れると
    // 毎レンダーで再実行されてしまうため、開始したい画質は上の ref 経由で渡している。
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [claim.state, claim.data]);

  // 🖥 ブラウザの「共有を停止」バーなど、このパネルを経由しない停止でも枠を返す。
  //   自分が配信していた状態から false に落ちたときだけ反応する。
  //   ⚠️ タブを閉じた・落ちた場合はここが走らないので、LiveKit webhook 側でも後始末している。
  const wasSharingRef = React.useRef(false);
  React.useEffect(() => {
    if (isScreenShareEnabled) { wasSharingRef.current = true; return; }
    if (!wasSharingRef.current) return;
    wasSharingRef.current = false;
    giveBackSlot();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isScreenShareEnabled]);

  const toggle = async () => {
    if (busy) return;
    if (isScreenShareEnabled) {
      setBusy("toggle");
      try {
        // 枠の返却は上の effect（isScreenShareEnabled の false 遷移）が担当する。
        await localParticipant.setScreenShareEnabled(false);
        setNeedsRestart(false);
      } finally {
        setBusy(null);
      }
      return;
    }
    // 開始は「枠を取る」から。権限が付くまで getDisplayMedia は呼ばない。
    setBusy("toggle");
    pendingQualityRef.current = quality;
    claim.submit({ intent: "claim-screen-share" }, { method: "post" });
  };

  // ホストによる強制解除。配信者の権限を剥がし、残っているトラックも止める。
  const forceStopOther = () => {
    if (!active) return;
    release.submit({ intent: "release-screen-share", userId: active.participant.identity }, { method: "post" });
  };

  // 画質の選択。配信していなければ次の開始時に使うだけ、配信中はその場のトラックへ反映する。
  const chooseQuality = async (id: ScreenShareQualityId) => {
    setQuality(id);
    if (!isScreenShareEnabled || busy) return;
    setBusy("quality");
    try {
      const ok = await applyScreenShareQualityToLiveTrack(localParticipant, screenShareQualityOption(id));
      setNeedsRestart(!ok);
    } finally {
      setBusy(null);
    }
  };

  return (
    <div>
      {/* 見出し行がそのまま開閉ボタン。参加者全員に出すようになって縦に長くなった（画質カード4枚）ので
          既定は閉じておく。⚠️ 状態バッジは閉じていても見えるところに置くこと——「配信中かどうか」は
          パネルを開かないと分からない、では困る（自分が流しっぱなしなのに気づけない）。 */}
      <button
        type="button"
        onClick={() => setOpen((o) => !o)}
        aria-expanded={open}
        className="w-full flex items-center justify-between gap-2 py-1 rounded hover:bg-slate-700/30 transition-colors group"
      >
        <span className="flex items-center gap-1.5 min-w-0">
          <ComputerDesktopIcon className="w-4 h-4 shrink-0 text-slate-400 group-hover:text-slate-200 transition-colors" aria-hidden="true" />
          <span className="text-sm font-bold text-white">画面配信</span>
        </span>
        <span className="flex items-center gap-2 shrink-0">
          {isScreenShareEnabled ? (
            <span className="inline-flex items-center gap-1.5 text-[10px] font-bold text-sky-300 bg-sky-500/10 border border-sky-500/20 px-2 py-0.5 rounded-full">
              <span className="w-1.5 h-1.5 rounded-full bg-sky-400 animate-pulse" aria-hidden="true" />
              配信中
            </span>
          ) : othersSharing ? (
            <span className="inline-flex items-center gap-1.5 text-[10px] font-bold text-slate-300 bg-slate-700/60 px-2 py-0.5 rounded-full max-w-[10rem]">
              <span className="truncate">{otherSharerName} さんが配信中</span>
            </span>
          ) : (
            <span className="text-[10px] font-bold text-slate-500 bg-slate-700/40 px-2 py-0.5 rounded-full">停止中</span>
          )}
          <svg className={`w-4 h-4 text-slate-400 shrink-0 transition-transform duration-200 ${open ? "rotate-180" : ""}`} fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2} aria-hidden="true">
            <path strokeLinecap="round" strokeLinejoin="round" d="M19 9l-7 7-7-7" />
          </svg>
        </span>
      </button>

      {/* 高さのアニメーションは grid-template-rows の 0fr↔1fr で行う（AccordionPanel と同じ手）。
          max-height を決め打ちすると中身の増減で頭打ちになる。 */}
      <div className={`grid transition-[grid-template-rows] duration-200 ease-out ${open ? "grid-rows-[1fr]" : "grid-rows-[0fr]"}`}>
        <div className="overflow-hidden">
      <p className="text-xs text-slate-400 mt-1 mb-3">
        あなたの画面（ウィンドウ・タブ）を参加者全員に配信します。<strong className="text-slate-300">同時に配信できるのは1人だけ</strong>で、先に始めた人が優先されます。タブを選ぶとそのタブの音声も一緒に流れます（BGM は配信中は自動で一時停止します）。
      </p>

      {/* 🖥 他の人が配信中：枠が埋まっていることを理由付きで示す。押しても失敗するボタンを
          そのまま置くと「壊れている」に見えるので、状態を文字で出してから無効化する。 */}
      {othersSharing && (
        <div className="flex flex-wrap items-center gap-2 text-[11px] text-sky-200 bg-sky-500/10 border border-sky-500/20 rounded-lg px-3 py-2 mb-3">
          <span className="min-w-0 flex-1">
            <strong className="font-bold">{otherSharerName}</strong> さんが配信中です。終わると配信できるようになります。
          </span>
          {isHost && (
            <button
              type="button"
              onClick={forceStopOther}
              disabled={release.state !== "idle"}
              className="shrink-0 inline-flex items-center gap-1 text-[11px] font-bold text-white bg-rose-700 hover:bg-rose-600 px-2.5 py-1 rounded-lg transition-colors disabled:opacity-60"
            >
              <StopIcon className="w-3.5 h-3.5 shrink-0" aria-hidden="true" />
              {release.state === "idle" ? "配信を停止させる" : "停止中..."}
            </button>
          )}
        </div>
      )}

      {supported === false ? (
        <p className="text-[11px] text-amber-200 bg-amber-500/10 border border-amber-500/20 rounded-lg px-3 py-2">
          このブラウザは画面配信に対応していません。<strong className="font-bold">スマホ・タブレットのブラウザは iOS / Android を問わず画面配信ができません</strong>（ブラウザ側が画面を取得する機能を持っていないため、アプリ側では対応できません）。PC の Chrome / Edge / Firefox などからお試しください。
        </p>
      ) : (
        <>
        {/* 画質プリセット。4枚あるので2列グリッドにして縦に伸びすぎないようにする（狭い画面でも2列は収まる）。 */}
        <div role="radiogroup" aria-label="配信する画質を選ぶ" className="grid grid-cols-2 gap-2 mb-3">
          {SCREEN_SHARE_QUALITY_OPTIONS.map((o) => {
            const isSelected = quality === o.id;
            return (
              <button
                key={o.id}
                type="button"
                role="radio"
                aria-checked={isSelected}
                disabled={busy !== null}
                onClick={() => chooseQuality(o.id)}
                className={`text-left rounded-xl border px-2.5 py-2 transition-colors disabled:opacity-60 ${
                  isSelected
                    ? "border-sky-500 bg-sky-500/10"
                    : "border-slate-700 bg-slate-900/40 hover:border-slate-500 hover:bg-slate-800/60"
                }`}
              >
                <span className="flex items-center gap-2 min-w-0">
                  <span
                    className={`w-3 h-3 shrink-0 rounded-full border-2 ${isSelected ? "border-sky-400 bg-sky-400" : "border-slate-500"}`}
                    aria-hidden="true"
                  />
                  <span className="min-w-0">
                    <span className={`block text-xs font-bold truncate ${isSelected ? "text-white" : "text-slate-200"}`}>{o.label}</span>
                    <span className="block text-[10px] text-slate-400 truncate tabular-nums">{o.height}p / {o.fps}fps</span>
                    <span className="block text-[10px] text-slate-500 truncate">{o.description}</span>
                  </span>
                </span>
              </button>
            );
          })}
        </div>
        {isScreenShareEnabled && (
          needsRestart ? (
            <p className="text-[11px] text-amber-200 bg-amber-500/10 border border-amber-500/20 rounded-lg px-3 py-2 mb-3">
              このブラウザでは配信中に画質を変更できませんでした。いったん配信を停止して、もう一度開始してください。
            </p>
          ) : (
            <p className="text-[10px] text-slate-500 mb-3">
              配信中の変更は解像度・fps・表示の優先度にすぐ反映されます（ビットレート上限だけは次に配信を開始したときからです）。
            </p>
          )
        )}
        <button
          type="button"
          onClick={toggle}
          disabled={busy !== null || othersSharing}
          aria-pressed={isScreenShareEnabled}
          className={`w-full inline-flex items-center justify-center gap-1.5 text-xs font-bold px-3 py-2 rounded-lg transition-colors disabled:opacity-60 disabled:cursor-not-allowed ${
            isScreenShareEnabled ? "bg-slate-700 hover:bg-slate-600 text-slate-100" : "bg-sky-600 hover:bg-sky-500 text-white"
          }`}
        >
          {isScreenShareEnabled
            ? <><StopIcon className="w-4 h-4 shrink-0" aria-hidden="true" />{busy === "toggle" ? "停止中..." : "配信を停止する"}</>
            : <><ComputerDesktopIcon className="w-4 h-4 shrink-0" aria-hidden="true" />{busy === "toggle" ? "準備中..." : othersSharing ? "ほかの人が配信中" : "画面を配信する"}</>}
        </button>
        </>
      )}
        </div>
      </div>
    </div>
  );
}

// getDisplayMedia を「共有しないで閉じた」ケース。許可の拒否も同じ NotAllowedError になるが、
// どちらもユーザー自身の操作の結果なのでアラートは出さない（もう一度押せばやり直せる）。
function isDisplayMediaCancel(e: unknown): boolean {
  const name = (e as { name?: string } | null)?.name;
  return name === "NotAllowedError" || name === "AbortError";
}

// space は loader から親が受け取って渡す（ホスト判定 space.user.xId のみ使用）。
// 🔊 発言者ごとの受信音量（聞く側だけのローカル設定。相手や他の参加者には一切影響しない）。
// identity(xId) → 0〜1。既定は 1（保存しない）。localStorage に保存し、リロード・再入室後も引き継ぐ。
//
// 適用経路は audio 要素の volume（RemoteParticipant.setVolume）だけ。
// ※ WebAudio（webAudioMix / GainNode）での増幅は禁止。AEC の参照から外れて、マイクON参加者の
//    スピーカー音が打ち消されず全員にエコーが返る事案が実際に起きた。
// ※ 100%超のブースト（同じトラックを2本目の audio 要素で重ねる方式）も撤去した。2本の再生位置が
//    数ms ずれてコムフィルタになり、声が拡声器のように濁って聞こえるため。要素の volume は 1.0 が
//    上限なので、これより大きくしたい場合は端末側の音量で上げてもらう。
const SPEAKER_VOLUMES_KEY = "speakerVolumes";
const MAX_SPEAKER_VOLUME = 1;
function loadSpeakerVolumes(): Record<string, number> {
  try {
    const parsed = JSON.parse(localStorage.getItem(SPEAKER_VOLUMES_KEY) ?? "{}");
    if (!parsed || typeof parsed !== "object") return {};
    // ブースト（100%超）を撤去する前に保存された値が残っていることがあるので上限で丸める。
    const out: Record<string, number> = {};
    for (const [id, v] of Object.entries(parsed as Record<string, unknown>)) {
      if (typeof v === "number" && Number.isFinite(v)) out[id] = Math.min(MAX_SPEAKER_VOLUME, Math.max(0, v));
    }
    return out;
  } catch {
    return {}; // SSR・プライベートモード・壊れたJSONはすべて既定値扱い
  }
}
function useSpeakerVolumes(participants: ReturnType<typeof useParticipants>) {
  const [volumes, setVolumes] = React.useState<Record<string, number>>(loadSpeakerVolumes);

  // participant オブジェクトは再接続で作り直され、トラックもマイクON/OFFで替わりうるので、
  // 一覧が変わるたび（useParticipants はトラックイベントでも更新される）に適用し直す。
  React.useEffect(() => {
    for (const p of participants) {
      const rp = p as any;
      if (rp.isLocal || typeof rp.setVolume !== "function") continue;
      rp.setVolume(Math.min(MAX_SPEAKER_VOLUME, Math.max(0, volumes[p.identity] ?? 1)));
    }
  }, [participants, volumes]);

  const setSpeakerVolume = React.useCallback((identity: string, v: number) => {
    const vol = Math.min(MAX_SPEAKER_VOLUME, Math.max(0, v));
    setVolumes((prev) => {
      const next = { ...prev, [identity]: vol };
      if (vol === 1) delete next[identity]; // 既定値は持たない（localStorage を溜め込まない）
      try { localStorage.setItem(SPEAKER_VOLUMES_KEY, JSON.stringify(next)); } catch { /* 保存できなくても動作は継続 */ }
      return next;
    });
  }, []);

  return { volumes, setSpeakerVolume };
}

export function ParticipantList({ reactions, spy, space }: { reactions: ReactionMap, spy?: boolean, space: { user: { xId: string } } }) {
  const participants = useParticipants();
  const room = useRoomContext();
  const { localParticipant } = useLocalParticipant();

  // 発言者ごとの受信音量（このブラウザだけの設定）。
  const { volumes, setSpeakerVolume } = useSpeakerVolumes(participants);

  // アイコンをタップした参加者（モーダルの対象）。null なら閉じている。
  // モーダルには名指しリアクションと音量調整が載る（spy は送信不可のため音量のみ）。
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
        // 自分と管理者（音声を出さない）以外はタップでモーダルを開ける。
        // spy はリアクションを送れないが、音量調整はローカル設定なので使える。
        const clickable = !isAdmin && !isSelf;
        const volume = volumes[p.identity] ?? 1;

        return (
          <button
            type="button"
            key={p.sid}
            onClick={clickable ? () => setTarget({ identity: p.identity, name: p.name || "参加者" }) : undefined}
            title={isAdmin ? "サーバー管理者が確認のため入室しています" : clickable ? (spy ? `${label} さんの音量を調整` : `${label} さんにリアクション・音量調整`) : label}
            className={`p-2 rounded-xl flex flex-col items-center border transition-colors ${clickable ? "cursor-pointer" : "cursor-default"} ${isAdmin ? "bg-amber-950/30 border-amber-700/60" : p.isSpeaking ? "bg-slate-800 border-emerald-500" : `bg-slate-800/40 border-slate-700 ${clickable ? "hover:border-indigo-500 hover:bg-slate-800" : ""}`}`}
          >
            <div className="relative">
              {isAdmin ? (
                <span className="w-12 h-12 rounded-full bg-amber-900/40 border border-amber-700/60 flex items-center justify-center">
                  <EyeIcon className="w-6 h-6 text-amber-300" aria-hidden="true" />
                </span>
              ) : (
                <Avatar src={profileImageUrl} className="w-12 h-12 rounded-full object-cover" />
              )}

              {/* 💤 スリープ中（画面ロック・他アプリなどで画面から離れている） */}
              <SleepBadge participant={p} />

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

              {/* マイク状態（管理者は発言できないので出さない）。
                  色の違いではなく**形**で示す（色だけの区別は色覚特性や暗い画面で読み取れない）:
                  ON=マイク、OFF=禁止マーク。左下の音量バッジと同じ作りにして左右で対称にする。 */}
              {!isAdmin && (
                <span className="absolute -bottom-1 -right-1 w-4 h-4 rounded-full bg-slate-900 border border-slate-600 flex items-center justify-center">
                  {p.isMicrophoneEnabled
                    ? <MicrophoneIconSolid className="w-2.5 h-2.5 text-emerald-400" aria-label="マイクON" />
                    : <NoSymbolIcon className="w-2.5 h-2.5 text-slate-400" aria-label="マイクOFF" />}
                </span>
              )}

              {/* 🔊 音量を変えている相手の目印（左下）。0%=ミュート(赤)、下げ=琥珀。既定(100%)では出さない */}
              {!isAdmin && !isSelf && volume !== 1 && (
                <span className="absolute -bottom-1 -left-1 w-4 h-4 rounded-full bg-slate-900 border border-slate-600 flex items-center justify-center z-10">
                  {volume === 0
                    ? <SpeakerXMarkIcon className="w-2.5 h-2.5 text-rose-400" aria-label="ミュート中（自分にだけ）" />
                    : <SpeakerWaveIcon className="w-2.5 h-2.5 text-amber-300" aria-label={`音量 ${Math.round(volume * 100)}%（自分にだけ）`} />}
                </span>
              )}
            </div>
            <p className={`text-[10px] truncate w-full text-center mt-2 font-bold ${isAdmin ? "text-amber-300" : ""}`}>{label}</p>
          </button>
        );
      })}

      {/* 🎉 参加者モーダル：音量調整（自分にだけ効くローカル設定）と名指しリアクション（spy は音量のみ） */}
      {target && (() => {
        const targetVolume = volumes[target.identity] ?? 1;
        return (
        <div className="fixed inset-0 bg-black/70 z-50 flex items-center justify-center p-4" onClick={() => setTarget(null)}>
          <div className="bg-slate-800 border border-slate-700 rounded-2xl p-5 w-full max-w-sm max-h-[85dvh] overflow-y-auto shadow-2xl" onClick={(e) => e.stopPropagation()}>
            <div className="flex items-center justify-between mb-4 gap-2">
              <h3 className="text-sm font-bold text-slate-200 min-w-0">
                <span className="text-indigo-300 wrap-break-word">{target.name}</span> さん
              </h3>
              <button type="button" onClick={() => setTarget(null)} className="text-slate-400 hover:text-white shrink-0" aria-label="閉じる"><XMarkIcon className="w-4 h-4" aria-hidden="true" /></button>
            </div>

            {/* 🔊 音量。あなたに聞こえる音だけが変わり、本人や他の参加者には通知もされない。
                上限は 100%（audio 要素の volume の上限）。これより大きくしたいときは端末の音量で上げる。 */}
            <div className="bg-slate-900/60 border border-slate-700/60 rounded-xl p-3 mb-4">
              <div className="flex items-center justify-between mb-2">
                <span className="text-xs font-bold text-slate-400">音量（自分にだけ適用）</span>
                <span className="text-xs tabular-nums text-slate-300">{Math.round(targetVolume * 100)}%</span>
              </div>
              <div className="flex items-center gap-3">
                <button
                  type="button"
                  onClick={() => setSpeakerVolume(target.identity, targetVolume === 0 ? 1 : 0)}
                  className="shrink-0 text-slate-400 hover:text-white"
                  aria-label={targetVolume === 0 ? "ミュート解除" : "ミュート（自分にだけ）"}
                >
                  {targetVolume === 0
                    ? <SpeakerXMarkIcon className="w-5 h-5 text-rose-400" aria-hidden="true" />
                    : <SpeakerWaveIcon className="w-5 h-5" aria-hidden="true" />}
                </button>
                <input
                  type="range"
                  min={0}
                  max={MAX_SPEAKER_VOLUME * 100}
                  step={5}
                  value={Math.round(targetVolume * 100)}
                  onChange={(e) => setSpeakerVolume(target.identity, Number(e.target.value) / 100)}
                  className="flex-1 accent-indigo-500 cursor-pointer"
                  aria-label={`${target.name} さんの音量`}
                />
              </div>
              <p className="text-[10px] text-slate-500 mt-1.5">この設定はあなたにしか効きません。もっと大きくしたいときは端末の音量を上げてください。</p>
            </div>

            {/* リアクション（spy は送信系UIを出さない方針。§6.9） */}
            {!spy && (
              <>
                <p className="text-xs font-bold text-slate-400 mb-2">リアクションを送る</p>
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
              </>
            )}
          </div>
        </div>
        );
      })()}
    </div>
  );
}

export function AudioController() {
  const { localParticipant } = useLocalParticipant();
  const showAlert = useAlert();
  const isMuted = !localParticipant.isMicrophoneEnabled;
  const toggleMic = async () => {
    // 📱 iOS: マイクを取得する前に音声セッションを通話型（play-and-record）へ切り替える。
    // 聴くだけ用の "playback" のままだと録音側が正しく動かないことがある。
    setAudioSessionType(isMuted);
    try { await localParticipant.setMicrophoneEnabled(isMuted); } catch (e) {
      setAudioSessionType(false); // 取得に失敗したら聴くだけへ戻す
      showAlert("マイクの許可が必要です。", { variant: "error" });
    }
  };
  return (
    <button onClick={toggleMic} className={`inline-flex items-center justify-center gap-2 px-6 py-3 rounded-full font-bold text-sm ${isMuted ? "bg-slate-700" : "bg-emerald-500 animate-pulse"}`}>
      <MicrophoneIcon className="w-5 h-5 shrink-0" aria-hidden="true" />
      {isMuted ? "マイクをON" : "話すのをやめる"}
    </button>
  );
}
