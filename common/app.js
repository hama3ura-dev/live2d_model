// スマホ縦画面用 Live2D ビューア（PSD2Live の Web 書き出し .p2lrt を再生）
//   - 何もしないとき: 呼吸・まばたき・小さな揺れ・しっぽのゆらゆら
//   - 頭 / おなか / しっぽ をタップ・なでると反応
//   - 両手バタバタ（ParamArmFlapL/R があるモデル）: 頭をタップしたときと、待機中にときどき
// モデルは ?model=model/xxx.p2lrt で切り替え（既定は CONFIG.model）。?debug=1 で判定範囲を表示。
import { P2LPlayer } from "./p2l.js";

const CONFIG = {
  model: "model/nanachi.p2lrt",
  wasm: "p2l_runtime.wasm",
  // 画面に対するキャラの大きさ（1 = 縦いっぱい）。上下の余白を少し残す。
  fill: 0.96,
  // 当たり判定: ヒットエリア名やメッシュ ID をこの正規表現で部位に振り分ける（tail を優先）
  match: {
    tail: /tail|shippo|尻尾|しっぽ/i,
    head: /head|face|hair|fringe|(?<!w)ear|eye|brow|mouth|nose|頭|顔|髪|耳/i, // Topwear 等の "wear" は耳にしない
    belly: /body|belly|torso|top|chest|bust|bottom|abdomen|胴|体|おなか|腹/i,
  },
  // メッシュで決まらないときの予備判定（キャラ全体の外接枠に対する縦位置の割合）
  fallbackHeadRatio: 0.38,
};

const params = new URLSearchParams(location.search);
// wasm と既定モデルは app.js の場所を基準に、ページが指定するモデル（?model= または
// <html data-model="xxx.p2lrt">）はそのページの場所を基準に解決する。
const BASE = new URL(".", import.meta.url);
const pageModel = params.get("model") || document.documentElement.dataset.model;
const MODEL_URL = pageModel ? new URL(pageModel, location.href).href : new URL(CONFIG.model, BASE).href;
CONFIG.wasm = new URL(CONFIG.wasm, BASE).href;
const DEBUG = params.has("debug");
// おへそ: ページが <html data-navel="x,y,半径">（リグのキャンバス座標）を指定したら、
// おなかの反応はこの円の中だけにする（体のほかの場所を触っても反応しない）
const NAVEL = (() => {
  const v = (document.documentElement.dataset.navel || "").split(",").map(Number);
  return v.length === 3 && v.every(Number.isFinite) ? { x: v[0], y: v[1], r: v[2] } : null;
})();

const canvas = document.getElementById("stage");
const fx = document.getElementById("fx");
const msg = document.getElementById("msg");
const debugBox = document.getElementById("debug");
const zonesSvg = document.getElementById("zones");
const startOverlay = document.getElementById("start");

const clamp = (v, a, b) => Math.max(a, Math.min(b, v));
const lerp = (a, b, t) => a + (b - a) * t;
const now = () => performance.now() / 1000;

function showMessage(text) {
  msg.textContent = text;
  msg.style.display = "block";
}

function pop(x, y, text) {
  const el = document.createElement("div");
  el.className = "pop";
  el.textContent = text;
  el.style.left = x + "px";
  el.style.top = y + "px";
  fx.appendChild(el);
  setTimeout(() => el.remove(), 1000);
}

function vibrate(ms) {
  if (navigator.vibrate) navigator.vibrate(ms);
}

// ---------------------------------------------------------------- 読み込み
let player;
try {
  player = await P2LPlayer.create(canvas, CONFIG.wasm, MODEL_URL);
} catch (e) {
  showMessage(`モデルを読み込めませんでした: ${MODEL_URL}\n${e.message}\n\nPSD2Live の Web 書き出しの .p2lrt を viewer/model/ に置いてください。`);
  throw e;
}
player.stop(); // 独自ループで回す（パラメータを毎フレーム重ねるため）

