// app/components/space/audio.ts
//
// 通知音・BGM を Web Audio で合成する（音声ファイル不要）。AudioContext は使い回す。
// スペース画面の複数箇所（申請通知・催促・入室音・ホストの BGM）から使う共有ヘルパー。

let _audioCtx: AudioContext | null = null;

// AudioContext を用意する。ユーザー操作前は suspended で始まるので、都度 resume を試みる。
function ensureAudioContext(): AudioContext | null {
  const Ctor = window.AudioContext || (window as any).webkitAudioContext;
  if (!Ctor) return null;
  if (!_audioCtx) _audioCtx = new Ctor();
  const ctx = _audioCtx!;
  if (ctx.state === "suspended") ctx.resume();
  return ctx;
}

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
    const ctx = ensureAudioContext();
    if (!ctx) return;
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

// ── 🎵 BGM：乙女の祈り（バダジェフスカ Op.4 / 1856年・パブリックドメイン）の主題 ─────
//
// ホストが流せるループ BGM。公開されている楽譜の MIDI から主題（サビ）を採譜し、
// 4/4 で「1拍 = 72単位」の整数グリッドに乗せてある。
// 変ホ長調。Bb4→Eb5→G5→Bb5→Eb6 と駆け上がって G6 を伸ばす、あの出だしから始まる。
//
// ループはサビ 8 小節ぶん（32拍 = 2304単位）。4フレーズ構成で、
//   1: 駆け上がり→G6 … C6      2: 駆け上がり→D6 … G5
//   3: フレーズ1の繰り返し      4: 駆け上がり2連→トリル→Eb5 で終止
// 最後の Eb5 は 2208単位で終わり、残り 96単位（1拍1/3）の休符がそのまま次の駆け上がりの
// 前フリになる。終止まで行ってから戻るので、途中で切り返す感じにならない。
// 楽譜の Andante より少し速め。オルゴールらしい軽い運びにするため 84 → 92 にしている。
const MP_BPM = 92;
const MP_UNITS_PER_BEAT = 72;
const MP_LOOP_UNITS = 2304;

// [開始位置(単位), 長さ(単位), MIDIノート番号]
const MP_MELODY: Array<[number, number, number]> = [
  // フレーズ1
  [0, 24, 70], [24, 24, 75], [48, 24, 79], [72, 24, 82], [96, 24, 87], // Bb4 Eb5 G5 Bb5 Eb6（駆け上がり）
  [120, 108, 91], [228, 36, 89],                                       // G6（伸ばし） F6
  [264, 54, 89], [318, 18, 87],                                        // F6 Eb6
  [336, 24, 87], [360, 24, 86], [384, 24, 84], [408, 72, 84],          // Eb6 D6 C6 C6
  // フレーズ2
  [576, 24, 62], [600, 24, 65], [624, 24, 70], [648, 24, 74], [672, 24, 77], // D4 F4 Bb4 D5 F5
  [696, 108, 86], [804, 36, 84],                                       // D6（伸ばし） C6
  [840, 54, 84], [894, 18, 82],                                        // C6 Bb5
  [912, 24, 82], [936, 24, 80], [960, 24, 79], [984, 72, 79],          // Bb5 Ab5 G5 G5
  // フレーズ3（フレーズ1の繰り返し）
  [1152, 24, 70], [1176, 24, 75], [1200, 24, 79], [1224, 24, 82], [1248, 24, 87],
  [1272, 108, 91], [1380, 36, 89],
  [1416, 54, 89], [1470, 18, 87],
  [1488, 24, 87], [1512, 24, 86], [1536, 24, 84], [1560, 72, 84],
  // フレーズ4（終止）：駆け上がりを2回重ねてから Bb4–C5 のトリル、A4→Bb4→G5→F5 で Eb5 に着地
  [1728, 24, 62], [1752, 24, 65], [1776, 24, 68], [1800, 24, 74], [1824, 24, 77], // D4 F4 Ab4 D5 F5
  [1872, 24, 67], [1896, 24, 70], [1920, 24, 75], [1944, 24, 79], [1968, 24, 82], // G4 Bb4 Eb5 G5 Bb5
  [1992, 8, 70], [2000, 8, 72], [2008, 8, 70], [2016, 8, 72], [2024, 8, 70],      // トリル Bb4–C5
  [2032, 8, 72], [2040, 8, 70], [2048, 8, 72], [2056, 8, 70],
  [2064, 18, 69], [2082, 18, 70], [2100, 27, 79], [2127, 9, 77], [2136, 72, 75],  // A4 Bb4 G5 F5 Eb5
];

