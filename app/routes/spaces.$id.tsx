import * as React from "react";
import { isRouteErrorResponse, useRouteError, data, redirect, useLoaderData, Link, useParams, Form, useNavigation } from "react-router";
import { getSession, commitSession } from "~/utils/session.server";
import { db } from "~/utils/db.server";
import { AccessToken, RoomServiceClient } from "livekit-server-sdk";
import { 
  LiveKitRoom, 
  RoomAudioRenderer,
  useParticipants,
  useLocalParticipant,
  useRoomContext
} from "@livekit/components-react";
import type { Route } from "./+types/spaces.$id";

// --- Loader ---
export async function loader({ request, params }: Route.LoaderArgs) {
  const session = await getSession(request.headers.get("Cookie"));
  const xUser = session.get("xUser");
  const { id: spaceId } = params;

  if (!xUser) {
    session.set("auth_redirect_to", `/spaces/${spaceId}`);
    return redirect(`/auth/twitter?redirectTo=/spaces/${spaceId}`, {
      headers: { "Set-Cookie": await commitSession(session) },
    });
  }

  const space = await db.space.findUnique({ where: { id: spaceId }, include: { user: true } });
  if (!space) throw data("スペースが見つかりません", { status: 404 });

  const isOwner = space.user.xId === xUser.xId;
  if (!isOwner) {
    const isFollowing = await db.xFollowing.findFirst({
      where: { hostXId: space.user.xId.trim(), targetXId: String(xUser.xId).trim() },
    });
    if (!isFollowing) throw data("このスペースは主催者がフォローしている人のみ参加可能です。", { status: 403 });
  }

  const at = new AccessToken(process.env.LIVEKIT_API_KEY!, process.env.LIVEKIT_API_SECRET!, { identity: xUser.xId, name: xUser.name });
  at.metadata = JSON.stringify({ profileImageUrl: xUser.profileImageUrl, username: xUser.username });
  at.addGrant({ roomJoin: true, room: spaceId, canPublish: true, canSubscribe: true });

  return { space, livekitUrl: process.env.LIVEKIT_URL!, token: await at.toJwt(), currentUser: xUser };
}

// --- Action ---
export async function action({ request, params }: Route.ActionArgs) {
  const session = await getSession(request.headers.get("Cookie"));
  const xUser = session.get("xUser");
  const { id: spaceId } = params;

  if (!xUser) return data({ error: "認証切れ" }, { status: 401 });

  const formData = await request.formData();
  const intent = formData.get("intent");

  if (intent === "close-room") {
    const space = await db.space.findUnique({ where: { id: spaceId }, include: { user: true } });
    if (!space || space.user.xId !== xUser.xId) return data({ error: "権限がありません" }, { status: 403 });

    // LiveKitルームを削除
    const svc = new RoomServiceClient(process.env.LIVEKIT_URL!, process.env.LIVEKIT_API_KEY!, process.env.LIVEKIT_API_SECRET!);
    try {
      await svc.deleteRoom(spaceId);
    } catch (e) {
      console.error("LiveKit room deletion failed", e);
    }

    // DBから削除
    await db.space.delete({ where: { id: spaceId } });
    return redirect("/spaces");
  }
  return null;
}