const P = new Set(player.parameters);
const has = (id) => P.has(id);
const ranges = Object.fromEntries(player.parameterRanges().map((r) => [r.id, r]));
const findParams = (re) => player.parameters.filter((id) => re.test(id));
// しっぽ: 付け根を中心に回す専用パラメータ ParamTailWag があればそれで大きく振る
// （物理演算のパラメータは毎フレーム上書きされ、ほとんど動かないため）
// PSD2Live のボーンで作ったモデルは「しっぽ振り」(ParamSkelTailSwing) で振る
const tailParams = has("ParamTailWag") ? ["ParamTailWag"] : has("ParamSkelTailSwing") ? ["ParamSkelTailSwing"] : findParams(/tail|shippo|尻尾/i);
// 腕のバタバタ: 肩を中心に回す専用パラメータ（-1 で上、+1 で下）
const flapParams = ["ParamArmFlapL", "ParamArmFlapR"].filter(has);
// 耳のピクピク: 付け根を中心に回す専用パラメータ（+1 で耳先が外向き）
const earParams = ["ParamEarL", "ParamEarR"].filter(has);
// 耳のメッシュ（耳パラメータがあるモデルだけ、耳を頭とは別の部位にする）
const earMeshes = earParams.length ? player.meshIds.map((id, m) => (/(?<!w)ears?(?:[LR_-]|$)|耳/i.test(id) ? m : -1)).filter((m) => m >= 0) : [];
// 部位ごとに動かせるモデル（長ぬこなど）: 手・足・シャツのすそ・アホ毛を、それぞれ単独で動かす
//   腕・足: PSD2Live のボーン（ParamArmRA 上腕 / ParamArmRB 前腕、ParamLegRA ふともも / ParamLegRB すね / ParamFootR 足、単位は度）
//   ParamHemSway すそ（-1..1）/ ParamAhogeHop アホ毛（-1..1）
// ページが <html data-reactions="naganuko"> なら、頭とおなかの反応も長ぬこ用にする
const STYLE = document.documentElement.dataset.reactions || "";
const SKEL_ARMS = has("ParamArmRA") && has("ParamArmLA");
const SKEL_LEGS = has("ParamLegRA") && has("ParamLegLA");
const meshIdx = (re) => player.meshIds.map((id, m) => (re.test(id) ? m : -1)).filter((m) => m >= 0);
const topMeshes = has("ParamHemSway") ? meshIdx(/topwear/i) : [];
const armMeshes = SKEL_ARMS ? meshIdx(/handwear|arm/i) : [];
const legMeshes = SKEL_LEGS ? meshIdx(/legwear|footwear|^ArtMesh(?:Leg|Foot)/i) : [];
// 体の前にある頭のパーツ（前髪など）を触ったときは、シャツより頭を優先する
const frontHeadMeshes = topMeshes.length ? meshIdx(/front|face|(?<!w)ear|eye|brow|mouth|nose|headwear/i) : [];
const findExpression = (re) => player.expressions.find((id) => re.test(id)) ?? null;
const EXP = {
  happy: findExpression(/smile|happy|joy|笑/i),
  shy: findExpression(/shy|blush|照/i),
  surprised: findExpression(/surpris|驚/i),
};
const idleClip = player.clips.find((id) => /idle/i.test(id));
if (idleClip) player.play(idleClip);
player.behaviors(1 | 2 | 4); // まばたき・呼吸・視線

// パラメータを範囲内で設定（モデルにないものは無視）
function set(id, value) {
  if (!has(id)) return;
  const r = ranges[id];
  player.setParameter(id, r ? clamp(value, r.min, r.max) : value);
}
// -1..1 の正規化値を範囲に写像（0 が既定値）
function setN(id, n) {
  if (!has(id)) return;
  const r = ranges[id];
  if (!r) return;
  const v = n >= 0 ? lerp(r.default, r.max, n) : lerp(r.default, r.min, -n);
  player.setParameter(id, v);
}