// ── 🎵 BGM トラック2：コンギョ（공격전이다／攻撃戦だ）マーチアレンジ ─────
//
// 公開楽譜（flat.io のピアノアレンジ・全98小節）をフルサイズで採譜した。イ短調・4/4・♩=156（原曲テンポ）。
// 前奏→Aメロ→サビ→間奏→2番→ブリッジ→サビ→オクターブ上の再現部→後奏まで丸ごとで1周約2分31秒。
// 後奏の締めからそのまま前奏へ戻る。
// 旋律（右手の最上声）のみを、乙女の祈りと同じオルゴール音色（pluckTine）で鳴らす。
// 音域は原曲のまま。伴奏（左手の刻み）はオルゴールでは「カッカッ」という刻み音に
// なってしまうため入れない。
// ※北朝鮮の著作物は日本では著作権保護の対象外（最高裁 2011年12月8日 判決）。
const KONGGYO_MELODY: Array<[number, number, number]> = [
  [0, 12, 69], // A4
  [12, 12, 71], // B4
  [24, 6, 72], // C5
  [30, 12, 74], // D5
  [42, 6, 76], // E5
  [48, 3, 69], // A4
  [51, 3, 68], // Ab4
  [54, 3, 69], // A4
  [57, 3, 71], // B4
  [60, 3, 72], // C5
  [63, 3, 71], // B4
  [66, 3, 72], // C5
  [69, 3, 74], // D5
  [72, 6, 76], // E5
  [78, 6, 69], // A4
  [84, 6, 71], // B4
  [90, 6, 72], // C5
  [96, 12, 74], // D5
  [108, 12, 76], // E5
  [120, 6, 77], // F5
  [126, 12, 79], // G5
  [138, 6, 81], // A5
  [144, 3, 74], // D5
  [147, 3, 73], // C#5
  [150, 3, 74], // D5
  [153, 3, 76], // E5
  [156, 3, 77], // F5
  [159, 3, 76], // E5
  [162, 3, 77], // F5
  [165, 3, 79], // G5
  [168, 6, 81], // A5
  [174, 6, 81], // A5
  [180, 6, 79], // G5
  [186, 6, 77], // F5
  [192, 12, 76], // E5
  [204, 12, 76], // E5
  [216, 6, 81], // A5
  [222, 12, 83], // B5
  [234, 18, 84], // C6
  [252, 12, 84], // C6
  [264, 12, 83], // B5
  [276, 12, 81], // A5
  [288, 24, 83], // B5
  [312, 6, 83], // B5
  [318, 6, 84], // C6
  [324, 6, 86], // D6
  [330, 6, 87], // Eb6
  [336, 24, 88], // E6
  [366, 6, 64], // E4
  [372, 6, 66], // F#4
  [378, 6, 68], // Ab4
  [384, 24, 69], // A4
  [462, 6, 71], // B4
  [468, 6, 72], // C5
  [474, 6, 74], // D5
  [480, 12, 76], // E5
  [492, 6, 76], // E5
  [498, 6, 77], // F5
  [504, 6, 76], // E5
  [510, 6, 74], // D5
  [516, 6, 72], // C5
  [522, 6, 69], // A4
  [528, 6, 69], // A4
  [534, 6, 71], // B4
  [540, 6, 72], // C5
  [546, 6, 74], // D5
  [552, 12, 76], // E5
  [564, 12, 76], // E5
  [576, 12, 81], // A5
  [588, 6, 81], // A5
  [594, 6, 83], // B5
  [600, 6, 84], // C6
  [606, 6, 84], // C6
  [612, 6, 83], // B5
  [618, 6, 81], // A5
  [624, 6, 79], // G5
  [630, 6, 79], // G5
  [636, 6, 81], // A5
  [642, 6, 77], // F5
  [648, 6, 76], // E5
  [654, 6, 76], // E5
  [660, 12, 76], // E5
  [672, 12, 77], // F5
  [684, 6, 77], // F5
  [690, 6, 76], // E5
  [696, 6, 74], // D5
  [702, 6, 76], // E5
  [708, 6, 77], // F5
  [714, 6, 81], // A5
  [720, 6, 76], // E5
  [726, 6, 76], // E5
  [732, 6, 76], // E5
  [738, 6, 74], // D5
  [744, 12, 72], // C5
  [756, 12, 72], // C5
  [768, 6, 76], // E5
  [774, 6, 76], // E5
  [780, 6, 77], // F5
  [786, 6, 76], // E5
  [792, 6, 74], // D5
  [798, 6, 74], // D5
  [804, 6, 72], // C5
  [810, 6, 71], // B4
  [816, 24, 69], // A4
  [840, 3, 67], // G4
  [843, 3, 69], // A4
  [846, 3, 71], // B4
  [849, 3, 72], // C5
  [852, 3, 74], // D5
  [855, 3, 76], // E5
  [858, 3, 77], // F5
  [861, 3, 78], // F#5
  [864, 24, 79], // G5
  [888, 24, 76], // E5
  [912, 12, 81], // A5
  [924, 36, 79], // G5
  [960, 12, 77], // F5
  [972, 12, 76], // E5
  [984, 12, 74], // D5
  [996, 6, 72], // C5
  [1002, 54, 76], // E5
  [1056, 12, 69], // A4
  [1068, 12, 69], // A4
  [1080, 6, 72], // C5
  [1086, 18, 76], // E5
  [1104, 12, 84], // C6
  [1116, 12, 84], // C6
  [1128, 12, 86], // D6
  [1140, 6, 84], // C6
  [1146, 54, 83], // B5
  [1200, 36, 83], // B5
  [1248, 12, 84], // C6
  [1260, 6, 83], // B5
  [1266, 6, 81], // A5
  [1272, 6, 84], // C6
  [1278, 6, 84], // C6
  [1284, 6, 83], // B5
  [1290, 6, 81], // A5
  [1296, 12, 79], // G5
  [1308, 12, 77], // F5
  [1320, 12, 79], // G5
  [1332, 12, 77], // F5
  [1344, 12, 83], // B5
  [1356, 6, 81], // A5
  [1362, 6, 79], // G5
  [1368, 6, 83], // B5
  [1374, 6, 83], // B5
  [1380, 6, 81], // A5
  [1386, 6, 79], // G5
  [1392, 12, 77], // F5
  [1404, 12, 76], // E5
  [1416, 12, 77], // F5
  [1428, 12, 76], // E5
  [1440, 12, 59], // B3
  [1452, 12, 60], // C4
  [1464, 6, 62], // D4
  [1470, 18, 65], // F4
  [1488, 12, 76], // E5
  [1500, 12, 83], // B5
  [1512, 12, 83], // B5
  [1524, 6, 84], // C6
  [1530, 6, 81], // A5
  [1536, 6, 69], // A4
  [1542, 6, 71], // B4
  [1548, 6, 72], // C5
  [1554, 6, 71], // B4
  [1560, 6, 69], // A4
  [1566, 6, 71], // B4
  [1572, 6, 72], // C5
  [1578, 6, 76], // E5
  [1584, 3, 69], // A4
  [1587, 3, 71], // B4
  [1590, 3, 72], // C5
  [1593, 3, 74], // D5
  [1596, 3, 76], // E5
  [1599, 3, 77], // F5
  [1602, 3, 79], // G5
  [1605, 3, 80], // Ab5
  [1608, 3, 81], // A5
  [1611, 3, 80], // Ab5
  [1614, 3, 81], // A5
  [1617, 3, 83], // B5
  [1620, 3, 84], // C6
  [1623, 3, 83], // B5
  [1626, 3, 84], // C6
  [1629, 3, 86], // D6
  [1632, 6, 88], // E6
  [1644, 12, 89], // F6
  [1656, 6, 88], // E6
  [1668, 12, 89], // F6
  [1680, 6, 88], // E6
  [1686, 6, 88], // E6
  [1692, 6, 88], // E6
  [1698, 6, 88], // E6
  [1710, 6, 71], // B4
  [1716, 6, 72], // C5
  [1722, 6, 74], // D5
  [1728, 12, 76], // E5
  [1740, 6, 76], // E5
  [1746, 6, 77], // F5
  [1752, 6, 76], // E5
  [1758, 6, 74], // D5
  [1764, 6, 72], // C5
  [1770, 6, 71], // B4
  [1776, 6, 69], // A4
  [1782, 6, 71], // B4
  [1788, 6, 72], // C5
  [1794, 6, 74], // D5
  [1800, 12, 76], // E5
  [1812, 12, 76], // E5
  [1824, 12, 81], // A5
  [1836, 6, 81], // A5
  [1842, 6, 83], // B5
  [1848, 6, 84], // C6
  [1854, 6, 84], // C6
  [1860, 6, 83], // B5
  [1866, 6, 81], // A5
  [1872, 6, 79], // G5
  [1878, 6, 79], // G5
  [1884, 6, 81], // A5
  [1890, 6, 77], // F5
  [1896, 6, 76], // E5
  [1902, 6, 76], // E5
  [1908, 12, 76], // E5
  [1920, 12, 77], // F5
  [1932, 6, 77], // F5
  [1938, 6, 76], // E5
  [1944, 6, 74], // D5
  [1950, 6, 76], // E5
  [1956, 6, 77], // F5
  [1962, 6, 81], // A5
  [1968, 6, 79], // G5
  [1974, 6, 77], // F5
  [1980, 6, 76], // E5
  [1986, 6, 74], // D5
  [1992, 12, 72], // C5
  [2004, 12, 72], // C5
  [2016, 6, 76], // E5
  [2022, 6, 76], // E5
  [2028, 6, 77], // F5
  [2034, 6, 76], // E5
  [2040, 6, 74], // D5
  [2046, 6, 74], // D5
  [2052, 6, 72], // C5
  [2058, 6, 71], // B4
  [2064, 24, 69], // A4
  [2088, 3, 67], // G4
  [2091, 3, 69], // A4
  [2094, 3, 71], // B4
  [2097, 3, 72], // C5
  [2100, 3, 74], // D5
  [2103, 3, 76], // E5
  [2106, 3, 77], // F5
  [2109, 3, 78], // F#5
  [2112, 24, 79], // G5
  [2136, 24, 76], // E5
  [2160, 12, 81], // A5
  [2172, 36, 79], // G5
  [2208, 12, 77], // F5
  [2220, 12, 76], // E5
  [2232, 12, 74], // D5
  [2244, 6, 72], // C5
  [2250, 54, 76], // E5
  [2304, 12, 69], // A4
  [2316, 12, 69], // A4
  [2328, 6, 72], // C5
  [2334, 18, 76], // E5
  [2352, 12, 84], // C6
  [2364, 12, 84], // C6
  [2376, 12, 86], // D6
  [2388, 6, 84], // C6
  [2394, 18, 83], // B5
  [2412, 6, 64], // E4
  [2418, 6, 64], // E4
  [2424, 12, 65], // F4
  [2436, 12, 62], // D4
  [2454, 6, 64], // E4
  [2460, 6, 63], // Eb4
  [2466, 6, 64], // E4
  [2472, 6, 66], // F#4
  [2478, 6, 68], // Ab4
  [2484, 6, 69], // A4
  [2490, 6, 71], // B4
  [2496, 12, 84], // C6
  [2508, 6, 83], // B5
  [2514, 6, 81], // A5
  [2520, 6, 84], // C6
  [2526, 6, 84], // C6
  [2532, 6, 83], // B5
  [2538, 6, 81], // A5
  [2544, 12, 79], // G5
  [2556, 12, 77], // F5
  [2568, 12, 79], // G5
  [2580, 12, 77], // F5
  [2592, 12, 83], // B5
  [2604, 6, 81], // A5
  [2610, 6, 79], // G5
  [2616, 6, 83], // B5
  [2622, 6, 83], // B5
  [2628, 6, 81], // A5
  [2634, 6, 79], // G5
  [2640, 12, 77], // F5
  [2652, 12, 76], // E5
  [2664, 12, 77], // F5
  [2676, 12, 76], // E5
  [2688, 12, 59], // B3
  [2700, 12, 60], // C4
  [2712, 6, 62], // D4
  [2718, 18, 65], // F4
  [2736, 12, 76], // E5
  [2748, 12, 83], // B5
  [2760, 12, 83], // B5
  [2772, 6, 84], // C6
  [2778, 6, 81], // A5
  [2784, 6, 69], // A4
  [2790, 6, 71], // B4
  [2796, 6, 72], // C5
  [2802, 6, 71], // B4
  [2808, 6, 69], // A4
  [2814, 6, 72], // C5
  [2820, 6, 76], // E5
  [2826, 6, 81], // A5
  [2832, 3, 67], // G4
  [2835, 3, 69], // A4
  [2838, 3, 71], // B4
  [2841, 3, 72], // C5
  [2844, 3, 74], // D5
  [2847, 3, 76], // E5
  [2850, 3, 77], // F5
  [2853, 3, 78], // F#5
  [2856, 3, 79], // G5
  [2859, 3, 81], // A5
  [2862, 3, 83], // B5
  [2865, 3, 84], // C6
  [2868, 3, 86], // D6
  [2871, 3, 88], // E6
  [2874, 3, 89], // F6
  [2877, 3, 90], // F#6
  [2880, 24, 79], // G5
  [2904, 24, 76], // E5
  [2928, 12, 81], // A5
  [2940, 36, 79], // G5
  [2976, 12, 77], // F5
  [2988, 12, 76], // E5
  [3000, 12, 74], // D5
  [3012, 6, 72], // C5
  [3018, 54, 76], // E5
  [3072, 12, 69], // A4
  [3084, 12, 69], // A4
  [3096, 6, 72], // C5
  [3102, 18, 76], // E5
  [3120, 12, 84], // C6
  [3132, 12, 84], // C6
  [3144, 12, 86], // D6
  [3156, 6, 84], // C6
  [3162, 54, 83], // B5
  [3228, 12, 64], // E4
  [3240, 12, 66], // F#4
  [3252, 12, 68], // Ab4
  [3264, 24, 69], // A4
  [3288, 6, 69], // A4
  [3294, 6, 71], // B4
  [3300, 6, 72], // C5
  [3306, 6, 74], // D5
  [3312, 48, 76], // E5
  [3360, 12, 88], // E6
  [3372, 6, 88], // E6
  [3378, 6, 89], // F6
  [3384, 6, 88], // E6
  [3390, 6, 86], // D6
  [3396, 6, 84], // C6
  [3402, 6, 83], // B5
  [3408, 6, 81], // A5
  [3414, 6, 83], // B5
  [3420, 6, 84], // C6
  [3426, 6, 86], // D6
  [3432, 12, 88], // E6
  [3444, 12, 88], // E6
  [3456, 12, 93], // A6
  [3468, 6, 93], // A6
  [3474, 6, 95], // B6
  [3480, 6, 96], // C7
  [3486, 6, 96], // C7
  [3492, 6, 95], // B6
  [3498, 6, 93], // A6
  [3504, 6, 91], // G6
  [3510, 6, 91], // G6
  [3516, 6, 93], // A6
  [3522, 6, 89], // F6
  [3528, 6, 88], // E6
  [3534, 6, 88], // E6
  [3540, 12, 88], // E6
  [3552, 12, 89], // F6
  [3564, 6, 89], // F6
  [3570, 6, 88], // E6
  [3576, 6, 86], // D6
  [3582, 6, 88], // E6
  [3588, 6, 89], // F6
  [3594, 6, 93], // A6
  [3600, 6, 88], // E6
  [3606, 6, 88], // E6
  [3612, 6, 88], // E6
  [3618, 6, 86], // D6
  [3624, 12, 84], // C6
  [3636, 12, 84], // C6
  [3648, 6, 88], // E6
  [3654, 6, 88], // E6
  [3660, 6, 89], // F6
  [3666, 6, 88], // E6
  [3672, 6, 86], // D6
  [3678, 6, 86], // D6
  [3684, 6, 84], // C6
  [3690, 6, 83], // B5
  [3696, 24, 81], // A5
  [3720, 3, 79], // G5
  [3723, 3, 81], // A5
  [3726, 3, 83], // B5
  [3729, 3, 84], // C6
  [3732, 3, 86], // D6
  [3735, 3, 88], // E6
  [3738, 3, 89], // F6
  [3741, 3, 90], // F#6
  [3744, 24, 91], // G6
  [3768, 24, 88], // E6
  [3792, 12, 93], // A6
  [3804, 36, 91], // G6
  [3840, 12, 89], // F6
  [3852, 12, 88], // E6
  [3864, 12, 86], // D6
  [3876, 6, 84], // C6
  [3882, 54, 88], // E6
  [3936, 12, 81], // A5
  [3948, 12, 81], // A5
  [3960, 6, 84], // C6
  [3966, 18, 88], // E6
  [3984, 12, 96], // C7
  [3996, 12, 96], // C7
  [4008, 12, 98], // D7
  [4020, 6, 96], // C7
  [4026, 18, 95], // B6
  [4044, 6, 88], // E6
  [4050, 6, 88], // E6
  [4056, 12, 89], // F6
  [4068, 12, 86], // D6
  [4086, 6, 88], // E6
  [4092, 6, 87], // Eb6
  [4098, 6, 88], // E6
  [4104, 6, 90], // F#6
  [4110, 6, 92], // Ab6
  [4116, 6, 93], // A6
  [4122, 6, 95], // B6
  [4128, 12, 96], // C7
  [4140, 6, 95], // B6
  [4146, 6, 93], // A6
  [4152, 6, 96], // C7
  [4158, 6, 96], // C7
  [4164, 6, 95], // B6
  [4170, 6, 93], // A6
  [4176, 12, 91], // G6
  [4188, 12, 77], // F5
  [4200, 12, 103], // G7
  [4212, 12, 101], // F7
  [4224, 12, 95], // B6
  [4236, 6, 93], // A6
  [4242, 6, 91], // G6
  [4248, 6, 95], // B6
  [4254, 6, 95], // B6
  [4260, 6, 93], // A6
  [4266, 6, 91], // G6
  [4272, 12, 89], // F6
  [4284, 12, 76], // E5
  [4296, 12, 101], // F7
  [4308, 12, 100], // E7
  [4320, 12, 83], // B5
  [4332, 12, 84], // C6
  [4344, 6, 86], // D6
  [4350, 18, 89], // F6
  [4368, 12, 88], // E6
  [4380, 12, 95], // B6
  [4392, 12, 95], // B6
  [4404, 6, 96], // C7
  [4410, 6, 93], // A6
  [4416, 6, 81], // A5
  [4422, 6, 83], // B5
  [4428, 6, 84], // C6
  [4434, 6, 83], // B5
  [4440, 6, 81], // A5
  [4446, 6, 83], // B5
  [4452, 6, 84], // C6
  [4458, 6, 88], // E6
  [4464, 3, 81], // A5
  [4467, 3, 83], // B5
  [4470, 3, 84], // C6
  [4473, 3, 86], // D6
  [4476, 3, 88], // E6
  [4479, 3, 89], // F6
  [4482, 3, 91], // G6
  [4485, 3, 92], // Ab6
  [4488, 3, 93], // A6
  [4491, 3, 92], // Ab6
  [4494, 3, 93], // A6
  [4497, 3, 95], // B6
  [4500, 3, 96], // C7
  [4503, 3, 95], // B6
  [4506, 3, 96], // C7
  [4509, 3, 98], // D7
  [4512, 6, 81], // A5
  [4518, 6, 83], // B5
  [4524, 6, 84], // C6
  [4530, 6, 83], // B5
  [4536, 6, 81], // A5
  [4542, 6, 83], // B5
  [4548, 6, 84], // C6
  [4554, 6, 88], // E6
  [4560, 3, 81], // A5
  [4563, 3, 83], // B5
  [4566, 3, 84], // C6
  [4569, 3, 86], // D6
  [4572, 3, 88], // E6
  [4575, 3, 89], // F6
  [4578, 3, 91], // G6
  [4581, 3, 92], // Ab6
  [4584, 3, 93], // A6
  [4587, 3, 95], // B6
  [4590, 3, 96], // C7
  [4593, 3, 98], // D7
  [4596, 3, 100], // E7
  [4599, 3, 101], // F7
  [4602, 3, 103], // G7
  [4605, 3, 104], // Ab7
  [4608, 6, 93], // A6
  [4620, 12, 95], // B6
  [4632, 6, 93], // A6
  [4644, 12, 95], // B6
  [4656, 6, 93], // A6
  [4668, 3, 88], // E6
  [4671, 3, 90], // F#6
  [4674, 3, 91], // G6
  [4677, 3, 92], // Ab6
  [4680, 6, 93], // A6
  [4692, 6, 81], // A5
];

