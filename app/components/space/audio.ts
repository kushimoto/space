// app/components/space/audio.ts
//
// 通知音を Web Audio で合成する（音声ファイル不要）。AudioContext は使い回す。
// スペース画面の複数箇所（申請通知・催促・入室音）から使う共有ヘルパー。

let _audioCtx: AudioContext | null = null;

export function playTone({
  freqs,
  gain = 0.12,
  duration = 0.35,
  type = "sine" as OscillatorType,
}: {
  freqs: number[];
  gain?: number;
  duration?: number;
  type?: OscillatorType;
}) {
  try {
    const Ctor = window.AudioContext || (window as any).webkitAudioContext;
    if (!Ctor) return;
    if (!_audioCtx) _audioCtx = new Ctor();
    const ctx = _audioCtx!;
    if (ctx.state === "suspended") ctx.resume();
    const now = ctx.currentTime;
    const osc = ctx.createOscillator();
    const g = ctx.createGain();
    osc.type = type;
    freqs.forEach((f, i) => osc.frequency.setValueAtTime(f, now + i * 0.1));
    g.gain.setValueAtTime(0.0001, now);
    g.gain.exponentialRampToValueAtTime(gain, now + 0.02);
    g.gain.exponentialRampToValueAtTime(0.0001, now + duration);
    osc.connect(g).connect(ctx.destination);
    osc.start(now);
    osc.stop(now + duration + 0.02);
  } catch {
    /* 再生不可でも通知自体は継続 */
  }
}