// ---------------------------------------------------------------- 画面いっぱいに配置
let bounds = null; // キャラの外接枠（リグのキャンバス座標）
function measureBounds() {
  let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
  for (let m = 0; m < player.meshes.length; m++) {
    const v = player.meshVertices(m);
    for (let i = 0; i < v.length; i += 2) {
      const x = v[i], y = v[i + 1];
      if (!Number.isFinite(x) || !Number.isFinite(y)) continue;
      if (x < x0) x0 = x; if (x > x1) x1 = x;
      if (y < y0) y0 = y; if (y > y1) y1 = y;
    }
  }
  if (x0 > x1) return { x0: 0, y0: 0, x1: player.width, y1: player.height };
  return { x0, y0, x1, y1 };
}
function fitView() {
  if (!bounds) return;
  const r = canvas.getBoundingClientRect();
  const fitBase = Math.min(r.width / player.width, r.height / player.height);
  const bw = bounds.x1 - bounds.x0, bh = bounds.y1 - bounds.y0;
  // 縦いっぱいを基本に、横がはみ出すなら横に合わせる
  const scale = Math.min((r.height * CONFIG.fill) / bh, (r.width * 0.98) / bw);
  player.view.zoom = scale / fitBase;
  const cx = (bounds.x0 + bounds.x1) / 2, cy = (bounds.y0 + bounds.y1) / 2;
  player.view.x = (player.width / 2 - cx) * scale;
  player.view.y = (player.height / 2 - cy) * scale;
  drawZones();
}
window.addEventListener("resize", fitView);
window.addEventListener("orientationchange", () => setTimeout(fitView, 200));

// ---------------------------------------------------------------- 当たり判定
function meshBox(m) {
  const v = player.meshVertices(m);
  let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
  for (let i = 0; i < v.length; i += 2) {
    x0 = Math.min(x0, v[i]); x1 = Math.max(x1, v[i]);
    y0 = Math.min(y0, v[i + 1]); y1 = Math.max(y1, v[i + 1]);
  }
  return x0 <= x1 ? { x0, y0, x1, y1 } : null;
}
// 三角形単位で点が含まれるか（外接枠より正確）
function meshContains(m, x, y) {
  const v = player.meshVertices(m);
  const idx = player.meshes[m].indices;
  for (let i = 0; i + 2 < idx.length; i += 3) {
    const a = idx[i] * 2, b = idx[i + 1] * 2, c = idx[i + 2] * 2;
    const d1 = (x - v[b]) * (v[a + 1] - v[b + 1]) - (v[a] - v[b]) * (y - v[b + 1]);
    const d2 = (x - v[c]) * (v[b + 1] - v[c + 1]) - (v[b] - v[c]) * (y - v[c + 1]);
    const d3 = (x - v[a]) * (v[c + 1] - v[a + 1]) - (v[c] - v[a]) * (y - v[a + 1]);
    const neg = d1 < 0 || d2 < 0 || d3 < 0, pos = d1 > 0 || d2 > 0 || d3 > 0;
    if (!(neg && pos)) return true;
  }
  return false;
}
const meshPart = player.meshIds.map((id) => {
  for (const part of ["tail", "head", "belly"]) if (CONFIG.match[part].test(id)) return part;
  return null;
});

// 向かって左がキャラの右（R）
function sideOf(m) {
  const b = meshBox(m);
  return b && (b.x0 + b.x1) / 2 < player.width / 2 ? "R" : "L";
}
// 手・足・シャツ（すそ／おなか）。専用パラメータがないモデルでは null
function limbAt(x, y) {
  if (frontHeadMeshes.some((m) => meshContains(m, x, y))) return null;
  for (const m of topMeshes) {
    if (!meshContains(m, x, y)) continue;
    const b = meshBox(m);
    return y > b.y1 - (b.y1 - b.y0) * 0.12 ? "hem" : "twist"; // 下の 12% がすそ
  }
  for (const m of armMeshes) if (meshContains(m, x, y)) return "arm" + sideOf(m);
  for (const m of legMeshes) if (meshContains(m, x, y)) return "leg" + sideOf(m);
  return null;
}