// ── トラック定義 ─────
export type BgmTrackId = "maiden" | "konggyo";
type BgmVoice = "musicbox";
type BgmTrackDef = {
  label: string;
  // 選択UIに出す一言（作曲者やループの単位など）。
  description: string;
  bpm: number;
  unitsPerBeat: number;
  loopUnits: number;
  melody: Array<[number, number, number]>;
  // 伴奏パート（あれば）。[開始, 長さ, 音, 強さ]。
  accomp?: Array<[number, number, number, number]>;
  voice: BgmVoice;
  // 通話の下に敷く BGM なので控えめ。音色ごとに素の音圧が違うため、聞こえる大きさが
  // 揃うようトラック別に持つ（音色の調整は pluckTine の partials、全体音量はここ）。
  gain: number;
};
const BGM_TRACKS: Record<BgmTrackId, BgmTrackDef> = {
  maiden: { label: "乙女の祈り", description: "バダジェフスカ作曲・サビ8小節", bpm: MP_BPM, unitsPerBeat: MP_UNITS_PER_BEAT, loopUnits: MP_LOOP_UNITS, melody: MP_MELODY, voice: "musicbox", gain: 0.00675 },
  konggyo: { label: "コンギョ", description: "フルサイズ", bpm: 156, unitsPerBeat: 12, loopUnits: 4704, melody: KONGGYO_MELODY, voice: "musicbox", gain: 0.00831 },
};
export const DEFAULT_BGM_TRACK: BgmTrackId = "maiden";
export const BGM_TRACK_OPTIONS: Array<{ id: BgmTrackId; label: string; description: string; loopSec: number }> =
  (Object.keys(BGM_TRACKS) as BgmTrackId[]).map((id) => {
    const t = BGM_TRACKS[id];
    return { id, label: t.label, description: t.description, loopSec: unitsToSec(t, t.loopUnits) };
  });