// --- Main Component ---
export default function SpaceDetail() {
  const { space, livekitUrl, token, currentUser } = useLoaderData<typeof loader>();
  const [reactions, setReactions] = React.useState<Record<string, string>>({});
  const [messages, setMessages] = React.useState<Array<{ id: number, sender: string, text: string }>>([]);
  const [isAudioStarted, setIsAudioStarted] = React.useState(false);
  const messagesRef = React.useRef<any[]>([]);
  React.useEffect(() => { messagesRef.current = messages; }, [messages]);

  return (
    <div className="min-h-screen bg-slate-900 text-white p-4 sm:p-8">
      {!isAudioStarted && (
        <div className="fixed inset-0 bg-slate-900/90 z-50 flex items-center justify-center p-6 text-center">
          <div className="bg-slate-800 p-8 rounded-2xl border border-slate-700 shadow-2xl max-w-sm">
            <h2 className="text-xl font-bold mb-4">準備完了</h2>
            <p className="text-slate-400 mb-6 text-sm">音声を聞くためにボタンを押してください。</p>
            <button onClick={() => setIsAudioStarted(true)} className="w-full bg-indigo-600 hover:bg-indigo-500 py-3 rounded-lg font-bold transition-all">🎧 音声を聞く</button>
          </div>
        </div>
      )}

      <div className="max-w-4xl mx-auto space-y-6">
        <div className="flex justify-between items-center text-sm">
          <Link to="/spaces" className="text-slate-400 hover:text-indigo-400">← 一覧</Link>
          <div className="flex items-center space-x-2 bg-slate-850 px-3 py-1 rounded-full border border-slate-700">
             <span className="text-slate-400">@{currentUser.username}</span>
             <Form method="post" action="/auth/signout"><button type="submit" className="text-rose-400 text-xs">退出</button></Form>
          </div>
        </div>

        <LiveKitRoom video={false} audio={false} token={token} serverUrl={livekitUrl} connect={true} className="bg-slate-800/60 border border-slate-700 rounded-xl p-4 sm:p-6 flex flex-col">
          <RoomEventListener setMessages={setMessages} setReactions={setReactions} messagesRef={messagesRef} />
          
          <div className="flex justify-between items-start mb-6">
            <div>
                <span className="text-[10px] font-bold uppercase text-emerald-400 bg-emerald-500/10 px-2 py-0.5 rounded-full border border-emerald-500/20">● LIVE</span>
                <h1 className="text-2xl font-extrabold mt-1">{space.name}</h1>
                <p className="text-xs text-slate-400">Host: @{space.user.username}</p>
            </div>
            {currentUser.xId === space.user.xId && (
              <CloseRoomButton />
            )}
          </div>

          <div className="flex-1">
            <h2 className="text-sm font-semibold text-slate-300 mb-4">参加者</h2>
            <ParticipantList reactions={reactions} setReactions={setReactions} />
          </div>

          <div className="mt-4 border-t border-slate-700 py-3">
            <div className="flex justify-center items-center gap-4">
                <AudioController />
                {isAudioStarted && <RoomAudioRenderer />}
            </div>
          </div>

          <div className="pt-4 border-t border-slate-700 flex flex-col gap-4">
            <ReactionController setReactions={setReactions} />
            <ChatBox messages={messages} setMessages={setMessages} />
          </div>
        </LiveKitRoom>
      </div>
    </div>
  );
}

// --- オーナー用終了ボタン ---
function CloseRoomButton() {
  const room = useRoomContext();
  const navigation = useNavigation();
  const isSubmitting = navigation.state === "submitting";

  const handleClose = (e: React.FormEvent) => {
    if (!confirm("スペースを終了しますか？参加者は全員退出します。")) {
      e.preventDefault();
      return;
    }
    // 終了合図を全員に送る
    room.localParticipant.publishData(new TextEncoder().encode(JSON.stringify({ type: 'ROOM_CLOSED' })), { reliable: true });
  };

  return (
    <Form method="post" onSubmit={handleClose}>
      <input type="hidden" name="intent" value="close-room" />
      <button disabled={isSubmitting} type="submit" className="text-xs bg-rose-600 hover:bg-rose-500 px-3 py-1 rounded text-white font-bold transition-colors">
        {isSubmitting ? "終了中..." : "スペースを閉じる"}
      </button>
    </Form>
  );
}

// --- イベントリスナー ---
function RoomEventListener({ setMessages, setReactions, messagesRef }: any) {
  const room = useRoomContext();
  React.useEffect(() => {
    if (!room) return;
    const listener = (payload: Uint8Array, participant?: any) => {
      try {
        const data = JSON.parse(new TextDecoder().decode(payload));
        if (data.type === 'CHAT') {
          setMessages((prev: any) => [...prev, { id: data.id, sender: data.sender, text: data.text, timestamp: data.timestamp }]);
        } else if (data.type === 'REACTION' && participant) {
          setReactions((prev: any) => ({ ...prev, [participant.identity]: data.emoji }));
          setTimeout(() => setReactions((prev: any) => { const next = { ...prev }; delete next[participant.identity]; return next; }), 3000);
        } else if (data.type === 'REQUEST_HISTORY') {
          const syncPayload = JSON.stringify({ type: 'SYNC_HISTORY', messages: messagesRef.current });
          room.localParticipant.publishData(new TextEncoder().encode(syncPayload), { reliable: true });
        } else if (data.type === 'SYNC_HISTORY') {
          setMessages(data.messages);
        } else if (data.type === 'ROOM_CLOSED') {
          alert("ホストがスペースを終了しました。");
          window.location.href = "/spaces";
        }
      } catch (e) {}
    };
    room.on("dataReceived", listener);
    setTimeout(() => {
       room.localParticipant.publishData(new TextEncoder().encode(JSON.stringify({ type: 'REQUEST_HISTORY' })), { reliable: true });
    }, 1500);
    return () => { room.off("dataReceived", listener); };
  }, [room, setMessages, setReactions, messagesRef]);
  return null;
}