function regionAt(clientX, clientY) {
  const [x, y] = player.toRig(clientX, clientY);
  const limb = limbAt(x, y);
  if (limb) return limb;
  // 0) おへその円（後ろ髪などが体の後ろまで広がっていても、ここが最優先）
  if (NAVEL && Math.hypot(x - NAVEL.x, y - NAVEL.y) <= NAVEL.r) return "belly";
  // 0') 耳（頭のヒットエリアより先に見る）
  if (earMeshes.some((m) => meshContains(m, x, y))) return "ear";
  // 1) モデルに設定されたヒットエリア
  const area = player.hitTest(clientX, clientY);
  if (area) for (const part of ["tail", "head", "belly"]) if (CONFIG.match[part].test(area)) return part === "belly" && NAVEL ? null : part; // おへそ以外の体は反応しない
  // 2) メッシュ（しっぽ → 頭 → おなか の優先順。おへそ指定があればおなかは円で判定）
  for (const part of NAVEL ? ["tail", "head"] : ["tail", "head", "belly"]) {
    for (let m = 0; m < meshPart.length; m++) {
      if (meshPart[m] === part && meshContains(m, x, y)) return part;
    }
  }
  if (NAVEL) return null; // おへそ以外の体は反応しない
  // 3) 予備: キャラの枠内なら縦位置で頭／おなか
  if (bounds && x >= bounds.x0 && x <= bounds.x1 && y >= bounds.y0 && y <= bounds.y1) {
    const t = (y - bounds.y0) / (bounds.y1 - bounds.y0);
    return t < CONFIG.fallbackHeadRatio ? "head" : "belly";
  }
  return null;
}

function drawZones() {
  if (!DEBUG) return;
  zonesSvg.style.display = "block";
  const { scale, left, top } = player.layout();
  const colors = { head: "#6cf", belly: "#fc6", tail: "#f6c", ear: "#9f6", limb: "#f96" };
  let out = "";
  for (const m of [...topMeshes, ...armMeshes, ...legMeshes]) {
    const b = meshBox(m);
    if (b) out += `<rect x="${b.x0 * scale + left}" y="${b.y0 * scale + top}" width="${(b.x1 - b.x0) * scale}" height="${(b.y1 - b.y0) * scale}" fill="none" stroke="${colors.limb}" stroke-dasharray="4 3"/>`;
  }
  for (let m = 0; m < meshPart.length; m++) {
    const part = meshPart[m];
    const b = part && meshBox(m);
    if (!b) continue;
    if (NAVEL && part === "belly") continue;
    out += `<rect x="${b.x0 * scale + left}" y="${b.y0 * scale + top}" width="${(b.x1 - b.x0) * scale}" height="${(b.y1 - b.y0) * scale}" fill="none" stroke="${colors[part]}" stroke-dasharray="4 3"/>`;
  }
  if (NAVEL) out += `<circle cx="${NAVEL.x * scale + left}" cy="${NAVEL.y * scale + top}" r="${NAVEL.r * scale}" fill="none" stroke="${colors.belly}" stroke-dasharray="4 3"/>`;
  zonesSvg.innerHTML = out;
}

// ---------------------------------------------------------------- 反応の状態
const state = {
  reaction: null, // { kind, t0, dur }
  stroke: 0, // なでなでの強さ 0..1
  look: { x: 0, y: 0, tx: 0, ty: 0 },
  tailBoost: 0, // しっぽの振れ幅ブースト
  tailPhase: 0, // しっぽの振りの位相（速さが変わってもなめらかに）
  flap: null, // 両手バタバタ { t0, dur }
  ear: null, // 耳のピクピク { t0 }
  limb: {}, // 手・足・すそ・アホ毛の動き始めの時刻 { armR, armL, legR, legL, hem, ahoge }
  nextIdleFlap: now() + 8 + Math.random() * 8, // 待機中に自分からバタバタする時刻
  lastExpression: null,
};

// 両手を上下にバタバタさせる（腕のパラメータがないモデルでは何もしない）
function flap(dur = 1.6) {
  if (!flapParams.length) return;
  state.flap = { t0: now(), dur };
}

// 両耳をピクッ・ピクピクさせる（耳のパラメータがないモデルでは何もしない）
function twitchEars() {
  if (!earParams.length) return;
  state.ear = { t0: now() };
}
// ピクッ（大きく1回）→ 少しあけて ピクピク（小さく2回）
function earPose(e) {
  const bump = (c, w, a) => a * Math.exp(-(((e - c) / w) ** 2));
  return bump(0.07, 0.05, 1) + bump(0.4, 0.04, 0.75) + bump(0.54, 0.04, 0.75);
}