export function isBgmTrackId(v: unknown): v is BgmTrackId {
  return v === "maiden" || v === "konggyo";
}

function unitsToSec(track: BgmTrackDef, units: number) {
  return (units * 60) / (track.bpm * track.unitsPerBeat);
}

// 再生用に旋律と伴奏を1本の時系列へまとめる。[開始, 長さ, 音, パート(0=旋律,1=伴奏), 強さ]。
type BgmEvent = [number, number, number, number, number];
const _trackEvents = new Map<BgmTrackId, BgmEvent[]>();
function trackEvents(id: BgmTrackId): BgmEvent[] {
  let ev = _trackEvents.get(id);
  if (!ev) {
    const track = BGM_TRACKS[id];
    ev = [
      ...track.melody.map(([t, d, n]): BgmEvent => [t, d, n, 0, 1]),
      ...(track.accomp ?? []).map(([t, d, n, v]): BgmEvent => [t, d, n, 1, v]),
    ].sort((a, b) => a[0] - b[0]);
    _trackEvents.set(id, ev);
  }
  return ev;
}

const MP_SCHEDULE_AHEAD_SEC = 0.6; // この先の分までまとめて予約しておく
const MP_TICK_MS = 200;            // 予約処理を回す間隔（setInterval のズレは予約時刻で吸収される）