// --- 他コンポーネント (ChatBox, ReactionController, ParticipantList, AudioController, ErrorBoundary はそのまま使用可能) ---
// (※省略していますが、以前のコードのまま貼り付けてください)

function ChatBox({ messages, setMessages }: { messages: any[], setMessages: any }) {
    const [text, setText] = React.useState("");
    const room = useRoomContext();
    const { localParticipant } = useLocalParticipant();
    const scrollRef = React.useRef<HTMLDivElement>(null);
    const myName = localParticipant?.name || "Unknown";

    React.useEffect(() => {
        if (scrollRef.current) scrollRef.current.scrollTop = scrollRef.current.scrollHeight;
    }, [messages]);

    const sendChat = () => {
        if (!text.trim()) return;
        const msg = { 
            id: Date.now(), 
            sender: myName, 
            text: text,
            timestamp: new Date().toISOString() 
        };
        setMessages((prev: any) => [...prev, msg]);
        const payload = JSON.stringify({ type: 'CHAT', ...msg });
        room.localParticipant.publishData(new TextEncoder().encode(payload), { reliable: true });
        setText("");
    };

    return (
        <div className="bg-slate-900 rounded-lg p-3 border border-slate-700">
            <div ref={scrollRef} className="h-32 overflow-y-auto space-y-2 mb-3 text-xs pr-2">
                {messages.map((m) => {
                    // 表示ロジックをここで完結させる（安全優先）
                    let timeDisplay = "";
                    try {
                        if (m.timestamp) {
                            const d = new Date(m.timestamp);
                            if (!isNaN(d.getTime())) {
                                timeDisplay = d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', hour12: false });
                            }
                        }
                    } catch (e) { timeDisplay = ""; }

                    return (
                        <div key={m.id} className="wrap-break-word">
                            <span className="text-indigo-400 font-bold">
                                {m.sender === myName ? "自分" : m.sender}: 
                            </span>
                            <span className="text-slate-200 ml-1">{m.text}</span>
                            {timeDisplay && (
                                <span className="text-slate-500 ml-2 text-[10px]">
                                    {timeDisplay}
                                </span>
                            )}
                        </div>
                    );
                })}
            </div> 
            <div className="flex gap-2">
                <input 
                    value={text} 
                    onChange={(e) => setText(e.target.value)} 
                    onKeyDown={(e) => e.key === 'Enter' && sendChat()}
                    placeholder="メッセージを入力..."
                    className="flex-1 bg-slate-800 border border-slate-600 rounded px-2 py-1 text-sm outline-none focus:border-indigo-500"
                />
                <button onClick={sendChat} className="bg-indigo-600 px-3 py-1 rounded text-xs font-bold hover:bg-indigo-500">送信</button>
            </div>
        </div>
    );
}

function ReactionController({ setReactions }: { setReactions: any }) {
  const room = useRoomContext();
  const { localParticipant } = useLocalParticipant();
  const emojis = ['🍑', '🐭', '🚗', '⭐', '🥖', '🚲', '😡', '😆', '🥺', '🤔', '👏', '❤️', '💯', '👎', '👍'];
  const sendReaction = (emoji: string) => {
    setReactions((prev: any) => ({ ...prev, [localParticipant.identity]: emoji }));
    setTimeout(() => setReactions((prev: any) => { const next = { ...prev }; delete next[localParticipant.identity]; return next; }), 3000);
    room.localParticipant.publishData(new TextEncoder().encode(JSON.stringify({ type: 'REACTION', emoji })), { reliable: true });
  };
  return <div className="flex flex-wrap justify-center gap-2 sm:gap-4">{emojis.map((e) => <button key={e} onClick={() => sendReaction(e)} className="text-2xl hover:scale-125 transition-transform bg-slate-800 p-2 rounded-full">{e}</button>)}</div>;
}