// 手・足・すそ・アホ毛の動きの長さ（秒）
const LIMB_DUR = { armR: 1.8, armL: 1.8, legR: 1.9, legL: 1.5, hem: 2.4, ahoge: 2.2 };
// 動き始めからの経過秒（終わったら null）
function limbTime(kind) {
  const t0 = state.limb[kind];
  if (t0 == null) return null;
  const e = now() - t0;
  if (e > LIMB_DUR[kind]) { state.limb[kind] = null; return null; }
  return e;
}

function setExpression(id) {
  if (id === state.lastExpression) return;
  state.lastExpression = id;
  player.expression(id);
}

function react(kind, x, y) {
  const t = now();
  if (kind === "ear") { // 耳は表情や体の反応とは別に、耳だけピクピク
    if (state.ear && t - state.ear.t0 < 0.7) return;
    twitchEars(); pop(x, y, "!"); vibrate([10, 60, 10, 30, 10]);
    return;
  }
  if (LIMB_DUR[kind]) { // 手・足・すそは、それぞれ単独で動く（ほかの反応と重なってよい）
    const t0 = state.limb[kind];
    if (t0 != null && t - t0 < 0.35) return;
    state.limb[kind] = t;
    pop(x, y, kind === "hem" ? "～" : kind.startsWith("leg") ? "♪" : "!");
    vibrate(15);
    return;
  }
  const cur = state.reaction;
  if (cur && cur.kind === kind && t - cur.t0 < 0.25) return; // 連打の重複を抑える
  const NAGA = STYLE === "naganuko";
  if (NAGA && kind === "belly") kind = "twist"; // 体のヒットエリアに当たったときも、よじる反応にする
  const dur = { head: NAGA ? 2.8 : 1.8, belly: 1.6, tail: 2.2, twist: 2.4 }[kind];
  state.reaction = { kind, t0: t, dur };
  if (kind === "head" && NAGA) { setExpression(null); state.limb.ahoge = t; pop(x, y, "!"); vibrate([15, 40, 15]); return; }
  if (kind === "twist") { setExpression(null); pop(x, y, "♪"); vibrate(20); return; }
  if (kind === "head") { setExpression(EXP.happy); pop(x, y, "♪"); flap(); } // うれしくてバタバタ
  if (kind === "belly") { setExpression(null); pop(x, y, "!?"); vibrate(30); } // 表情はフレームごとに直接つける（目をつむって O の口）
  if (kind === "tail") { state.tailBoost = 1; setExpression(EXP.surprised ?? EXP.happy); pop(x, y, "!"); vibrate([20, 40, 20]); }
}

// ---------------------------------------------------------------- タッチ（タップ・なでなで）
let pointer = null; // { id, x, y, part, dist, t }
canvas.addEventListener("pointerdown", (e) => {
  const part = regionAt(e.clientX, e.clientY);
  pointer = { id: e.pointerId, x: e.clientX, y: e.clientY, part, dist: 0, t: now() };
  canvas.setPointerCapture(e.pointerId);
  lookToward(e.clientX, e.clientY);
});
canvas.addEventListener("pointermove", (e) => {
  if (!pointer || e.pointerId !== pointer.id) return;
  const d = Math.hypot(e.clientX - pointer.x, e.clientY - pointer.y);
  pointer.dist += d;
  pointer.x = e.clientX; pointer.y = e.clientY;
  lookToward(e.clientX, e.clientY);
  if (pointer.part === "head" || pointer.part === "belly") {
    // なでなで: 動いた距離に応じて気持ちよさが上がる
    state.stroke = clamp(state.stroke + d / 400, 0, 1);
    if (pointer.dist > 60 && (!state.reaction || state.reaction.kind !== pointer.part)) react(pointer.part, e.clientX, e.clientY);
    if (state.reaction && state.reaction.kind === pointer.part) state.reaction.t0 = now(); // なでている間は反応を延長
    if (Math.random() < d / 600) pop(e.clientX, e.clientY, pointer.part === "head" ? "♡" : "…♪");
  }
  if (pointer.part === "tail") state.tailBoost = 1;
  if (pointer.part === "ear" && pointer.dist > 30) react("ear", e.clientX, e.clientY); // なでると何度もピクピク
});
const endPointer = (e) => {
  if (!pointer || e.pointerId !== pointer.id) return;
  if (pointer.part && pointer.dist < 20 && now() - pointer.t < 0.5) react(pointer.part, e.clientX, e.clientY);
  pointer = null;
  state.look.tx = 0; state.look.ty = 0;
};
canvas.addEventListener("pointerup", endPointer);
canvas.addEventListener("pointercancel", endPointer);