function midiToFreq(note: number) {
  return 440 * Math.pow(2, (note - 69) / 12);
}

// 音高（MIDIノート）ごとの「いま鳴っている歯」。同じ歯をもう一度弾くと前の振動は物理的に
// 失われるので、同じ音高の鳴りっぱなしは常に1本だけにする（下の pluckTine 参照）。
const _tines = new Map<number, GainNode[]>();

// 本物のオルゴール（櫛歯）寄りの 1 音を合成する（完全な本物にはしない）。
//  - 本物の主体：基音は正弦波が主役で、すぐ上（+1.7Hz）と下（-1.7Hz）のうねり、
//    櫛歯（片持ち梁）の非整数比モード 6.27 / 17.55 倍の「ピン」という当たり、
//    響板の色づけ（2.76倍）。減衰・残響もほぼ生の値。
//  - 電子の名残（意図的に残す）：基音に薄く重ねた三角波の芯と、整数次オクターブ（2倍）。
//    これを消すと完全に生の櫛歯になる。
//
// ダンパーが無く音符の長さと関係なく減衰する点と、同じ音を弾き直すと前の鳴りが
// 消える点（連打がにごらない）は本物と同じ扱い。
// soft: 0 = 旋律（通常の弾き）、1 = 伴奏の刻み。伴奏は金属アタック（6.27/17.55倍）と
// うねりを抑えて柔らかく弾く。刻みは毎秒5〜10回鳴るため、旋律と同じ強い当たりで弾くと
// アタックの連射が「ガリガリ」というざらつきに聞こえてしまう。
function pluckTine(ctx: AudioContext, dest: AudioNode, note: number, at: number, velocity: number, soft = 0) {
  const freq = midiToFreq(note);
  // 同じ音の弾き直し：前の鳴りを短く（20ms）消してから新しく鳴らす。
  const prev = _tines.get(note);
  if (prev) {
    for (const g of prev) {
      g.gain.cancelScheduledValues(at);
      g.gain.setTargetAtTime(0, at, 0.02);
    }
  }
  // 減衰の時定数。ほぼ生の値（D4 で約1.0秒、G6 で約0.52秒。耳に残るのは約4倍）。
  // 低い音ほど長く鳴る。
  const pitch01 = Math.min(1, Math.max(0, (note - 62) / 29)); // 0 = D4（低）, 1 = G6（高）
  const tau = 1.0 - 0.48 * pitch01;
  // 0 = C6(84) 以上、1 = 駆け上がりの D4 付近。
  const lowness = Math.min(1, Math.max(0, (84 - note) / 22));
  // 高音側と低音側で数値を渡り歩かせる（lowness=0 で high の値）。
  const byRegister = (high: number, low: number) => high + (low - high) * lowness;
  // 基音の両脇（±1.7Hz）のうねり＝生の箱鳴りの揺れ。
  const shimmerUp = (freq + 1.7) / freq;
  const shimmerDown = (freq - 1.7) / freq;
  // [倍率, 音量, 減衰の時定数(秒), 立ち上がり(秒), 波形]
  const partials: Array<[number, number, number, number, OscillatorType]> = [
    [0.5, byRegister(0.20, 0.05), tau * 0.8, 0.005, "sine"],    // 薄い胴（腰）。控えめに敷くだけ
    [1, byRegister(0.72, 0.48), tau, byRegister(0.004, 0.0025), "sine"],     // 基音の主体：正弦波＝生の櫛歯
    [1, byRegister(0.30, 0.20), tau, byRegister(0.004, 0.0025), "triangle"], // 基音に薄く重ねた芯：電子の名残
    [shimmerDown, byRegister(0.17, 0.10) * (1 - 0.5 * soft), tau * 0.9, 0.004, "sine"],  // うねり（下）
    [shimmerUp, byRegister(0.23, 0.14) * (1 - 0.5 * soft), tau * 0.85, 0.004, "sine"],    // うねり（上）
    [2, 0.08, tau * 0.5, 0.003, "sine"],                        // 整数次オクターブ：電子の名残（薄く）
    [2.76, 0.08, tau * 0.3, 0.004, "sine"],                     // 響板の色づけ
    [6.27, byRegister(0.22, 0.42) * (1 - 0.65 * soft), Math.max(0.05, tau * 0.11), 0.0015 + 0.002 * soft, "sine"], // 櫛歯の第2モード：本物の当たり
    [17.55, byRegister(0.08, 0.15) * (1 - 0.75 * soft), 0.02, 0.001 + 0.002 * soft, "sine"],  // 「ピン」という金属のアタック
  ];
  const gains: GainNode[] = [];
  for (const [ratio, level, ptau, attack, wave] of partials) {
    const f = freq * ratio;
    if (f > 16000 || level < 0.001) continue; // 可聴域外・無音の成分は鳴らさない（無駄なノード生成を避ける）
    const osc = ctx.createOscillator();
    const g = ctx.createGain();
    osc.type = wave;
    osc.frequency.setValueAtTime(f, at);
    const peak = velocity * level;
    g.gain.setValueAtTime(0.0001, at);
    g.gain.exponentialRampToValueAtTime(peak, at + attack);
    // 折れ目のない指数減衰（setTargetAtTime）。ランプを段継ぎするより滑らかで、実物の減衰そのもの。
    g.gain.setTargetAtTime(0, at + attack, ptau);
    osc.connect(g).connect(dest);
    osc.start(at);
    osc.stop(at + attack + ptau * 7 + 0.05); // 7τ ≈ -60dB まで鳴らしてから片付ける
    gains.push(g);
  }
  _tines.set(note, gains);
}