function ParticipantList({ reactions, setReactions }: { reactions: any, setReactions: any }) {
  const { space } = useLoaderData<typeof loader>();
  const participants = useParticipants();
  return (
    <div className="grid grid-cols-3 sm:grid-cols-5 md:grid-cols-6 lg:grid-cols-8 gap-3">
      {participants.map((p) => {
        const isHost = p.identity === space.user.xId;
        const isSpeaking = p.isSpeaking;
        const isMicOn = p.isMicrophoneEnabled;
        let profileImageUrl = "/default-avatar.png";
        try { if (p.metadata) profileImageUrl = JSON.parse(p.metadata).profileImageUrl || profileImageUrl; } catch (e) {}
        return (
          <div key={p.sid} className={`p-2 rounded-xl flex flex-col items-center border transition-all ${isSpeaking ? "bg-slate-800 border-emerald-500 ring-2 ring-emerald-500/20" : "bg-slate-800/40 border-slate-700"}`}>
            <div className="relative">
              <img src={profileImageUrl} className="w-12 h-12 rounded-full border border-slate-600 object-cover" />
              {isSpeaking && <span className="absolute bottom-0 right-0 h-3 w-3 bg-emerald-500 rounded-full animate-ping" />}
              {reactions[p.identity] && <div className="absolute -top-3 -right-3 text-2xl animate-bounce bg-slate-800/90 rounded-full">{reactions[p.identity]}</div>}
            </div>
            <p className="text-[10px] truncate w-full text-center mt-2 font-bold">{p.name}</p>
            <div className="mt-1">{isHost ? <span className="text-[8px] bg-amber-500/20 text-amber-400 px-1.5 py-0.5 rounded border border-amber-500/20 font-bold">👑 HOST</span> : isMicOn ? <span className="text-[8px] bg-emerald-500/20 text-emerald-400 px-1.5 py-0.5 rounded border border-emerald-500/20 font-bold">🎙️ SPEAKER</span> : <span className="text-[8px] bg-slate-700 text-slate-400 px-1.5 py-0.5 rounded border border-slate-600">🎧 LISTENER</span>}</div>
          </div>
        );
      })}
    </div>
  );
}

// --- Audio Controller ---
function AudioController() {
  const { localParticipant } = useLocalParticipant();
  const isMuted = !localParticipant.isMicrophoneEnabled;
  const toggleMic = async () => {
    try {
      await localParticipant.setMicrophoneEnabled(isMuted, { noiseSuppression: true, echoCancellation: true });
    } catch (e) { alert("マイクの許可が必要です。"); }
  };

  return (
    <button onClick={toggleMic} className={`px-6 py-3 rounded-full font-bold text-sm ${isMuted ? "bg-slate-700" : "bg-emerald-500 animate-pulse"}`}>
      {isMuted ? "🎤 マイクをON" : "🎙️ 話すのをやめる"}
    </button>
  );
}

export function ErrorBoundary() {
  const error = useRouteError();
  const params = useParams();

  if (isRouteErrorResponse(error) && error.status === 404) {
    return (
      <div className="min-h-screen bg-slate-900 text-white flex items-center justify-center">
        <div className="p-8 bg-slate-800 rounded-xl text-center space-y-4">
          <h1 className="text-xl font-bold">終了したか、部屋が存在しません</h1>
          <p className="text-sm text-slate-400">お探しのスペースは見つかりませんでした。</p>
          <Link to="/spaces" className="block w-full bg-slate-700 py-2 rounded text-sm hover:bg-slate-600">一覧へ戻る</Link>
        </div>
      </div>
    );
  }

  if (isRouteErrorResponse(error) && error.status === 403) {
    return (
      <div className="min-h-screen bg-slate-900 text-white flex items-center justify-center">
        <div className="p-8 bg-slate-800 rounded-xl text-center space-y-4">
          <h1 className="text-xl font-bold">入室できません</h1>
          <p className="text-sm text-slate-400">主催者がフォローしている人のみ参加可能です。</p>
          <a href={`/auth/twitter?redirectTo=/spaces/${params.id}&reauth=true`} className="block w-full bg-indigo-600 py-2 rounded">別のアカウントでログイン</a>
        </div>
      </div>
    );
  }
  return <div className="text-center p-10 text-white">エラーが発生しました。</div>;
}