function lookToward(cx, cy) {
  const r = canvas.getBoundingClientRect();
  state.look.tx = clamp(((cx - r.left) / r.width) * 2 - 1, -1, 1);
  state.look.ty = clamp(1 - ((cy - r.top) / r.height) * 2, -1, 1);
}

document.getElementById("startBtn").addEventListener("click", () => {
  startOverlay.style.display = "none";
});

// ---------------------------------------------------------------- 毎フレームの動き
function pulse(t) { return Math.sin(Math.PI * clamp(t, 0, 1)); } // 0→1→0

let last = performance.now();
let fitted = false;
function frame(ms) {
  const dt = Math.min((ms - last) / 1000, 0.1);
  last = ms;
  const t = ms / 1000;

  // 待機: ゆっくり体が揺れる（呼吸とまばたきはランタイムの機能）
  let angleX = Math.sin(t * 0.7) * 0.12;
  let angleY = Math.sin(t * 0.53 + 1) * 0.08;
  let angleZ = Math.sin(t * 0.45) * 0.10;
  let bodyX = Math.sin(t * 0.6 + 0.5) * 0.08;
  let bodyY = 0;
  let bodyZ = Math.sin(t * 0.45 - 0.6) * 0.08;
  let eyeOpen = null, eyeSmile = 0, cheek = 0, mouthForm = 0, mouthOpen = null, mouthO = 0;
  let mouthA = 0, brow = 0, upperBody = 0;
  let hem = Math.sin(t * 0.9) * 0.12; // すそ: 普段もほんの少しゆれる
  let ahoge = Math.sin(t * 1.4) * 0.12; // アホ毛: 普段もほんの少しゆれる
  let tailAmp = 0.35, tailSpeed = 4; // 速さは角速度（rad/秒）

  // 反応
  const r = state.reaction;
  if (r) {
    const p = (now() - r.t0) / r.dur;
    if (p >= 1) {
      state.reaction = null;
      setExpression(null);
    } else {
      const k = pulse(p);
      const e = now() - r.t0;
      if (r.kind === "head" && STYLE === "naganuko") {
        // 頭をゆっくり左右にゆらす
        const sway = Math.sin(e * Math.PI * 2 * 0.45) * Math.min(1, e * 3, (1 - p) * 4);
        angleZ += sway * 0.7;
        angleX += sway * 0.3;
        // 目を大きく（最初の 1/3）→ 目をとじて口を大きくあける → ゆっくり戻す
        const W = 0.32;
        if (p < W) {
          const wide = Math.min(1, p * 8);
          eyeOpen = 1 + 0.9 * wide;
          brow = 0.8 * wide;
        } else {
          const shut = Math.min(1, (p - W) * 10, (1 - p) * 5);
          eyeOpen = 1 - shut;
          mouthOpen = shut; mouthA = shut;
          brow = 0.8 * Math.max(0, 1 - (p - W) * 10);
        }
        tailAmp = 0.6; tailSpeed = 10;
      } else if (r.kind === "twist") {
        // おなか: くすぐったそうに体をよじる（体と頭を逆向きにひねる）
        const tw = Math.sin(e * Math.PI * 2 * 0.8) * k;
        bodyX += 0.9 * tw; bodyZ += 0.4 * tw;
        upperBody = 12 * tw; // ボーンのあるモデルは上半身を腰からひねる（度）
        angleX += -0.6 * tw; angleZ += -0.25 * tw;
        hem += 0.35 * Math.sin(e * Math.PI * 2 * 0.8 - 0.8) * k; // すそが少し遅れてついてくる
        eyeSmile = 0.5 * k; mouthForm = 0.6 * k; cheek = 0.4 * k;
      } else if (r.kind === "head") {
        angleZ += Math.sin(t * 3) * 0.35 * k; // うれしそうに首をかしげる
        angleY += -0.25 * k;
        eyeSmile = k; eyeOpen = 1 - 0.7 * k; mouthForm = k; cheek = 0.6 * k;
        tailAmp = 0.7; tailSpeed = 12;
      } else if (r.kind === "belly") {
        bodyY += -0.6 * k; // びくっと身を引く
        angleY += 0.4 * k;
        bodyZ += Math.sin(t * 14) * 0.15 * k * (1 - p);
        // おへそ: 目をぎゅっとつむって口を O の形に（すぐ閉じて、終わりにゆっくり戻す）
        const kk = Math.min(1, p * 8, (1 - p) * 3);
        eyeOpen = 1 - kk; mouthO = kk; mouthOpen = 0.5 * kk; mouthForm = -0.6 * kk;
        cheek = kk;
        tailAmp = 0.8; tailSpeed = 14;
      } else if (r.kind === "tail") {
        angleX += -0.5 * k; // 振り返るように
        bodyX += -0.4 * k;
        mouthOpen = 0.5 * k;
      }
    }
  }
  // なでなでの余韻
  if (state.stroke > 0) {
    eyeSmile = Math.max(eyeSmile, state.stroke);
    cheek = Math.max(cheek, state.stroke * 0.8);
    state.stroke = Math.max(0, state.stroke - dt * 0.6);
  }
  // しっぽ: 普段はゆらゆら、触られたら大きく振る
  if (state.tailBoost > 0) {
    tailAmp = Math.max(tailAmp, state.tailBoost);
    tailSpeed = Math.max(tailSpeed, 24 * Math.min(1, state.tailBoost * 1.5)); // バタバタバタ（約 4 回/秒）
    state.tailBoost = Math.max(0, state.tailBoost - dt * 0.5);
  }
  setN("ParamAngleX", angleX);
  setN("ParamAngleY", angleY);
  setN("ParamAngleZ", angleZ);
  setN("ParamBodyAngleX", bodyX);
  setN("ParamBodyAngleY", bodyY);
  setN("ParamBodyAngleZ", bodyZ);
  if (eyeOpen != null) { setN("ParamEyeLOpen", eyeOpen - 1); setN("ParamEyeROpen", eyeOpen - 1); }
  // 毎フレーム必ず書く（0 のときも書かないと、反応の終わりの値が残って半目などになる）
  setN("ParamEyeLSmile", eyeSmile); setN("ParamEyeRSmile", eyeSmile);
  setN("ParamCheek", cheek);
  setN("ParamMouthForm", mouthForm);
  setN("ParamMouthOpenY", mouthOpen ?? 0);
  setN("ParamO", mouthO); setN("ParamMouthFunnel", mouthO);
  if (STYLE === "naganuko") { // ほかのモデルでは待機モーションの眉などを上書きしない
    set("ParamSkelUpperBody", upperBody);
    // 口の開閉は待機モーションに上書きされるため、ランタイムのリップシンクで開ける
    player.lipSync(mouthOpen ?? 0);
    setN("ParamA", mouthA);
    setN("ParamBrowLY", brow); setN("ParamBrowRY", brow);
  }
  // 手・足・すそ・アホ毛（専用パラメータがあるモデルだけ）
  if (SKEL_ARMS || SKEL_LEGS || has("ParamHemSway") || has("ParamAhogeHop")) {
    if (SKEL_ARMS) for (const s of ["R", "L"]) {
      // 腕: 肩から上げて大きく振る。前腕は少し遅れてひじで曲がる（普段はほんの少し揺れるだけ）
      const ea = limbTime("arm" + s), D = LIMB_DUR["arm" + s];
      let upper = Math.sin(t * 0.8 + (s === "L" ? 1.5 : 0)) * 3, fore = 0;
      if (ea != null) {
        const k = Math.min(1, ea * 5, (D - ea) * 3);
        const w = ea * Math.PI * 2 * 1.8;
        upper = k * (30 + 22 * Math.sin(w));
        fore = k * (28 + 28 * Math.sin(w - 0.8));
      }
      set("ParamArm" + s + "A", upper); set("ParamArm" + s + "B", fore);
    }
    if (SKEL_LEGS) {
      // 足踏み: 右はゆっくり大きく 2 回、左は小刻みに 3 回（ひざを曲げて足を上げる）
      const er = limbTime("legR"), el = limbTime("legL");
      const sR = er == null ? 0 : Math.max(0, Math.sin(er * Math.PI * 2 * 1.05)) * Math.min(1, (LIMB_DUR.legR - er) * 4);
      const sL = el == null ? 0 : Math.max(0, Math.sin(el * Math.PI * 2 * 2)) * Math.min(1, (LIMB_DUR.legL - el) * 4);
      set("ParamLegRA", 30 * sR); set("ParamLegRB", -45 * sR); set("ParamFootR", 5 * sR);
      set("ParamLegLA", 18 * sL); set("ParamLegLB", -28 * sL); set("ParamFootL", 10 * sL);
    }
    // すそ: ふわっとなびいて、だんだんおさまる（横方向だけ）
    const eh = limbTime("hem");
    if (eh != null) hem += Math.sin(eh * Math.PI * 2 * 1.6) * Math.exp(-eh * 1.4);
    set("ParamHemSway", clamp(hem, -1, 1));
    // アホ毛: ぴょこんと跳ねて、ぷるぷるおさまる
    const eg = limbTime("ahoge");
    if (eg != null) ahoge += Math.sin(eg * Math.PI * 2 * 2.6) * Math.exp(-eg * 2.2);
    set("ParamAhogeHop", clamp(ahoge, -1, 1));
  }
  state.tailPhase += Math.min(dt, 0.1) * tailSpeed;
  tailParams.forEach((id, i) => setN(id, Math.sin(state.tailPhase - i * 0.8) * tailAmp));
  // 両手バタバタ: 待機中もときどき自分から。上寄り（-1 が上）に素早く振る
  if (flapParams.length) {
    if (!state.flap && !state.reaction && !pointer && now() > state.nextIdleFlap) {
      flap(1.4);
      state.nextIdleFlap = now() + 12 + Math.random() * 10;
    }
    let arm = 0;
    if (state.flap) {
      const p = (now() - state.flap.t0) / state.flap.dur;
      if (p >= 1) state.flap = null;
      else {
        const k = Math.min(1, p * 6, (1 - p) * 4); // 立ち上がりと終わりをなめらかに
        arm = (-0.35 + Math.sin((now() - state.flap.t0) * Math.PI * 2 * 3.2) * 0.65) * k;
      }
    }
    flapParams.forEach((id) => set(id, arm));
  }
  // 耳のピクピク（右耳は少し遅れて動く）
  if (earParams.length) {
    let l = 0, r = 0;
    if (state.ear) {
      const e = now() - state.ear.t0;
      if (e > 0.8) state.ear = null;
      else { l = earPose(e); r = earPose(e - 0.025); }
    }
    set("ParamEarL", l); set("ParamEarR", r);
  }
  // しっぽにパラメータがない（物理だけの）モデルでは横風でゆらす
  if (!tailParams.length && player.wind) player.wind(Math.sin(state.tailPhase) * tailAmp * 2, 0);

  // 視線: 触れている方向、離すと正面へ
  const L = state.look;
  const tx = pointer ? L.tx : 0, ty = pointer ? L.ty : 0;
  L.x = lerp(L.x, tx, 1 - Math.exp(-dt * 6));
  L.y = lerp(L.y, ty, 1 - Math.exp(-dt * 6));
  player.lookAt(L.x, L.y);

  player.update(dt);
  if (!fitted) { bounds = measureBounds(); fitView(); fitted = true; }
  player.draw();

  if (DEBUG) {
    debugBox.style.display = "block";
    debugBox.textContent =
      `model: ${MODEL_URL}\nhitAreas: ${player.hitAreas.join(", ") || "-"}\n` +
      `clips: ${player.clips.join(", ") || "-"}\nexpressions: ${player.expressions.join(", ") || "-"}\n` +
      `tail params: ${tailParams.join(", ") || "(なし→風)"}\nreaction: ${state.reaction?.kind ?? "-"}`;
  }
  requestAnimationFrame(frame);
}
requestAnimationFrame(frame);

// デバッグ・確認用
// frame(performance.now()) で 1 コマ進められる（画面が隠れて描画が止まるときの確認用）
window.viewer = { player, regionAt, react, flap, state, frame };