// 短い残響のインパルス応答を合成する（外部ファイル不要）。
// 電子の乾いた鳴りと本物の箱鳴りの中間として、小さな箱の気配が
// うっすら乗る程度に短く薄く敷く。エネルギーを 1 に正規化してあるので、
// ウェット量は接続側のゲインだけで決まる。
let _boxIR: AudioBuffer | null = null;
function buildBoxIR(ctx: AudioContext): AudioBuffer {
  if (_boxIR && _boxIR.sampleRate === ctx.sampleRate) return _boxIR;
  const sr = ctx.sampleRate;
  const len = Math.floor(sr * 1.0);
  const buf = ctx.createBuffer(2, len, sr);
  for (let ch = 0; ch < 2; ch++) {
    const d = buf.getChannelData(ch);
    let lp = 0;
    for (let i = 0; i < len; i++) {
      // one-pole で 1.7kHz あたりから上を丸める＝木の箱の暗めの響き
      lp += 0.25 * (Math.random() * 2 - 1 - lp);
      d[i] = lp * Math.exp(-i / sr / 0.25);
    }
    let energy = 0;
    for (let i = 0; i < len; i++) energy += d[i] * d[i];
    const scale = 1 / Math.sqrt(energy);
    for (let i = 0; i < len; i++) d[i] *= scale;
  }
  _boxIR = buf;
  return buf;
}

// 再生中の状態。null なら停止中。input が各音の接続先、master はフェード用のゲイン。
let _bgm: { trackId: BgmTrackId; input: AudioNode; master: GainNode; timer: ReturnType<typeof setInterval>; loopStart: number; index: number } | null = null;

export function isBgmPlaying() {
  return _bgm !== null;
}

export function currentBgmTrackId(): BgmTrackId | null {
  return _bgm?.trackId ?? null;
}

// 指定トラックをループ再生する。setInterval で「先読み予約」だけを回し、実際の発音時刻は
// AudioContext の時計で指定するので、タイマーのズレでリズムが崩れない。
//
// elapsedSec: 再生開始からの経過時間（サーバの bgmStartedAt 基準）。ループ長で割った余りの
// 位置から再生を始めるので、途中入室でも全員が同じ小節を聞く（それより前の音の余韻は再現しない）。
export function startBgm(trackId: BgmTrackId, elapsedSec = 0) {
  try {
    const track = BGM_TRACKS[trackId];
    const ctx = ensureAudioContext();
    if (!ctx || !track || _bgm) return;
    const master = ctx.createGain();
    master.gain.setValueAtTime(0.0001, ctx.currentTime);
    master.gain.exponentialRampToValueAtTime(track.gain, ctx.currentTime + 0.25);
    master.connect(ctx.destination);

    // 出力チェーン（各音 → tone → master → 出力）。高いほうを軽く落として耳当たりを丸くし、
    // 箱の残響をドライと並行に薄く混ぜる（tone → verb → wet → master）。
    const tone = ctx.createBiquadFilter();
    tone.type = "lowpass";
    tone.frequency.value = 10000;
    tone.Q.value = 0.7;
    tone.connect(master);
    const verb = ctx.createConvolver();
    verb.normalize = false; // IR 側でエネルギーを正規化済み。ウェット量は wet.gain だけで決める
    verb.buffer = buildBoxIR(ctx);
    const wet = ctx.createGain();
    wet.gain.value = 0.18;
    tone.connect(verb).connect(wet).connect(master);
    _tines.clear();
    const input: AudioNode = tone;

    // 経過時間 → ループ内の再生位置。位置より前の音は飛ばし、次に来る音から予約を始める。
    const events = trackEvents(trackId);
    const loopDur = unitsToSec(track, track.loopUnits);
    const pos = ((elapsedSec % loopDur) + loopDur) % loopDur;
    let index = events.findIndex(([t]) => unitsToSec(track, t) >= pos);
    let loopStart = ctx.currentTime + 0.15 - pos;
    if (index === -1) { index = 0; loopStart += loopDur; } // 位置が最終音より後ろ＝末尾の休符中。次のループ頭から

    const state = { trackId, input, master, timer: undefined as unknown as ReturnType<typeof setInterval>, loopStart, index };
    _bgm = state;

    const pump = () => {
      if (_bgm !== state) return; // 停止後に残ったタイマーは何もしない
      const horizon = ctx.currentTime + MP_SCHEDULE_AHEAD_SEC;
      while (state.loopStart + unitsToSec(track, events[state.index][0]) < horizon) {
        const [t, d, note, part, baseVel] = events[state.index];
        const when = state.loopStart + unitsToSec(track, t);
        const durSec = unitsToSec(track, d);
        // 高い音ほど耳につくので、上に行くほど少し弱く叩く。
        // 低音側は倍音を持ち上げたぶん全体の音量が増えるので、そのぶん控えめに叩く。
        const lowness = Math.min(1, Math.max(0, (84 - note) / 22));
        // 装飾音（トリルや走句：0.1秒未満）は軽く弾く。強く弾くと旋律より目立ってしまう。
        // ※ 長さは減衰には使わない：オルゴールにはダンパーが無く、歯は固有の減衰で鳴り続ける。
        const grace = durSec < 0.1 ? 0.5 : 1;
        // 伴奏パート（part=1）は一段下げ、ベース/和音の強弱（baseVel）を反映し、柔らかく弾く。
        const partLevel = part === 1 ? baseVel * 0.7 : 1;
        const velocity = (1 - ((note - 62) / 29) * 0.35) * (1 - 0.15 * lowness) * grace * partLevel;
        pluckTine(ctx, state.input, note, when, velocity, part === 1 ? 1 : 0);
        state.index++;
        // 末尾まで予約したら、次のループの先頭へ折り返す（継ぎ目なくつながる）。
        if (state.index >= events.length) {
          state.index = 0;
          state.loopStart += loopDur;
        }
      }
    };
    pump();
    state.timer = setInterval(pump, MP_TICK_MS);
  } catch {
    /* BGM が鳴らなくても通話は続ける */
  }
}

// 再生中の曲と位置をサーバ基準に合わせ直す。曲が違えば掛け替え、同じ曲なら 1.5 秒以上
// ずれている場合だけ作り直す（タブのスリープで AudioContext が止まっていた後など）。
// suspended 中は時計が進んでおらず位置の比較が無意味なので何もしない（resume 後の次回同期で直る）。
export function syncBgm(trackId: BgmTrackId, elapsedSec: number) {
  const state = _bgm;
  const ctx = _audioCtx;
  if (!state || !ctx) return;
  if (state.trackId !== trackId) {
    stopBgm();
    startBgm(trackId, elapsedSec);
    return;
  }
  if (ctx.state !== "running") return;
  const track = BGM_TRACKS[trackId];
  const loopDur = unitsToSec(track, track.loopUnits);
  const target = ((elapsedSec % loopDur) + loopDur) % loopDur;
  const current = (((ctx.currentTime - state.loopStart) % loopDur) + loopDur) % loopDur;
  const diff = Math.abs(target - current);
  if (Math.min(diff, loopDur - diff) < 1.5) return;
  stopBgm();
  startBgm(trackId, elapsedSec);
}

export function stopBgm() {
  const state = _bgm;
  if (!state) return;
  _bgm = null;
  clearInterval(state.timer);
  try {
    const ctx = _audioCtx;
    if (!ctx) return;
    const now = ctx.currentTime;
    // 予約済みの音を鳴りっぱなしで切るとプツッと鳴るので、0.4秒でフェードしてから切り離す。
    state.master.gain.cancelScheduledValues(now);
    state.master.gain.setValueAtTime(Math.max(state.master.gain.value, 0.0001), now);
    state.master.gain.exponentialRampToValueAtTime(0.0001, now + 0.4);
    setTimeout(() => {
      try { state.input.disconnect(); state.master.disconnect(); } catch { /* すでに切断済み */ }
    }, 700);
  } catch {
    /* 停止できなくても致命的ではない */
  }
}
