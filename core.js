/* =============================================================
   core.js — ログイン式リーダーボード 共通コアロジック
   セッション / 権限 / データ模型 / 得点計算 / Firestore同期 / Riot API / ロール

   login.html / index.html / editor.html が読み込みます。

   ★ 選手（roster の1件）はログインしたユーザーそのもの:
     { id: "u_<discordId>",
       name, nameLocked, riotId, puuid,
       rank: { tier, division, lp, queue },
       discord: { id, name, username, avatar },
       roles: [{id, name, color}],   // ログイン時点のギルドロール
       joinedAt, updatedAt }

   ★ ボード状態（v2互換の縮小版・個人戦）:
     { mode:"solo", title, matchCount, tableCount,
       roster:[player], matches:[{ tables:[{seats[8], placements{}}], present }],
       updatedAt }
     present: pid配列（null=全員参加）

   ★ 権限（v2.1 で追加）:
     store.setActor({ pid, isAdmin }) を呼んでから使う。
     - 管理者          : すべての操作
     - 一般プレイヤー  : 閲覧 ＋ 自己登録（upsertSelf）＋ 自分の出欠のみ
     ガードに弾かれると window に "lb-denied" イベントが飛びます。
   ============================================================= */
(function () {
  "use strict";

  const CFG = window.MCC_LB_CONFIG || {};

  /* ★ ランクのシーズン（Set19〜）
     管理画面で「新しいシーズンを始める」と、lboard_index/lp に season / seasonStart が入る。
     その日の 23:40（集計 23:45 の直前）より前に取ったランクは前のシーズンのものなので、表示では「ランクなし」にする。
     切りかえの時刻は localStorage にも覚えておく（ページを開いてすぐ描くところでも使えるように） */
  const SEASON_CUT_LS = "mcc-lp-season-cut";
  let seasonCut = 0;
  try { seasonCut = Number(localStorage.getItem(SEASON_CUT_LS)) || 0; } catch (e) { }
  function noteSeason(raw) {
    const c = (raw && raw.season && /^\d{4}-\d{2}-\d{2}$/.test(raw.seasonStart || "")) ? Date.parse(raw.seasonStart + "T23:40:00+09:00") : 0;
    if (c === seasonCut) return;
    seasonCut = c;
    try { localStorage.setItem(SEASON_CUT_LS, String(c)); } catch (e) { }
    try { window.dispatchEvent(new CustomEvent("lb-season-cut", { detail: c })); } catch (e) { }
  }
  const inSeason = at => !seasonCut || (at || 0) >= seasonCut;
  // 表示用：前のシーズンに取ったランクなら null（＝ランクなし）
  const seasonRank = (rank, at) => (rank && rank.tier && inSeason(at)) ? rank : null;
  // シーズンの切りかえ時刻を読み直す（HOMEなど、LPを読まないページ用。5分に1回まで）
  async function refreshSeasonCut(force) {
    const flag = "mcc-lp-season-chk";
    try { if (!force && Date.now() - Number(localStorage.getItem(flag) || 0) < 5 * 60 * 1000) return seasonCut; } catch (e) { }
    try {
      const db = openDb();
      if (!db) return seasonCut;
      const s = await db.collection("lboard_index").doc("lp").get();
      noteSeason(s.exists ? s.data() : null);
      try { localStorage.setItem(flag, String(Date.now())); } catch (e) { }
    } catch (e) { }
    return seasonCut;
  }
  const SEATS_PER_TABLE = 8;
  /* ★ ダブルアップ（2人1組）。1卓は 2人×4チーム。
     卓の「席」には、ソロなら選手ID、ダブルアップならチームIDが入ります。
     この「席に入るもの」をコードの中では unit（ユニット）と呼んでいます。 */
  const TEAMS_PER_TABLE = 4;
  const TEAM_SIZE = 2;
  function isDouble(x) {
    const m = (x && typeof x === "object") ? x.mode : x;
    return m === "doubleup";
  }
  // その卓にいくつスロットがあるか（ソロ8／ダブルアップ4）
  function slotCount(x) { return isDouble(x) ? TEAMS_PER_TABLE : SEATS_PER_TABLE; }

  /* =============================================================
     接続設定（config.js を localStorage で上書きできる）
     ============================================================= */
  const RIOT_CFG_KEY = "mcc-lb2-riot-config";
  function readOverride() {
    try { const raw = localStorage.getItem(RIOT_CFG_KEY); return raw ? (JSON.parse(raw) || {}) : {}; }
    catch (e) { return {}; }
  }
  function effCfg() {
    const o = readOverride();
    const v = (k, d) => (o[k] != null && o[k] !== "") ? String(o[k]).trim() : (CFG[k] || d);
    return { workerUrl: v("workerUrl", ""), region: v("region", "asia"), platform: v("platform", "jp1") };
  }
  const RiotConfig = {
    effective() { return effCfg(); },
    base() { return { workerUrl: CFG.workerUrl || "", region: CFG.region || "asia", platform: CFG.platform || "jp1" }; },
    override() { return readOverride(); },
    isOverridden() {
      const o = readOverride(), b = this.base();
      return !!((o.workerUrl && o.workerUrl !== b.workerUrl) || (o.region && o.region !== b.region) || (o.platform && o.platform !== b.platform));
    },
    set(patch) {
      const o = readOverride();
      ["workerUrl", "region", "platform"].forEach(k => { if (patch && (k in patch)) o[k] = (patch[k] || "").trim(); });
      try { localStorage.setItem(RIOT_CFG_KEY, JSON.stringify(o)); } catch (e) { }
      return effCfg();
    },
    clear() { try { localStorage.removeItem(RIOT_CFG_KEY); } catch (e) { } return effCfg(); }
  };

  // ロール配列だけで運営かどうかを判定（Session.toPlayer から使う）
  function isStaffRoles(roles) {
    const ids = (((CFG.roles || {}).staffRoleIds) || []).map(x => String(x).trim()).filter(Boolean);
    if (!ids.length) return false;
    return (roles || []).some(r => r && ids.includes(String(r.id)));
  }

  /* =============================================================
     合宿の回（Set18・Set19 …）ごとにページとデータを分ける
       lboard_index/sets … 合宿の回の一覧（全set共通）
         { sets: [{ id:"19", name, sub, img, roleIds:[...], enabled, suffix:"", lpSeason }], active:"19", title, subtitle }
     ・いま開催中の回（active）は、これまでどおりのドキュメント名（members・schedule …）を使う
       → 毎晩の集計（Worker）や Bot はそのまま動く
     ・しまった回は、ドキュメント名のうしろに suffix（"__s18" など）を付けたものに写してある
     ・どの回を見ているかは、メインメニュー（menu.html）で選ぶ（この端末に覚える）
     ・その回の Discord ロール（roleIds）を持っている人だけ見られる（管理者・運営はぜんぶ見られる）
     ============================================================= */
  const SETS_DOC = "sets", SET_LS = "mcc-set", SETS_LS = "mcc-sets-cache";
  // 回ごとに分けるドキュメント（それ以外の lp・メッセージ・振り返り などは全set共通）
  const SET_SCOPED = ["members", "schedule", "admission", "album", "awardshow", "yosegaki", "stamp", "stamps", "snapshot",
    "profile_cards", "tri", "tri_entries", "bingo", "exam", "exam_answers", "nazo", "nazo_state", "home", "registry",
    "gradpost", "lol", "valo", "games", "battle", "battle_games"];
  const SET_SCOPED_NAMES = {
    home: "HOMEの設定（タイル・デザイン）", members: "メンバー名簿", schedule: "予定表", registry: "大会の一覧",
    admission: "入学許可書", album: "合宿のきろく（アルバム）", awardshow: "表彰スライド", yosegaki: "寄せ書き",
    stamp: "スタンプカードの設定", stamps: "みんなのスタンプ", snapshot: "先生スナップショット", profile_cards: "プロフィールカード",
    gradpost: "卒業証書の投稿", games: "合宿中の試合数", lol: "LoL 参加者", valo: "VALORANT 参加者",
    exam: "中間試験", exam_answers: "中間試験の回答", nazo: "謎解きの設定", nazo_state: "謎解きの進み具合",
    tri: "トライアスロン", tri_entries: "トライアスロンの参加登録", bingo: "ナンバービンゴ",
    battle: "チーム対抗戦の設定", battle_games: "チーム対抗戦の試合"
  };
  // 新しい回を始めるとき、ふつうはコピー（両方に残す）にするもの。ほかは前の回に移して空にする
  const SET_COPY_DEFAULT = ["home", "tri", "tri_entries", "bingo"];
  const SET_NO_PAGE = /(^|\/)(login|menu)\.html$/i;          // 回を選ばなくてよいページ
  const SET_NO_CHIP = /(^|\/)(login|menu|award|opening)\.html$/i;   // 右下の「いまの回」札を出さないページ
  function defaultSets() {
    return { sets: [{ id: "18", name: "Set18", sub: "", img: "", roleIds: [], enabled: true, suffix: "" }], active: "18",
      title: "メインメニュー", subtitle: "参加する合宿をえらんでね" };
  }
  function normSets(d) {
    const def = defaultSets(); d = d || {};
    const sets = (Array.isArray(d.sets) && d.sets.length ? d.sets : def.sets).slice(0, 20).map(s => ({
      id: String(s.id || "").replace(/[^\w-]/g, "").slice(0, 12) || "x",
      name: String(s.name || ("Set" + s.id)).slice(0, 40), sub: String(s.sub || "").slice(0, 80),
      img: typeof s.img === "string" && s.img.length < 400000 ? s.img : "",
      roleIds: (Array.isArray(s.roleIds) ? s.roleIds : []).map(String).filter(x => /^\d+$/.test(x)).slice(0, 30),
      enabled: s.enabled !== false, suffix: /^(__s[\w-]+)?$/.test(s.suffix || "") ? (s.suffix || "") : "",
      lpSeason: typeof s.lpSeason === "string" ? s.lpSeason.replace(/[^\w-]/g, "").slice(0, 20) : undefined,
      color: /^#[0-9a-f]{6}$/i.test(s.color || "") ? s.color : "",
      // この回の通知を出すDiscordチャンネル（空なら 連絡事項）
      // Set18 は 連絡事項（DISCORD_SCHEDULE_CHANNEL_ID）に固定。新しい回は新しく作ったチャンネルのIDを入れる
      channelId: String(s.id) !== "18" && /^\d{15,25}$/.test(String(s.channelId || "").trim()) ? String(s.channelId).trim() : ""
    }));
    const active = sets.some(s => s.id === d.active) ? d.active : (sets.find(s => !s.suffix) || sets[0]).id;
    return { sets, active, title: String(d.title || def.title).slice(0, 40), subtitle: String(d.subtitle == null ? def.subtitle : d.subtitle).slice(0, 80) };
  }
  function cachedSets() { try { return normSets(JSON.parse(localStorage.getItem(SETS_LS) || "null")); } catch (e) { return normSets(null); } }
  // いま見ている回（選んでいなければ開催中の回）
  function currentSet() {
    const S = cachedSets();
    let id = "";
    try { id = new URLSearchParams(location.search).get("set") || localStorage.getItem(SET_LS) || ""; } catch (e) { }
    return S.sets.find(s => s.id === id) || S.sets.find(s => s.id === S.active) || S.sets[0];
  }
  function chooseSet(id) { try { localStorage.setItem(SET_LS, String(id)); } catch (e) { } }
  // ドキュメント名を、いま見ている回のものにする
  function setDocName(name) {
    if (SET_NO_PAGE.test(location.pathname)) return name;
    if (SET_SCOPED.indexOf(name) < 0) return name;
    const s = currentSet();
    return s && s.suffix ? name + s.suffix : name;
  }
  // Firestore の lboard_index/<名前> を、いま見ている回のドキュメントに読みかえる（どのページの読み書きもここを通る）
  let rawFirestore = null;
  function scopeDb(db) {
    if (!db || db.__setScoped) return db;
    const wrapCol = col => new Proxy(col, { get(t, p) {
      if (p === "doc") return (n, ...a) => (typeof n === "string" ? t.doc(setDocName(n), ...a) : t.doc(n, ...a));
      const v = t[p]; return typeof v === "function" ? v.bind(t) : v;
    } });
    return new Proxy(db, { get(t, p) {
      if (p === "__setScoped") return true;
      if (p === "collection") return (n, ...a) => (n === "lboard_index" ? wrapCol(t.collection(n, ...a)) : t.collection(n, ...a));
      const v = t[p]; return typeof v === "function" ? v.bind(t) : v;
    } });
  }
  (function installSetScope() {
    try {
      if (typeof window.firebase === "undefined" || !firebase.firestore || firebase.__setScope) return;
      const orig = firebase.firestore;
      rawFirestore = (...a) => orig.apply(firebase, a);
      firebase.firestore = new Proxy(orig, { apply(t, th, args) { return scopeDb(Reflect.apply(t, th, args)); } });
      firebase.__setScope = true;
    } catch (e) { console.warn("合宿の回の切りかえを入れられませんでした", e); }
  })();
  function rawDb() {
    const fb = CFG.firebase || {};
    if (!(fb.apiKey && fb.projectId && typeof window.firebase !== "undefined" && firebase.firestore)) return null;
    if (!firebase.apps.length) firebase.initializeApp(fb);
    return rawFirestore ? rawFirestore() : firebase.firestore();
  }
  async function loadSets() {
    const db = rawDb();
    let d = null;
    try { if (db) { const s = await db.collection("lboard_index").doc(SETS_DOC).get(); d = s.exists ? s.data() : null; } else d = JSON.parse(localStorage.getItem("mcc-lb2-" + SETS_DOC) || "null"); }
    catch (e) { console.warn("合宿の回の一覧を読めませんでした", e); return cachedSets(); }
    const S = normSets(d);
    try { localStorage.setItem(SETS_LS, JSON.stringify(S)); } catch (e) { }
    return S;
  }
  async function saveSets(S) {
    if (!isAdmin()) throw new Error("管理者のみです");
    const c = normSets(S); c.updatedAt = Date.now();
    const db = rawDb();
    if (db) await db.collection("lboard_index").doc(SETS_DOC).set(c);
    else localStorage.setItem("mcc-lb2-" + SETS_DOC, JSON.stringify(c));
    try { localStorage.setItem(SETS_LS, JSON.stringify(c)); } catch (e) { }
    return c;
  }
  // その回を見られるか（管理者・運営はいつでも。ロールの指定がない回はだれでも）
  function canSeeSet(set, session) {
    if (!set) return false;
    session = session || Session.get();
    if (isAdmin(session)) return true;
    const roles = (session && session.discord && session.discord.roles) || [];
    if (isStaffRoles(roles)) return true;
    if (set.enabled === false) return false;
    if (!set.roleIds || !set.roleIds.length) return true;
    return roles.some(r => r && set.roleIds.indexOf(String(r.id)) >= 0);
  }
  // その回のメンバーか（LPランキングなどで、ほかの回の人を出さないため）。roles … その人のロール [{id}]
  function inSetRoles(roles, set) {
    set = set || currentSet();
    if (!set || !set.roleIds || !set.roleIds.length) return true;
    return (roles || []).some(r => r && set.roleIds.indexOf(String(r.id || r)) >= 0);
  }
  /* ページを開いたとき：見られない回なら メインメニューへ。回の一覧が変わっていたら（新しい回を始めた直後など）読み直す */
  async function guardSet(session) {
    if (SET_NO_PAGE.test(location.pathname)) return;
    const before = currentSet();
    const S = await loadSets();
    const now = currentSet();
    if (!before || !now || before.id !== now.id || before.suffix !== now.suffix) { location.reload(); return; }
    if (!canSeeSet(now, session)) {
      // ロールが付いたばかりかもしれないので、一度だけ Discord から取り直す
      const s2 = await refreshMyRoles(session, true);
      if (!canSeeSet(now, s2)) location.replace("menu.html?denied=" + encodeURIComponent(now.id));
    }
    try { const q = new URLSearchParams(location.search).get("set"); if (q && S.sets.some(x => x.id === q)) chooseSet(q); } catch (e) { }
  }
  // 右下の札「🗂 Set19 ▸ メインメニュー」
  function setChip() {
    if (SET_NO_CHIP.test(location.pathname) || document.getElementById("setChip")) return;
    const s = currentSet(); if (!s) return;
    const a = document.createElement("a");
    a.id = "setChip"; a.href = "menu.html"; a.title = "メインメニュー（合宿の回をえらぶ）";
    a.textContent = "🗂 " + s.name + (s.suffix ? "（記録）" : "") + " ▸ メインメニュー";
    a.style.cssText = "position:fixed;left:12px;bottom:12px;z-index:900;background:rgba(35,56,77,.88);color:#fff;font:900 12px/1.2 'Zen Kaku Gothic New',sans-serif;" +
      "padding:7px 12px;border-radius:999px;text-decoration:none;box-shadow:0 6px 16px rgba(0,0,0,.2)";
    document.body.appendChild(a);
  }
  if (typeof document !== "undefined") {
    if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", setChip); else setTimeout(setChip, 0);
  }
  /* 新しい回を始める（メインメニューの管理者ボタン）
     いま開催中の回のドキュメントを "__s<その回>" に写し、items で「move」にしたものは空にする。
     o = { id:"19", name:"Set19", sub, roleIds, items: { members:"move", home:"copy", ... } } */
  async function startNewSet(o, onLog) {
    if (!isAdmin()) throw new Error("管理者のみです");
    const db = rawDb(); if (!db) throw new Error("データベースにつながっていません");
    const log = m => { try { onLog && onLog(m); } catch (e) { } };
    const S = await loadSets();
    const cur = S.sets.find(s => s.id === S.active);
    const id = String(o.id || "").replace(/[^\w-]/g, "");
    if (!id) throw new Error("新しい回のIDを入れてください（例 19）");
    if (S.sets.some(s => s.id === id)) throw new Error("その回はもうあります");
    const suf = "__s" + cur.id;
    const col = db.collection("lboard_index");
    for (const n of SET_SCOPED) {
      const how = (o.items && o.items[n]) || (SET_COPY_DEFAULT.indexOf(n) >= 0 ? "copy" : "move");
      const snap = await col.doc(n).get();
      if (!snap.exists) continue;
      log((SET_SCOPED_NAMES[n] || n) + " を " + cur.name + " に保存…");
      await col.doc(n + suf).set(snap.data());
      // 写せたかたしかめてから空にする
      const chk = await col.doc(n + suf).get();
      if (!chk.exists) throw new Error((SET_SCOPED_NAMES[n] || n) + " を保存できませんでした。ここで止めます");
      if (how === "move") { await col.doc(n).delete(); log("　→ " + (o.name || "新しい回") + " では空から"); }
      else log("　→ " + (o.name || "新しい回") + " にも同じものを残しました");
    }
    const next = normSets(Object.assign({}, S, {
      sets: S.sets.map(s => s.id === cur.id ? Object.assign({}, s, { suffix: suf, lpSeason: s.lpSeason || ("set" + s.id) }) : s)
        .concat([{ id, name: o.name || ("Set" + id), sub: o.sub || "", img: o.img || "", roleIds: o.roleIds || [], enabled: true, suffix: "", lpSeason: "", channelId: o.channelId || "" }]),
      active: id
    }));
    await saveSets(next);
    chooseSet(id);
    log("✅ " + next.sets.find(s => s.id === id).name + " を始めました");
    return next;
  }

  /* =============================================================
     セッション（ログイン状態）
     ============================================================= */
  const SESSION_KEY = "mcc-lb2-session";
  const Session = {
    get() {
      try { const raw = localStorage.getItem(SESSION_KEY); return raw ? JSON.parse(raw) : null; }
      catch (e) { return null; }
    },
    set(s) { try { localStorage.setItem(SESSION_KEY, JSON.stringify(s)); } catch (e) { } },
    clear() { try { localStorage.removeItem(SESSION_KEY); } catch (e) { } },
    isComplete(s) {
      s = s || this.get();
      return !!(s && s.riot && s.riot.puuid && s.discord && s.discord.id);
    },
    // 未ログインなら login.html へ（?board= を引き継ぐ）
    require() {
      if (this.isComplete()) { const s = this.get(); setTimeout(() => guardSet(s).catch(e => console.warn(e)), 0); return s; }
      const p = new URLSearchParams(location.search);
      const q = p.get("board") ? ("?board=" + encodeURIComponent(p.get("board"))) : "";
      location.replace("login.html" + q);
      return null;
    },
    // セッション → roster用プレイヤーへ変換
    toPlayer(s) {
      s = s || this.get();
      if (!this.isComplete(s)) return null;
      return {
        id: "u_" + s.discord.id,
        name: s.discord.name || s.riot.gameName,
        riotId: s.riot.gameName + "#" + s.riot.tagLine,
        puuid: s.riot.puuid,
        rank: s.riot.rank || null,
        rankAt: s.riot.rankAt || s.loggedInAt || 0,   // いつのランクか（新しいほうを表示に使う）
        discord: { id: s.discord.id, name: s.discord.name, username: s.discord.username, avatar: s.discord.avatar },
        roles: Array.isArray(s.discord.roles) ? s.discord.roles : [],
        staff: isStaffRoles(s.discord.roles),
        updatedAt: Date.now()
      };
    },
    riotIdOf(s) {
      s = s || this.get();
      if (!s || !s.riot) return "";
      return ((s.riot.gameName || "") + "#" + (s.riot.tagLine || ""));
    }
  };

  /* =============================================================
     権限判定
     config.js:
       admins: { discordIds: [...], riotIds: ["Mo10C#819"] }
       roles:  { adminRoleIds: [...] }
     3つとも空 = 初期セットアップ中とみなして全員管理者（警告つき）
     ============================================================= */
  function adminConfig() {
    const a = CFG.admins || {};
    return {
      discordIds: (a.discordIds || []).map(x => String(x).trim()).filter(Boolean),
      // Discordのユーザー名（@のあとの一意な名前）。大文字小文字は無視。
      usernames: (a.usernames || []).map(x => String(x).trim().toLowerCase().replace(/^@/, "")).filter(Boolean),
      riotIds: (a.riotIds || []).map(x => String(x).trim().toLowerCase()).filter(Boolean),
      roleIds: (((CFG.roles || {}).adminRoleIds) || []).map(x => String(x).trim()).filter(Boolean)
    };
  }
  // 管理者が1人も設定されていない = 誰でも操作できてしまう状態
  function isAdminConfigured() {
    const c = adminConfig();
    return !!(c.discordIds.length || c.usernames.length || c.riotIds.length || c.roleIds.length);
  }
  function isAdmin(session) {
    const s = session || Session.get();
    if (!s) return false;
    const c = adminConfig();
    if (!isAdminConfigured()) return true; // 未設定 = セットアップ中

    const did = s.discord && s.discord.id ? String(s.discord.id) : "";
    if (did && c.discordIds.includes(did)) return true;

    const uname = (s.discord && s.discord.username ? String(s.discord.username) : "").toLowerCase();
    if (uname && c.usernames.includes(uname)) return true;

    const riot = Session.riotIdOf(s).toLowerCase();
    if (riot && riot !== "#" && c.riotIds.includes(riot)) return true;

    if (c.roleIds.length) {
      const roles = (s.discord && s.discord.roles) || [];
      if (roles.some(r => r && c.roleIds.includes(String(r.id)))) return true;
    }
    return false;
  }

  /* =============================================================
     運営（スタッフ）ロール
     config.js: roles.staffRoleIds = ["運営ロールのID"]

     このロールを持つ人は「観戦者」として扱う:
       ・すべての画面を閲覧できる（ロックしない）
       ・大会の参加者一覧・組卓・全体順位には入らない
       ・メンバー一覧・LPランキングにも出ない
     ただし記録自体は残すので、管理者が「大会に参加させる」を押せば
     普通の参加者に切り替えられる（player.optIn = true）。
     ============================================================= */
  function staffRoleIds() {
    return (((CFG.roles || {}).staffRoleIds) || []).map(x => String(x).trim()).filter(Boolean);
  }
  function isStaff(session) {
    const ids = staffRoleIds();
    if (!ids.length) return false;
    const s = session || Session.get();
    const roles = (s && s.discord && s.discord.roles) || [];
    return roles.some(r => r && ids.includes(String(r.id)));
  }
  // 選手レコードが「大会に出る人」か。運営ロール持ちは optIn されるまで出ない。
  function isParticipant(p) {
    if (!p) return false;
    if (!p.staff) return true;
    return !!p.optIn;
  }
  function participants(state) {
    return (state.roster || []).filter(isParticipant);
  }

  /* =============================================================
     得点・状態
     ============================================================= */
  function pointsFor(mode, rank) {
    if (!rank) return 0;
    if (mode === "doubleup") return ({ 1: 8, 2: 6, 3: 4, 4: 2 })[rank] || 0;
    return Math.max(0, SEATS_PER_TABLE + 1 - rank); // 9 - rank
  }

  function emptyTable(mode) { return { seats: new Array(slotCount(mode)).fill(null), placements: {} }; }
  function buildMatches(matchCount, tableCount, mode) {
    const out = [];
    for (let m = 0; m < matchCount; m++) {
      const tables = [];
      for (let t = 0; t < tableCount; t++) tables.push(emptyTable(mode));
      out.push({ tables, present: null });
    }
    return out;
  }
  function blankState() {
    const d = CFG.defaults || {};
    const mc = d.matchCount || 3, tc = d.tableCount || 2;
    return {
      mode: "solo", title: "", matchCount: mc, tableCount: tc,
      visibility: { mode: "all", roleIds: [] },
      roster: [],
      teams: [],                                  // ★ ダブルアップのペア
      matches: buildMatches(mc, tc, "solo"), updatedAt: Date.now()
    };
  }

  /* =============================================================
     ★ チーム（ダブルアップのペア）

       state.teams = [ { id, name, members:[選手ID, 選手ID], createdAt, updatedAt } ]

     ・ポイントは人ではなく「チーム」に付きます。
       途中でペアを入れ替えても、そのチームの持ちptはチームに残ります。
     ・name が空なら2人の名前から自動で作ります（「もと先生 ＆ すいちゃん」）。
     ============================================================= */
  function newTeamId() {
    return "t_" + Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
  }
  function teamsOf(state) { return (state && Array.isArray(state.teams)) ? state.teams : []; }
  function teamById(state, id) { return teamsOf(state).find(t => t && t.id === id) || null; }
  function teamOfPlayer(state, pid) {
    if (!pid) return null;
    return teamsOf(state).find(t => t && (t.members || []).indexOf(pid) >= 0) || null;
  }
  function teamMembers(state, team) {
    const t = (typeof team === "string") ? teamById(state, team) : team;
    return ((t && t.members) || []).map(pid => playerById(state, pid)).filter(Boolean);
  }
  function teamLabel(state, team) {
    const t = (typeof team === "string") ? teamById(state, team) : team;
    if (!t) return "—";
    if (t.name) return t.name;
    const ms = teamMembers(state, t);
    if (!ms.length) return "（空きチーム）";
    return ms.map(p => p.name).join(" ＆ ");
  }
  // チームに入っていない参加者
  function unpairedPlayers(state) {
    const used = {};
    teamsOf(state).forEach(t => (t.members || []).forEach(pid => { used[pid] = 1; }));
    return participants(state).filter(p => !used[p.id]);
  }

  /* ---- unit（席に入るもの）----
     ソロなら選手、ダブルアップならチーム。画面はこれだけ見ればよい。 */
  function unitsOf(state) {
    return isDouble(state) ? teamsOf(state).map(t => t.id) : participants(state).map(p => p.id);
  }
  function unitName(state, id) {
    return isDouble(state) ? teamLabel(state, id) : nameOf(state, id);
  }
  // そのユニットに属する選手たち（ソロなら本人1人）
  function unitPlayers(state, id) {
    if (!isDouble(state)) { const p = playerById(state, id); return p ? [p] : []; }
    return teamMembers(state, id);
  }
  // 選手ID → その人が座るユニットID
  function unitOfPlayer(state, pid) {
    if (!isDouble(state)) return pid;
    const t = teamOfPlayer(state, pid);
    return t ? t.id : null;
  }

  /* =============================================================
     ボードの公開範囲
       { mode: "all" }                        … ログイン済みの全員
       { mode: "roles", roleIds: [...] }      … いずれかのロール保持者のみ
     管理者は常に閲覧可。roleIds が空の "roles" は "all" と同じ扱い。
     ※ 画面側の制御です。Firestoreルールは別途（DESIGN-auth.md）。
     ============================================================= */
  function normVisibility(v) {
    if (!v || typeof v !== "object") return { mode: "all", roleIds: [] };
    const ids = Array.isArray(v.roleIds) ? v.roleIds.map(String).filter(Boolean) : [];
    return { mode: v.mode === "roles" ? "roles" : "all", roleIds: ids };
  }
  function canViewBoard(visibility, session) {
    const v = normVisibility(visibility);
    if (v.mode !== "roles" || !v.roleIds.length) return true;
    if (isAdmin(session)) return true;
    const s = session || Session.get();
    const roles = (s && s.discord && s.discord.roles) || [];
    return roles.some(r => r && v.roleIds.includes(String(r.id)));
  }
  function visibilityLabel(visibility, roleCatalog) {
    const v = normVisibility(visibility);
    if (v.mode !== "roles" || !v.roleIds.length) return { open: true, names: [] };
    const map = new Map((roleCatalog || []).map(r => [String(r.id), r]));
    return { open: false, names: v.roleIds.map(id => (map.get(id) || {}).name || id) };
  }

  /* =============================================================
     Store : 状態管理 + 同期（Firestore / localStorage フォールバック）
     コレクションは lboards（既存の boards と衝突しない）
     ============================================================= */
  function makeStore() {
    let state = blankState();
    let listeners = [];
    let boardId = "default";
    let mode = "local";
    let db = null, docRef = null, indexRef = null;
    let applyingRemote = false, saveTimer = null;
    let actor = { pid: null, isAdmin: false };
    let selfSession = null;   // 自動参加させる本人のセッション（ensureSelf が使う）
    const INDEX_LS_KEY = "mcc-lb2-board-index";
    const idxKey = id => encodeURIComponent(id);
    const lsKey = () => "mcclb2:" + boardId;

    function getBoardId() {
      const p = new URLSearchParams(location.search);
      return p.get("board") || "default";
    }
    function emit() {
      // ★ 大会の名簿のランクも、毎晩の集計（スナップショットと同じ）・手動集計の新しいほうで表示する
      if (latestRanks && state && state.roster) applyLatestRanks(state.roster, latestRanks);
      listeners.forEach(fn => { try { fn(state); } catch (e) { console.error(e); } });
    }
    const pullLatestRanks = () => { loadLatestRanks().then(() => emit()).catch(() => { }); };
    function onChange(fn) { listeners.push(fn); return () => { listeners = listeners.filter(x => x !== fn); }; }

    /* ---- 権限 ---- */
    function setActor(a) {
      actor = { pid: (a && a.pid) || null, isAdmin: !!(a && a.isAdmin) };
      return actor;
    }
    function getActor() { return { pid: actor.pid, isAdmin: actor.isAdmin }; }
    function canEdit() { return !!actor.isAdmin; }
    function deny(op) {
      console.warn("[LB] 権限がないため中止しました: " + op);
      try { window.dispatchEvent(new CustomEvent("lb-denied", { detail: { op } })); } catch (e) { }
      return false;
    }
    function guard(op) { return actor.isAdmin ? true : deny(op); }

    async function init() {
      boardId = getBoardId();
      const fb = CFG.firebase || {};
      const hasFb = fb.apiKey && fb.projectId && typeof window.firebase !== "undefined" && firebase.firestore;
      if (hasFb) {
        try {
          if (!firebase.apps.length) firebase.initializeApp(fb);
          db = firebase.firestore();
          docRef = db.collection("lboards").doc(boardId);
          indexRef = db.collection("lboard_index").doc("registry");
          mode = "firestore";
          const snap = await docRef.get();
          if (!snap.exists) await docRef.set(blankState());
          // ★ 取得した内容を先に state へ入れておく。
          //   これをせずに init() を返すと、呼び出し側が upsertSelf() した直後に
          //   最初の onSnapshot が飛んできて state ごと上書きし、
          //   登録したばかりの自分が消える（参加者が0人のままになる原因だった）。
          else state = normalize(snap.data());
          docRef.onSnapshot(s => {
            if (!s.exists) return;
            applyingRemote = true;
            state = normalize(s.data());
            applyingRemote = false;
            ensureSelf();   // リモート側に自分が居なければ入れ直す
            emit();
          }, err => console.error("onSnapshot", err));
          upsertIndex();
          pullLatestRanks();
          return { mode, boardId };
        } catch (e) { console.error("Firebase init failed, falling back to local:", e); }
      }
      mode = "local";
      const raw = localStorage.getItem(lsKey());
      state = raw ? normalize(JSON.parse(raw)) : blankState();
      window.addEventListener("storage", e => {
        if (e.key === lsKey() && e.newValue) {
          applyingRemote = true;
          state = normalize(JSON.parse(e.newValue));
          applyingRemote = false;
          ensureSelf();
          emit();
        }
      });
      emit();
      upsertIndex();
      pullLatestRanks();
      return { mode, boardId };
    }

    /* ---- 受信データの形を整える ---- */
    function normalize(data) {
      const s = Object.assign(blankState(), data || {});
      s.mode = (s.mode === "doubleup") ? "doubleup" : "solo";   // ★ 個人戦 / ダブルアップ
      s.title = typeof s.title === "string" ? s.title : "";
      s.matchCount = Math.max(1, s.matchCount | 0 || 1);
      s.tableCount = Math.max(1, s.tableCount | 0 || 1);
      s.visibility = normVisibility(s.visibility);
      if (!Array.isArray(s.roster)) s.roster = [];
      s.roster = s.roster.filter(p => p && p.id).map(p => ({
        id: p.id, name: p.name || "—", nameLocked: !!p.nameLocked,
        staff: !!p.staff, optIn: !!p.optIn,
        riotId: p.riotId || "", puuid: p.puuid || "",
        rank: p.rank || null,
        discord: p.discord || null,
        roles: Array.isArray(p.roles) ? p.roles : [],
        joinedAt: p.joinedAt || 0, updatedAt: p.updatedAt || 0
      }));
      /* ★ チーム（ダブルアップのペア）を整える。
         ・存在しない選手は外す
         ・同じ人が2チームに入っていたら、先に出てきたほうを残す */
      {
        const seen = {};
        const alive = id => s.roster.some(p => p.id === id);
        s.teams = (Array.isArray(s.teams) ? s.teams : [])
          .filter(t => t && t.id)
          .map(t => {
            const ms = (Array.isArray(t.members) ? t.members : [])
              .filter(pid => alive(pid) && !seen[pid])
              .slice(0, TEAM_SIZE);
            ms.forEach(pid => { seen[pid] = 1; });
            return {
              id: String(t.id), name: typeof t.name === "string" ? t.name : "",
              members: ms,
              createdAt: t.createdAt || 0, updatedAt: t.updatedAt || 0
            };
          });
      }
      const slots = slotCount(s.mode);
      // 席に入ってよいIDの集合（ソロ=選手 / ダブルアップ=チーム）
      const unitOk = isDouble(s)
        ? id => s.teams.some(t => t.id === id)
        : id => s.roster.some(p => p.id === id);
      if (!Array.isArray(s.matches)) s.matches = buildMatches(s.matchCount, s.tableCount, s.mode);
      for (let m = 0; m < s.matchCount; m++) {
        if (!s.matches[m]) s.matches[m] = { tables: [], present: null };
        if (!Array.isArray(s.matches[m].tables)) s.matches[m].tables = [];
        for (let t = 0; t < s.tableCount; t++) {
          let tb = s.matches[m].tables[t];
          if (!tb) { tb = emptyTable(s.mode); s.matches[m].tables[t] = tb; }
          if (!Array.isArray(tb.seats)) tb.seats = new Array(slots).fill(null);
          // モードを切り替えたあとなど、席の数が合わなければ入れ直す
          tb.seats = tb.seats.filter(id => id && unitOk(id));
          while (tb.seats.length < slots) tb.seats.push(null);
          tb.seats.length = slots;
          if (!tb.placements || typeof tb.placements !== "object") tb.placements = {};
          Object.keys(tb.placements).forEach(id => { if (!unitOk(id)) delete tb.placements[id]; });
        }
        const pr = s.matches[m].present;
        s.matches[m].present = Array.isArray(pr) ? pr.filter(id => unitOk(id)) : null;
      }
      s.matches.length = s.matchCount;
      return s;
    }

    /* ---- 保存（デバウンス）---- */
    function save() {
      if (applyingRemote) return;
      state.updatedAt = Date.now();
      emit();
      clearTimeout(saveTimer);
      saveTimer = setTimeout(persist, 250);
    }
    async function persist() {
      try {
        if (mode === "firestore" && docRef) await docRef.set(JSON.parse(JSON.stringify(state)));
        else localStorage.setItem(lsKey(), JSON.stringify(state));
        upsertIndex();
      } catch (e) { console.error("persist failed", e); }
    }

    /* ---- ボード索引 ---- */
    function indexEntry() {
      return {
        title: state.title || "", matchCount: state.matchCount, tableCount: state.tableCount,
        players: participants(state).length, visibility: normVisibility(state.visibility),
        updatedAt: state.updatedAt || Date.now()
      };
    }
    async function upsertIndex() {
      try {
        if (mode === "firestore" && indexRef) await indexRef.set({ boards: { [idxKey(boardId)]: indexEntry() } }, { merge: true });
        else {
          const idx = JSON.parse(localStorage.getItem(INDEX_LS_KEY) || "{}");
          idx[boardId] = indexEntry();
          localStorage.setItem(INDEX_LS_KEY, JSON.stringify(idx));
        }
      } catch (e) { console.error("index upsert failed", e); }
    }
    async function listBoards() {
      let map = {};
      try {
        if (mode === "firestore" && indexRef) {
          const snap = await indexRef.get();
          if (snap.exists) Object.entries((snap.data() || {}).boards || {}).forEach(([k, v]) => { map[decodeURIComponent(k)] = v; });
        } else map = JSON.parse(localStorage.getItem(INDEX_LS_KEY) || "{}");
      } catch (e) { console.error("listBoards", e); map = {}; }
      if (!map[boardId]) map[boardId] = indexEntry();
      return Object.entries(map).map(([id, v]) => ({
        id, title: (v && v.title) || "", matchCount: v && v.matchCount, tableCount: v && v.tableCount,
        players: (v && v.players) || 0, visibility: normVisibility(v && v.visibility),
        updatedAt: (v && v.updatedAt) || 0
      })).sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
    }
    function setBoardTitle(name) {
      if (!guard("大会名の変更")) return;
      state.title = (name || "").trim();
      save();
    }
    // 公開範囲の設定（管理者のみ）
    function setVisibility(patch) {
      if (!guard("公開範囲の変更")) return;
      const cur = normVisibility(state.visibility);
      const next = normVisibility({
        mode: patch && patch.mode != null ? patch.mode : cur.mode,
        roleIds: patch && patch.roleIds != null ? patch.roleIds : cur.roleIds
      });
      state.visibility = next;
      save();
    }

    /* ---- 設定 ---- */
    function setSettings(patch) {
      if (!guard("試合数・卓数の変更")) return;
      const mc = Math.max(1, (patch.matchCount != null ? patch.matchCount : state.matchCount) | 0);
      const tc = Math.max(1, (patch.tableCount != null ? patch.tableCount : state.tableCount) | 0);
      // 既存データ温存でリサイズ
      const next = buildMatches(mc, tc);
      for (let m = 0; m < mc; m++) {
        const om = state.matches[m];
        if (!om) continue;
        for (let t = 0; t < tc; t++) {
          const old = om.tables[t];
          if (old) {
            if (Array.isArray(old.seats)) next[m].tables[t].seats = old.seats.slice(0, SEATS_PER_TABLE);
            if (old.placements) next[m].tables[t].placements = old.placements;
          }
        }
        next[m].present = om.present || null;
      }
      state.matches = next;
      state.matchCount = mc;
      state.tableCount = tc;
      save();
    }

    /* ---- ログインユーザーの登録（upsert）----
       権限に関係なく「自分自身」だけは登録・更新できる（＝自己登録）。
       同じ discord.id なら情報を最新化（ランク・ロール・アバター）。
       ★ nameLocked が立っている選手は、管理者が付けた表示名を保持する。 */
    /* 自分が roster から消えていたら入れ直す。
       他の人の書き込みで roster が丸ごと置き換わったとき（最後の書き手が勝つため）や、
       入場直後に最初のスナップショットが届いたときに効く。自己修復用。 */
    function ensureSelf() {
      if (!selfSession) return;
      const p = Session.toPlayer(selfSession);
      if (!p) return;
      if (state.roster.some(x => x.id === p.id)) return;
      p.joinedAt = Date.now();
      state.roster.push(p);
      save();
    }

    function upsertSelf(session) {
      selfSession = session || selfSession;
      const p = Session.toPlayer(session);
      if (!p) return null;
      const i = state.roster.findIndex(x => x.id === p.id);
      if (i >= 0) {
        const prev = state.roster[i];
        const merged = Object.assign({}, prev, p, { joinedAt: prev.joinedAt || Date.now() });
        if (prev.nameLocked) { merged.name = prev.name; merged.nameLocked = true; }
        merged.optIn = !!prev.optIn;   // 管理者が付けた「参加させる」は再ログインで消さない
        state.roster[i] = merged;
      } else {
        p.joinedAt = Date.now();
        state.roster.push(p);
      }
      save();
      return p.id;
    }
    /* ログイン済みメンバー（全体名簿）を、このボードの名簿に取り込む。
       すでに居る人はそのまま（表示名・大会に参加 の設定を壊さない）。 */
    function mergeMembers(list) {
      if (!guard("メンバーの取り込み")) return 0;
      let added = 0;
      (list || []).forEach(m => {
        if (!m || !m.id) return;
        if (state.roster.some(x => x.id === m.id)) return;
        state.roster.push(Object.assign({}, m, { joinedAt: m.joinedAt || Date.now() }));
        added++;
      });
      if (added) save();
      return added;
    }
    function updatePlayer(pid, patch) {
      if (!guard("選手情報の編集")) return;
      const p = state.roster.find(x => x.id === pid);
      if (!p) return;
      Object.assign(p, patch, { updatedAt: Date.now() });
      save();
    }
    // 表示名の手動設定（空文字でロック解除＝次回ログインでDiscord名に戻る）
    function setPlayerName(pid, name) {
      if (!guard("表示名の変更")) return;
      const p = state.roster.find(x => x.id === pid);
      if (!p) return;
      const nv = (name || "").trim();
      if (nv) { p.name = nv; p.nameLocked = true; }
      else { p.nameLocked = false; p.name = (p.discord && p.discord.name) || p.name; }
      p.updatedAt = Date.now();
      save();
    }
    // 運営ロールの人を大会に参加させる / 外す（管理者のみ）
    function setOptIn(pid, on) {
      if (!guard("運営メンバーの参加切り替え")) return;
      const p = state.roster.find(x => x.id === pid);
      if (!p) return;
      p.optIn = !!on;
      p.updatedAt = Date.now();
      if (!on) {
        // 外すときは席と順位からも抜く
        state.matches.forEach(mt => {
          if (Array.isArray(mt.present)) mt.present = mt.present.filter(id => id !== pid);
          mt.tables.forEach(tb => {
            const i = tb.seats.indexOf(pid);
            if (i >= 0) tb.seats[i] = null;
            delete tb.placements[pid];
          });
        });
      }
      save();
    }
    function removePlayer(pid) {
      if (!guard("選手の削除")) return;
      state.roster = state.roster.filter(p => p.id !== pid);
      state.matches.forEach(mt => {
        if (Array.isArray(mt.present)) mt.present = mt.present.filter(id => id !== pid);
        mt.tables.forEach(tb => {
          const i = tb.seats.indexOf(pid);
          if (i >= 0) tb.seats[i] = null;
          delete tb.placements[pid];
        });
      });
      save();
    }

    /* =============================================================
       ★ チーム（ダブルアップのペア）の編集
       ポイントはチームに付くので、中身の2人を入れ替えても
       そのチームが積んだptはそのまま残ります。
       ============================================================= */
    function setMode(mode) {
      if (!guard("モードの変更")) return;
      const next = (mode === "doubleup") ? "doubleup" : "solo";
      if (state.mode === next) return;
      state.mode = next;
      // 席に入るものが変わる（選手 ↔ チーム）ので、配置と順位はいったん白紙にする
      state.matches.forEach(mt => {
        mt.present = null;
        mt.tables.forEach(tb => {
          tb.seats = new Array(slotCount(state)).fill(null);
          tb.placements = {};
        });
      });
      save();
    }
    function createTeam(members, name) {
      if (!guard("チームの作成")) return null;
      const ms = (Array.isArray(members) ? members : [])
        .filter(pid => playerById(state, pid))
        .slice(0, TEAM_SIZE);
      // ほかのチームに入っている人は先に外す
      ms.forEach(pid => {
        const t = teamOfPlayer(state, pid);
        if (t) t.members = t.members.filter(x => x !== pid);
      });
      const t = {
        id: newTeamId(), name: String(name || "").trim().slice(0, 40),
        members: ms, createdAt: Date.now(), updatedAt: Date.now()
      };
      if (!Array.isArray(state.teams)) state.teams = [];
      state.teams.push(t);
      save();
      return t.id;
    }
    function setTeamMembers(teamId, members) {
      if (!guard("チームの変更")) return;
      const t = teamById(state, teamId);
      if (!t) return;
      const ms = (Array.isArray(members) ? members : [])
        .filter(pid => playerById(state, pid))
        .slice(0, TEAM_SIZE);
      ms.forEach(pid => {
        const other = teamOfPlayer(state, pid);
        if (other && other.id !== teamId) other.members = other.members.filter(x => x !== pid);
      });
      t.members = ms;
      t.updatedAt = Date.now();
      save();
    }
    function setTeamName(teamId, name) {
      if (!guard("チーム名の変更")) return;
      const t = teamById(state, teamId);
      if (!t) return;
      t.name = String(name || "").trim().slice(0, 40);
      t.updatedAt = Date.now();
      save();
    }
    /* チームを消す。ptの履歴ごと消えるので、席と順位からも外す。 */
    function removeTeam(teamId) {
      if (!guard("チームの削除")) return;
      state.teams = teamsOf(state).filter(t => t.id !== teamId);
      state.matches.forEach(mt => {
        if (Array.isArray(mt.present)) mt.present = mt.present.filter(id => id !== teamId);
        mt.tables.forEach(tb => {
          const i = tb.seats.indexOf(teamId);
          if (i >= 0) tb.seats[i] = null;
          delete tb.placements[teamId];
        });
      });
      save();
    }
    /* ペアが決まっていない参加者を、上から2人ずつ組ませる。
       すでにあるチームは触らない。 */
    function autoPairTeams() {
      if (!guard("自動でペアを作る")) return 0;
      const rest = unpairedPlayers(state);
      let made = 0;
      for (let i = 0; i + 1 < rest.length; i += 2) {
        const t = {
          id: newTeamId(), name: "",
          members: [rest[i].id, rest[i + 1].id],
          createdAt: Date.now(), updatedAt: Date.now()
        };
        if (!Array.isArray(state.teams)) state.teams = [];
        state.teams.push(t);
        made++;
      }
      if (made) save();
      return made;
    }
    /* 空きのあるチームに1人入れる。空きが無ければ新しいチームを作る。 */
    function addToTeam(teamId, pid) {
      if (!guard("チームへの追加")) return;
      const t = teamById(state, teamId);
      if (!t || !playerById(state, pid)) return;
      if (t.members.length >= TEAM_SIZE) return;
      const other = teamOfPlayer(state, pid);
      if (other) other.members = other.members.filter(x => x !== pid);
      t.members.push(pid);
      t.updatedAt = Date.now();
      save();
    }
    function removeFromTeam(pid) {
      if (!guard("チームからの除外")) return;
      const t = teamOfPlayer(state, pid);
      if (!t) return;
      t.members = t.members.filter(x => x !== pid);
      t.updatedAt = Date.now();
      save();
    }

    /* ---- 席・順位 ---- */
    function assignSeat(matchIdx, tableIdx, seatIdx, pid) {
      if (!guard("席の配置")) return;
      const tb = state.matches[matchIdx].tables[tableIdx];
      const kicked = tb.seats[seatIdx] || null;       // そこに座っていた人（居れば押し出される）
      // 同じ試合で既に座っていたら外す
      state.matches[matchIdx].tables.forEach(x => {
        const i = x.seats.indexOf(pid);
        if (i >= 0) x.seats[i] = null;
      });
      tb.seats[seatIdx] = pid;
      if (kicked && kicked !== pid) {
        state.matches[matchIdx].tables.forEach(x => { delete x.placements[kicked]; });
      }
      save();
    }
    function clearSeat(matchIdx, tableIdx, seatIdx) {
      if (!guard("席のクリア")) return;
      const tb = state.matches[matchIdx].tables[tableIdx];
      const pid = tb.seats[seatIdx];
      tb.seats[seatIdx] = null;
      if (pid) delete tb.placements[pid];
      save();
    }
    /* ドラッグ&ドロップ用。
       席 → 席 の移動。移動先に人が居たら入れ替える（＝席交換）。
       卓をまたいだ場合は、その卓で入れた順位は意味を失うので消す。 */
    function moveSeat(matchIdx, fromT, fromS, toT, toS) {
      if (!guard("席の入れ替え")) return;
      const mt = state.matches[matchIdx];
      if (!mt) return;
      const a = mt.tables[fromT], b = mt.tables[toT];
      if (!a || !b) return;
      if (fromT === toT && fromS === toS) return;
      const pa = a.seats[fromS] || null;
      const pb = b.seats[toS] || null;
      a.seats[fromS] = pb;
      b.seats[toS] = pa;
      if (fromT !== toT) {
        if (pa) { delete a.placements[pa]; delete b.placements[pa]; }
        if (pb) { delete a.placements[pb]; delete b.placements[pb]; }
      }
      save();
    }
    /* ドラッグ&ドロップ用。その試合の席からこの選手を外す（参加者リストへ戻す）。 */
    function unseatPlayer(matchIdx, pid) {
      if (!guard("席から外す")) return;
      const mt = state.matches[matchIdx];
      if (!mt || !pid) return;
      mt.tables.forEach(tb => {
        const i = tb.seats.indexOf(pid);
        if (i >= 0) tb.seats[i] = null;
        delete tb.placements[pid];
      });
      save();
    }
    function setPlacement(matchIdx, tableIdx, pid, rank) {
      if (!guard("順位の入力")) return;
      const tb = state.matches[matchIdx].tables[tableIdx];
      if (rank) tb.placements[pid] = rank | 0;
      else delete tb.placements[pid];
      save();
    }
    function clearMatchSeats(matchIdx) {
      if (!guard("配置のクリア")) return;
      const mt = state.matches[matchIdx];
      if (!mt) return;
      mt.tables.forEach(tb => { tb.seats = new Array(slotCount(state)).fill(null); tb.placements = {}; });
      save();
    }
    function clearAllResults() {
      if (!guard("全結果のクリア")) return;
      state.matches.forEach(mt => mt.tables.forEach(tb => { tb.placements = {}; }));
      save();
    }
    function resetBoard() {
      if (!guard("ボードの初期化")) return;
      const roster = state.roster; // ログイン済みメンバーは残す
      state = blankState();
      state.roster = roster;
      save();
    }
    function importState(obj) {
      if (!guard("バックアップからの復元")) return;
      state = normalize(obj);
      save();
    }
    function loadBoardState(id) {
      // 読み取り専用で別ボードの状態を取得
      return (async () => {
        if (mode === "firestore" && db) {
          const snap = await db.collection("lboards").doc(id).get();
          return snap.exists ? normalize(snap.data()) : null;
        }
        const raw = localStorage.getItem("mcclb2:" + id);
        return raw ? normalize(JSON.parse(raw)) : null;
      })();
    }

    /* ---- 参加者（出席）管理 ----
       ★ ダブルアップでは「チーム単位」で出欠を持ちます。
         自分のチェックを外すと、相方ごと外れます（1人だけ出ることはできないため）。 */
    function materializePresent(matchIdx) {
      const mt = state.matches[matchIdx];
      if (!mt) return [];
      if (!Array.isArray(mt.present)) mt.present = unitsOf(state);
      return mt.present;
    }
    // その試合からこのユニットを外す（席と順位も消す）
    function dropUnit(mt, uid) {
      mt.tables.forEach(tb => {
        const si = tb.seats.indexOf(uid);
        if (si >= 0) tb.seats[si] = null;
        delete tb.placements[uid];
      });
    }
    // 一般プレイヤーは「自分の出欠」だけ切り替えられる
    function setPresent(matchIdx, pid, on) {
      if (!actor.isAdmin && pid !== actor.pid) return deny("他の選手の出欠変更");
      const mt = state.matches[matchIdx];
      if (!mt) return;
      const uid = unitOfPlayer(state, pid);
      if (!uid) return;                    // ダブルアップでペアが未設定
      const arr = materializePresent(matchIdx);
      const i = arr.indexOf(uid);
      if (on) { if (i < 0) arr.push(uid); }
      else {
        if (i >= 0) arr.splice(i, 1);
        dropUnit(mt, uid);
      }
      save();
    }
    function setAllPresent(matchIdx, on, pids) {
      if (!guard("出欠の一括変更")) return;
      // pids を渡すとその集合だけを対象にする（ロールフィルタ用）
      const mt = state.matches[matchIdx];
      if (!mt) return;
      const target = Array.isArray(pids)
        ? [...new Set(pids.map(pid => unitOfPlayer(state, pid)).filter(Boolean))]
        : unitsOf(state);
      const arr = materializePresent(matchIdx);
      if (on) {
        target.forEach(id => { if (!arr.includes(id)) arr.push(id); });
      } else {
        mt.present = arr.filter(id => !target.includes(id));
        target.forEach(uid => dropUnit(mt, uid));
      }
      save();
    }
    // 指定ロール保持者だけを参加にする
    function setPresentByRole(matchIdx, roleId) {
      if (!guard("ロールによる出欠の一括変更")) return;
      const mt = state.matches[matchIdx];
      if (!mt) return;
      const keep = unitsOf(state).filter(uid =>
        unitPlayers(state, uid).some(p => hasRole(p, roleId)));
      mt.present = keep;
      unitsOf(state).forEach(uid => { if (keep.indexOf(uid) < 0) dropUnit(mt, uid); });
      save();
    }

    /* ---- 自動組卓 ----
       opts = {
         method: "random" | "points" | "roleBalance" | "roleGroup",
         roleId: roleBalance / roleGroup で使うロールID（roleGroupは省略可）,
         limitRoleId: このロール保持者だけを対象にする（省略可）
       }
       roleBalance : roleId 保持者を各卓へ均等に散らす（例: コーチを各卓1人ずつ）
       roleGroup   : 同じロールの人を同じ卓へ固める（roleId指定時はそのロール優先、
                     省略時は最上位ロールでグループ化） */
    function autoAssign(matchIdx, opts) {
      if (!guard("自動組卓")) return null;
      opts = opts || {};
      const method = opts.method || "random";
      const mt = state.matches[matchIdx];
      if (!mt) return null;
      const tableCount = state.tableCount;
      const cap = tableCount * slotCount(state);

      // ソロは選手ID、ダブルアップはチームIDが並ぶ
      let ids = presentUnits(state, matchIdx).slice();
      if (opts.limitRoleId) {
        ids = ids.filter(id => unitPlayers(state, id).some(p => hasRole(p, opts.limitRoleId)));
      }
      let dropped = 0;

      const shuffle = arr => {
        for (let i = arr.length - 1; i > 0; i--) {
          const j = Math.floor(Math.random() * (i + 1));
          [arr[i], arr[j]] = [arr[j], arr[i]];
        }
        return arr;
      };
      const cumPts = () => {
        const pts = {};
        ids.forEach(id => { pts[id] = 0; });
        for (let m = 0; m < matchIdx; m++) {
          const pm = state.matches[m];
          if (!pm) continue;
          pm.tables.forEach(tb => tb.seats.forEach(uid => {
            if (uid && pts[uid] != null) {
              const r = tb.placements[uid];
              if (r) pts[uid] += pointsFor(state.mode, r);
            }
          }));
        }
        return pts;
      };

      if (ids.length > cap) { dropped = ids.length - cap; }

      // 卓ごとの定員（均等配分）
      const useCount = Math.min(ids.length, cap);
      const counts = new Array(tableCount).fill(0);
      {
        const base = Math.floor(useCount / tableCount), rem = useCount % tableCount;
        for (let t = 0; t < tableCount; t++) counts[t] = base + (t < rem ? 1 : 0);
      }

      // 席リセット
      mt.tables.forEach(tb => { tb.seats = new Array(slotCount(state)).fill(null); tb.placements = {}; });
      const fill = new Array(tableCount).fill(0);
      const put = (t, pid) => {
        if (fill[t] >= counts[t]) return false;
        mt.tables[t].seats[fill[t]++] = pid;
        return true;
      };

      if (method === "points") {
        const pts = cumPts();
        ids.sort((a, b) => (pts[b] - pts[a]) || (Math.random() - 0.5));
        let idx = 0;
        for (let t = 0; t < tableCount && idx < ids.length; t++)
          while (fill[t] < counts[t] && idx < ids.length) put(t, ids[idx++]);
      } else if (method === "roleBalance" && opts.roleId) {
        const hasR = id => unitPlayers(state, id).some(p => hasRole(p, opts.roleId));
        const withRole = shuffle(ids.filter(hasR));
        const rest = shuffle(ids.filter(id => !hasR(id)));
        // ロール保持者を卓0,1,2...へ順に散らす
        let t = 0;
        withRole.forEach(pid => {
          let tries = 0;
          while (!put(t % tableCount, pid) && tries < tableCount) { t++; tries++; }
          t++;
        });
        // 残りは空きの多い卓から
        rest.forEach(pid => {
          let best = -1, bestRoom = -1;
          for (let k = 0; k < tableCount; k++) {
            const room = counts[k] - fill[k];
            if (room > bestRoom) { bestRoom = room; best = k; }
          }
          if (best >= 0 && bestRoom > 0) put(best, pid);
        });
      } else if (method === "roleGroup") {
        // グループキー: roleId指定→そのロールの有無 / 未指定→最上位ロールID
        const keyOf = id => {
          const ps = unitPlayers(state, id);
          if (opts.roleId) return ps.some(p => hasRole(p, opts.roleId)) ? "in" : "out";
          const p = ps[0];
          return (p && p.roles && p.roles[0] && p.roles[0].id) || "_none";
        };
        const groups = {};
        shuffle(ids).forEach(pid => {
          const k = keyOf(pid);
          (groups[k] = groups[k] || []).push(pid);
        });
        // 大きいグループから卓へ詰める
        const ordered = Object.values(groups).sort((a, b) => b.length - a.length);
        const flat = [];
        ordered.forEach(g => flat.push(...g));
        let idx = 0;
        for (let t = 0; t < tableCount && idx < flat.length; t++)
          while (fill[t] < counts[t] && idx < flat.length) put(t, flat[idx++]);
      } else {
        shuffle(ids);
        let idx = 0;
        for (let t = 0; t < tableCount && idx < ids.length; t++)
          while (fill[t] < counts[t] && idx < ids.length) put(t, ids[idx++]);
      }

      save();
      return { assigned: Math.min(ids.length, cap), dropped, capacity: cap };
    }

    return {
      init, onChange, save,
      get state() { return state; },
      get mode() { return mode; },
      get boardId() { return boardId; },
      setActor, getActor, canEdit,
      setMode, createTeam, setTeamMembers, setTeamName, removeTeam,
      autoPairTeams, addToTeam, removeFromTeam,
      setSettings, upsertSelf, updatePlayer, setPlayerName, removePlayer, setOptIn,
      assignSeat, clearSeat, moveSeat, unseatPlayer, setPlacement, mergeMembers,
      clearMatchSeats, clearAllResults, resetBoard, importState, loadBoardState,
      setPresent, setAllPresent, setPresentByRole, autoAssign,
      listBoards, setBoardTitle, setVisibility,
      _persistNow: persist
    };
  }

  /* =============================================================
     ボード一覧（HOME用）— 特定のボードを開かずに索引だけ読む
     makeStore().init() と違い、default ボードを作ってしまわない。
     ============================================================= */
  const INDEX_LS_KEY_G = "mcc-lb2-board-index";
  function openDb() {
    const fb = CFG.firebase || {};
    const hasFb = fb.apiKey && fb.projectId && typeof window.firebase !== "undefined" && firebase.firestore;
    if (!hasFb) return null;
    if (!firebase.apps.length) firebase.initializeApp(fb);
    return firebase.firestore();
  }
  async function listAllBoards() {
    const db = openDb();
    let map = {};
    try {
      if (db) {
        const snap = await db.collection("lboard_index").doc("registry").get();
        if (snap.exists) Object.entries((snap.data() || {}).boards || {}).forEach(([k, v]) => { map[decodeURIComponent(k)] = v; });
      } else {
        map = JSON.parse(localStorage.getItem(INDEX_LS_KEY_G) || "{}");
      }
    } catch (e) { console.error("listAllBoards", e); }
    return Object.entries(map).map(([id, v]) => ({
      id,
      title: (v && v.title) || "",
      matchCount: (v && v.matchCount) || 0,
      tableCount: (v && v.tableCount) || 0,
      players: (v && v.players) || 0,
      visibility: normVisibility(v && v.visibility),
      updatedAt: (v && v.updatedAt) || 0
    })).sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
  }
  /* 大会名からボードIDを作る。日本語だけの名前なら日付ベースのIDになる。
     例: "第4回 校内カップ" → "board-20260913-4f2a" / "Camp 2026!" → "camp-2026" */
  function slugify(s) {
    const base = String(s || "").trim().toLowerCase()
      .replace(/[^a-z0-9_-]+/g, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, 40)
      .replace(/-+$/, "");
    // 英字が1文字も残らない場合は日付ベースにする。
    // 「第4回 校内カップ」が "4" になると「第5回」= "5" と衝突しやすく、意味も分からないため。
    if (base.length >= 2 && /[a-z]/.test(base)) return base;
    const d = new Date();
    const p = n => String(n).padStart(2, "0");
    const rnd = Math.random().toString(36).slice(2, 6);
    return "board-" + d.getFullYear() + p(d.getMonth() + 1) + p(d.getDate()) + "-" + rnd;
  }

  // 新規ボードを作る（管理者のみ）
  // createBoard(id, { title, visibility })   id を空にすると title から自動生成
  async function createBoard(id, opts) {
    opts = opts || {};
    id = String(id || "").trim();
    if (!id) id = slugify(opts.title);
    if (!/^[A-Za-z0-9_-]+$/.test(id)) {
      throw new Error("ボードIDに使えるのは半角英数字・ハイフン・アンダースコアだけです（入力: " + id + "）");
    }
    if (!isAdmin()) throw new Error("ボードの作成は管理者のみです");

    const st = blankState();
    st.title = String(opts.title || "").trim();
    st.visibility = normVisibility(opts.visibility);
    const entry = {
      title: st.title, matchCount: st.matchCount, tableCount: st.tableCount,
      players: 0, visibility: st.visibility, updatedAt: st.updatedAt
    };

    const db = openDb();
    if (db) {
      let snap;
      try { snap = await db.collection("lboards").doc(id).get(); }
      catch (e) { throw new Error("Firestore を読めませんでした（" + (e.code || e.message) + "）。セキュリティルールに lboards / lboard_index を追加しているか確認してください"); }
      if (snap.exists) throw new Error("そのボードIDは既に使われています: " + id);
      try {
        await db.collection("lboards").doc(id).set(st);
        await db.collection("lboard_index").doc("registry")
          .set({ boards: { [encodeURIComponent(id)]: entry } }, { merge: true });
      } catch (e) {
        throw new Error("Firestore に書き込めませんでした（" + (e.code || e.message) + "）");
      }
    } else {
      if (localStorage.getItem("mcclb2:" + id)) throw new Error("そのボードIDは既に使われています: " + id);
      localStorage.setItem("mcclb2:" + id, JSON.stringify(st));
      const idx = JSON.parse(localStorage.getItem(INDEX_LS_KEY_G) || "{}");
      idx[id] = entry;
      localStorage.setItem(INDEX_LS_KEY_G, JSON.stringify(idx));
    }
    return id;
  }

  // ボードを削除する（管理者のみ）。索引からも消す。
  async function deleteBoard(id) {
    id = String(id || "").trim();
    if (!id) throw new Error("ボードIDが必要です");
    if (!isAdmin()) throw new Error("ボードの削除は管理者のみです");
    const db = openDb();
    if (db) {
      try {
        await db.collection("lboards").doc(id).delete();
        await db.collection("lboard_index").doc("registry").set({
          boards: { [encodeURIComponent(id)]: firebase.firestore.FieldValue.delete() }
        }, { merge: true });
      } catch (e) {
        throw new Error("削除に失敗しました（" + (e.code || e.message) + "）");
      }
    } else {
      localStorage.removeItem("mcclb2:" + id);
      const idx = JSON.parse(localStorage.getItem(INDEX_LS_KEY_G) || "{}");
      delete idx[id];
      localStorage.setItem(INDEX_LS_KEY_G, JSON.stringify(idx));
    }
    return id;
  }

  /* =============================================================
     HOME の設定（管理コンソールから編集できる）
     保存先は lboard_index/home — 既存のルール（match /lboard_index/{id}）で
     そのまま書けるので、セキュリティルールの追加は不要。
     ============================================================= */
  const HOME_LS_KEY = "mcc-lb2-home";
  // キービジュアル準拠の色。ui.css の --gold / --sky / … と対応。
  const TINTS = ["gold", "sky", "leaf", "mint", "coral", "navy"];
  // v2.8以前に保存されたタイルの色名を読み替える（設定を作り直さなくて済むように）
  const TINT_LEGACY = { pink: "gold", cyan: "sky", violet: "leaf", ok: "leaf", danger: "coral" };

  function defaultHomeConfig() {
    return {
      // 初回保存・初期化直後の編集も現行の設定として扱う。
      layoutVersion: HOME_LAYOUT,
      addsVersion: HOME_ADDS_VERSION,
      title: "クラウドハッシュテイル校 TOOLS",
      subtitle: "Discordログイン式ホーム",
      /* HOMEに並ぶタイル（この順番で出ます）。
         「ツール」「遊び場」は children を持つので、押すとHOMEの中でその場に開きます。
         VC稼働は管理コンソール（🔊 VC稼働タブ）にだけ置いてあり、ここには出しません。 */
      tiles: [
        { id: "members",  icon: "👥", img: "assets/tile-members.png",  name: "メンバー紹介", desc: "校のメンバーのプロフィールとロール。",           url: "members.html",  tint: "leaf", enabled: true, soon: true,  roleIds: [] },
        { id: "schedule", icon: "🗓", img: "assets/tile-schedule.png", name: "予定表",       desc: "校内イベント・対抗戦の日程をカレンダーで確認。", url: "schedule.html", tint: "leaf", enabled: true, soon: false, roleIds: [] },
        { id: "lp",       icon: "📈", img: "assets/tile-lp.png",       name: "LPランキング", desc: "メンバーのランクとLPを一覧で比較。",             url: "lp.html",       tint: "leaf", enabled: true, soon: false, roleIds: [] },
        { id: "review",   icon: "📝", img: "assets/tile-review.png",   name: "振り返り",  desc: "自分の試合の統計と、みんなの統計。",             url: "review.html",   tint: "leaf", enabled: true, soon: false, roleIds: [] },

        { id: "toolbox", icon: "🧰", img: "none", name: "ツール", desc: "練習やメモに使う道具をまとめてあります。",
          url: "", external: false, tint: "sky", enabled: true, soon: false, roleIds: [],
          children: [
            { id: "sim1st",  icon: "🥇", name: "1st simulator",     desc: "1位を取る練習をするシミュレーター。", url: "https://mo10c.github.io/TFT-Simulator/",    external: true, roleIds: [] },
            { id: "coating", icon: "📘", name: "コーチングノート",   desc: "コーチングのメモ。",                 url: "https://mo10c.github.io/TFT-CoachingNote/", external: true, roleIds: [] },
            { id: "augnote", icon: "📖", name: "オーグメントノート", desc: "オーグメントの評価とメモ。",         url: "",                                          external: true, roleIds: [] }
          ] },

        { id: "playground", icon: "🎮", img: "none", name: "遊び場", desc: "みんなで遊べるものを置いてあります。",
          url: "", external: false, tint: "coral", enabled: true, soon: false, roleIds: [],
          children: [
            { id: "midterm",  icon: "📝", name: "中間試験",            desc: "みんなで一斉に答えるクイズ。",      url: "exam.html", external: false, roleIds: [] },
            { id: "ito",      icon: "🎲", name: "ITO",                 desc: "みんなで遊ぶ ito 風カードゲーム。", url: "", external: true, roleIds: [] },
            { id: "codename", icon: "🕵️", name: "codenameジェネレータ", desc: "コードネームを作るツール。",        url: "", external: true, roleIds: [] },
            { id: "bloom",    icon: "🌸", name: "Bloom Spire",         desc: "",                                  url: "", external: true, roleIds: [] },
            { id: "nazo",     icon: "🧩", name: "謎解き",              desc: "4人1チームで挑む謎解き。",          url: "nazo.html", external: false, roleIds: [] },
            { id: "bingo", icon: "🎯", name: "ナンバービンゴ", url: "bingo.html", external: false, roleIds: [] },
            { id: "tri", icon: "🏅", name: "トライアスロン", url: "triathlon.html", external: false, roleIds: [] },
            { id: "battle", icon: "⚔️", name: "チーム対抗戦", desc: "いちばん良かった連続10戦の点を、チームで合わせて競う。", url: "battle.html", external: false, roleIds: [] },
            { id: "party", icon: "🎡", name: "チーム分け・ルーレット", url: "party.html", external: false, roleIds: [] },
            { id: "stamp", icon: "📋", name: "スタンプカード", url: "stamp.html", external: false, roleIds: [] }
          ] },
        { id: "boards",   icon: "🏆", img: "assets/tile-boards.png",   name: "大会",         desc: "リーダーボード。組卓・順位入力・全体順位。",     url: "boards.html",   tint: "leaf", enabled: true, soon: false, roleIds: [] },
      ].map(normTile),
      tools: ((((CFG.home || {}).tools) || []).slice()).map(normTool),
      channels: { promote: "notice", schedule: "notice", snapshot: "notice", final: "notice" },
      updatedAt: 0
    };
  }
  /* タイルの既定アイコン画像（idごと）。
     すでにHOME設定を保存してある場合、そこには img が入っていないので、
     ここを見て自動で補う。絵文字に戻したいときは img に "none" を入れる。 */
  const TILE_IMG = {
    boards: "assets/tile-boards.png",
    schedule: "assets/tile-schedule.png",
    members: "assets/tile-members.png",
    lp: "assets/tile-lp.png",
    review: "assets/tile-review.png"
  };

  /* ★ ここで既定値を上書きしないこと。
     以前、保存済みの設定にURLや「中のリンク」を自動で補う仕組みを入れていたが、
     管理コンソールで消したり空にしたりしても復活してしまい、
     「保存しても元に戻る」状態になったので外した。
     既定値は defaultHomeConfig（＝まだ一度も保存していないとき）だけで使う。 */

  /* タイルの中に入るリンクカード（「遊び場」の中の Codename generator / ITO など）。
     children が1つ以上あるタイルは、押すとHOMEの中でその場に開く。 */
  function normChild(c, i) {
    c = c || {};
    return {
      id: String(c.id || ("kid" + i)),
      icon: String(c.icon || "🔗").slice(0, 4),
      name: String(c.name || "無題").slice(0, 40),
      desc: String(c.desc || "").slice(0, 120),
      url: String(c.url || "").slice(0, 300),
      external: c.external !== false,     // 中のリンクは外部サイトが基本
      roleIds: Array.isArray(c.roleIds) ? c.roleIds.map(String).filter(Boolean) : []
    };
  }
  // リンク先がまだ入っていないか（"#" や空は「未設定」とみなす）
  function noLink(u) {
    const v = String(u || "").trim();
    return !v || v === "#";
  }

  function normTile(t, i) {
    t = t || {};
    const tid = String(t.id || ("tile" + i));
    return {
      id: tid,
      icon: String(t.icon || "🔗").slice(0, 4),
      // ★ 画像アイコン。空なら icon（絵文字）を使う。
      //   読み込みに失敗したときも絵文字に戻るので、消えたままにはならない。
      img: String(t.img || TILE_IMG[tid] || "").slice(0, 300),
      name: String(t.name || "無題").slice(0, 40),
      desc: String(t.desc || "").slice(0, 120),
      url: String(t.url || "#").slice(0, 300),
      external: !!t.external,
      children: Array.isArray(t.children) ? t.children.map(normChild) : [],
      tint: TINTS.includes(t.tint) ? t.tint : (TINT_LEGACY[t.tint] || "gold"),
      enabled: t.enabled !== false,
      soon: !!t.soon,
      roleIds: Array.isArray(t.roleIds) ? t.roleIds.map(String).filter(Boolean) : []
    };
  }
  function normTool(t, i) {
    t = t || {};
    return {
      id: String(t.id || ("tool" + i)),
      icon: String(t.icon || "🔗").slice(0, 4),
      img: String(t.img || "").slice(0, 300),
      name: String(t.name || "無題").slice(0, 40),
      desc: String(t.desc || "").slice(0, 120),
      url: String(t.url || "#").slice(0, 300),
      external: !!t.external,
      roleIds: Array.isArray(t.roleIds) ? t.roleIds.map(String).filter(Boolean) : []
    };
  }
  /* タイル構成の版。
     保存済みの設定がこれより古いときだけ、タイルを既定（defaultHomeConfig）で
     まるごと入れ替える。＝ HOMEの構成を作り直したときの「1回だけの乗り換え」。
     管理コンソールで一度保存すれば layoutVersion が書き込まれ、
     以降は保存した内容がそのまま使われる（勝手に戻されない）。
     ★ 次にHOMEの構成を総入れ替えしたくなったら、この数字を1つ上げること。 */
  const HOME_LAYOUT = 2;
  /* 保存済みのHOMEに「1回だけ」足すもの。保存すると addsVersion が書き込まれ、
     そのあと管理コンソールで消しても復活しない。
     ★ 新しく足したいものができたら、HOME_ADDS に追加して版を1つ上げる。 */
  const HOME_ADDS_VERSION = 4;
  const REVIEW_TILE = { id: "review", icon: "📝", img: "assets/tile-review.png", name: "振り返り", desc: "自分の試合の統計と、みんなの統計。", url: "review.html", tint: "leaf", enabled: true, soon: false, roleIds: [] };
  const HOME_ADDS = [
    { v: 1, tile: "playground", child: { id: "nazo", icon: "🧩", name: "謎解き", desc: "4人1チームで挑む謎解き。", url: "nazo.html", external: false, roleIds: [] } },
    // タイルを足す：after のタイルの右に入れる（LPランキングの右。大会は下の段にずれる）
    { v: 2, after: "lp", newTile: REVIEW_TILE },
    { v: 3, tile: "playground", child: { id: "tri", icon: "🏅", name: "トライアスロン", desc: "3つの競技で順位と得点を競う。参加登録もここから。", url: "triathlon.html", external: false, roleIds: [] } },
    { v: 4, tile: "playground", child: { id: "battle", icon: "⚔️", name: "チーム対抗戦", desc: "いちばん良かった連続10戦の点を、チームで合わせて競う。", url: "battle.html", external: false, roleIds: [] } }
  ];

  function normHomeConfig(h) {
    const d = defaultHomeConfig();
    h = h || {};
    const hasTiles = Array.isArray(h.tiles);
    const oldLayout = (Number(h.layoutVersion) || 0) < HOME_LAYOUT;
    const tiles = (hasTiles && !oldLayout) ? h.tiles.map(normTile) : d.tiles;
    const addsV = (hasTiles && !oldLayout) ? (Number(h.addsVersion) || 0) : HOME_ADDS_VERSION;
    HOME_ADDS.forEach(a => {
      if (a.v <= addsV) return;
      if (a.newTile) {
        if (tiles.some(x => x.id === a.newTile.id || x.url === a.newTile.url)) return;
        const i = tiles.findIndex(x => x.id === a.after);
        tiles.splice(i >= 0 ? i + 1 : tiles.length, 0, normTile(a.newTile, tiles.length));
        return;
      }
      const t = tiles.find(x => x.id === a.tile);
      if (!t) return;
      const kids = t.children || [];
      if (kids.some(k => k.id === a.child.id || (a.child.url && k.url === a.child.url))) return;
      t.children = kids.concat([normChild(a.child, kids.length)]);
    });
    return {
      title: typeof h.title === "string" && h.title.trim() ? h.title.trim() : d.title,
      subtitle: typeof h.subtitle === "string" ? h.subtitle : d.subtitle,
      tiles,
      tools: Array.isArray(h.tools) ? h.tools.map(normTool) : d.tools.map(normTool),
      layoutVersion: HOME_LAYOUT,
      addsVersion: HOME_ADDS_VERSION,
      updatedAt: h.updatedAt || 0
    };
  }
  // 表示してよいタイル/ツールか（ロール制限。管理者は常に見える）
  function canSeeEntry(entry, session) {
    const ids = (entry && entry.roleIds) || [];
    if (!ids.length) return true;
    if (isAdmin(session)) return true;
    const s = session || Session.get();
    const roles = (s && s.discord && s.discord.roles) || [];
    return roles.some(r => r && ids.includes(String(r.id)));
  }

  /* 直近に読み込んだHOME設定をブラウザに残しておく。
     初回描画をこれで行うことで、Firestore の応答を待つ間に
     既定の並び順が一瞬見えてしまうのを防ぐ。 */
  const HOME_CACHE_KEY = "mcc-lb2-home-cache";
  // 合宿の回ごとにHOMEの設定がちがうので、覚えておく場所も回ごとに分ける
  const homeCacheKey = () => { const st = currentSet(); return HOME_CACHE_KEY + (st ? ":" + st.id + (st.suffix || "") : ""); };
  function cacheHomeConfig(cfg) {
    try { localStorage.setItem(homeCacheKey(), JSON.stringify(cfg)); } catch (e) { }
  }
  // 同期的に返る（await 不要）。キャッシュが無ければ null。
  function cachedHomeConfig() {
    try {
      const raw = localStorage.getItem(homeCacheKey());
      if (raw) return normHomeConfig(JSON.parse(raw));
    } catch (e) { }
    return null;
  }
  // 描き直しが必要かの判定に使う（updatedAt の差だけでは描き直さない）
  function homeConfigKey(cfg) {
    const c = normHomeConfig(cfg);
    return JSON.stringify({ t: c.title, s: c.subtitle, tiles: c.tiles, tools: c.tools });
  }

  async function loadHomeConfig() {
    const db = openDb();
    try {
      if (db) {
        const snap = await db.collection("lboard_index").doc("home").get();
        if (snap.exists) {
          const cfg = normHomeConfig(snap.data());
          cacheHomeConfig(cfg);
          return cfg;
        }
      } else {
        const raw = localStorage.getItem(HOME_LS_KEY);
        if (raw) {
          const cfg = normHomeConfig(JSON.parse(raw));
          cacheHomeConfig(cfg);
          return cfg;
        }
      }
      // 保存された設定がまだ無い場合も既定値をキャッシュしておく
      const d = defaultHomeConfig();
      cacheHomeConfig(d);
      return d;
    } catch (e) {
      console.warn("HOME設定の読み込みに失敗", e);
      // 通信に失敗したときはキャッシュを優先（既定値に戻さない）
      return cachedHomeConfig() || defaultHomeConfig();
    }
  }
  // HOMEと共通タブは同じ合宿の設定を使い、別タブの管理画面からの保存も反映する。
  function watchHomeConfig(render) {
    let shown;
    function apply(cfg) {
      const key = homeConfigKey(cfg);
      if (key === shown) return;
      shown = key;
      render(cfg);
    }
    function refreshCache() {
      const cfg = cachedHomeConfig();
      if (cfg) apply(cfg);
    }
    window.addEventListener("storage", e => {
      if (e.key === homeCacheKey()) refreshCache();
    });
    window.addEventListener("pageshow", e => { if (e.persisted) refreshCache(); });
    apply(cachedHomeConfig() || defaultHomeConfig());
    loadHomeConfig().then(apply).catch(e => console.warn("HOME設定", e));
  }

  async function saveHomeConfig(h) {
    if (!isAdmin()) throw new Error("HOMEの編集は管理者のみです");
    const cfg = normHomeConfig(h);
    cfg.updatedAt = Date.now();
    const db = openDb();
    try {
      if (db) await db.collection("lboard_index").doc("home").set(cfg);
      else localStorage.setItem(HOME_LS_KEY, JSON.stringify(cfg));
    } catch (e) {
      throw new Error("HOME設定を保存できませんでした（" + (e.code || e.message) + "）");
    }
    cacheHomeConfig(cfg);
    return cfg;
  }

  /* =============================================================
     LP 履歴
     保存先は lboard_index/lp（既存ルールでそのまま書ける）。

       { members: { "u_123": {name, avatar, riotId, puuid, tier, division, lp, abs, updatedAt} },
         hist:    { "u_123": { "2026-09-14": 2279, ... } },   ← 1日1点。絶対LP
         baseline: "2026-09-13",                              ← 比較の基準日（管理画面で設定）
         updatedAt }

     ★ 絶対LP: ティアをまたいで比較・作図できるよう、1本の数値に畳む。
        IRON IV 0LP = 0 ／ 1ティア = 400 ／ 1ディビジョン = 100
        マスター以上は 2800 + LP（GM/チャレは表示上マスター帯として扱う）
     ============================================================= */
  const TIER_BASE = {
    IRON: 0, BRONZE: 400, SILVER: 800, GOLD: 1200, PLATINUM: 1600,
    EMERALD: 2000, DIAMOND: 2400, MASTER: 2800, GRANDMASTER: 2800, CHALLENGER: 2800
  };
  const DIV_ADD = { IV: 0, III: 100, II: 200, I: 300 };
  const TIER_ORDER = ["IRON", "BRONZE", "SILVER", "GOLD", "PLATINUM", "EMERALD", "DIAMOND", "MASTER"];

  function absLP(rank) {
    if (!rank || !rank.tier) return null;
    const base = TIER_BASE[rank.tier];
    if (base == null) return null;
    if (base >= 2800) return 2800 + (rank.lp | 0);
    return base + (DIV_ADD[rank.division] || 0) + (rank.lp | 0);
  }
  // 絶対LP → 表示用ラベル（グラフの目盛りなどに使う）
  function absToLabel(v) {
    if (v == null) return "—";
    if (v >= 2800) return "MASTER+ " + Math.round(v - 2800) + "LP";
    const ti = Math.min(TIER_ORDER.length - 2, Math.floor(v / 400));
    const rest = v - ti * 400;
    const di = Math.min(3, Math.floor(rest / 100));
    const div = ["IV", "III", "II", "I"][di];
    return TIER_ORDER[ti] + " " + div + " " + Math.round(rest - di * 100) + "LP";
  }
  /* 短い表記。グラフの線の右はしなど、幅が無いところで使う。
     例: EMERALD II 79LP → "E2 79LP" ／ GRANDMASTER 272LP → "GM 272LP"
     ★ 絶対LP（2279 など）をそのまま出すと何の数字か分からないので、必ずこちらを通すこと。 */
  const TIER_ABBR = {
    IRON: "I", BRONZE: "B", SILVER: "S", GOLD: "G", PLATINUM: "P",
    EMERALD: "E", DIAMOND: "D", MASTER: "M", GRANDMASTER: "GM", CHALLENGER: "C", RATED: "R"
  };
  const DIV_NUM = { IV: "4", III: "3", II: "2", I: "1" };
  const NO_DIV = /^(MASTER|GRANDMASTER|CHALLENGER|RATED)$/;

  // ランク（tier/division/lp）から短い表記
  function rankShort(rank) {
    if (!rank || !rank.tier) return "—";
    const t = TIER_ABBR[rank.tier] || String(rank.tier).slice(0, 1);
    const div = NO_DIV.test(rank.tier) ? "" : (DIV_NUM[rank.division] || "");
    return t + div + " " + (rank.lp | 0) + "LP";
  }
  // 絶対LPから短い表記（過去の点など、ティアが分からないとき用）
  function absToShort(v) {
    if (v == null) return "—";
    if (v >= 2800) return "M " + Math.round(v - 2800) + "LP";
    const ti = Math.min(TIER_ORDER.length - 2, Math.floor(v / 400));
    const rest = v - ti * 400;
    const di = Math.min(3, Math.floor(rest / 100));
    return (TIER_ABBR[TIER_ORDER[ti]] || "?") + ["4", "3", "2", "1"][di] +
      " " + Math.round(rest - di * 100) + "LP";
  }

  // ティアの境目（グラフの補助線用）
  function tierLines(min, max) {
    const out = [];
    TIER_ORDER.forEach((t, i) => {
      const v = i * 400;
      if (v >= min && v <= max) out.push({ v, name: t });
    });
    return out;
  }
  /* ★ 日付キーは「日本時間(JST)」で固定する。
     Cloudflare Worker の集計(23:45 JST)も同じ計算をしているので、
     海外や時差のある端末で見ても、同じ日の点が同じ日として並ぶ。
     以前は端末のローカル時刻だったため、日付がズレて
     ・グラフの線が飛ぶ ・1日に2点できる といった症状が出ていた。 */
  const JST_MS = 9 * 3600 * 1000;
  function dayKey(d) {
    const t = (d instanceof Date) ? d.getTime() : (typeof d === "number" ? d : Date.now());
    const j = new Date(t + JST_MS);
    const p = n => String(n).padStart(2, "0");
    return j.getUTCFullYear() + "-" + p(j.getUTCMonth() + 1) + "-" + p(j.getUTCDate());
  }
  // 日本時間での「今 何時何分か」（集計時刻の案内に使う）
  function jstNow() { return new Date(Date.now() + JST_MS); }
  function shiftDay(key, delta) {
    const [y, m, d] = key.split("-").map(Number);
    const dt = new Date(Date.UTC(y, m - 1, d + (delta | 0)));
    const p = n => String(n).padStart(2, "0");
    return dt.getUTCFullYear() + "-" + p(dt.getUTCMonth() + 1) + "-" + p(dt.getUTCDate());
  }

  const LP_DOC = "lp";
  const LP_LS_KEY = "mcc-lb2-lp";
  const LP_KEEP_DAYS = 120;

  function normLp(raw) {
    raw = raw || {};
    const members = {}, hist = {};
    Object.entries(raw.members || {}).forEach(([id, m]) => {
      if (!id || !m) return;
      members[id] = {
        id,
        name: String(m.name || "—"),
        avatar: String(m.avatar || ""),
        riotId: String(m.riotId || ""),
        puuid: String(m.puuid || ""),
        tier: String(m.tier || ""),
        division: String(m.division || ""),
        lp: m.lp | 0,
        abs: (typeof m.abs === "number") ? m.abs : null,
        // ★ 並び（生徒 → 先生 → 校長…）のためにDiscordロールも持っておく
        roles: Array.isArray(m.roles)
          ? m.roles.filter(r => r && r.id).map(r => ({
              id: String(r.id), name: String(r.name || ""), color: r.color | 0 }))
          : [],
        updatedAt: m.updatedAt || 0
      };
    });
    Object.entries(raw.hist || {}).forEach(([id, series]) => {
      if (!id || !series || typeof series !== "object") return;
      const s = {};
      Object.entries(series).forEach(([d, v]) => {
        if (/^\d{4}-\d{2}-\d{2}$/.test(d) && typeof v === "number") s[d] = v;
      });
      hist[id] = s;
    });
    // マスター以上の日のティア（LPの数字だけではマスター・GM・チャレンジャーを区別できないため）
    const htier = {};
    Object.entries(raw.htier || {}).forEach(([id, days]) => {
      if (!id || !days || typeof days !== "object") return;
      const o = {};
      Object.entries(days).forEach(([d, t]) => { if (/^\d{4}-\d{2}-\d{2}$/.test(d) && /^(MASTER|GRANDMASTER|CHALLENGER)$/.test(t)) o[d] = t; });
      htier[id] = o;
    });
    return {
      members, hist, htier,
      baseline: /^\d{4}-\d{2}-\d{2}$/.test(raw.baseline) ? raw.baseline : "",
      // ★ グラフのしめきり（例 "2026-11-15T13:00"・日本時間）。このあとも記録は続けるが、グラフと増減には出さない
      endAt: /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/.test(raw.endAt) ? raw.endAt : "",
      endline: /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/.test(raw.endAt) ? raw.endAt.slice(0, 10) : "",
      // しめきりの時刻に Worker が取った記録 { key: endAt, day, at, abs:{id:LP}, htier:{id:ティア} }
      endSnap: (raw.endSnap && typeof raw.endSnap === "object") ? {
        key: String(raw.endSnap.key || ""), day: String(raw.endSnap.day || ""), at: raw.endSnap.at || 0,
        abs: raw.endSnap.abs || {}, htier: raw.endSnap.htier || {} } : null,
      // ★ LPランキングの並び順（管理コンソールで並び替えたもの）
      groupOrder: Array.isArray(raw.groupOrder)
        ? raw.groupOrder.filter(g => g && g.roleId).map(g => ({
            roleId: String(g.roleId),
            name: String(g.name || ""),
            color: g.color | 0,
            label: String(g.label || "").trim()
          }))
        : [],
      // ★ 最後に自動集計(23:45)が走った日と時刻。集計が動いているか確認するために表示する
      // ★ 集計開始日。この日より前は 23:45 の集計でも手動集計でも hist に書かない（リセットして始めなおすとき用）
      collectFrom: /^\d{4}-\d{2}-\d{2}$/.test(raw.collectFrom) ? raw.collectFrom : "",
      lastCollect: /^\d{4}-\d{2}-\d{2}$/.test(raw.lastCollect) ? raw.lastCollect : "",
      lastCollectAt: raw.lastCollectAt || 0,
      // ★ シーズン（Set18 → Set19 …）。season＝このデータのシーズン名、seasons＝しまった前のシーズン [{key, label}]
      season: String(raw.season || ""),
      seasonStart: /^\d{4}-\d{2}-\d{2}$/.test(raw.seasonStart) ? raw.seasonStart : "",
      seasons: Array.isArray(raw.seasons) ? raw.seasons.filter(x => x && x.key).map(x => ({ key: String(x.key), label: String(x.label || x.key) })) : [],
      // ★ みんなアンランクから：基準日（開始の前日）を 0 として線を引き、伸びも 0 から数える
      startZero: !!raw.startZero,
      archivedAt: raw.archivedAt || 0,
      updatedAt: raw.updatedAt || 0
    };
  }

  let lpCollectFrom = "";      // 最後に読んだ集計開始日（recordLp で使う）
  let lpSeasonOn = false;      // シーズン制（Set19〜）になっているか
  async function loadLpData() {
    // ★ openDb() も try の中に入れる。
    //    ここで例外が飛ぶと「読み込み失敗」になり、原因が分からなくなるため。
    try {
      const db = openDb();
      if (db) {
        const snap = await db.collection("lboard_index").doc(LP_DOC).get();
        if (snap.exists){ const raw = snap.data(); noteSeason(raw); const d = normLp(raw); lpCollectFrom = d.collectFrom; lpSeasonOn = !!d.season; return d; }
      } else {
        const raw = localStorage.getItem(LP_LS_KEY);
        if (raw){ const d = normLp(JSON.parse(raw)); lpCollectFrom = d.collectFrom; return d; }
      }
    } catch (e) { console.warn("LP履歴の読み込みに失敗", e); }
    return normLp(null);
  }

  /* =============================================================
     LPのシーズン（Set18 → Set19 …）
       lboard_index/lp          … いまのシーズン（毎日23:45の集計が書く）
       lboard_index/lp_<key>    … しまった前のシーズン（lp を丸ごと写したもの。もう書きかえない）
     合宿まわり（卒業証書・表彰スライド・寄せ書き・入学許可書・担当の先生）は
     CAMP_LP_SEASON のシーズンを読む（切りかえ前なら、いまの lp がそれ）。
     ============================================================= */
  // 合宿まわりが使うLPのシーズン：見ている回に lpSeason があればそれ（""＝いまのシーズン）。なければ set18
  const campLpSeason = () => { const s = currentSet(); return s && typeof s.lpSeason === "string" ? s.lpSeason : "set18"; };
  const CAMP_LP_SEASON = "set18";
  async function loadLpSeason(key) {
    if (!key) return loadLpData();
    const db = openDb();
    if (db) {
      const snap = await db.collection("lboard_index").doc(LP_DOC + "_" + key).get();
      if (snap.exists) return Object.assign(normLp(snap.data()), { seasonKey: key, archived: true });
    }
    return loadLpData();   // まだ切りかえていない＝いまのシーズンがそれ
  }
  const loadLpCamp = () => loadLpSeason(campLpSeason());

  /* 新しいシーズンを始める（管理コンソール →「LP」）
     1) いまの lp を丸ごと lp_<archiveKey> に写す（記録・しめきり・並び順・名簿もそのまま）
     2) lp の記録を空にして、全員のランクを「アンランク」に戻す。start の日の23:45から集計
     o = { archiveKey:"set18", archiveLabel:"Set18（合宿中）", label:"Set19", start:"2026-12-02", startZero:true } */
  async function startLpSeason(o) {
    o = o || {};
    if (!isAdmin()) throw new Error("シーズンの切りかえは管理者のみです");
    const key = String(o.archiveKey || "").trim().toLowerCase().replace(/[^a-z0-9_-]/g, "");
    if (!key) throw new Error("しまうシーズンの名前（英数字）を入れてください");
    if (!/^\d{4}-\d{2}-\d{2}$/.test(o.start || "")) throw new Error("集計開始日を選んでください");
    const db = openDb();
    if (!db) throw new Error("データベースにつながっていません");
    const ref = db.collection("lboard_index").doc(LP_DOC);
    const arcRef = db.collection("lboard_index").doc(LP_DOC + "_" + key);
    const [snap, ex] = await Promise.all([ref.get(), arcRef.get()]);
    if (ex.exists && !o.overwrite) throw new Error("「" + key + "」はもう保存されています（同じ名前では上書きしません）");
    const raw = snap.exists ? snap.data() : {};
    const arc = Object.assign({}, raw, { season: String(o.archiveLabel || raw.season || key), archivedAt: Date.now() });
    delete arc.seasons; delete arc.startZero;
    if (raw.startZero) arc.startZero = true;
    await arcRef.set(arc);
    const members = {};
    Object.entries(raw.members || {}).forEach(([id, m]) => {
      if (m) members[id] = Object.assign({}, m, { tier: "", division: "", lp: 0, abs: null, rankAt: 0 });
    });
    const seasons = (Array.isArray(raw.seasons) ? raw.seasons : []).filter(x => x && x.key && x.key !== key)
      .concat([{ key, label: String(o.archiveLabel || key) }]);
    await ref.update({
      members, hist: {}, htier: {}, endAt: "", endSnap: null,
      baseline: shiftDay(o.start, -1), collectFrom: o.start, seasonStart: o.start,
      season: String(o.label || "").trim(), startZero: o.startZero !== false, seasons, updatedAt: Date.now()
    });
    lpCollectFrom = o.start;
    return { key, members: Object.keys(members).length };
  }

  /* 1人ぶんのLPを今日の日付で記録する（1日1点・同日は上書き）
     ★ opts.history === false のときは「名前・アイコン・Riot ID・ロール」だけを更新し、
        ランク(tier/lp/abs)と履歴(hist)には一切触らない。
        ログイン時にこれを呼ぶことで、集計対象の名簿だけを最新に保てる。 */
  async function recordLp(player, opts) {
    opts = opts || {};
    const withHistory = opts.history !== false;
    if (!player || !player.id) return null;
    if (player.staff && !player.optIn) return null;   // 運営ロールはLPランキングに出さない
    const rank = player.rank || null;
    const abs = absLP(rank);
    const today = dayKey();
    // 名簿としての情報（いつ書いても安全なもの）
    const entry = {
      name: player.name || "—",
      avatar: (player.discord && player.discord.avatar) || player.avatar || "",
      riotId: player.riotId || "",
      puuid: player.puuid || "",
      roles: rolesOf(player),
      updatedAt: Date.now()
    };
    // ランクと履歴は「集計」のときだけ書く（＝23:45の自動集計と、管理画面の手動集計）
    const holdRank = !!(lpSeasonOn && lpCollectFrom && today < lpCollectFrom);   // 新シーズンの開始前はアンランクのまま
    if (withHistory && !holdRank) {
      entry.tier = (rank && rank.tier) || "";
      entry.division = (rank && rank.division) || "";
      entry.lp = (rank && rank.lp) | 0;
      entry.abs = abs;
      entry.rankAt = Date.now();
    }
    const patch = { members: { [player.id]: entry }, updatedAt: Date.now() };
    const beforeStart = !!(lpCollectFrom && today < lpCollectFrom);   // 集計開始日より前は記録しない
    if (withHistory && abs != null && !beforeStart) patch.hist = { [player.id]: { [today]: abs } };
    const apex = rank && /^(MASTER|GRANDMASTER|CHALLENGER)$/.test(rank.tier) ? rank.tier : "";
    if (withHistory && apex && !beforeStart) patch.htier = { [player.id]: { [today]: apex } };

    const db = openDb();
    try {
      if (db) await db.collection("lboard_index").doc(LP_DOC).set(patch, { merge: true });
      else {
        const cur = normLp(JSON.parse(localStorage.getItem(LP_LS_KEY) || "{}"));
        cur.members[player.id] = Object.assign({}, cur.members[player.id] || {}, entry);
        if (withHistory && abs != null && !beforeStart) {
          cur.hist[player.id] = cur.hist[player.id] || {};
          cur.hist[player.id][today] = abs;
          if (apex){ cur.htier[player.id] = cur.htier[player.id] || {}; cur.htier[player.id][today] = apex; }
        }
        cur.updatedAt = Date.now();
        localStorage.setItem(LP_LS_KEY, JSON.stringify(cur));
      }
    } catch (e) { console.warn("LPの記録に失敗", e); return null; }
    return entry;
  }

  /* 指定した日の記録を全員ぶん消す。
     旧版が「ページを開いた時点のランク」を書いてしまった日の掃除に使う。
     ★ Firestore の merge では項目を消せないので、hist を丸ごと入れ替える。 */
  async function deleteLpDay(day) {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(day || "")) throw new Error("日付の形式が正しくありません");
    const cur = await loadLpData();
    const hist = {};
    let removed = 0;
    Object.entries(cur.hist || {}).forEach(([id, series]) => {
      const s = {};
      Object.entries(series).forEach(([d, v]) => { if (d === day) removed++; else s[d] = v; });
      hist[id] = s;
    });
    const db = openDb();
    if (db) {
      // set(merge:true) はマップを「足し算」するので項目を消せない。update で hist ごと置き換える。
      await db.collection("lboard_index").doc(LP_DOC).update({ hist, updatedAt: Date.now() });
    } else {
      const raw = JSON.parse(localStorage.getItem(LP_LS_KEY) || "{}");
      raw.hist = hist; raw.updatedAt = Date.now();
      localStorage.setItem(LP_LS_KEY, JSON.stringify(raw));
    }
    return removed;
  }

  /* LPの記録（hist）を全部消して、集計を start の日から始めなおす。
     名簿（members）と並び順はそのまま。基準日も start にそろえる。
     戻り値は消す前のデータ（バックアップ用）。 */
  async function resetLpHistory(start) {
    if (!isAdmin()) throw new Error("LPのリセットは管理者のみです");
    if (!/^\d{4}-\d{2}-\d{2}$/.test(start || "")) throw new Error("開始日を選んでください");
    const before = await loadLpData();
    const db = openDb();
    const w = { hist: {}, baseline: start, collectFrom: start, updatedAt: Date.now() };
    if (db) {
      // update はマップを丸ごと置き換える（set merge では消せない）
      await db.collection("lboard_index").doc(LP_DOC).update(w);
    } else {
      const raw = JSON.parse(localStorage.getItem(LP_LS_KEY) || "{}");
      Object.assign(raw, w);
      localStorage.setItem(LP_LS_KEY, JSON.stringify(raw));
    }
    lpCollectFrom = start;
    return before;
  }

  /* 「集計を実行した」印を残す（管理画面から手動で回したとき用）。
     自動集計(23:45)は Worker 側が同じ項目を書いている。 */
  async function markLpCollected() {
    const stamp = { lastCollect: dayKey(), lastCollectAt: Date.now(), updatedAt: Date.now() };
    const db = openDb();
    try {
      if (db) await db.collection("lboard_index").doc(LP_DOC).set(stamp, { merge: true });
      else {
        const cur = JSON.parse(localStorage.getItem(LP_LS_KEY) || "{}");
        Object.assign(cur, stamp);
        localStorage.setItem(LP_LS_KEY, JSON.stringify(cur));
      }
    } catch (e) { console.warn("集計時刻の記録に失敗", e); }
  }

  /* ログインした人を「集計の名簿」に載せる。
     ★ ここでは LP の履歴も、表示中のランクも書き換えない。
        ログイン時のランクは古いことがあり（ログインした日のまま）、
        それを今日の値として書き込むと
        ・数値がおかしくなる ・グラフの線が飛ぶ ・23:45の集計が上書きされる
        という不具合になっていたため。
        実際のLPは毎日23:45の自動集計だけが書き込む。 */
  /* 自分のDiscordロールを1日1回、Bot経由で取り直してセッションに入れる。
     ★ これまではログインした時点のロールのままだったので、あとから「生徒」ロールを付けた人が
        LPランキングで「その他」に入ったままになっていた。 */
  let myRolesP = null;
  function refreshMyRoles(session, force) {
    if (myRolesP && !force) return myRolesP;
    myRolesP = (async () => {
      session = session || Session.get();
      if (!session || !session.discord || !session.discord.id) return session;
      const flag = "mcc-lb2-roles-fresh-" + session.discord.id + "-" + dayKey();
      try { if (!force && localStorage.getItem(flag)) return session; } catch (e) { }
      try {
        const m = await Promise.race([DiscordAuth.guildMember(session.discord.id), new Promise((_, rej) => setTimeout(() => rej(new Error("timeout")), 6000))]);
        if (m && m.inGuild && Array.isArray(m.roles)) {
          const cur = Session.get() || session;
          // ロールと一緒にアイコンも最新に（Discordでアイコンを変えると古いURLは見られなくなる）
          cur.discord = Object.assign({}, cur.discord, { roles: m.roles }, m.avatar ? { avatar: m.avatar } : {});
          Session.set(cur); session = cur;
          try { localStorage.setItem(flag, "1"); } catch (e) { }
        }
      } catch (e) { console.warn("ロールの再取得に失敗（ログイン時のロールを使います）", e); }
      return session;
    })();
    return myRolesP;
  }

  async function registerLpMember(session) {
    session = await refreshMyRoles(session || Session.get());
    const p = Session.toPlayer(session);
    if (!p) return false;
    const flag = "mcc-lb2-lp-roster-" + p.id + "-" + dayKey();
    try { if (localStorage.getItem(flag)) return false; } catch (e) { }
    const r = await recordLp(p, { history: false });
    try { if (r) localStorage.setItem(flag, "1"); } catch (e) { }
    return !!r;
  }
  // 旧名（古いページが読み込まれていても壊れないように残す）
  const recordLpForSelf = registerLpMember;

  /* =============================================================
     LPランキングの並び（グループ）

     config.js:
       roles: { lpGroups: [
         { name: "生徒",         roleIds: ["..."] },
         { name: "先生",         roleIds: ["..."] },
         { name: "校長・副校長", roleIds: ["...", "..."] }
       ] }

     ここに書いた順にグループが上から並びます。
     ★ 複数のグループのロールを持っている人は、
        「リストの下のほう（あとに書いたグループ）」に入ります。
        校長が生徒ロールも持っている、というケースを想定しています。
     どのグループにも当てはまらない人は、いちばん下の「その他」にまとまります。
     lpGroups が未設定なら、グループ分けはせず1つの並びになります。
     ============================================================= */
  function rolesOf(x) {
    const r = (x && Array.isArray(x.roles)) ? x.roles
      : ((x && x.discord && Array.isArray(x.discord.roles)) ? x.discord.roles : []);
    // ロールは {id, name, color} の形のほか、IDの文字列だけで入っていることもある
    return r.map(v => (typeof v === "string" || typeof v === "number") ? { id: String(v) } : v)
      .filter(v => v && v.id).map(v => ({
      id: String(v.id), name: String(v.name || ""), color: v.color | 0 }));
  }

  /* 並び順（Firestore の lboard_index/lp → groupOrder）を取り出す。
     1要素 = Discordのロール1つ。
     label が同じ要素が隣り合っていると、1つの見出しにまとまる。
       [{roleId:"A", label:"生徒"}, {roleId:"B", label:"校長・副校長"},
        {roleId:"C", label:"校長・副校長"}]  → 見出しは「生徒」「校長・副校長」の2つ

     まだ保存されていなければ、旧仕様（config.js の roles.lpGroups）を読む。 */
  function lpGroupOrder(lp) {
    const saved = (lp && Array.isArray(lp.groupOrder)) ? lp.groupOrder : [];
    if (saved.length) {
      return saved.filter(g => g && g.roleId).map(g => ({
        roleId: String(g.roleId),
        name: String(g.name || ""),
        color: g.color | 0,
        label: String(g.label || "").trim() || String(g.name || "").trim() || "グループ"
      }));
    }
    // 旧仕様のフォールバック（config.js に書いてあれば読む）
    const out = [];
    (((CFG.roles || {}).lpGroups) || []).forEach(g => {
      const label = String((g && g.name) || "").trim() || "グループ";
      (((g && g.roleIds) || [])).forEach(id => {
        id = String(id).trim();
        if (id) out.push({ roleId: id, name: label, color: 0, label: label });
      });
    });
    return out;
  }
  /* 戻り値: 0..n-1 = その要素 / n = その他（どのロールも持たない） / -1 = 並び順が未設定 */
  function lpGroupIndex(member, order) {
    order = order || [];
    if (!order.length) return -1;
    const ids = rolesOf(member).map(r => r.id);
    if (ids.length) {
      // ★ 下にあるものほど優先。校長が生徒ロールも持っている場合に校長側へ入れるため。
      for (let i = order.length - 1; i >= 0; i--) {
        if (ids.indexOf(order[i].roleId) >= 0) return i;
      }
    }
    return order.length;
  }
  function lpSectionLabel(i, order) {
    order = order || [];
    if (i < 0) return "";
    return i < order.length ? order[i].label : "その他";
  }

  /* 並び順を保存（管理者のみ）。 */
  async function saveLpGroups(order) {
    if (!isAdmin()) throw new Error("並び順の変更は管理者のみです");
    const clean = (order || []).filter(g => g && g.roleId).map(g => ({
      roleId: String(g.roleId),
      name: String(g.name || ""),
      color: g.color | 0,
      label: String(g.label || "").trim() || String(g.name || "").trim() || "グループ"
    }));
    const db = openDb();
    try {
      if (db) {
        await db.collection("lboard_index").doc(LP_DOC)
          .set({ groupOrder: clean, updatedAt: Date.now() }, { merge: true });
      } else {
        const cur = normLp(JSON.parse(localStorage.getItem(LP_LS_KEY) || "{}"));
        cur.groupOrder = clean;
        cur.updatedAt = Date.now();
        localStorage.setItem(LP_LS_KEY, JSON.stringify(cur));
      }
    } catch (e) {
      throw new Error("並び順を保存できませんでした（" + (e.code || e.message) + "）");
    }
    return clean;
  }

  /* ロール情報だけをLPデータに書き戻す（Riot APIを呼ばないので速い）。
     グループ分けは members[].roles を見るので、
     まだロールが入っていない人がいるときに使う。 */
  async function syncLpRoles(players) {
    if (!isAdmin()) throw new Error("この操作は管理者のみです");
    const list = (players || []).filter(p => p && p.id);
    if (!list.length) return 0;
    const patch = { members: {}, updatedAt: Date.now() };
    list.forEach(p => {
      patch.members[p.id] = {
        name: p.name || "—",
        avatar: (p.discord && p.discord.avatar) || p.avatar || "",
        roles: rolesOf(p)
      };
    });
    const db = openDb();
    try {
      if (db) await db.collection("lboard_index").doc(LP_DOC).set(patch, { merge: true });
      else {
        const cur = normLp(JSON.parse(localStorage.getItem(LP_LS_KEY) || "{}"));
        list.forEach(p => {
          cur.members[p.id] = Object.assign({}, cur.members[p.id] || { id: p.id }, patch.members[p.id]);
        });
        cur.updatedAt = Date.now();
        localStorage.setItem(LP_LS_KEY, JSON.stringify(cur));
      }
    } catch (e) {
      throw new Error("ロール情報を保存できませんでした（" + (e.code || e.message) + "）");
    }
    return list.length;
  }

  /* LPランキングに載っている全員のロールとアイコンを、Bot経由でDiscordから取り直して保存する（管理者）。
     大会のメンバー表に入っていない人も対象。メンバー名簿（members）のロールも合わせて更新する。
     onProgress(done, total) で進み具合を知らせる。 */
  async function refreshLpRolesFromDiscord(onProgress) {
    if (!isAdmin()) throw new Error("この操作は管理者のみです");
    const lp = await loadLpData();
    // ★ LPの名簿だけでなく、メンバー名簿だけにいる人（先生・LP未登録の生徒）も更新する
    const mem0 = await loadMembers().catch(() => ({}));
    const ids = Array.from(new Set(Object.keys(lp.members || {}).concat(Object.keys(mem0 || {}))))
      .filter(id => /^u_\d+$/.test(id));
    const lpPatch = {}, memPatch = {};
    let ok = 0, gone = 0, ng = 0, done = 0;
    for (const id of ids) {
      try {
        const m = await DiscordAuth.guildMember(id.slice(2));
        if (m && m.inGuild) {
          if ((lp.members || {})[id]) lpPatch[id] = Object.assign({ roles: m.roles || [] }, m.avatar ? { avatar: m.avatar } : {});
          memPatch[id] = Object.assign({ roles: m.roles || [] }, m.avatar ? { discord: { avatar: m.avatar } } : {});
          ok++;
        }
        else if (m && m.inGuild === false) gone++;
        else ng++;
      } catch (e) { ng++; if (!done && /Worker URL/.test(e.message || "")) throw e; }
      done++;
      if (onProgress) try { onProgress(done, ids.length); } catch (e) { }
      await new Promise(r => setTimeout(r, 150));
    }
    if (ok) {
      const db = openDb();
      try {
        if (db) {
          if (Object.keys(lpPatch).length) await db.collection("lboard_index").doc(LP_DOC).set({ members: lpPatch, updatedAt: Date.now() }, { merge: true });
          // 名簿に登録済みの人だけ（いない人を作らない）
          const mem = await loadMembers();
          const mp = {}; Object.keys(memPatch).forEach(id => { if (mem[id]) mp[id] = memPatch[id]; });
          if (Object.keys(mp).length) await db.collection("lboard_index").doc(MEMBERS_DOC).set({ members: mp, updatedAt: Date.now() }, { merge: true });
        } else {
          const cur = normLp(JSON.parse(localStorage.getItem(LP_LS_KEY) || "{}"));
          Object.keys(lpPatch).forEach(id => { if (cur.members[id]) Object.assign(cur.members[id], lpPatch[id]); });
          localStorage.setItem(LP_LS_KEY, JSON.stringify(cur));
        }
      } catch (e) { throw new Error("ロール情報を保存できませんでした（" + (e.code || e.message) + "）"); }
    }
    // アイコンのURLが1件も返ってこない＝Worker が古い（/member がアイコンを返さない版）
    const noAvatar = ok > 0 && !Object.values(memPatch).some(x => x.discord && x.discord.avatar);
    return { total: ids.length, ok, gone, ng, noAvatar };
  }

  /* グラフのしめきり（"YYYY-MM-DDTHH:MM"・日本時間）。空にすると今日まで。
     しめきりの時刻に Worker が全員のLPを取り（endSnap）、その値がグラフの最後の点になる。
     ふだんの記録（23:45の集計）はそのあとも続く。 */
  async function setLpEndAt(v) {
    if (!isAdmin()) throw new Error("しめきりの設定は管理者のみです");
    const d = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/.test(v) ? v : "";
    const db = openDb();
    try {
      if (db) await db.collection("lboard_index").doc(LP_DOC).set({ endAt: d, updatedAt: Date.now() }, { merge: true });
      else {
        const cur = JSON.parse(localStorage.getItem(LP_LS_KEY) || "{}");
        cur.endAt = d;
        localStorage.setItem(LP_LS_KEY, JSON.stringify(cur));
      }
    } catch (e) { throw new Error("しめきりを保存できませんでした（" + (e.code || e.message) + "）"); }
    return d;
  }
  // しめきりの時刻（ミリ秒）。"2026-11-15T13:00" は日本時間
  const lpEndMs = lp => (lp && lp.endAt) ? Date.parse(lp.endAt + ":00+09:00") : 0;
  const lpEnded = lp => { const t = lpEndMs(lp); return !!t && Date.now() >= t; };
  // グラフの右端の日：しめきりを過ぎていればその日。それ以外は今日
  const lpEndDay = lp => lpEnded(lp) ? lp.endline : dayKey();
  /* グラフに使う1人ぶんの記録。しめきり後は「しめきりの日より前」＋「しめきりの記録（endSnap）」だけ。
     （しめきりの日の23:45の集計は、しめきりより後なので使わない） */
  function lpHistOf(lp, id) {
    let h = (lp && lp.hist && lp.hist[id]) || {};
    // みんなアンランクから始めるシーズン：記録が1つでもある人は、基準日（開始の前日）＝0 から線を引く
    if (lp && lp.startZero && lp.baseline && h[lp.baseline] == null && Object.keys(h).some(k => k > lp.baseline))
      h = Object.assign({ [lp.baseline]: 0 }, h);
    if (!lpEnded(lp)) return h;
    const o = {};
    Object.keys(h).forEach(k => { if (k < lp.endline) o[k] = h[k]; });
    const sn = lp.endSnap;
    if (sn && sn.key === lp.endAt && sn.abs && sn.abs[id] != null) o[lp.endline] = sn.abs[id];
    return o;
  }
  function lpHtierOf(lp, id, day) {
    if (lpEnded(lp) && day === lp.endline) { const sn = lp.endSnap; return (sn && sn.key === lp.endAt && sn.htier && sn.htier[id]) || ""; }
    return (lp && lp.htier && lp.htier[id] && lp.htier[id][day]) || "";
  }
  async function setLpBaseline(date) {
    if (!isAdmin()) throw new Error("基準日の設定は管理者のみです");
    const d = /^\d{4}-\d{2}-\d{2}$/.test(date) ? date : "";
    const db = openDb();
    try {
      if (db) await db.collection("lboard_index").doc(LP_DOC).set({ baseline: d, updatedAt: Date.now() }, { merge: true });
      else {
        const cur = normLp(JSON.parse(localStorage.getItem(LP_LS_KEY) || "{}"));
        cur.baseline = d;
        localStorage.setItem(LP_LS_KEY, JSON.stringify(cur));
      }
    } catch (e) { throw new Error("基準日を保存できませんでした（" + (e.code || e.message) + "）"); }
    return d;
  }

  /* ---- 集計 ----
     series : [{d, v}] 昇順
     latest : 最新の実測
     prev   : 今日より前で最も新しい実測（＝「前回計測」。毎日ログインしていない人でも比較できる）
     base   : 基準日以前で最も新しい実測。無ければ最古の実測 */
  /* 表示期間を決める。
     ★ mode "base"（既定）… 管理画面で指定した基準日をグラフの左端に固定する。
        基準日が未設定、または未来の日付なら直近30日にフォールバック。
     ★ mode が数値 … 「直近N日」（従来どおり）。 */
  function lpRange(lp, mode) {
    const to = lpEndDay(lp);   // 最終日を過ぎたら、その日で止める
    if (typeof mode === "number" && mode > 0) {
      return { from: shiftDay(to, -(mode - 1)), to, anchored: false };
    }
    const b = lp && lp.baseline;
    if (b && /^\d{4}-\d{2}-\d{2}$/.test(b) && b <= to) {
      return { from: b, to, anchored: true };
    }
    return { from: shiftDay(to, -29), to, anchored: false };
  }
  function daysBetween(from, to) {
    const n = k => { const [y, m, d] = k.split("-").map(Number); return Date.UTC(y, m - 1, d) / 86400000; };
    return Math.max(0, Math.round(n(to) - n(from)));
  }
  /* opts は
       数値            → 直近N日（従来の呼び方。互換のため残す）
       {from, to}      → その区間
       省略            → 全期間 */
  function lpSeries(lp, id, opts) {
    const h = lpHistOf(lp, id);
    let keys = Object.keys(h).sort();
    if (typeof opts === "number" && opts > 0) {
      const from = shiftDay(dayKey(), -(opts - 1));
      keys = keys.filter(k => k >= from);
    } else if (opts && typeof opts === "object") {
      if (opts.from) keys = keys.filter(k => k >= opts.from);
      if (opts.to) keys = keys.filter(k => k <= opts.to);
    }
    return keys.map(k => ({ d: k, v: h[k] }));
  }
  // 急上昇は全員を同じ1日で比較する。グラフ用のアンランク（仮の0 LP）は使わない。
  function lpDailyRising(lp, members) {
    const actual = { ...lp, startZero: false };
    const cutoff = lpEnded(lp) ? lpEndDay(lp) : shiftDay(dayKey(), -1);
    let to = "";
    const records = members.map(m => {
      const h = lpHistOf(actual, m.id);
      for (const day of Object.keys(h)) {
        if (day <= cutoff && day > to) to = day;
      }
      return { m, h };
    });
    if (!to) return { label: "1日の伸び", list: [] };
    const from = shiftDay(to, -1);
    const list = records
      .filter(({ h }) => Number.isFinite(h[from]) && Number.isFinite(h[to]) && h[to] > h[from])
      .map(({ m, h }) => ({ m, gain: h[to] - h[from] }))
      .sort((a, b) => b.gain - a.gain || String(a.m.name).localeCompare(String(b.m.name), "ja"));
    const md = day => day.slice(5).replace("-", "/");
    return { label: "1日の伸び（" + md(from) + " → " + md(to) + "）", list };
  }

  function lpStats(lp, id) {
    const h = lpHistOf(lp, id);
    const end = lpEndDay(lp), ended = lpEnded(lp);
    // 最終日を過ぎたら、最終日の23:45の集計までで数える（その日はもう確定しているので「きょう」扱いにしない）
    const today = ended ? shiftDay(end, 1) : dayKey();
    // 未来の日付の点は無視する（端末の時計ズレで混ざることがある）
    const keys = Object.keys(h).filter(k => k <= end).sort();
    if (!keys.length) return { latest: null, prev: null, base: null, dayDelta: null, baseDelta: null, prevDate: "", baseDate: "" };
    const latestKey = keys[keys.length - 1];
    /* 「前日の伸び」は、きょうを入れずに、終わった2日ぶんを比べる。
       きょうの値は23:45の集計が済むまで途中経過なので、入れると数字が動いてしまう。
       例: 9/20 に見ているときは 9/19 −  9/18 を出す。 */
    const beforeToday = keys.filter(k => k < today);
    const prevKey  = beforeToday.length     ? beforeToday[beforeToday.length - 1] : null;  // 9/19
    const prev2Key = beforeToday.length > 1 ? beforeToday[beforeToday.length - 2] : null;  // 9/18

    let baseKey = null;
    if (lp.baseline) {
      const le = keys.filter(k => k <= lp.baseline);
      baseKey = le.length ? le[le.length - 1] : keys[0];
    }
    const latest = h[latestKey];
    const prev = prevKey != null ? h[prevKey] : null;
    const prev2 = prev2Key != null ? h[prev2Key] : null;
    const base = baseKey != null ? h[baseKey] : null;
    return {
      latest, prev, prev2, base,
      // 前日の伸び = 前日 − 前々日（きょうは含めない）
      dayDelta: (prev != null && prev2 != null) ? (prev - prev2) : null,
      baseDelta: (base != null) ? (latest - base) : null,
      latestDate: latestKey, prevDate: prevKey || "", prev2Date: prev2Key || "",
      baseDate: baseKey || ""
    };
  }
  /* =============================================================
     LPの集計・表彰（管理コンソールの「📊 LPの集計」と award.html の表彰スライドで共通）
       lpAwardStats(lp, { from, to, who })  … 1人ずつの数字（基準・最高・最後・1日の伸び など）
       LP_AWARD_KINDS                         … ランキングの種類（並べる値・表示・補足）
       lpAwardRank(kind, people)              … 並べたもの（同じ値は同じ順位）
     ============================================================= */
  const LPA_TIERS = ["IRON","BRONZE","SILVER","GOLD","PLATINUM","EMERALD","DIAMOND","MASTER","GRANDMASTER","CHALLENGER"];
  const LPA_JP = { IRON:"アイアン", BRONZE:"ブロンズ", SILVER:"シルバー", GOLD:"ゴールド", PLATINUM:"プラチナ", EMERALD:"エメラルド", DIAMOND:"ダイヤモンド",
    MASTER:"マスター", GRANDMASTER:"グランドマスター", CHALLENGER:"チャレンジャー" };
  const lpaMd = k => k ? Number(k.slice(5, 7)) + "/" + Number(k.slice(8, 10)) : "";
  const lpaLabel = r => r && r.unranked ? "アンランク" : r ? (LPA_JP[r.tier] || r.tier) + (r.division ? " " + r.division : "") + " " + (r.lp | 0) + "LP" : "—";
  const lpaSigned = v => (v > 0 ? "+" : v < 0 ? "−" : "±") + Math.abs(v | 0);
  function lpaRank(lp, id, day, v) {
    const r = rankOfAbs(v); if (!r) return null;
    const ht = lpHtierOf(lp, id, day);
    if (ht) { r.tier = ht; r.division = ""; }
    return r;
  }
  function lpAwardStats(lp, opts) {
    opts = opts || {};
    const from = opts.from || lp.baseline || "", to = opts.to || lpEndDay(lp), who = opts.who || "all";
    const order = lpGroupOrder(lp);
    let stu = order.map((g, i) => /生徒/.test(g.label) ? i : -1).filter(i => i >= 0);
    if (!stu.length && order.length) stu = [0];
    const people = [];
    Object.entries(lp.members || {}).forEach(([id, m]) => {
      if (!m) return;
      const isStu = !order.length || stu.indexOf(lpGroupIndex(m, order)) >= 0;
      if (who === "stu" && !isStu) return;
      if (who === "oth" && isStu) return;
      const h = lpHistOf(lp, id), keys = Object.keys(h).sort();
      const inR = keys.filter(k => (!from || k >= from) && (!to || k <= to));
      const base0 = { id, name: m.name || "—", avatar: m.avatar || "", isStu };
      if (!inR.length) { people.push(Object.assign(base0, { none: true })); return; }
      // 基準：期間の初日以前でいちばん新しい記録（無ければ期間の最初の記録）
      const before = keys.filter(k => from && k <= from);
      const bk = before.length ? before[before.length - 1] : inR[0];
      const pts = inR.map(k => ({ d: k, v: h[k] }));
      let pk = pts[0], lo = pts[0];
      pts.forEach(q => { if (q.v > pk.v) pk = q; if (q.v < lo.v) lo = q; });
      const last = pts[pts.length - 1];
      let up = null, dn = null, streak = 0, best = 0, bestEnd = null;
      const seq = (bk < inR[0] ? [{ d: bk, v: h[bk] }] : []).concat(pts);
      for (let i = 1; i < seq.length; i++) {
        const d = seq[i].v - seq[i - 1].v;
        if (!up || d > up.v) up = { v: d, d: seq[i].d };
        if (!dn || d < dn.v) dn = { v: d, d: seq[i].d };
        streak = d > 0 ? streak + 1 : 0;
        if (streak > best) { best = streak; bestEnd = seq[i].d; }
      }
      const base = { d: bk, v: h[bk] };
      const rb = (lp.startZero && base.d === lp.baseline && !base.v) ? { tier: "IRON", division: "IV", lp: 0, unranked: true } : lpaRank(lp, id, base.d, base.v), rp = lpaRank(lp, id, pk.d, pk.v), rl = lpaRank(lp, id, last.d, last.v), rlo = lpaRank(lp, id, lo.d, lo.v);
      people.push(Object.assign(base0, { base, peak: pk, low: lo, last, rb, rp, rl, rlo, up, dn, streak: best, streakEnd: bestEnd,
        gainPeak: pk.v - base.v, gainLast: last.v - base.v, swing: pk.v - lo.v,
        tierUp: rb && rp ? LPA_TIERS.indexOf(rp.tier) - LPA_TIERS.indexOf(rb.tier) : 0, days: pts.length }));
    });
    return { from, to, who, people };
  }
  // rank：表彰スライドで名前の下に出すランク（無しなら出さない）
  const LP_AWARD_KINDS = [
    { id: "peak", icon: "🏔", name: "最高LP", desc: "期間中にいちばん高かったLP",
      val: p => p.peak.v, show: p => lpaLabel(p.rp), sub: p => lpaMd(p.peak.d) + " に到達", rank: p => p.rp },
    { id: "gainPeak", icon: "🚀", name: "基準から最高まで盛った", desc: "基準（期間の初日）→ 期間中の最高",
      val: p => p.gainPeak, show: p => lpaSigned(p.gainPeak) + "LP", sub: p => lpaLabel(p.rb) + " → " + lpaLabel(p.rp), sign: true, rank: p => p.rp },
    { id: "gainLast", icon: "📈", name: "基準から最後まで伸びた", desc: "基準 → 期間の最後の記録",
      val: p => p.gainLast, show: p => lpaSigned(p.gainLast) + "LP", sub: p => lpaLabel(p.rb) + " → " + lpaLabel(p.rl), sign: true, rank: p => p.rl },
    { id: "last", icon: "🏁", name: "最終LP", desc: "期間の最後の記録",
      val: p => p.last.v, show: p => lpaLabel(p.rl), sub: p => lpaMd(p.last.d), rank: p => p.rl },
    { id: "up", icon: "⚡", name: "1日でいちばん伸びた", desc: "となりの記録どうしの差（その日の23:45まで）",
      val: p => p.up ? p.up.v : null, show: p => lpaSigned(p.up.v) + "LP", sub: p => lpaMd(p.up.d), sign: true },
    { id: "tierUp", icon: "⬆️", name: "ティアをいくつ上げた", desc: "基準のティア → 最高のティア",
      val: p => p.tierUp > 0 ? p.tierUp : null, show: p => p.tierUp + "ティア", sub: p => (LPA_JP[p.rb.tier] || "") + " → " + (LPA_JP[p.rp.tier] || ""), rank: p => p.rp },
    { id: "streak", icon: "🔥", name: "連続で伸びた日数", desc: "記録が続けて上がった回数の最長",
      val: p => p.streak > 0 ? p.streak : null, show: p => p.streak + "日連続", sub: p => p.streakEnd ? lpaMd(p.streakEnd) + " まで" : "" },
    { id: "swing", icon: "🎢", name: "振れ幅（最高−最低）", desc: "期間中の最高と最低の差",
      val: p => p.swing > 0 ? p.swing : null, show: p => p.swing + "LP", sub: p => lpaLabel(p.rlo) + " 〜 " + lpaLabel(p.rp) },
    { id: "dn", icon: "🫠", name: "1日でいちばん下がった", desc: "ドンマイ枠（となりの記録どうしの差）",
      val: p => p.dn && p.dn.v < 0 ? -p.dn.v : null, show: p => lpaSigned(p.dn.v) + "LP", sub: p => lpaMd(p.dn.d), sign: true, neg: true }
  ];
  // 並べる（同じ値は同じ順位：1,1,3…）
  function lpAwardRank(kind, people) {
    const list = people.filter(p => !p.none && kind.val(p) != null)
      .sort((a, b) => kind.val(b) - kind.val(a) || String(a.name).localeCompare(String(b.name), "ja"));
    list.forEach((p, i) => { p._place = i && kind.val(list[i - 1]) === kind.val(p) ? list[i - 1]._place : i + 1; });
    return list.map(p => Object.assign({}, p, { place: p._place }));
  }

  /* ---- 表彰スライド（award.html）の設定：lboard_index/awardshow ---- */
  const AWARD_DOC = "awardshow";
  /* 1つの賞 = { id, on, section（部門：特別／先生／生徒 など）, name, desc,
                 src（決め方：manual＝手で選ぶ / games＝試合数 / coach＝コーチング時間 / LPの種類 peak・gainPeak…）,
                 who（all / stu＝生徒だけ / oth＝生徒以外）, places（自動のとき何位まで）, winners（手で選ぶとき [{id, note}] 上から1位） } */
  const AWARD_SRCS = ["manual", "games", "coach", "vc"].concat(LP_AWARD_KINDS.map(k => k.id));
  const awardItem = (section, name, desc, src, who, places) =>
    ({ id: "a" + Math.random().toString(36).slice(2, 8), on: true, section, name, desc, src, who, places, winners: [] });
  function defaultAwardShow() {
    return { v: 2, title: "表彰式", sub: "クラウドハッシュテイル校", from: "", to: "",
      items: [
        awardItem("特別", "大講堂盛り上げたで賞", "", "manual", "all", 1),
        awardItem("特別", "ゴルフ賞", "", "manual", "all", 1),
        awardItem("先生", "最長コーチング賞", "先生の名前のVCが使われていた時間（VC稼働）", "coach", "oth", 3),
        awardItem("生徒", "LP爆盛り賞", "基準（開校時）から期間中の最高まで盛ったLP", "gainPeak", "stu", 3),
        awardItem("生徒", "最多試合賞", "合宿期間中にこなしたTFTの試合数", "games", "stu", 3),
        awardItem("生徒", "チーム戦最多point賞", "", "manual", "stu", 1)
      ],
      closing: "みなさん、合宿おつかれさまでした！", open: false, updatedAt: 0 };
  }
  function normAwardShow(raw) {
    const d = defaultAwardShow(); raw = raw || {};
    const ok = v => /^\d{4}-\d{2}-\d{2}$/.test(String(v || ""));
    // 前の形（LPの種類だけ並べていた版）は使わず、新しい既定にする
    const src = raw.v === 2 && Array.isArray(raw.items) ? raw.items : d.items;
    const items = src.slice(0, 30).map((x, i) => {
      x = x || {};
      return { id: /^[\w-]{1,24}$/.test(String(x.id || "")) ? String(x.id) : "a" + i + Date.now().toString(36),
        on: x.on !== false, section: String(x.section || "").trim().slice(0, 12),
        name: String(x.name || "").trim().slice(0, 30) || "賞", desc: String(x.desc || "").slice(0, 80),
        src: AWARD_SRCS.indexOf(x.src) >= 0 ? x.src : "manual",
        who: ["all", "stu", "oth"].indexOf(x.who) >= 0 ? x.who : "all",
        places: Math.max(1, Math.min(5, x.places | 0 || 3)),
        // この賞だけの期間（空なら表彰スライド全体の期間）・VC時間のときの「VC名にふくむ言葉」（空なら全部のVC）
        from: ok(x.from) ? x.from : "", to: ok(x.to) ? x.to : "", ch: String(x.ch || "").slice(0, 30),
        // コーチング賞：先生ごとに数えるVCを手で決めたもの { 先生のID: "VC名" }（"-"＝数えない・無い先生は自動）
        chMap: (m => { const o = {}; Object.entries(m && typeof m === "object" ? m : {}).slice(0, 60).forEach(([k, v]) => { if (/^u_[\w-]+$/.test(k) && v) o[k] = String(v).slice(0, 60); }); return o; })(x.chMap),
        winners: (Array.isArray(x.winners) ? x.winners : []).slice(0, 5)
          .map(w => ({ id: String((w && w.id) || ""), note: String((w && w.note) || "").slice(0, 40) })).filter(w => w.id),
        // 賞品のスライド（賞の紹介と表彰台のあいだに出す）。画像は大きいので別の文書 award_prize_<賞のID> に置く
        // mode：same＝みんな同じ賞品 / place＝順位ごとに変える（places[0] が1位）
        //   1つの枠（みんな同じ／各順位）に賞品を4つまで：items[{text, img}]（前の形 text/img は items[0] として読む）
        prize: (p => {
          const its = q => { q = q || {}; const a = Array.isArray(q.items) && q.items.length ? q.items : [{ text: q.text, img: q.img }];
            return a.slice(0, 4).map(r => ({ text: String((r && r.text) || "").slice(0, 300), img: !!(r && r.img) })); };
          return { on: !!p.on, mode: p.mode === "place" ? "place" : "same", items: its(p), imgAt: p.imgAt || 0,
            places: (Array.isArray(p.places) ? p.places : []).slice(0, 5).map(q => ({ items: its(q) })) };
        })(x.prize || {}) };
    });
    return { v: 2, title: String(raw.title || "").trim().slice(0, 30) || d.title, sub: String(raw.sub == null ? d.sub : raw.sub).slice(0, 40),
      from: ok(raw.from) ? raw.from : "", to: ok(raw.to) ? raw.to : "", items,
      closing: String(raw.closing == null ? d.closing : raw.closing).slice(0, 120), open: !!raw.open, updatedAt: raw.updatedAt || 0 };
  }
  async function loadAwardShow() {
    const db = openDb();
    try {
      if (db) { const s = await db.collection("lboard_index").doc(AWARD_DOC).get(); return normAwardShow(s.exists ? s.data() : null); }
      return normAwardShow(JSON.parse(localStorage.getItem("mcc-lb2-" + AWARD_DOC) || "null"));
    } catch (e) { console.warn("表彰スライドの設定を読めませんでした", e); return normAwardShow(null); }
  }
  /* ---- コーチング時間：担当の生徒が「先生の名前が入ったVC」にいた時間 ----
     先生の名前は「Mo10C/もと」のように区切りが入っていることがあるので、区切りで分けたそれぞれの言葉（2文字以上）で探す。
     「もと先生」のように名前のすぐあとに「先生」があるVCを優先（「もとき雑談」などを数えないため）。無ければ名前が入っているVC */
  const VC_SEP = /[\s　・.,_\-|｜/／()（）【】\[\]「」『』'"!！?？~〜#＃:：]+/;
  function coachTokens(name) {
    const whole = String(name || "").toLowerCase().replace(/先生|せんせい/g, "");
    const toks = whole.split(VC_SEP).filter(t => t.length >= 2);
    const joined = whole.replace(new RegExp(VC_SEP.source, "g"), "");
    return Array.from(new Set(toks.concat(joined.length >= 2 ? [joined] : [])));
  }
  function vcCoachSec(vcUser, teacherName) {
    const toks = coachTokens(teacherName);
    if (!toks.length || !vcUser) return { sec: 0, ch: [] };
    const chs = vcUser.byChannel || [];
    const flat = t => String(t || "").toLowerCase().replace(new RegExp(VC_SEP.source, "g"), "");
    const me = flat(teacherName).replace(/先生|せんせい/g, "");
    // 「◯◯先生」の ◯◯ のおしり（2文字以上）が先生の名前に入っていれば、その先生のVC（「エビフィレオ村上」と「村上先生の部屋」など）
    const tailHit = nm => { const m = flat(nm).match(/(.+?)(先生|せんせい)/); if (!m) return false;
      const tail = Array.from(m[1]); for (let k = Math.min(8, tail.length); k >= 2; k--) if (me.indexOf(tail.slice(-k).join("")) >= 0) return true; return false; };
    const strict = chs.filter(c => toks.some(t => flat(c.name).indexOf(t + "先生") >= 0 || flat(c.name).indexOf(t + "せんせい") >= 0) || tailHit(c.name));
    const hit = strict.length ? strict : chs.filter(c => toks.some(t => flat(c.name).replace(/先生|せんせい/g, "").indexOf(t) >= 0));
    return { sec: hit.reduce((n, c) => n + (c.seconds || 0), 0), ch: hit.map(c => c.name) };
  }

  /* 先生の名前から、その先生のVCを探す（VC稼働のページの VC ごとの一覧から）
       1) VC名が名前の言葉とぴったり同じ（「pkbr」「はげ太郎」）  2) 「◯◯先生」  3) 名前の言葉が入っている
     いちばん上の段で見つかったものだけ使う（「もと」と「もとき雑談」をまちがえないため） */
  function vcTeacherChannels(channels, teacherName) {
    const toks = coachTokens(teacherName);
    if (!toks.length) return [];
    const flat = t => String(t || "").toLowerCase().replace(new RegExp(VC_SEP.source, "g"), "").replace(/[^\p{L}\p{N}]/gu, "");
    const me = flat(teacherName).replace(/先生|せんせい/g, "");
    const ft = toks.map(flat).filter(t => t.length >= 2);
    const exact = channels.filter(c => { const f = flat(c.name).replace(/先生|せんせい|の部屋|部屋|room/g, ""); return f.length >= 2 && (ft.indexOf(f) >= 0 || f === me); });
    if (exact.length) return exact;
    const sensei = channels.filter(c => { const m = flat(c.name).match(/(.+?)(先生|せんせい)/); if (!m) return false;
      const tail = Array.from(m[1]); for (let k = Math.min(8, tail.length); k >= 2; k--) if (me.indexOf(tail.slice(-k).join("")) >= 0) return true; return false; });
    if (sensei.length) return sensei;
    // 3) 名前の言葉が入っている（2文字の名前は「もと」→「もとき雑談」のようにまちがえやすいので、3文字以上のときだけ）
    return channels.filter(c => ft.some(t => t.length >= 3 && flat(c.name).indexOf(t) >= 0));
  }

  /* ---- 表彰スライドの結果（award.html と 管理画面の「結果を確認」で共通） ---- */
  // 賞ごとの期間：その賞の期間 → スライド全体の期間 → 卒業証書の期間（LPは しめきり まで）
  function awardPeriod(it, D) {
    const c = D.cfg, al = D.album || {}, lpKind = LP_AWARD_KINDS.some(k => k.id === it.src);
    const from = it.from || c.from || al.start || D.lp.baseline || "";
    let to = it.to || c.to || (lpKind ? lpEndDay(D.lp) : (al.end || dayKey()));
    if (lpKind && !it.to && !c.to && al.end && al.end < to) to = al.end;
    return { from, to };
  }
  async function loadAwardData(cfg) {
    const safe = p => p.catch(e => { console.warn(e); return null; });
    const [lp, mem, album, games] = await Promise.all([loadLpCamp(), safe(loadMembers()), safe(loadAlbum()), safe(loadCampGames())]);
    const D = { cfg, lp, mem: mem || {}, album, games: games || {}, vc: {} };
    // VCの記録は、賞ごとの期間ぶんだけ読む（同じ期間は1回だけ）
    const ranges = {};
    cfg.items.filter(it => it.on && (it.src === "coach" || it.src === "vc")).forEach(it => { const p = awardPeriod(it, D); ranges[p.from + "|" + p.to] = p; });
    await Promise.all(Object.entries(ranges).map(async ([k, p]) => { D.vc[k] = await safe(loadVcRange(p.from, p.to)); }));
    return D;
  }
  function awardList(it, D) {
    const LPM = D.lp.members || {}, MEM = D.mem;
    const nameOf = id => (MEM[id] && MEM[id].name) || (LPM[id] && LPM[id].name) || "—";
    const hrs = sec => { const h = sec / 3600; return h >= 10 ? Math.round(h) : Math.round(h * 10) / 10; };
    const P = awardPeriod(it, D);
    const all = lpAwardStats(D.lp, { from: P.from, to: P.to, who: "all" });
    const isStu = {}; all.people.forEach(p => { isStu[p.id] = p.isStu; });
    const okWho = (who, id) => who === "all" || (who === "stu" ? isStu[id] !== false : isStu[id] === false);
    const rank = rows => { rows.sort((a, b) => b.v - a.v || a.name.localeCompare(b.name, "ja"));
      rows.forEach((r, i) => { r.place = i && rows[i - 1].v === r.v ? rows[i - 1].place : i + 1; }); return rows; };
    const vcOf = () => D.vc[P.from + "|" + P.to] || { users: [] };
    const uKey = u => (/^u_/.test(String(u.id)) ? String(u.id) : "u_" + u.id);
    let list = [], icon = "🏆", extra = null;
    if (it.src === "manual") {
      icon = "🎖";
      list = it.winners.map((w, i) => ({ id: w.id, name: nameOf(w.id), place: i + 1, show: w.note || "", sub: "", cls: "" }));
    } else if (it.src === "games") {
      icon = "🎮";
      list = rank(Object.entries(D.games).filter(([id, n]) => typeof n === "number" && n > 0 && okWho(it.who, id))
        .map(([id, n]) => ({ id, name: nameOf(id), v: n }))).map(r => Object.assign(r, { show: r.v + "試合", sub: "合宿期間中のTFT", cls: "" }));
    } else if (it.src === "coach") {
      /* コーチング時間＝その先生のVCの「稼働時間」（誰か1人でもいた実時間・VC稼働のページの右の数字と同じ）
         先生＝担当の生徒がいる先生 ＋ LPの名簿で生徒以外の人。
         VCは名前で自動で探す（vcTeacherChannels）。管理画面で先生ごとに決めたもの（chMap）があればそちらを使う */
      icon = "🎓";
      const chans = vcOf().channels || [], tids = new Set(Object.values((D.album && D.album.mentors) || {}));
      Object.keys(LPM).forEach(id => { if (isStu[id] === false) tids.add(id); });
      Object.keys(it.chMap || {}).forEach(id => tids.add(id));
      const stuOf = tid => Object.entries((D.album && D.album.mentors) || {}).filter(([, t]) => t === tid).map(([sid]) => nameOf(sid));
      // LPの名簿にいない先生（Riot未登録など）も先生として数える
      const okT = id => it.who === "all" || (it.who === "stu" ? isStu[id] === true : isStu[id] !== true) || !!(it.chMap && it.chMap[id]);
      const teachers = [...tids].filter(okT).map(id => {
        const auto = vcTeacherChannels(chans, nameOf(id)), set = it.chMap && it.chMap[id];
        const hit = set === "-" ? [] : set ? chans.filter(c => c.name === set) : auto;
        return { id, name: nameOf(id), v: hit.reduce((n, c) => n + (c.uptime || 0), 0), ch: hit.map(c => c.name), auto: auto.map(c => c.name), set: set || "" };
      }).sort((a, b) => b.v - a.v || a.name.localeCompare(b.name, "ja"));
      list = rank(teachers.filter(r => r.v > 0).map(r => Object.assign({}, r)))
        .map(r => { const st = stuOf(r.id);
          return Object.assign(r, { show: vcHm(r.v), sub: "「" + r.ch.join("・") + "」の稼働" + (st.length ? "・担当：" + st.join("・") : ""), cls: "", note: r.ch.join("・") }); });
      // 管理画面の「結果を確認」で使う：先生ぜんいんと、この期間のVCの一覧
      extra = { teachers, channels: chans.map(c => ({ name: c.name, uptime: c.uptime })) };
    } else if (it.src === "vc") {
      icon = "🎧";
      const key = String(it.ch || "").trim().toLowerCase();
      list = rank((vcOf().users || []).map(u => {
        const id = uKey(u);
        const sec = key ? (u.byChannel || []).filter(c => String(c.name || "").toLowerCase().indexOf(key) >= 0).reduce((n, c) => n + (c.seconds || 0), 0) : u.seconds;
        return { id, name: (MEM[id] && MEM[id].name) || (LPM[id] && LPM[id].name) || u.name || "—", v: sec };
      }).filter(r => r.v > 0 && okWho(it.who, r.id)))
        .map(r => Object.assign(r, { show: vcHm(r.v), sub: key ? "「" + it.ch + "」にいた時間" : "VCにいた時間", cls: "" }));
    } else {
      const kind = LP_AWARD_KINDS.find(k => k.id === it.src);
      if (!kind) return { icon, list: [], period: P };
      icon = kind.icon;
      const R = lpAwardStats(D.lp, { from: P.from, to: P.to, who: it.who });
      list = lpAwardRank(kind, R.people).map(p => {
        const v = kind.val(p);
        return { id: p.id, name: p.name, place: p.place, show: kind.show(p), sub: kind.sub(p),
          cls: kind.sign ? (kind.neg ? " dn" : v > 0 ? " up" : v < 0 ? " dn" : "") : "" };
      });
    }
    if (it.src !== "manual") list = list.filter(x => x.place <= it.places).slice(0, it.places);
    return { icon, list: list.slice(0, 5), period: P, extra };
  }

  /* 賞品の画像（data URL）。1枚ずつ別の文書に置く（表彰スライドの設定の文書が1MBをこえないように） */
  const awardPrizeDoc = id => "award_prize_" + String(id).replace(/[^\w-]/g, "");
  // 画像のキー：みんな同じ＝賞のID ／ 順位ごと＝賞のID_p<順位>。2つ目からの賞品は うしろに _k<番号>
  const awardPrizeKey = (it, place, k) => (place ? it.id + "_p" + place : it.id) + (k > 1 ? "_k" + k : "");
  function awardPrizeKeys(it) {
    const p = it.prize || {}, out = [];
    const add = (items, place) => (items || []).forEach((r, j) => { if (r.img) out.push(awardPrizeKey(it, place, j + 1)); });
    if (p.mode === "place") (p.places || []).forEach((q, i) => add(q.items, i + 1)); else add(p.items, 0);
    return out;
  }
  async function loadAwardPrizeImgs(ids) {
    const out = {}, db = openDb();
    await Promise.all((ids || []).map(async id => {
      try {
        if (db) { const s = await db.collection("lboard_index").doc(awardPrizeDoc(id)).get(); if (s.exists && s.data().img) out[id] = s.data().img; }
        else { const v = localStorage.getItem("mcc-lb2-" + awardPrizeDoc(id)); if (v) out[id] = v; }
      } catch (e) { console.warn("賞品の画像を読めませんでした", id, e); }
    }));
    return out;
  }
  async function saveAwardPrizeImg(id, dataUrl) {
    if (!isAdmin()) throw new Error("賞品の画像は管理者のみ変えられます");
    const v = /^data:image\/(png|jpeg|webp);base64,/.test(String(dataUrl || "")) ? String(dataUrl) : "";
    if (v.length > 900000) throw new Error("画像が大きすぎます（もう少し小さい画像にしてください）");
    const db = openDb();
    if (db) {
      if (v) await db.collection("lboard_index").doc(awardPrizeDoc(id)).set({ img: v, updatedAt: Date.now() });
      else await db.collection("lboard_index").doc(awardPrizeDoc(id)).delete().catch(() => {});
    } else if (v) localStorage.setItem("mcc-lb2-" + awardPrizeDoc(id), v);
    else localStorage.removeItem("mcc-lb2-" + awardPrizeDoc(id));
  }
  async function saveAwardShow(cfg) {
    if (!isAdmin()) throw new Error("表彰スライドの設定は管理者のみです");
    const c = normAwardShow(cfg); c.updatedAt = Date.now();
    const db = openDb();
    if (db) await db.collection("lboard_index").doc(AWARD_DOC).set(c);
    else localStorage.setItem("mcc-lb2-" + AWARD_DOC, JSON.stringify(c));
    return c;
  }


  /* =============================================================
     予定表（スケジュール）

     保存先: lboard_index/schedule
       { title, events: [{date:"2026-10-25", name:"開校式", star:true, note:""}],
         notify: true, updatedAt }

     ・date は YYYY-MM-DD（日本時間の日付）
     ・star を付けると予定表で強調され、Discord通知でも先頭に出る
     ・notify を false にすると、当日9時のDiscord通知を止められる

     まだ一度も保存していないときは、下の既定（＝もらった予定表の画像の内容）を返す。
     ============================================================= */
  const SCHED_DOC = "schedule";
  const SCHED_LS_KEY = "mcc-lb2-schedule";

  function defaultSchedule() {
    return {
      title: "クラウドハッシュテイル校　スケジュール表",
      notify: true,
      events: [
        { date: "2026-10-25", name: "開校式", star: true, note: "" },
        { date: "2026-10-25", name: "校内イベント 〜謎解き〜", star: false, note: "" },
        { date: "2026-10-28", name: "校内イベント 〜garticphone〜", star: false, note: "" },
        { date: "2026-10-31", name: "校内イベント 〜みんなのおすすめゲーム〜", star: false, note: "" },
        { date: "2026-10-31", name: "先生スナップショット①", star: false, note: "" },
        { date: "2026-11-07", name: "先生スナップショット②", star: false, note: "" },
        { date: "2026-11-08", name: "先生対抗戦", star: true, note: "" },
        { date: "2026-11-14", name: "校内チーム戦練習", star: false, note: "" },
        { date: "2026-11-15", name: "学校対抗戦", star: true, note: "" },
        { date: "2026-11-15", name: "校内後夜祭", star: false, note: "" }
      ],
      updatedAt: 0
    };
  }

  function normSchedule(raw) {
    raw = raw || {};
    const events = (Array.isArray(raw.events) ? raw.events : [])
      .filter(e => e && /^\d{4}-\d{2}-\d{2}$/.test(e.date) && String(e.name || "").trim())
      .map(e => ({
        date: String(e.date),
        name: String(e.name).trim(),
        star: !!e.star,
        note: String(e.note || "").trim()
      }))
      .sort((a, b) => a.date.localeCompare(b.date) || (b.star - a.star));
    return {
      title: String(raw.title || "").trim() || "スケジュール表",
      notify: raw.notify !== false,
      events,
      updatedAt: raw.updatedAt || 0
    };
  }

  async function loadSchedule() {
    try {
      const db = openDb();
      if (db) {
        const snap = await db.collection("lboard_index").doc(SCHED_DOC).get();
        if (snap.exists) {
          const s = normSchedule(snap.data());
          if (s.events.length) return s;
        }
      } else {
        const raw = localStorage.getItem(SCHED_LS_KEY);
        if (raw) {
          const s = normSchedule(JSON.parse(raw));
          if (s.events.length) return s;
        }
      }
    } catch (e) { console.warn("予定表の読み込みに失敗", e); }
    // まだ保存されていない → 画像からおこした既定の予定表を出す
    const d = normSchedule(defaultSchedule());
    d.isDefault = true;
    return d;
  }

  async function saveSchedule(sch) {
    if (!isAdmin()) throw new Error("予定表の編集は管理者のみです");
    const s = normSchedule(sch);
    s.updatedAt = Date.now();
    const db = openDb();
    try {
      if (db) await db.collection("lboard_index").doc(SCHED_DOC).set(s);
      else localStorage.setItem(SCHED_LS_KEY, JSON.stringify(s));
    } catch (e) {
      throw new Error("予定表を保存できませんでした（" + (e.code || e.message) + "）");
    }
    return s;
  }

  /* ---- 日付まわり ---- */
  const WEEK_JA = ["日", "月", "火", "水", "木", "金", "土"];
  function weekdayOf(key) {
    const [y, m, d] = key.split("-").map(Number);
    return new Date(Date.UTC(y, m - 1, d)).getUTCDay();     // 0=日
  }
  function startOfWeek(key) { return shiftDay(key, -weekdayOf(key)); }
  function endOfWeek(key) { return shiftDay(key, 6 - weekdayOf(key)); }

  function eventsOn(sch, key) {
    return (sch.events || []).filter(e => e.date === key);
  }

  /* カレンダー（日〜土の7列）を組む。
     予定のある最初の日の週の日曜 〜 最後の日の週の土曜 までを並べる。
     期間の外側の日は inRange:false（画像と同じく薄く出す）。 */
  function scheduleWeeks(sch) {
    const ev = sch.events || [];
    if (!ev.length) return { weeks: [], first: "", last: "" };
    const first = ev[0].date, last = ev[ev.length - 1].date;
    const from = startOfWeek(first), to = endOfWeek(last);
    const weeks = [];
    let cur = from;
    let guard = 0;
    while (cur <= to && guard++ < 60) {
      const row = [];
      for (let i = 0; i < 7; i++) {
        const key = shiftDay(cur, i);
        row.push({
          date: key,
          day: Number(key.slice(8)),
          month: Number(key.slice(5, 7)),
          firstOfMonth: key.slice(8) === "01" || key === from,
          dow: i,
          inRange: (key >= first && key <= last),
          today: key === dayKey(),
          events: eventsOn(sch, key)
        });
      }
      weeks.push(row);
      cur = shiftDay(cur, 7);
    }
    return { weeks, first, last };
  }

  /* 今日以降の予定を近い順に（予定表の下に出す一覧用） */
  function upcomingEvents(sch, limit) {
    const today = dayKey();
    const out = (sch.events || []).filter(e => e.date >= today);
    return limit ? out.slice(0, limit) : out;
  }

  /* =============================================================
     先生スナップショット

     保存先: lboard_index/snapshot
       { enabled, label, roleIds:[対象ロール], topN, points:[4,3,2,1],
         dates:["2026-10-31","2026-11-07"], finalTitle:"代表先生", finalN:4,
         results: { "2026-10-31": { at, rows:[{id,name,tier,division,lp,abs,rank,point}] } },
         final: [...], finalAt, updatedAt }

     ・指定日の 23:45（LP一斉集計と同じタイミング）に Worker が実行する
     ・対象ロールを持つ人のうち、そのときのLPが高い順に topN 人へ points を配る
     ・最終日には、全回の合計ポイントの上位 finalN 人を「代表先生」として表彰する
     ============================================================= */
  const SNAP_DOC = "snapshot";
  const SNAP_LS_KEY = "mcc-lb2-snapshot";

  function defaultSnapshot() {
    return {
      enabled: true,
      label: "先生スナップショット",
      roleIds: [],                       // 先生ロール（管理コンソールで選ぶ）
      topN: 4,
      points: [4, 3, 2, 1],              // 1位から順に
      dates: ["2026-10-31", "2026-11-07"],
      finalTitle: "代表先生",
      finalN: 4,
      results: {},
      final: [],
      finalAt: 0,
      updatedAt: 0
    };
  }

  function normSnapshot(raw) {
    raw = raw || {};
    const dates = (Array.isArray(raw.dates) ? raw.dates : [])
      .filter(d => /^\d{4}-\d{2}-\d{2}$/.test(d)).map(String).sort();
    const points = (Array.isArray(raw.points) ? raw.points : [4, 3, 2, 1])
      .map(x => x | 0);
    const results = {};
    Object.entries(raw.results || {}).forEach(([d, v]) => {
      if (!/^\d{4}-\d{2}-\d{2}$/.test(d) || !v) return;
      results[d] = {
        at: v.at || 0, botAt: v.botAt || 0,
        rows: (Array.isArray(v.rows) ? v.rows : []).map(r => ({
          id: String(r.id || ""), name: String(r.name || "—"),
          tier: String(r.tier || ""), division: String(r.division || ""),
          lp: r.lp | 0, abs: r.abs | 0, rank: r.rank | 0, point: r.point | 0
        }))
      };
    });
    return {
      enabled: raw.enabled !== false,
      label: String(raw.label || "").trim() || "先生スナップショット",
      roleIds: (Array.isArray(raw.roleIds) ? raw.roleIds : []).map(x => String(x).trim()).filter(Boolean),
      topN: Math.max(1, (raw.topN | 0) || 4),
      points: points.length ? points : [4, 3, 2, 1],
      dates,
      finalTitle: String(raw.finalTitle || "").trim() || "代表先生",
      finalN: Math.max(1, (raw.finalN | 0) || 4),
      results,
      final: Array.isArray(raw.final) ? raw.final : [],
      finalAt: raw.finalAt || 0,
      // 画像の投稿（chc-vc-bot）：both＝文字(Worker)＋画像(Bot) / bot＝Botが文字＋画像を1通で / text＝文字だけ
      imageMode: ["both", "bot", "text"].indexOf(raw.imageMode) >= 0 ? raw.imageMode : "both",
      imgRequestAt: raw.imgRequestAt || 0, imgHandledAt: raw.imgHandledAt || 0, imgLastResult: String(raw.imgLastResult || ""),
      updatedAt: raw.updatedAt || 0
    };
  }

  async function loadSnapshot() {
    try {
      const db = openDb();
      if (db) {
        const snap = await db.collection("lboard_index").doc(SNAP_DOC).get();
        if (snap.exists) return normSnapshot(snap.data());
      } else {
        const raw = localStorage.getItem(SNAP_LS_KEY);
        if (raw) return normSnapshot(JSON.parse(raw));
      }
    } catch (e) { console.warn("スナップショット設定の読み込みに失敗", e); }
    const d = normSnapshot(defaultSnapshot());
    d.isDefault = true;
    return d;
  }

  async function saveSnapshot(cfg) {
    if (!isAdmin()) throw new Error("スナップショットの設定は管理者のみです");
    const s = normSnapshot(cfg);
    s.updatedAt = Date.now();
    const db = openDb();
    try {
      // results は Worker が書くので、設定だけを上書きする
      const patch = {
        enabled: s.enabled, label: s.label, roleIds: s.roleIds, topN: s.topN,
        points: s.points, dates: s.dates, finalTitle: s.finalTitle, finalN: s.finalN,
        imageMode: s.imageMode,
        updatedAt: s.updatedAt
      };
      if (db) await db.collection("lboard_index").doc(SNAP_DOC).set(patch, { merge: true });
      else {
        const cur = normSnapshot(JSON.parse(localStorage.getItem(SNAP_LS_KEY) || "{}"));
        localStorage.setItem(SNAP_LS_KEY, JSON.stringify(Object.assign(cur, patch)));
      }
    } catch (e) {
      throw new Error("設定を保存できませんでした（" + (e.code || e.message) + "）");
    }
    return s;
  }

  /* =============================================================
     LoL のカスタム用（lol.html）
       lboard_index/lol { players: { <id>: { name, avatar, riotId, puuid, rank:{tier,division,lp,queue}, manual,
                                              main, subs:[...], fill, guest, by, at } }, updatedAt }
       ロール： TOP / JG / MID / ADC / SUP
     ============================================================= */
  const LOL_ROLES = ["TOP", "JG", "MID", "ADC", "SUP"];
  // VALORANT（valo.html）：デュエリスト / イニシエーター / コントローラー / センチネル
  const VALO_ROLES = ["DUE", "INI", "CTRL", "SEN"];
  function normGamePlayer(id, p, roles) {
    p = p || {};
    const r = p.rank && p.rank.tier ? { tier: String(p.rank.tier), division: String(p.rank.division || ""), lp: p.rank.lp | 0, queue: String(p.rank.queue || "") } : null;
    return { id, name: String(p.name || "—"), avatar: String(p.avatar || ""), riotId: String(p.riotId || ""), puuid: String(p.puuid || ""),
      rank: r, manual: !!p.manual, main: roles.indexOf(p.main) >= 0 ? p.main : "",
      subs: (Array.isArray(p.subs) ? p.subs : []).filter(x => roles.indexOf(x) >= 0 && x !== p.main),
      fill: !!p.fill, guest: !!p.guest, by: String(p.by || ""), at: p.at || 0 };
  }
  const normLolPlayer = (id, p) => normGamePlayer(id, p, LOL_ROLES);
  /* 参加者の名簿（LoL・VALO で共通）。docName = lol / valo */
  async function gameLoad(docName, roles) {
    const db = openDb();
    let raw = null;
    if (db) { const s = await db.collection("lboard_index").doc(docName).get(); raw = s.exists ? s.data() : null; }
    else { try { raw = JSON.parse(localStorage.getItem("mcc-lb2-" + docName) || "null"); } catch (e) { } }
    const players = {};
    Object.entries((raw && raw.players) || {}).forEach(([id, p]) => { if (p) players[id] = normGamePlayer(id, p, roles); });
    return { players };
  }
  // 1人ぶんだけ書く（ほかの人の登録は消さない）
  async function gameSave(docName, roles, id, data) {
    if (!/^[\w-]+$/.test(id)) throw new Error("IDが正しくありません");
    const p = normGamePlayer(id, data, roles); p.at = Date.now();
    delete p.id;
    const db = openDb();
    if (db) await db.collection("lboard_index").doc(docName).set({ players: { [id]: p }, updatedAt: Date.now() }, { merge: true });
    else { const k = "mcc-lb2-" + docName, raw = JSON.parse(localStorage.getItem(k) || "{}"); raw.players = raw.players || {}; raw.players[id] = p; localStorage.setItem(k, JSON.stringify(raw)); }
    return normGamePlayer(id, p, roles);
  }
  async function gameDelete(docName, id) {
    const db = openDb();
    if (db) await db.collection("lboard_index").doc(docName).update({ ["players." + id]: firebase.firestore.FieldValue.delete() });
    else { const k = "mcc-lb2-" + docName, raw = JSON.parse(localStorage.getItem(k) || "{}"); if (raw.players) delete raw.players[id]; localStorage.setItem(k, JSON.stringify(raw)); }
  }
  const loadLol = () => gameLoad("lol", LOL_ROLES);
  const saveLolPlayer = (id, d) => gameSave("lol", LOL_ROLES, id, d);
  const deleteLolPlayer = id => gameDelete("lol", id);
  const loadValo = () => gameLoad("valo", VALO_ROLES);
  const saveValoPlayer = (id, d) => gameSave("valo", VALO_ROLES, id, d);
  const deleteValoPlayer = id => gameDelete("valo", id);

  /* Bot（chc-vc-bot）の投稿先の設定：lboard_index/botcfg { testChannelId, testAll }
       testChannelId … 「今すぐ投稿」（テスト）の投稿先
       testAll       … オンにすると、Bot の毎日の自動投稿（画像）も実験チャンネルへ */
  const TEST_CHANNEL_DEFAULT = "1540746100204638208";
  async function loadBotCfg() {
    const db = openDb();
    let raw = null;
    if (db) { const snap = await db.collection("lboard_index").doc("botcfg").get(); raw = snap.exists ? snap.data() : null; }
    raw = raw || {};
    return { testChannelId: /^\d{15,25}$/.test(String(raw.testChannelId || "")) ? String(raw.testChannelId) : TEST_CHANNEL_DEFAULT, testAll: !!raw.testAll };
  }
  async function saveBotCfg(c) {
    if (!isAdmin()) throw new Error("この操作は管理者のみです");
    const id = String((c && c.testChannelId) || "").trim();
    if (!/^\d{15,25}$/.test(id)) throw new Error("チャンネルIDは数字だけ（15〜25桁）で入れてください");
    const db = openDb();
    if (!db) throw new Error("Firebase に接続していないため保存できません");
    await db.collection("lboard_index").doc("botcfg").set({ testChannelId: id, testAll: !!c.testAll, updatedAt: Date.now() }, { merge: true });
  }

  /* ランクアップの画像投稿（chc-vc-bot の promote-poster.js）
       lboard_index/promote { imageMode: both|bot|text, imgRequestAt, imgHandledAt, imgLastResult,
                              runs: { <時刻>: { at, day, rows:[{id,name,from,to,division,lp}], botAt } } }  ← runs は Worker が書く */
  async function loadPromoteImg() {
    const db = openDb();
    let raw = null;
    if (db) { const snap = await db.collection("lboard_index").doc("promote").get(); raw = snap.exists ? snap.data() : null; }
    raw = raw || {};
    const runs = Object.values(raw.runs || {}).filter(r => r && r.at && !r.manual).sort((a, b) => b.at - a.at);
    return { imageMode: ["both", "bot", "text"].indexOf(raw.imageMode) >= 0 ? raw.imageMode : "bot",
      imgRequestAt: raw.imgRequestAt || 0, imgHandledAt: raw.imgHandledAt || 0, imgLastResult: String(raw.imgLastResult || ""),
      last: runs[0] || null };
  }
  async function savePromoteImgMode(mode) {
    if (!isAdmin()) throw new Error("この操作は管理者のみです");
    const db = openDb();
    if (!db) throw new Error("Firebase に接続していないため保存できません");
    await db.collection("lboard_index").doc("promote").set({ imageMode: ["both", "bot", "text"].indexOf(mode) >= 0 ? mode : "both" }, { merge: true });
  }
  async function requestPromoteImage(dummy) {
    if (!isAdmin()) throw new Error("この操作は管理者のみです");
    const db = openDb();
    if (!db) throw new Error("Firebase に接続していないため使えません");
    await db.collection("lboard_index").doc("promote").set({ imgRequestAt: Date.now(), imgRequestDummy: !!dummy }, { merge: true });
  }

  /* ランクアップの手動通知（管理コンソール →「自動投稿」→「🎊 ランクアップを手動で通知」）
     lboard_index/promote の runs.<m時刻> に manual:true で入れる。Bot（promote-poster.js）が at の時刻になったら「文字＋画像」で投稿する
     rows = [{ id, name, from, to, division, lp }]、at = 投稿する時刻（ミリ秒）、test = 実験チャンネルへ */
  async function schedulePromote(rows, at, test) {
    if (!isAdmin()) throw new Error("この操作は管理者のみです");
    const db = openDb();
    if (!db) throw new Error("Firebase に接続していないため使えません");
    rows = (rows || []).filter(r => r && r.to && r.name);
    if (!rows.length) throw new Error("通知する人とランクを入れてください");
    const s = Session.get(), now = Date.now();
    at = Math.max(now, at || now);
    const key = "m" + now;
    const run = { at, day: dayKey(at), manual: true, test: !!test, createdAt: now,
      by: s && s.discord ? "u_" + s.discord.id : "", byName: (s && s.discord && s.discord.name) || "",
      rows: rows.map(r => ({ id: String(r.id || ""), name: String(r.name), from: String(r.from || ""), to: String(r.to),
        division: String(r.division || ""), lp: r.lp | 0 })) };
    await db.collection("lboard_index").doc("promote").set({ runs: { [key]: run } }, { merge: true });
    return Object.assign({ key }, run);
  }
  // 予約を取り消す（まだ投稿していないものだけ）
  async function cancelPromote(key) {
    if (!isAdmin()) throw new Error("この操作は管理者のみです");
    const db = openDb();
    if (!db) throw new Error("Firebase に接続していないため使えません");
    await db.collection("lboard_index").doc("promote").set({ runs: { [key]: { canceled: true, botAt: -1 } } }, { merge: true });
  }
  // 手動通知の一覧（新しい順）
  // ランクアップの記録をぜんぶ（自動・手動。新しい順）
  async function loadPromoteRuns() {
    const db = openDb();
    if (!db) return [];
    const snap = await db.collection("lboard_index").doc("promote").get();
    const runs = (snap.exists && snap.data().runs) || {};
    return Object.entries(runs).filter(([, r]) => r && r.at).map(([key, r]) => Object.assign({ key }, r)).sort((a, b) => b.at - a.at);
  }
  async function loadPromoteManual() {
    const db = openDb();
    if (!db) return [];
    const snap = await db.collection("lboard_index").doc("promote").get();
    const runs = (snap.exists && snap.data().runs) || {};
    return Object.entries(runs).filter(([, r]) => r && r.manual).map(([key, r]) => Object.assign({ key }, r)).sort((a, b) => b.at - a.at);
  }

  /* 結果の画像を、Bot（chc-vc-bot）に今すぐ投稿してもらう（テスト・出し直し用） */
  async function requestSnapshotImage(day, isFinal, dummy) {
    if (!isAdmin()) throw new Error("この操作は管理者のみです");
    const db = openDb();
    if (!db) throw new Error("Firebase に接続していないため使えません");
    await db.collection("lboard_index").doc(SNAP_DOC).set({ imgRequestAt: Date.now(), imgRequestDay: day || "", imgRequestFinal: !!isFinal, imgRequestDummy: !!dummy, imgRequestTest: false }, { merge: true });
  }
  /* 過去の結果を選んで消す（days：消す日の一覧、withFinal：表彰も消す）。
     ★ 日付のキーは「-」を含むので FieldPath で指定する */
  async function deleteSnapshotResults(days, withFinal) {
    if (!isAdmin()) throw new Error("この操作は管理者のみです");
    days = (days || []).filter(d => /^\d{4}-\d{2}-\d{2}$/.test(d));
    if (!days.length && !withFinal) return;
    const db = openDb();
    if (db) {
      const FV = firebase.firestore.FieldValue, args = [];
      days.forEach(d => { args.push(new firebase.firestore.FieldPath("results", d), FV.delete()); });
      if (withFinal) args.push("final", [], "finalAt", 0, "finalBotAt", 0);
      args.push("updatedAt", Date.now());
      await db.collection("lboard_index").doc(SNAP_DOC).update(...args);
    } else {
      const cur = JSON.parse(localStorage.getItem(SNAP_LS_KEY) || "{}");
      cur.results = cur.results || {};
      days.forEach(d => { delete cur.results[d]; });
      if (withFinal) { cur.final = []; cur.finalAt = 0; cur.finalBotAt = 0; }
      localStorage.setItem(SNAP_LS_KEY, JSON.stringify(cur));
    }
  }

  /* 全回の合計ポイント順。同点なら最後に測ったLPが高いほう → 名前順 */
  function snapshotStandings(snap) {
    const tally = {};
    // ★ 合計は実施日の回だけ（実施日でない日に試した結果は数えない。Worker の表彰と同じ）
    const sched = snap.dates || [];
    Object.keys(snap.results || {}).filter(d => !sched.length || sched.indexOf(d) >= 0).sort().forEach(d => {
      (snap.results[d].rows || []).forEach(r => {
        const t = tally[r.id] || (tally[r.id] = { id: r.id, name: r.name, total: 0, per: {}, lastAbs: 0 });
        t.total += r.point | 0;
        t.per[d] = r.point | 0;
        t.name = r.name;
        t.lastAbs = r.abs | 0;
      });
    });
    return Object.values(tally).sort((a, b) =>
      (b.total - a.total) || (b.lastAbs - a.lastAbs) ||
      String(a.name).localeCompare(String(b.name), "ja"));
  }
  // 「第◯回」（実施日の並びの何番目か）
  function snapshotRound(snap, date) {
    const i = (snap.dates || []).indexOf(date);
    return i < 0 ? 0 : i + 1;
  }
  function snapshotDone(snap) {
    return (snap.dates || []).filter(d => (snap.results || {})[d]).length;
  }

  /* =============================================================
     全体メンバー名簿（lboard_index/members）

     ★ 大会ボードごとの名簿とは別に、「ログインした人」を1か所にためる。
        どのページでログインしても登録されるので、
        大会ボードを開いていない人も管理コンソールのメンバー一覧に並ぶ。
     ============================================================= */
  const MEMBERS_DOC = "members";
  const MEMBERS_LS_KEY = "mcc-lb2-members";

  function normMembers(raw) {
    const out = {};
    Object.entries((raw && raw.members) || {}).forEach(([id, m]) => {
      if (!id || !m) return;
      out[id] = {
        id: id,
        name: String(m.name || "—"),
        riotId: String(m.riotId || ""),
        puuid: String(m.puuid || ""),
        // ランクは「毎日の自動集計（rank / rankAt）」と「ログイン時（rankLogin / rankLoginAt）」の新しいほう
        rank: (r => (r && r.tier) ? { tier: String(r.tier), division: String(r.division || ""), lp: r.lp | 0 } : null)(
          (m.rankLogin && m.rankLogin.tier && (!m.rank || !m.rank.tier || (m.rankLoginAt || 0) > (m.rankAt || 0))) ? m.rankLogin : m.rank),
        rankAt: Math.max(m.rankAt || 0, m.rankLoginAt || 0),
        discord: m.discord ? {
          id: String(m.discord.id || ""), name: String(m.discord.name || ""),
          username: String(m.discord.username || ""), avatar: String(m.discord.avatar || "")
        } : null,
        roles: rolesOf(m),
        staff: !!m.staff,
        nameLocked: !!m.nameLocked,
        optIn: !!m.optIn,
        joinedAt: m.joinedAt || 0,
        updatedAt: m.updatedAt || 0
      };
    });
    return out;
  }

  async function loadMembers() {
    try {
      const db = openDb();
      if (db) {
        const snap = await db.collection("lboard_index").doc(MEMBERS_DOC).get();
        if (snap.exists) return normMembers(snap.data());
      } else {
        const raw = localStorage.getItem(MEMBERS_LS_KEY);
        if (raw) return normMembers(JSON.parse(raw));
      }
    } catch (e) { console.warn("メンバー名簿の読み込みに失敗", e); }
    return {};
  }

  /* ログインした本人を名簿に登録する。1日1回でじゅうぶん。
     home-common.js の boot() から呼ばれるので、どのページを開いても登録される。 */
  /* =============================================================
     いちばん新しいランク（全ページ共通）
     毎晩23:45の集計（先生スナップショットと同じ）か、管理画面からの手動集計で取ったランクのうち新しいほう。
       ・LPの名簿   lboard_index/lp       members.<id> { tier, division, lp, rankAt }
       ・メンバー名簿 lboard_index/members  members.<id> { rank, rankAt } / { rankLogin, rankLoginAt }
     { <id>: { rank:{tier,division,lp}, at } } を返す。1ページにつき1回だけ読む（force で読み直し）。
     ============================================================= */
  let latestRanks = null, latestRanksP = null;
  function loadLatestRanks(force) {
    if (latestRanksP && !force) return latestRanksP;
    latestRanksP = (async () => {
      let lpm = {}, mem = {};
      try {
        const db = openDb();
        if (db) {
          const [ls, ms] = await Promise.all([
            db.collection("lboard_index").doc(LP_DOC).get().catch(() => null),
            db.collection("lboard_index").doc(MEMBERS_DOC).get().catch(() => null)]);
          if (ls && ls.exists) noteSeason(ls.data());
          lpm = (ls && ls.exists && ls.data().members) || {};
          mem = (ms && ms.exists && ms.data().members) || {};
        } else {
          lpm = (JSON.parse(localStorage.getItem(LP_LS_KEY) || "{}").members) || {};
          mem = (JSON.parse(localStorage.getItem(MEMBERS_LS_KEY) || "{}").members) || {};
        }
      } catch (e) { console.warn("最新ランクを読めませんでした", e); }
      const out = {};
      const put = (id, r, at) => {
        if (!id || !r || !r.tier || !at) return;
        if (!inSeason(at)) return;   // 前のシーズンのランクは使わない
        if (out[id] && out[id].at >= at) return;
        out[id] = { rank: { tier: String(r.tier), division: String(r.division || ""), lp: r.lp | 0 }, at };
      };
      Object.entries(lpm).forEach(([id, m]) => { if (m) put(id, m, m.rankAt); });
      Object.entries(mem).forEach(([id, m]) => { if (m) { put(id, m.rank, m.rankAt); put(id, m.rankLogin, m.rankLoginAt); } });
      latestRanks = out;
      try { window.dispatchEvent(new CustomEvent("lb-ranks-latest", { detail: out })); } catch (e) { }
      return out;
    })();
    return latestRanksP;
  }
  /* list（{id, rank, rankAt?} の配列）のランクを、より新しいものに置きかえる。表示用（保存はしない） */
  function applyLatestRanks(list, map) {
    map = map || latestRanks || {};
    (list || []).forEach(x => {
      const L = x && map[x.id];
      if (L && L.at > (x.rankAt || 0)) { x.rank = L.rank; x.rankAt = L.at; }
    });
    return list;
  }
  // シーズン制のときは、今シーズンに取ったランクが無ければ「ランクなし」（fallback＝古いランクは使わない）
  const latestRankOf = (id, fallback) => (latestRanks && latestRanks[id] ? latestRanks[id].rank : (seasonCut ? null : (fallback || null)));

  /* 毎日の自動集計（Worker・23:45。先生スナップショットと同じタイミング）で更新された自分のランクを、
     ログイン中のセッションにも反映する。HOMEのプロフィール帯などはセッションのランクを表示している。
     ★ 見るのは2か所の新しいほう：
        ・LPの名簿（lboard_index/lp の members.<id>）… スナップショットが使うのと同じ値
        ・メンバー名簿（lboard_index/members の members.<id>.rank）
     ★ 10分に1回まで。変わったら "lb-rank-sync" を出すので、開いている画面もその場で描き直せる。 */
  async function syncMyRank(session) {
    session = session || Session.get();
    if (!Session.isComplete(session)) return false;
    const id = "u_" + session.discord.id;
    const flag = "mcc-lb2-ranksync-" + id;
    try { if (Date.now() - Number(localStorage.getItem(flag) || 0) < 10 * 60 * 1000) return false; } catch (e) { }
    const db = openDb();
    if (!db) return false;
    let mm = null, lm = null;
    try {
      const [ms, ls] = await Promise.all([
        db.collection("lboard_index").doc(MEMBERS_DOC).get().catch(() => null),
        db.collection("lboard_index").doc(LP_DOC).get().catch(() => null)]);
      mm = ms && ms.exists ? ((ms.data().members || {})[id] || null) : null;
      lm = ls && ls.exists ? ((ls.data().members || {})[id] || null) : null;
      if (ls && ls.exists) noteSeason(ls.data());
    } catch (e) { return false; }
    try { localStorage.setItem(flag, String(Date.now())); } catch (e) { }   // 読めたときだけ間隔をあける
    const cands = [];
    if (mm && mm.rank && mm.rank.tier && mm.rankAt && inSeason(mm.rankAt)) cands.push({ at: mm.rankAt, r: mm.rank });
    if (lm && lm.tier && lm.rankAt && inSeason(lm.rankAt)) cands.push({ at: lm.rankAt, r: { tier: lm.tier, division: lm.division, lp: lm.lp } });
    if (!cands.length) return false;
    const best = cands.sort((a, b) => b.at - a.at)[0];
    const mine = session.riot.rankAt || session.loggedInAt || 0;
    if (!best.at || best.at <= mine) return false;
    const r = { tier: String(best.r.tier), division: String(best.r.division || ""), lp: best.r.lp | 0 };
    const cur = session.riot.rank || {};
    session.riot.rankAt = best.at;
    if (cur.tier === r.tier && (cur.division || "") === r.division && (cur.lp | 0) === r.lp){ Session.set(session); return false; }
    session.riot.rank = r;
    Session.set(session);
    try { window.dispatchEvent(new CustomEvent("lb-rank-sync", { detail: r })); } catch (e) { }
    return true;
  }

  async function registerMember(session, force) {
    session = await refreshMyRoles(session || Session.get());
    const p = Session.toPlayer(session);
    if (!p) return false;
    syncMyRank(session).catch(() => {});
    // 見られない回の名簿には入れない（メインメニューなど回を選ばないページでも入れない）
    // しまった回（記録）の名簿にも入れない
    if (SET_NO_PAGE.test(location.pathname) || !canSeeSet(currentSet(), session) || (currentSet() || {}).suffix) return false;
    const flag = "mcc-lb2-member-done-" + p.id + "-" + (currentSet() || {}).id + "-" + dayKey();
    try { if (!force && localStorage.getItem(flag)) return false; } catch (e) { }

    // ランクは rankLogin に入れる（毎日の自動集計が書く rank を古い値で上書きしないため）
    const entry = {
      name: p.name, riotId: p.riotId || "", puuid: p.puuid || "",
      rankLogin: p.rank || null, rankLoginAt: session.loggedInAt || Date.now(), discord: p.discord || null,
      roles: rolesOf(p), staff: !!p.staff,
      joinedAt: Date.now(), updatedAt: Date.now()
    };
    const db = openDb();
    try {
      if (db) {
        // merge なので、管理者が付けた表示名・大会に参加 は消えない
        await db.collection("lboard_index").doc(MEMBERS_DOC)
          .set({ members: { [p.id]: entry }, updatedAt: Date.now() }, { merge: true });
      } else {
        const cur = { members: normMembers(JSON.parse(localStorage.getItem(MEMBERS_LS_KEY) || "{}")) };
        cur.members[p.id] = Object.assign({}, cur.members[p.id] || {}, entry, { id: p.id });
        localStorage.setItem(MEMBERS_LS_KEY, JSON.stringify(cur));
      }
    } catch (e) { console.warn("メンバー登録に失敗", e); return false; }
    try { localStorage.setItem(flag, "1"); } catch (e) { }
    return true;
  }

  async function updateGlobalMember(id, patch) {
    if (!isAdmin()) throw new Error("メンバーの編集は管理者のみです");
    if (!id) return;
    const body = Object.assign({}, patch, { updatedAt: Date.now() });
    const db = openDb();
    try {
      if (db) {
        await db.collection("lboard_index").doc(MEMBERS_DOC)
          .set({ members: { [id]: body }, updatedAt: Date.now() }, { merge: true });
      } else {
        const cur = { members: normMembers(JSON.parse(localStorage.getItem(MEMBERS_LS_KEY) || "{}")) };
        cur.members[id] = Object.assign({}, cur.members[id] || { id }, body);
        localStorage.setItem(MEMBERS_LS_KEY, JSON.stringify(cur));
      }
    } catch (e) { throw new Error("保存できませんでした（" + (e.code || e.message) + "）"); }
  }

  async function removeGlobalMember(id) {
    if (!isAdmin()) throw new Error("メンバーの削除は管理者のみです");
    if (!id) return;
    const db = openDb();
    try {
      if (db) {
        const ref = db.collection("lboard_index").doc(MEMBERS_DOC);
        const snap = await ref.get();
        const cur = snap.exists ? normMembers(snap.data()) : {};
        delete cur[id];
        await ref.set({ members: cur, updatedAt: Date.now() });
      } else {
        const cur = normMembers(JSON.parse(localStorage.getItem(MEMBERS_LS_KEY) || "{}"));
        delete cur[id];
        localStorage.setItem(MEMBERS_LS_KEY, JSON.stringify({ members: cur }));
      }
    } catch (e) { throw new Error("削除できませんでした（" + (e.code || e.message) + "）"); }
    // その人が「また開いたら復活」しないよう、登録済みフラグも消しておく
    try { localStorage.removeItem("mcc-lb2-member-done-" + id + "-" + dayKey()); } catch (e) { }
  }

  /* =============================================================
     メンバー紹介（プロフィール）

     保存先: Firestore の lboard_profiles コレクション
             1人 = 1ドキュメント（ドキュメントIDは "u_<DiscordのID>"）

     ★ なぜ1人1ドキュメントか
        画像を base64 で持つので、全員を1つのドキュメントに入れると
        Firestore の上限（1ドキュメント約1MB）をすぐ超えてしまうため。
        1人ずつ分けておけば、ほかの人の保存とぶつかることもない。

     ・自分のプロフィールは本人だけが編集できる（管理者は非表示にできる）
     ・画像は「アップロード（縮小してbase64）」と「URL貼り付け」の両対応
     ============================================================= */
  const PROFILE_COL = "lboard_profiles";
  const PROFILE_LS_KEY = "mcc-lb2-profiles";
  /* ★ 一覧用の「軽い版」を別に持つ理由
     プロフィール本体には画像（base64）が入るので、1人あたり数百KBになる。
     一覧を出すたびに全員ぶんを読むと何十MBにもなってしまうため、
     一覧に必要なぶん（名前・ひとこと・色・小さなサムネ）だけを
     lboard_index/profile_cards の1ドキュメントにまとめておく。
     くわしく見るときだけ、その人の本体を読みにいく。 */
  const PROFILE_CARDS_DOC = "profile_cards";
  const PROFILE_CARDS_LS_KEY = "mcc-lb2-profile-cards";

  // カードの色（本人が選ぶ）。ui.css のタイル色に合わせてある
  const PROFILE_THEMES = [
    { id: "gold",   name: "ゴールド", css: "var(--gold)" },
    { id: "sky",    name: "スカイ",   css: "var(--sky)" },
    { id: "leaf",   name: "リーフ",   css: "var(--leaf)" },
    { id: "mint",   name: "ミント",   css: "var(--mint)" },
    { id: "coral",  name: "コーラル", css: "var(--coral)" },
    { id: "navy",   name: "ネイビー", css: "var(--navy)" },
    { id: "grape",  name: "グレープ", css: "#8E6FD6" },
    { id: "rose",   name: "ローズ",   css: "#E06A9C" }
  ];
  // ヘッダー画像がないときの背景もよう
  const PROFILE_PATTERNS = [
    { id: "wave",   name: "なみ" },
    { id: "dots",   name: "みずたま" },
    { id: "grid",   name: "ほうがん" },
    { id: "rays",   name: "ひかり" },
    { id: "plain",  name: "むじ" }
  ];
  const PROFILE_MAX_FREE = 4;      // 自由項目の数（カテゴリごと）
  const PROFILE_MAX_GALLERY = 6;   // ギャラリーの枚数（カテゴリごと）
  // 1人ぶんの保存サイズの上限（Firestoreの1MBに対して余裕をみる）
  const PROFILE_MAX_BYTES = 820 * 1024;

  function strOf(v, max) { return String(v == null ? "" : v).slice(0, max || 400); }
  function listOf(v, max, len) {
    if (!Array.isArray(v)) return [];
    return v.map(x => strOf(x, len || 40)).map(s => s.trim()).filter(Boolean).slice(0, max || 12);
  }

  function defaultProfile(id) {
    return {
      id: id || "",
      theme: { color: "gold", pattern: "wave" },
      header: "",                      // ヘッダー画像（base64 か URL）
      thumb: "",                       // 一覧カード用の小さなヘッダー画像
      /* ===== 基本 =====
         【名前】    … Discordから読み取るので、ここには持たない
         【Riot ID】 … ログイン情報から読み取るので、ここには持たない */
      kana: "",              // 【ふりがな】必須
      nickname: "",          // 【呼び方・ニックネーム】必須

      /* ===== 私について ===== */
      hobbies: [],           // 【趣味】必須
      games: [],             // 【みんなで遊びたいゲーム】必須
      x: "",                 // X のURL（任意）
      noX: false,
      aboutFree: [],         // 自由に足せる項目 [{title, body}]
      aboutGallery: [],      // 画像 [{src, caption}]（1枚ずつコメントが付く）

      /* ===== TFT ===== */
      tactics: "",           // 【Tactics Tool】URL 必須
      noTactics: false,      //   持っていない場合
      goal: "",              // 【合宿での目標】必須
      spirit: "",            // 【意気込み】必須
      tftFree: [],           // 自由に足せる項目
      tftGallery: [],        // 画像

      /* ===== しめ ===== */
      message: "",           // 【みんなに一言】必須

      hidden: false,
      published: false,                // 一度でも保存したか
      updatedAt: 0
    };
  }

  function normProfile(raw, id) {
    const d = defaultProfile(id || (raw && raw.id) || "");
    if (!raw || typeof raw !== "object") return d;
    const th = raw.theme || {};
    d.theme.color = PROFILE_THEMES.some(t => t.id === th.color) ? th.color : "gold";
    d.theme.pattern = PROFILE_PATTERNS.some(p => p.id === th.pattern) ? th.pattern : "wave";
    d.header = strOf(raw.header, 1400000);
    d.thumb = strOf(raw.thumb, 90000);
    // 自由項目とギャラリーは、カテゴリごとに同じ形なのでまとめて整える
    const freeOf = v => (Array.isArray(v) ? v : [])
      .filter(f => f && (f.title || f.body))
      .map(f => ({ title: strOf(f.title, 30), body: strOf(f.body, 1200) }))
      .slice(0, PROFILE_MAX_FREE);
    const galOf = v => (Array.isArray(v) ? v : [])
      .filter(g => g && g.src)
      .map(g => ({ src: strOf(g.src, 1400000), caption: strOf(g.caption, 80) }))
      .slice(0, PROFILE_MAX_GALLERY);

    d.kana = strOf(raw.kana, 40);
    d.nickname = strOf(raw.nickname, 30);

    // 私について
    d.hobbies = listOf(raw.hobbies, 10, 30);
    if (!d.hobbies.length && raw.life) d.hobbies = listOf(raw.life.hobbies, 10, 30);  // 古い版から
    d.games = listOf(raw.games, 10, 30);
    d.x = safeUrl(raw.x);
    d.noX = !!raw.noX;
    d.aboutFree = freeOf(raw.aboutFree);
    d.aboutGallery = galOf(raw.aboutGallery);
    // 古い版は自由項目・ギャラリーが1つずつだったので「私について」に引きつぐ
    if (!d.aboutFree.length) d.aboutFree = freeOf(raw.free);
    if (!d.aboutGallery.length) d.aboutGallery = galOf(raw.gallery);

    // TFT
    d.tactics = safeUrl(raw.tactics);
    d.noTactics = !!raw.noTactics;
    d.goal = strOf(raw.goal, 120);
    d.spirit = strOf(raw.spirit, 300);
    d.tftFree = freeOf(raw.tftFree);
    d.tftGallery = galOf(raw.tftGallery);

    // しめ（古い版の「軽く自己紹介！」= intro を引きつぐ）
    d.message = strOf(raw.message, 1200) || strOf(raw.intro, 1200);

    // 任意
    d.hidden = !!raw.hidden;
    d.published = !!raw.published;
    d.updatedAt = raw.updatedAt || 0;
    return d;
  }

  // 危ないURL（javascript: など）を弾く。画像は data:image/… も通す
  function safeUrl(u) {
    const s = String(u || "").trim();
    if (!s) return "";
    if (/^https?:\/\//i.test(s)) return s.slice(0, 600);
    if (/^data:image\/(png|jpe?g|gif|webp);base64,/i.test(s)) return s.slice(0, 1400000);
    return "";
  }
  // 画像として表示してよいか（<img src> に入れる直前の最終チェック）
  function safeImg(u) {
    const s = String(u || "").trim();
    if (/^https?:\/\//i.test(s)) return s;
    if (/^data:image\/(png|jpe?g|gif|webp);base64,/i.test(s)) return s;
    return "";
  }

  /* 必須項目。
     【名前】はDiscord、【Riot ID】はログイン情報から自動で入るので、
     ここに並ぶのは「本人が入力するぶん」だけ。 */
  const PROFILE_REQUIRED = [
    { cat: "base",  key: "kana",     label: "ふりがな" },
    { cat: "base",  key: "nickname", label: "呼び方・ニックネーム" },
    { cat: "about", key: "hobbies",  label: "趣味",                   list: true },
    { cat: "about", key: "games",    label: "みんなで遊びたいゲーム", list: true },
    { cat: "about", key: "x",        label: "X",            url: true, none: "noX" },
    { cat: "tft",   key: "tactics",  label: "Tactics Tool", url: true, none: "noTactics" },
    { cat: "tft",   key: "goal",     label: "合宿での目標" },
    { cat: "tft",   key: "spirit",   label: "意気込み" },
    { cat: "last",  key: "message",  label: "みんなに一言" }
  ];
  // カテゴリの見出し（画面の順番もこの順）
  const PROFILE_CATS = [
    { id: "about", name: "私について", icon: "🌱" },
    { id: "tft",   name: "TFT",        icon: "🏆" }
  ];
  /* Riot ID から Tactics Tool のURLを組み立てる。
     入力の手間をへらすため、編集画面の「Riot IDから作る」で使う。
     例: Mo10C#819 → https://tactics.tools/player/jp/Mo10C/819 */
  function tacticsUrlFor(riotId, region) {
    const s = String(riotId || "").trim();
    const i = s.lastIndexOf("#");
    if (i <= 0 || i === s.length - 1) return "";
    return "https://tactics.tools/player/" + (region || "jp") + "/" +
      encodeURIComponent(s.slice(0, i)) + "/" + encodeURIComponent(s.slice(i + 1));
  }

  // まだ埋まっていない必須項目の名前を返す（空なら全部そろっている）
  function missingRequired(p) {
    if (!p) return PROFILE_REQUIRED.map(f => f.label);
    return PROFILE_REQUIRED.filter(f => {
      if (f.none && p[f.none]) return false;          // 「持っていない」ならOK
      const v = p[f.key];
      return f.list ? !(Array.isArray(v) && v.length) : !String(v || "").trim();
    }).map(f => f.label);
  }

  // 保存したときのおよそのバイト数（容量メーターに使う）
  function profileBytes(p) {
    try { return new Blob([JSON.stringify(p)]).size; }
    catch (e) { return JSON.stringify(p).length; }
  }

  // 一覧カード1件ぶん（本体から作る。画像は小さなサムネだけ）
  function cardOf(p) {
    return {
      id: p.id,
      kana: p.kana,
      nickname: p.nickname,
      theme: { color: p.theme.color, pattern: p.theme.pattern },
      thumb: p.thumb || "",
      hobbies: p.hobbies.slice(0, 2),
      games: p.games.slice(0, 2),
      nTag: p.hobbies.length + p.games.length,
      nGallery: p.aboutGallery.length + p.tftGallery.length,
      score: profileScore(p),
      hidden: !!p.hidden,
      published: !!p.published,
      updatedAt: p.updatedAt || Date.now()
    };
  }
  function normCard(raw, id) {
    const c = cardOf(defaultProfile(id));
    if (!raw) return c;
    c.kana = strOf(raw.kana, 40);
    c.nickname = strOf(raw.nickname, 30);
    const th = raw.theme || {};
    c.theme.color = PROFILE_THEMES.some(t => t.id === th.color) ? th.color : "gold";
    c.theme.pattern = PROFILE_PATTERNS.some(p => p.id === th.pattern) ? th.pattern : "wave";
    c.thumb = strOf(raw.thumb, 90000);
    c.hobbies = listOf(raw.hobbies, 2, 30);
    c.games = listOf(raw.games, 2, 30);
    c.nTag = raw.nTag | 0;
    c.nGallery = raw.nGallery | 0;
    c.score = Math.max(0, Math.min(100, raw.score | 0));
    c.hidden = !!raw.hidden;
    c.published = !!raw.published;
    c.updatedAt = raw.updatedAt || 0;
    return c;
  }

  /* 一覧用（軽い）。メンバー紹介ページはこれだけ読む。 */
  async function loadProfileCards() {
    const out = {};
    try {
      const db = openDb();
      if (db) {
        const snap = await db.collection("lboard_index").doc(PROFILE_CARDS_DOC).get();
        const cards = (snap.exists && snap.data() && snap.data().cards) || {};
        Object.entries(cards).forEach(([id, v]) => { if (v) out[id] = normCard(v, id); });
      } else {
        const raw = JSON.parse(localStorage.getItem(PROFILE_CARDS_LS_KEY) || "{}");
        Object.entries(raw).forEach(([id, v]) => { out[id] = normCard(v, id); });
      }
    } catch (e) { console.warn("プロフィール一覧の読み込みに失敗", e); throw e; }
    return out;
  }

  // 一覧カードを1件だけ書きかえる
  async function writeCard(id, card) {
    const db = openDb();
    if (db) {
      await db.collection("lboard_index").doc(PROFILE_CARDS_DOC)
        .set({ cards: { [id]: card }, updatedAt: Date.now() }, { merge: true });
    } else {
      const raw = JSON.parse(localStorage.getItem(PROFILE_CARDS_LS_KEY) || "{}");
      raw[id] = card;
      localStorage.setItem(PROFILE_CARDS_LS_KEY, JSON.stringify(raw));
    }
  }
  async function removeCard(id) {
    const db = openDb();
    if (db) {
      const ref = db.collection("lboard_index").doc(PROFILE_CARDS_DOC);
      try {
        await ref.update({ ["cards." + id]: firebase.firestore.FieldValue.delete(), updatedAt: Date.now() });
      } catch (e) {
        // ドキュメントがまだ無い場合など。読み直して書きもどす。
        const snap = await ref.get();
        const cards = (snap.exists && snap.data() && snap.data().cards) || {};
        delete cards[id];
        await ref.set({ cards, updatedAt: Date.now() });
      }
    } else {
      const raw = JSON.parse(localStorage.getItem(PROFILE_CARDS_LS_KEY) || "{}");
      delete raw[id];
      localStorage.setItem(PROFILE_CARDS_LS_KEY, JSON.stringify(raw));
    }
  }

  /* 本体を全員ぶん読む（管理や書き出し用。ふだんの一覧では使わないこと） */
  async function loadProfiles() {
    const out = {};
    try {
      const db = openDb();
      if (db) {
        const snap = await db.collection(PROFILE_COL).get();
        snap.forEach(doc => { out[doc.id] = normProfile(doc.data(), doc.id); });
      } else {
        const raw = JSON.parse(localStorage.getItem(PROFILE_LS_KEY) || "{}");
        Object.entries(raw).forEach(([id, v]) => { out[id] = normProfile(v, id); });
      }
    } catch (e) { console.warn("プロフィールの読み込みに失敗", e); throw e; }
    return out;
  }

  async function loadProfile(id) {
    if (!id) return defaultProfile("");
    try {
      const db = openDb();
      if (db) {
        const snap = await db.collection(PROFILE_COL).doc(id).get();
        return normProfile(snap.exists ? snap.data() : null, id);
      }
      const raw = JSON.parse(localStorage.getItem(PROFILE_LS_KEY) || "{}");
      return normProfile(raw[id] || null, id);
    } catch (e) { console.warn("プロフィールの読み込みに失敗", e); return defaultProfile(id); }
  }

  /* 自分のプロフィールを保存する。
     ★ 本人だけ。ほかの人のIDを指定しても弾く（管理者も中身は書き換えない）。 */
  async function saveProfile(id, data, session) {
    const p = Session.toPlayer(session || Session.get());
    if (!p) throw new Error("ログインしてください");
    if (id && id !== p.id) throw new Error("ほかの人のプロフィールは編集できません");
    const body = normProfile(data, p.id);
    body.id = p.id;
    body.published = true;
    body.updatedAt = Date.now();
    const miss = missingRequired(body);
    if (miss.length) {
      throw new Error("まだ入っていない必須項目があります: " + miss.join(" / "));
    }
    const size = profileBytes(body);
    if (size > PROFILE_MAX_BYTES) {
      throw new Error("画像が大きすぎます（" + Math.round(size / 1024) + "KB / 上限 " +
        Math.round(PROFILE_MAX_BYTES / 1024) + "KB）。枚数を減らすか、URL貼り付けに切り替えてください");
    }
    const db = openDb();
    try {
      if (db) await db.collection(PROFILE_COL).doc(p.id).set(body);
      else {
        const raw = JSON.parse(localStorage.getItem(PROFILE_LS_KEY) || "{}");
        raw[p.id] = body;
        localStorage.setItem(PROFILE_LS_KEY, JSON.stringify(raw));
      }
      await writeCard(p.id, cardOf(body));   // 一覧用の軽い版も同時に更新
    } catch (e) { throw new Error("保存できませんでした（" + (e.code || e.message) + "）"); }
    return body;
  }

  /* 管理者だけ: 不適切なプロフィールを一覧から隠す（中身は消さない） */
  async function setProfileHidden(id, hidden) {
    if (!isAdmin()) throw new Error("非表示にできるのは管理者だけです");
    if (!id) return;
    const db = openDb();
    try {
      if (db) await db.collection(PROFILE_COL).doc(id).set({ hidden: !!hidden, updatedAt: Date.now() }, { merge: true });
      else {
        const raw = JSON.parse(localStorage.getItem(PROFILE_LS_KEY) || "{}");
        raw[id] = Object.assign({}, raw[id] || { id }, { hidden: !!hidden, updatedAt: Date.now() });
        localStorage.setItem(PROFILE_LS_KEY, JSON.stringify(raw));
      }
      // 一覧のほうにも反映する
      const cards = await loadProfileCards();
      const c = cards[id] || normCard(null, id);
      c.hidden = !!hidden;
      await writeCard(id, c);
    } catch (e) { throw new Error("変更できませんでした（" + (e.code || e.message) + "）"); }
  }

  // 自分のプロフィールを消す（本人 or 管理者）
  async function deleteProfile(id) {
    const p = Session.toPlayer(Session.get());
    const mine = p && id === p.id;
    if (!mine && !isAdmin()) throw new Error("消せるのは本人と管理者だけです");
    const db = openDb();
    try {
      if (db) await db.collection(PROFILE_COL).doc(id).delete();
      else {
        const raw = JSON.parse(localStorage.getItem(PROFILE_LS_KEY) || "{}");
        delete raw[id];
        localStorage.setItem(PROFILE_LS_KEY, JSON.stringify(raw));
      }
      await removeCard(id);
    } catch (e) { throw new Error("削除できませんでした（" + (e.code || e.message) + "）"); }
  }

  function profileThemeCss(p) {
    const t = PROFILE_THEMES.find(x => x.id === ((p && p.theme && p.theme.color) || "gold"));
    return (t || PROFILE_THEMES[0]).css;
  }
  // プロフィールが「ちゃんと書かれているか」を0〜100で返す（書くはげみ用）
  function profileScore(p) {
    if (!p) return 0;
    // 必須がぜんぶ埋まって 80%、任意（ひとこと・ヘッダー・自由欄・ギャラリー）で 100%
    const need = PROFILE_REQUIRED.length;
    const done = need - missingRequired(p).length;
    const extra = [!!p.header,
      p.aboutFree.length > 0 || p.tftFree.length > 0,
      p.aboutGallery.length > 0 || p.tftGallery.length > 0];
    return Math.round(done / need * 80 + extra.filter(Boolean).length / extra.length * 20);
  }

  /* =============================================================
     VC稼働時間（vc.html で使う）

     記録しているのは Discord Bot（vc-tracker.js）。
     Bot が Firestore の lboard_index/vc_YYYY-MM に
       days: { "2026-09-20": { <VCのID>: { n:VC名, up:稼働秒, sec:延べ秒, u:{ <ユーザーID>:秒 } } } }
       names: { <ユーザーID>: 表示名 }
     の形で日ごとに書き込み、ここではそれを読んで期間ぶん足すだけ。

     ・up（稼働時間）= そのVCに誰か1人でもいた実時間（重なりは1回と数える）
     ・sec（延べ滞在）= 全員の滞在時間の合計
     ・日をまたぐ滞在は Bot 側で 0:00(JST) で切ってあるので、単純に足せる
     ============================================================= */
  const VC_META_DOC = "vc";

  function vcMonthsBetween(fromKey, toKey) {
    const out = [];
    let y = Number(fromKey.slice(0, 4)), m = Number(fromKey.slice(5, 7));
    const ey = Number(toKey.slice(0, 4)), em = Number(toKey.slice(5, 7));
    while (y < ey || (y === ey && m <= em)) {
      out.push(y + "-" + String(m).padStart(2, "0"));
      m++; if (m > 12) { m = 1; y++; }
      if (out.length > 120) break;   // 念のための上限（10年）
    }
    return out;
  }

  // 記録開始日など
  async function loadVcMeta() {
    const db = openDb();
    if (!db) return { startedAt: 0 };
    try {
      const snap = await db.collection("lboard_index").doc(VC_META_DOC).get();
      return snap.exists ? (snap.data() || {}) : { startedAt: 0 };
    } catch (e) { console.warn("VCの控えを読めませんでした", e); return { startedAt: 0 }; }
  }

  /* 期間（YYYY-MM-DD 〜 YYYY-MM-DD、両端を含む）の集計を返す */
  async function loadVcRange(fromKey, toKey) {
    const db = openDb();
    const empty = { from: fromKey, to: toKey, channels: [], users: [], daily: [],
                    totals: { uptime: 0, seconds: 0, users: 0, channels: 0, days: 0 } };
    if (!db) return empty;

    const months = vcMonthsBetween(fromKey, toKey);
    const docs = await Promise.all(months.map(m =>
      db.collection("lboard_index").doc("vc_" + m).get()
        .then(s => (s.exists ? s.data() : null))
        .catch(() => null)));

    const chan = new Map();   // VCごと
    const user = new Map();   // ユーザーごと
    const daily = [];
    let names = {};

    docs.forEach(d => {
      if (!d) return;
      names = Object.assign(names, d.names || {});
      Object.entries(d.days || {}).forEach(([day, chs]) => {
        if (day < fromKey || day > toKey) return;
        let dayUp = 0, daySec = 0;
        // その日のVC稼働（全VCで誰か1人でもいた実時間）。新しいBot（v3）は ups に入れる。古い日はVCごとの合計で代わりにする
        const upAll = d.ups && d.ups[day] != null ? Number(d.ups[day]) || 0 : null;
        Object.entries(chs || {}).forEach(([cid, c]) => {
          const up = Number(c.up) || 0, sec = Number(c.sec) || 0;
          dayUp += up; daySec += sec;
          if (!chan.has(cid)) chan.set(cid, { id: cid, name: c.n || cid, uptime: 0, seconds: 0, perUser: {} });
          const ch = chan.get(cid);
          if (c.n) ch.name = c.n;          // 名前が変わっていたら新しいほうを使う
          ch.uptime += up;
          ch.seconds += sec;
          Object.entries(c.u || {}).forEach(([uid, s]) => {
            const v = Number(s) || 0;
            ch.perUser[uid] = (ch.perUser[uid] || 0) + v;
            if (!user.has(uid)) user.set(uid, { id: uid, name: uid, seconds: 0, byChannel: {} });
            const us = user.get(uid);
            us.seconds += v;
            us.byChannel[cid] = (us.byChannel[cid] || 0) + v;
          });
        });
        daily.push({ day: day, uptime: upAll != null ? upAll : dayUp, seconds: daySec });
      });
    });

    const chName = id => (chan.get(id) ? chan.get(id).name : id);
    const channels = [...chan.values()].map(c => {
      let top = null;
      Object.entries(c.perUser).forEach(([uid, s]) => {
        if (!top || s > top.seconds) top = { id: uid, name: names[uid] || uid, seconds: s };
      });
      return { id: c.id, name: c.name, uptime: c.uptime, seconds: c.seconds,
               users: Object.keys(c.perUser).length, top: top };
    }).sort((a, b) => b.uptime - a.uptime);

    const users = [...user.values()].map(u => ({
      id: u.id,
      name: names[u.id] || u.id,
      seconds: u.seconds,
      byChannel: Object.entries(u.byChannel)
        .map(([cid, s]) => ({ id: cid, name: chName(cid), seconds: s }))
        .sort((a, b) => b.seconds - a.seconds)
    })).sort((a, b) => b.seconds - a.seconds);

    daily.sort((a, b) => a.day < b.day ? -1 : 1);

    return {
      from: fromKey, to: toKey, channels, users, daily,
      totals: {
        // VC稼働＝日ごとの実時間の合計（VCをまたいで同時に使われた時間は1回分）
        uptime: daily.reduce((n, x) => n + x.uptime, 0),
        seconds: users.reduce((n, u) => n + u.seconds, 0),
        users: users.length,
        channels: channels.length,
        days: daily.length
      }
    };
  }
  /* =============================================================
     感謝ワード（Discordのチャットで「ありがとう」などが何回言われたか）
     数えるのは chc-vc-bot（thanks-tracker.js）。
       lboard_index/thanks          … 設定（言葉・期間・除外チャンネル）＋ Botの状態（bot）
       lboard_index/thanks_YYYY-MM  … days: { 日付: { チャンネルID: { n, c, m, u:{ユーザーID: 回数} } } }, names
     ============================================================= */
  const THANKS_DEFAULT = {
    words: ["ありがとう", "ありがと", "有難う", "有り難う", "感謝", "サンキュー", "サンクス", "あざす", "あざっす", "あざます",
            "助かる", "助かった", "助かります", "お礼", "thanks", "thank you", "thx", "ty"],
    from: "2026-10-25", to: "2026-11-15", exclude: []
  };
  function normThanks(raw) {
    raw = raw || {};
    const ok = d => /^\d{4}-\d{2}-\d{2}$/.test(d || "");
    return {
      words: Array.isArray(raw.words) && raw.words.length ? raw.words.map(String) : THANKS_DEFAULT.words.slice(),
      from: ok(raw.from) ? raw.from : THANKS_DEFAULT.from,
      to: ok(raw.to) ? raw.to : THANKS_DEFAULT.to,
      exclude: Array.isArray(raw.exclude) ? raw.exclude.map(String) : [],
      rescan: Number(raw.rescan) || 0,
      updatedAt: raw.updatedAt || 0,
      bot: raw.bot || null
    };
  }
  async function loadThanksConfig() {
    const db = openDb();
    if (!db) return normThanks(null);
    const snap = await db.collection("lboard_index").doc("thanks").get();
    return normThanks(snap.exists ? snap.data() : null);
  }
  async function saveThanksConfig(c, rescan) {
    if (!isAdmin()) throw new Error("この操作は管理者のみです");
    const db = openDb();
    if (!db) throw new Error("Firebase に接続していないため保存できません");
    const words = [...new Set((c.words || []).map(w => String(w).trim()).filter(Boolean))];
    if (!words.length) throw new Error("数える言葉を1つ以上入れてください");
    if (!(c.from <= c.to)) throw new Error("期間の開始日と終了日を確かめてください");
    const w = { words, from: c.from, to: c.to, exclude: (c.exclude || []).map(String), updatedAt: Date.now() };
    if (rescan) w.rescan = Date.now();
    try { await db.collection("lboard_index").doc("thanks").set(w, { merge: true }); }
    catch (e) { throw new Error("感謝ワードの設定を保存できませんでした（" + (e.code || e.message) + "）"); }
    return normThanks(w);
  }
  /* 合宿期間中の試合数 { u_123: 58 }（Worker の countCampGames が書く） */
  async function loadCampGames() {
    try {
      const db = openDb();
      if (db) { const snap = await db.collection("lboard_index").doc("games").get(); return snap.exists ? (snap.data().counts || {}) : {}; }
      return (JSON.parse(localStorage.getItem("mcc-lb2-games") || "{}").counts) || {};
    } catch (e) { console.warn("試合数の読み込みに失敗", e); return {}; }
  }
  async function loadThanksRange(fromKey, toKey, exclude) {
    const db = openDb();
    const out = { from: fromKey, to: toKey, channels: [], users: [], daily: [], totals: { count: 0, messages: 0, users: 0, channels: 0 } };
    if (!db) return out;
    const ex = new Set((exclude || []).map(String));
    const docs = await Promise.all(vcMonthsBetween(fromKey, toKey).map(m =>
      db.collection("lboard_index").doc("thanks_" + m).get().then(s => (s.exists ? s.data() : null)).catch(() => null)));
    const chan = new Map(), user = new Map(), dayMap = {};
    let names = {};
    docs.forEach(d => {
      if (!d) return;
      names = Object.assign(names, d.names || {});
      Object.entries(d.days || {}).forEach(([day, chs]) => {
        if (day < fromKey || day > toKey) return;
        Object.entries(chs || {}).forEach(([cid, c]) => {
          if (ex.has(cid)) return;
          const n = Number(c.c) || 0, msg = Number(c.m) || 0;
          dayMap[day] = (dayMap[day] || 0) + n;
          if (!chan.has(cid)) chan.set(cid, { id: cid, name: c.n || cid, count: 0, messages: 0, perUser: {} });
          const ch = chan.get(cid);
          if (c.n) ch.name = c.n;
          ch.count += n; ch.messages += msg;
          Object.entries(c.u || {}).forEach(([uid, v]) => {
            v = Number(v) || 0;
            ch.perUser[uid] = (ch.perUser[uid] || 0) + v;
            if (!user.has(uid)) user.set(uid, { id: uid, name: uid, count: 0, byChannel: {} });
            const us = user.get(uid);
            us.count += v;
            us.byChannel[cid] = (us.byChannel[cid] || 0) + v;
          });
        });
      });
    });
    out.channels = [...chan.values()].map(c => {
      let top = null;
      Object.entries(c.perUser).forEach(([uid, v]) => { if (!top || v > top.count) top = { id: uid, name: names[uid] || uid, count: v }; });
      return { id: c.id, name: c.name, count: c.count, messages: c.messages, users: Object.keys(c.perUser).length, top };
    }).sort((a, b) => b.count - a.count);
    const chName = id => (chan.get(id) ? chan.get(id).name : id);
    out.users = [...user.values()].map(u => ({
      id: u.id, name: names[u.id] || u.id, count: u.count,
      byChannel: Object.entries(u.byChannel).map(([cid, v]) => ({ id: cid, name: chName(cid), count: v })).sort((a, b) => b.count - a.count)
    })).sort((a, b) => b.count - a.count);
    out.daily = Object.keys(dayMap).sort().map(d => ({ day: d, count: dayMap[d] }));
    out.totals = {
      count: out.channels.reduce((n, c) => n + c.count, 0),
      messages: out.channels.reduce((n, c) => n + c.messages, 0),
      users: out.users.length, channels: out.channels.length
    };
    return out;
  }

  /* ---- VC画面の見た目（vc.html と管理画面で共通）---- */
  const VC_COLORS = ["#FF8A5B", "#4FA8FF", "#9B7BFF", "#2FC48D", "#FFB627", "#FF6FA8", "#22BFC3", "#6F86FF"];
  // 名前から毎回同じ色を選ぶ
  function vcColor(key) {
    let h = 0; String(key || "").split("").forEach(ch => { h = (h * 31 + ch.charCodeAt(0)) >>> 0; });
    return VC_COLORS[h % VC_COLORS.length];
  }
  // VCの名前からアイコンを選ぶ（当てはまらなければ 🔊）
  function vcIcon(name) {
    const n = String(name || "").toLowerCase();
    const rules = [
      [/雑談|おしゃべり|談話|chat|talk|lounge|ラウンジ/, "💬"], [/アリーナ|arena|ゲーム|game|tft|ランク|rank|対戦|大会/, "🎮"],
      [/作業|勉強|もくもく|study|work|座学|講義|授業|教室/, "📚"], [/音楽|music|歌|カラオケ/, "🎵"],
      [/配信|stream|live|観戦|見る/, "📺"], [/会議|ミーティング|meeting|運営|相談/, "🗣️"],
      [/村|家|home|room|部屋|ハウス/, "🏡"], [/寝|おやすみ|afk|休憩|放置/, "😴"], [/コーチ|coach|先生|指導/, "🎓"]
    ];
    const hit = rules.find(r => r[0].test(n));
    return hit ? hit[1] : "🔊";
  }
  // DiscordのユーザーID → アイコンURL（メンバー名簿とLPの名簿から）
  let vcAvatarP = null;
  function vcAvatars() {
    if (vcAvatarP) return vcAvatarP;
    vcAvatarP = Promise.all([loadMembers().catch(() => ({})), loadLpData().catch(() => ({ members: {} }))]).then(([mem, lp]) => {
      const out = {};
      Object.entries((lp && lp.members) || {}).forEach(([id, m]) => { if (m && m.avatar) out[id.replace(/^u_/, "")] = m.avatar; });
      Object.entries(mem || {}).forEach(([id, m]) => { const a = m && m.discord && m.discord.avatar; if (a) out[id.replace(/^u_/, "")] = a; });
      return out;
    });
    return vcAvatarP;
  }

  // 「◯時間◯分」の表示に使う
  function vcHm(sec) {
    sec = Math.max(0, Math.round(sec || 0));
    const h = Math.floor(sec / 3600), m = Math.floor(sec % 3600 / 60);
    if (h) return h + "時間" + (m ? String(m).padStart(2, "0") + "分" : "");
    if (m) return m + "分";
    return sec + "秒";
  }

  /* VCで「同じVCに同時にいた時間」（卒業証書の「いっしょに過ごした仲間」用）
     Bot が lboard_index/vc_YYYY-MM の pairs に日ごとに書く。
       pairs: { "2026-10-25": { "<ユーザーID>_<ユーザーID>": 秒 } }   ※IDは小さい順
     返り値: { "u_<id>": { "u_<相手>": 秒 } }（両方向）と names */
  async function loadVcCompanions(fromKey, toKey) {
    const db = openDb();
    const out = {}, names = {};
    if (!db) return { byUser: out, names };
    const months = vcMonthsBetween(fromKey, toKey);
    const docs = await Promise.all(months.map(m =>
      db.collection("lboard_index").doc("vc_" + m).get()
        .then(s => (s.exists ? s.data() : null)).catch(() => null)));
    const add = (a, b, sec) => { (out[a] || (out[a] = {}))[b] = ((out[a] || {})[b] || 0) + sec; };
    docs.forEach(d => {
      if (!d) return;
      Object.entries(d.names || {}).forEach(([id, n]) => { names["u_" + id] = n; });
      Object.entries(d.pairs || {}).forEach(([day, ps]) => {
        if (day < fromKey || day > toKey) return;
        Object.entries(ps || {}).forEach(([k, sec]) => {
          const ab = String(k).split("_");
          if (ab.length !== 2) return;
          const v = Number(sec) || 0;
          add("u_" + ab[0], "u_" + ab[1], v);
          add("u_" + ab[1], "u_" + ab[0], v);
        });
      });
    });
    return { byUser: out, names };
  }

  /* 中間試験（exam.html）の得点。
     lboard_index/exam の問題（配点）と lboard_index/exam_answers の判定から集計する。
     返り値: { players: { "u_<id>": {score, hits, answered, rank, of} }, total, n } */
  async function loadExamScores() {
    let exam = null, ans = null;
    try {
      const db = openDb();
      if (db) {
        const [a, b] = await Promise.all([
          db.collection("lboard_index").doc("exam").get(),
          db.collection("lboard_index").doc("exam_answers").get()]);
        exam = a.exists ? a.data() : null;
        ans = b.exists ? b.data() : null;
      } else {
        exam = JSON.parse(localStorage.getItem("mcc-exam") || "null");
        ans = JSON.parse(localStorage.getItem("mcc-exam-answers") || "null");
      }
    } catch (e) { console.warn("中間試験の読み込みに失敗", e); }
    const pts = {};
    ((exam && exam.questions) || []).forEach(q => { if (q && q.id) pts[q.id] = Number(q.point) > 0 ? Number(q.point) : 1; });
    const players = {};
    Object.entries(ans || {}).forEach(([qid, m]) => {
      if (qid === "_players" || !(qid in pts)) return;
      Object.entries(m || {}).forEach(([uid, v]) => {
        if (!v || v.text == null) return;
        const o = players["u_" + uid] || (players["u_" + uid] = { score: 0, hits: 0, answered: 0 });
        o.answered++;
        if (v.ok === true) { o.score += pts[qid]; o.hits++; }
      });
    });
    const arr = Object.values(players).sort((x, y) => y.score - x.score);
    let prev = null, rank = 0;
    arr.forEach((o, i) => { if (o.score !== prev) { rank = i + 1; prev = o.score; } o.rank = rank; o.of = arr.length; });
    return { players, total: Object.values(pts).reduce((n, v) => n + v, 0), n: Object.keys(pts).length };
  }

  /* 絶対LP（hist に入っている数値）→ ランク {tier, division, lp}
     マスター以上は区別できないので MASTER として返す（最新の値は members 側の実ランクを使うこと） */
  function rankOfAbs(v) {
    if (v == null || isNaN(v)) return null;
    if (v >= 2800) return { tier: "MASTER", division: "", lp: Math.round(v - 2800) };
    const ti = Math.min(TIER_ORDER.length - 2, Math.floor(v / 400));
    const rest = v - ti * 400;
    const di = Math.min(3, Math.floor(rest / 100));
    return { tier: TIER_ORDER[ti], division: ["IV", "III", "II", "I"][di], lp: Math.round(rest - di * 100) };
  }

  /* =============================================================
     卒業証書（album.html）

     保存先: lboard_index/album
       { title, start, end, published, message, signer,
         comments: { "u_<id>": "先生からのひとこと" }, updatedAt }

     ・published が false のあいだは、管理者にしか中身が見えない
       （後夜祭で「公開」にしてお披露目する想定）
     ・卒業証書の中身（ランクの歩み・VC・スナップショット）は
       既存のデータから自動で作る。ここに保存するのは文言と公開設定だけ。
     ============================================================= */
  const ALBUM_DOC = "album";
  const ALBUM_LS_KEY = "mcc-lb2-album";

  function defaultAlbum() {
    return {
      title: "卒業証書",
      start: "2026-10-25",
      end: "2026-11-15",
      published: false,
      message: "",
      signer: "先生より",
      term: "TFT合宿　SET18",   // 名前の下に印字する文字（空欄なら出さない）
      // 卒業証書の本文（4行まで）。{期} は上の term に置きかわる
      sBody: "あなたは本校において {期}の\n全課程を修了したことを証します",
      /* 講師用（感謝状） */
      tTitle: "感謝状",
      // 本文（4行まで）。{生徒} は担当の生徒の名前に置きかわる
      tBody: "あなたは本校の講師として {生徒}さんの指導にあたり\nその成長に大きく力を尽くされました\nここに深く感謝の意を表します",
      tSigner: "生徒一同より",
      // 先生と生徒のペア画像のタイトル
      pTitle: "師弟の記録",
      // 2枚目の「まとめ画像」（VC時間・いっしょに過ごした仲間・特別賞）のタイトル
      sTitle: "合宿のきろく",
      // 寄せ書きの受付（オフにすると新しく書けない。読めるのは卒業証書の公開後）
      yOpen: true,
      comments: {},
      mentors: {},
      /* 特別賞（後夜祭で発表）。awardsOpen を true にするまで生徒には見えない */
      awardsOpen: false,
      withAwardShow: true,
      awards: [
        { id: "mvp",   icon: "🏆", name: "MVP賞",           desc: "", winners: [] },
        { id: "effort", icon: "🔥", name: "努力賞",          desc: "", winners: [] },
        { id: "mood",  icon: "🌟", name: "ムードメーカー賞", desc: "", winners: [] }
      ],
      /* 全体の合宿の記録（album.html の一覧の上・卒業式の投稿のしめ）。ブロックを並べて作る
           stats  … 数字のまとめ（参加人数・合計試合数・合計VC時間など。自動）
           rank   … ランキング（metric: lp=LPの伸び / games=試合数 / vc=VC時間 / coach=コーチング時間）
           awards … 特別賞（上の awards から自動）
           mvp    … 自由な表彰（レクリエーションMVPなど）。entries: [{ who: メンバーID（空なら name を使う）, name, note }]
           text   … 自由な文章 */
      all: {
        title: "みんなの合宿のきろく",
        message: "",
        blocks: [
          { id: "b1", type: "stats", title: "数字で見る合宿" },
          { id: "b2", type: "rank", metric: "lp", n: 5, title: "LPの伸び ランキング" },
          { id: "b3", type: "rank", metric: "games", n: 3, title: "試合数 ランキング" },
          { id: "b4", type: "rank", metric: "vc", n: 3, title: "VC時間 ランキング" },
          { id: "b5", type: "awards", title: "特別賞" },
          { id: "b6", type: "mvp", title: "レクリエーションMVP", icon: "🎉", entries: [] }
        ]
      },
      // 集合写真（by: mentor＝先生ごと／all＝全員）
      group: { title: "集合写真", by: "mentor" },
      /* 卒業式の投稿（Bot が1人ずつ投稿）。文面の {…} は投稿するときに置きかわる
           {name} 名前 / {mention} @メンション / {mentor} 担当の先生 / {student} 担当した生徒
           {from} 開校時のランク / {to} 期間中の最高ランク / {gain} 最高までの伸び（+120 など）/ {term} 合宿の名前 / {count} 人数 */
      post: {
        head: "🎓 **{term} 卒業式** 🎓\n{count}人のみなさん、卒業おめでとうございます！ひとりずつ卒業証書をお渡しします。",
        student: "📜 **{name}** さん　卒業おめでとう！\n{from} → **{to}**（**{gain}LP**）　担当：{mentor}先生",
        teacher: "🎓 **{name}** 先生　ほんとうにありがとうございました！\n担当：{student}さん（{from} → **{to}**・**{gain}LP**）",
        foot: "みなさん、合宿おつかれさまでした！これからもいっしょに上を目指していきましょう 🎉",
        withSum: true, withAll: true, withGroup: true,
        onPublish: false   // 「公開」にして保存したら、そのまま本番へ投稿する
      },
      updatedAt: 0
    };
  }
  const ALL_TYPES = ["stats", "rank", "awards", "mvp", "text"];
  const ALL_METRICS = ["lp", "games", "vc", "coach"];   // 「ありがとう」は卒業証書から外した（前に選んでいたブロックは LP の伸びになる）
  function normAllBlock(b, i) {
    b = b || {};
    const type = ALL_TYPES.indexOf(b.type) >= 0 ? b.type : "text";
    const o = { id: String(b.id || ("b" + Date.now().toString(36) + i)), type, title: String(b.title || "").slice(0, 30) };
    if (type === "rank") { o.metric = ALL_METRICS.indexOf(b.metric) >= 0 ? b.metric : "lp"; o.n = Math.min(10, Math.max(1, b.n | 0 || 5)); }
    if (type === "mvp") {
      o.icon = String(b.icon || "🏆").slice(0, 4);
      o.img = okIconImg(b.img);
      o.entries = (Array.isArray(b.entries) ? b.entries : []).slice(0, 12).map(x => ({
        who: String((x && x.who) || ""), name: String((x && x.name) || "").slice(0, 30), note: String((x && x.note) || "").slice(0, 40) }));
    }
    if (type === "text") o.body = String(b.body || "").slice(0, 400);
    return o;
  }
  // 賞のアイコン画像（管理コンソールで選んだ画像を 128px にしたデータURL）。無ければ絵文字
  const okIconImg = v => (/^data:image\/(png|jpeg|webp);base64,[A-Za-z0-9+/=]+$/.test(String(v || "")) && String(v).length < 200000) ? String(v) : "";
  function normAward(a, i) {
    a = a || {};
    return {
      id: String(a.id || ("aw" + Date.now().toString(36) + i)),
      icon: String(a.icon || "🏆").slice(0, 4),
      img: okIconImg(a.img),
      name: String(a.name || "").trim().slice(0, 30) || "特別賞",
      desc: String(a.desc || "").slice(0, 120),
      winners: (Array.isArray(a.winners) ? a.winners : []).map(String).filter(Boolean).slice(0, 40)
    };
  }
  function normAlbum(raw) {
    const d = defaultAlbum();
    raw = raw || {};
    const day = v => (/^\d{4}-\d{2}-\d{2}$/.test(String(v || "")) ? String(v) : "");
    const comments = {};
    Object.entries(raw.comments || {}).forEach(([id, t]) => {
      const v = String(t || "").trim().slice(0, 300);
      if (id && v) comments[String(id)] = v;
    });
    // 担当の先生：{ 生徒ID: 先生ID }
    const mentors = {};
    Object.entries(raw.mentors || {}).forEach(([id, t]) => {
      if (id && t) mentors[String(id)] = String(t);
    });
    let start = day(raw.start) || d.start, end = day(raw.end) || d.end;
    if (end < start) { const t = start; start = end; end = t; }
    return {
      // 「卒業アルバム」のまま保存されていたら「卒業証書」に読み替える
      title: (t => (t === "卒業アルバム" ? "" : t))(String(raw.title || "").trim().slice(0, 40)) || d.title,
      start, end,
      published: !!raw.published,
      message: String(raw.message || "").slice(0, 600),
      signer: String(raw.signer || "").trim().slice(0, 30) || d.signer,
      term: String(raw.term == null ? d.term : raw.term).trim().slice(0, 20),
      tTitle: String(raw.tTitle || "").trim().slice(0, 12) || d.tTitle,
      // 以前の初期文のまま保存されていたら、新しい初期文（卒業証書らしい文）に読み替える
      // 以前の初期文のまま保存されていたら、いまの初期文に読み替える
      tBody: (t => (t === "あなたは本校の講師として\n生徒の成長に力を尽くされました\nその功績をたたえ 感謝の意を表します" ||
                    t === "あなたは本校の講師として\n合宿の期間中 {生徒}さんの指導にあたり\nその成長に大きく力を尽くされました\nよってここにその功績をたたえ\n深く感謝の意を表します" ? d.tBody : t))(
        String(raw.tBody == null ? d.tBody : raw.tBody).slice(0, 200)),
      tSigner: String(raw.tSigner || "").trim().slice(0, 30) || d.tSigner,
      pTitle: String(raw.pTitle || "").trim().slice(0, 10) || d.pTitle,
      sTitle: String(raw.sTitle || "").trim().slice(0, 10) || d.sTitle,
      sBody: (t => (t === "あなたは本校において\n{期}の全課程を\n修了したことを証します" ? d.sBody : t))(String(raw.sBody == null ? d.sBody : raw.sBody).slice(0, 200)),
      yOpen: raw.yOpen == null ? d.yOpen : !!raw.yOpen,
      comments,
      mentors,
      awardsOpen: !!raw.awardsOpen,
      // 表彰スライド（award.html）の賞と受賞者を、特別賞として卒業証書に載せる
      withAwardShow: raw.withAwardShow == null ? true : !!raw.withAwardShow,
      all: (a => ({
        title: String(a.title == null ? d.all.title : a.title).slice(0, 30),
        message: String(a.message || "").slice(0, 300),
        blocks: (Array.isArray(a.blocks) ? a.blocks : d.all.blocks).slice(0, 12).map(normAllBlock)
      }))(raw.all || {}),
      group: { title: String((raw.group || {}).title || "").trim().slice(0, 20) || d.group.title,
               by: (raw.group || {}).by === "all" ? "all" : "mentor" },
      post: (p => {
        const t = (k, n) => String(p[k] == null ? d.post[k] : p[k]).slice(0, n);
        return { head: t("head", 600), student: t("student", 600), teacher: t("teacher", 600), foot: t("foot", 600),
          withSum: p.withSum == null ? d.post.withSum : !!p.withSum, withAll: p.withAll == null ? d.post.withAll : !!p.withAll,
          withGroup: p.withGroup == null ? d.post.withGroup : !!p.withGroup, onPublish: !!p.onPublish };
      })(raw.post || {}),
      awards: (Array.isArray(raw.awards) ? raw.awards : d.awards).slice(0, 20).map(normAward),
      updatedAt: raw.updatedAt || 0
    };
  }
  async function loadAlbum() {
    try {
      const db = openDb();
      if (db) {
        const snap = await db.collection("lboard_index").doc(ALBUM_DOC).get();
        if (snap.exists) return normAlbum(snap.data());
      } else {
        const raw = localStorage.getItem(ALBUM_LS_KEY);
        if (raw) return normAlbum(JSON.parse(raw));
      }
    } catch (e) { console.warn("卒業証書設定の読み込みに失敗", e); }
    const a = normAlbum(null);
    a.isDefault = true;
    return a;
  }
  async function saveAlbum(cfg) {
    if (!isAdmin()) throw new Error("卒業証書の編集は管理者のみです");
    const a = normAlbum(cfg);
    a.updatedAt = Date.now();
    const db = openDb();
    try {
      if (db) await db.collection("lboard_index").doc(ALBUM_DOC).set(a);
      else localStorage.setItem(ALBUM_LS_KEY, JSON.stringify(a));
    } catch (e) {
      throw new Error("卒業証書を保存できませんでした（" + (e.code || e.message) + "）");
    }
    return a;
  }

  /* =============================================================
     スタンプカード（stamp.html・みんなで遊ぼう週間など）

     lboard_index/stamp   … 設定（管理コンソール →「スタンプ」）
       { enabled, title, start, end, need（コンプリートに必要なマス・0なら全部）,
         tasks: [{ id, icon, img, label, desc }]（お題マス）,
         mode（"bingo"＝ビンゴ／"card"＝ふつうのスタンプカード）, free（5×5で24マスのとき真ん中をFREEに）, bingoNeed（何ラインでビンゴ達成か）,
         cols（横のマス数・0は自動）,
         post: { enabled, fullEnabled, full（ぜんぶうめたときの文面）, bingoEnabled, complete（ビンゴ達成の文面）, image（お祝い画像） },
         album, awardName, awardIcon, awardImg（卒業証書・合宿の記録に称号として出す）,
         testRequestAt / testHandledAt / testLastResult（Bot のテスト投稿） }
     lboard_index/stamps  … みんなのスタンプ
       { users: { "u_<id>": { name, avatar, stamps: { <お題ID>: { at, game, with:[id], note } }, completeAt, postedAt, fullAt, fullPostedAt } } }
     ・スタンプは本人が押す（期間中だけ。管理者はいつでも・だれのでも消せる）
     ・コンプリートしたら completeAt を書く → Bot（stamp-poster.js）が Discord にお祝いを投稿して postedAt を書く
     ============================================================= */
  const STAMP_DOC = "stamp", STAMPS_DOC = "stamps";
  function defaultStampCfg() {
    const t = (id, icon, label, desc) => ({ id, icon, img: "", label, desc });
    return {
      enabled: true,
      title: "みんなで遊ぼう週間",
      start: "2026-11-03", end: "2026-11-09",
      need: 0,
      cols: 5,            // 横に並べるマスの数（0＝マスの数に合わせて自動。5なら5×5）
      mode: "bingo",      // bingo＝たて・よこ・ななめがそろったら達成／card＝決めたマス数で達成
      free: true,         // 5×5で24マスのとき、真ん中をFREE（最初から押してある）にする
      bingoNeed: 1,       // 何ラインそろったら達成か
      tasks: [
        t("t1", "🤝", "はじめての人と遊ぶ", "まだ遊んだことのない人といっしょに"),
        t("t2", "👥", "5人以上で遊ぶ", "大人数でワイワイ"),
        t("t3", "🎓", "先生と遊ぶ", "先生をさそってみよう"),
        t("t4", "🆕", "はじめてのゲーム", "やったことのないゲームに挑戦"),
        t("t5", "🏆", "1回勝つ", "勝負ゲームで勝ったら"),
        t("t6", "🧩", "協力してクリア", "みんなで力を合わせて"),
        t("t7", "🌙", "夜ふかし勝負", "22時すぎまで遊んだ"),
        t("t8", "🎧", "VCで1時間", "VCで1時間以上いっしょに遊んだ"),
        t("t9", "📢", "ゲームを提案", "自分からゲームを提案して遊んだ"),
        t("t10", "📣", "自分からさそう", "「遊ぼう！」と声をかけて遊んだ"),
        t("t11", "🙋", "募集に乗っかる", "だれかの募集に参加した"),
        t("t12", "🌏", "ほかの班の人と遊ぶ", "担当の先生がちがう人といっしょに"),
        t("t13", "💌", "ありがとうを伝える", "遊んだあとに「ありがとう」を言った"),
        t("t14", "🌟", "だれかをほめる", "ナイスプレイをほめた"),
        t("t15", "😂", "負けても大笑い", "負けたけど笑って楽しめた"),
        t("t16", "⚔️", "チーム戦をする", "チームに分かれて勝負"),
        t("t17", "🧠", "頭脳戦をする", "考えるゲームでひらめき勝負"),
        t("t19", "🎮", "3種類のゲーム", "ちがうゲームを3つ遊んだ"),
        t("t20", "🔁", "リベンジ成功", "負けた相手にもう一度挑んで勝った"),
        t("t21", "☀️", "昼から遊ぶ", "お昼のうちに遊んだ"),
        t("t22", "📅", "2日つづけて遊ぶ", "2日連続でだれかと遊んだ"),
        t("t23", "📸", "スクショを共有", "楽しかった場面をみんなに共有"),
        t("t24", "🎭", "罰ゲームをやりきる", "罰ゲームまで楽しんだ"),
        t("t25", "👑", "MVPに選ばれる", "その回のMVPに選ばれた")
      ],
      post: { enabled: true,
        complete: "🎉 **{name}** さんが「{title}」で **ビンゴ**しました！\nおめでとうございます！ まだの人も、いっしょに遊ぼう 🎮",
        fullEnabled: true,
        full: "🏆 **{name}** さんが「{title}」のカードを **ぜんぶうめました**！\nすごい！ おめでとうございます 🎊",
        bingoEnabled: true,    // ①ビンゴした人のお祝い（②ぜんぶうめた人は fullEnabled）
        image: true },         // ランクアップのようなお祝い画像をつける
      album: true, awardName: "スタンプコンプリート", awardIcon: "🎫", awardImg: "",
      // ページの見出し・ボタン・ハンコの言葉（管理コンソールで変えられる）
      texts: { card: "わたしのスタンプカード", cardSub: "お題をクリアしたら、マスを押してスタンプ！", rank: "スタンプランキング",
               feed: "みんなのさいきんのスタンプ", mark: "あそんだ！", press: "スタンプを押す", complete: "コンプリート！",
               bingo: "ビンゴ！", full: "ぜんぶうめた！" },
      // ページの画像：hero＝上の帯の右（無ければマスコット）／stamp＝押したマスのハンコ（無ければ赤い丸のハンコ）
      images: { hero: "", stamp: "" }, markStyle: "mascot",
      testRequestAt: 0, testHandledAt: 0, testLastResult: "", updatedAt: 0
    };
  }
  const okDay = v => /^\d{4}-\d{2}-\d{2}$/.test(String(v || ""));
  function normStampCfg(raw) {
    const d = defaultStampCfg(); raw = raw || {};
    const img = v => (/^data:image\/(png|jpeg|webp);base64,[A-Za-z0-9+/=]+$/.test(String(v || "")) && String(v).length < 200000) ? String(v) : "";
    const bigImg = v => (/^data:image\/(png|jpeg|webp);base64,[A-Za-z0-9+/=]+$/.test(String(v || "")) && String(v).length < 400000) ? String(v) : "";
    const tasks = (Array.isArray(raw.tasks) ? raw.tasks : d.tasks).slice(0, 25).map((x, i) => ({
      id: /^[\w-]{1,24}$/.test(String((x && x.id) || "")) ? String(x.id) : "t" + Date.now().toString(36) + i,
      icon: String((x && x.icon) || "⭐").slice(0, 4), img: img(x && x.img),
      label: String((x && x.label) || "").trim().slice(0, 24) || "お題", desc: String((x && x.desc) || "").slice(0, 60) }));
    const p = raw.post || {};
    return {
      enabled: raw.enabled == null ? d.enabled : !!raw.enabled,
      title: String(raw.title || "").trim().slice(0, 30) || d.title,
      start: okDay(raw.start) ? raw.start : d.start, end: okDay(raw.end) ? raw.end : d.end,
      need: Math.max(0, Math.min(tasks.length, raw.need | 0)),
      cols: [0, 3, 4, 5].includes(raw.cols) ? raw.cols : (raw.cols == null ? (raw.tasks ? 0 : d.cols) : 0),
      mode: raw.mode === "card" || raw.mode === "bingo" ? raw.mode : d.mode,
      free: raw.free == null ? d.free : !!raw.free,
      bingoNeed: Math.max(1, Math.min(12, (raw.bingoNeed | 0) || d.bingoNeed)),
      tasks,
      post: { enabled: p.enabled == null ? d.post.enabled : !!p.enabled,
              complete: String(p.complete == null || p.complete === "🎉 **{name}** さんが「{title}」のスタンプカードを **コンプリート**！（{count} / {total}マス）\nおめでとうございます！ まだの人も、いっしょに遊ぼう 🎮" || p.complete === "🎉 **{name}** さんが「{title}」で **ビンゴ！**（{lines}ライン・{count}マス）\nおめでとうございます！ まだの人も、いっしょに遊ぼう 🎮" ? d.post.complete : p.complete).slice(0, 600),
              fullEnabled: p.fullEnabled == null ? d.post.fullEnabled : !!p.fullEnabled,
              full: String(p.full == null || p.full === "🏆 **{name}** さんが「{title}」のカードを **ぜんぶうめました**！（{count}マス・{lines}ライン）\nすごい！ おめでとうございます 🎊" ? d.post.full : p.full).slice(0, 600),
              bingoEnabled: p.bingoEnabled == null ? d.post.bingoEnabled : !!p.bingoEnabled,
              image: p.image == null ? d.post.image : !!p.image },
      album: raw.album == null ? d.album : !!raw.album,
      awardName: String(raw.awardName || "").trim().slice(0, 20) || d.awardName,
      awardIcon: String(raw.awardIcon || "").slice(0, 4) || d.awardIcon, awardImg: img(raw.awardImg),
      texts: (t => { const o = {}; Object.keys(d.texts).forEach(k => { o[k] = String(t[k] || "").trim().slice(0, 40) || d.texts[k]; }); return o; })(raw.texts || {}),
      images: (m => ({ hero: bigImg(m.hero), stamp: img(m.stamp) }))(raw.images || {}),
      // ハンコの見た目：mascot＝マスコットのハンコ（assets/stamp.png）／text＝言葉の丸ハンコ／img＝好きな画像
      markStyle: ["mascot", "text", "img"].includes(raw.markStyle) ? raw.markStyle : (raw.images && raw.images.stamp ? "img" : d.markStyle),
      testRequestAt: raw.testRequestAt || 0, testHandledAt: raw.testHandledAt || 0, testLastResult: String(raw.testLastResult || ""),
      updatedAt: raw.updatedAt || 0
    };
  }
  /* お題の候補（管理コンソールの「候補から足す」） */
  const STAMP_IDEAS = [
    ["交流", "🤝", "はじめての人と遊ぶ", "まだ遊んだことのない人といっしょに"],
    ["交流", "🎓", "先生と遊ぶ", "先生をさそってみよう"],
    ["交流", "👥", "5人以上で遊ぶ", "大人数でワイワイ"],
    ["交流", "📣", "自分からさそう", "「遊ぼう！」と声をかけて遊んだ"],
    ["交流", "🙋", "募集に乗っかる", "だれかの募集に参加した"],
    ["交流", "🌏", "ほかの班の人と遊ぶ", "担当の先生がちがう人といっしょに"],
    ["交流", "💌", "ありがとうを伝える", "遊んだあとに「ありがとう」を言った"],
    ["交流", "🌟", "だれかをほめる", "ナイスプレイをほめた"],
    ["ゲーム", "🆕", "はじめてのゲーム", "やったことのないゲームに挑戦"],
    ["ゲーム", "🏆", "1回勝つ", "勝負ゲームで勝ったら"],
    ["ゲーム", "😂", "負けても大笑い", "負けたけど笑って楽しめた"],
    ["ゲーム", "🧩", "協力してクリア", "みんなで力を合わせて"],
    ["ゲーム", "⚔️", "チーム戦をする", "チームに分かれて勝負"],
    ["ゲーム", "🧠", "頭脳戦をする", "考えるゲームでひらめき勝負"],
    ["ゲーム", "🎲", "運だめし", "運で決まるゲームで遊んだ"],
    ["ゲーム", "🎮", "3種類のゲーム", "ちがうゲームを3つ遊んだ"],
    ["ゲーム", "🔁", "リベンジ成功", "負けた相手にもう一度挑んで勝った"],
    ["時間", "🎧", "VCで1時間", "VCで1時間以上いっしょに遊んだ"],
    ["時間", "🌙", "夜ふかし勝負", "22時すぎまで遊んだ"],
    ["時間", "☀️", "昼から遊ぶ", "お昼のうちに遊んだ"],
    ["時間", "📅", "2日つづけて遊ぶ", "2日連続でだれかと遊んだ"],
    ["盛り上げ", "📢", "ゲームを提案", "自分からゲームを提案して遊んだ"],
    ["盛り上げ", "📸", "スクショを共有", "楽しかった場面をみんなに共有"],
    ["盛り上げ", "🎤", "実況してみる", "プレイを実況・ナレーションした"],
    ["盛り上げ", "🎭", "罰ゲームをやりきる", "罰ゲームまで楽しんだ"],
    ["盛り上げ", "👑", "MVPに選ばれる", "その回のMVPに選ばれた"],
    ["交流", "👋", "3人以上と遊ぶ", "この週、ちがう3人以上と遊んだ"],
    ["交流", "🧑‍🤝‍🧑", "10人と遊ぶ", "この週、ちがう10人と遊んだ"],
    ["交流", "🎓", "校長・副校長と遊ぶ", "運営の先生といっしょに遊んだ"],
    ["交流", "🧑‍🏫", "担当の先生と遊ぶ", "自分の担当の先生と遊んだ"],
    ["交流", "🆕", "新しく入った人と遊ぶ", "最近入った人といっしょに"],
    ["交流", "🔁", "同じ人と3回遊ぶ", "なかよしの人と3回遊んだ"],
    ["交流", "🫂", "ひとりの人をさそう", "VCにひとりでいた人に声をかけた"],
    ["交流", "🙌", "はじめましてのあいさつ", "はじめての人にあいさつした"],
    ["交流", "🎂", "だれかをお祝い", "おめでとうを伝えた"],
    ["交流", "🤗", "聞き役になる", "だれかの話をじっくり聞いた"],
    ["交流", "📝", "あだ名で呼ぶ", "あだ名やニックネームで呼び合った"],
    ["交流", "🗣️", "自己紹介する", "遊ぶ前に自己紹介した"],
    ["ゲーム", "🕹️", "5種類のゲーム", "ちがうゲームを5つ遊んだ"],
    ["ゲーム", "🃏", "カードゲーム", "カードを使うゲームで遊んだ"],
    ["ゲーム", "🧩", "パズルゲーム", "パズル系のゲームで遊んだ"],
    ["ゲーム", "🎨", "お絵かきゲーム", "絵をかくゲームで遊んだ"],
    ["ゲーム", "❓", "クイズゲーム", "クイズで勝負した"],
    ["ゲーム", "🐺", "人狼系ゲーム", "だまし合い・推理のゲームで遊んだ"],
    ["ゲーム", "🏎️", "レースゲーム", "レースでスピード勝負"],
    ["ゲーム", "🔫", "シューティング", "撃ち合いのゲームで遊んだ"],
    ["ゲーム", "🗺️", "オープンワールド", "いっしょに冒険・探検した"],
    ["ゲーム", "🏠", "サバイバル・建築", "いっしょに作ったり生きのびたりした"],
    ["ゲーム", "🎤", "歌・音楽ゲーム", "リズムや歌のゲームで遊んだ"],
    ["ゲーム", "👻", "ホラーゲーム", "こわいゲームにみんなで挑戦"],
    ["ゲーム", "📱", "スマホゲーム", "スマホのゲームでいっしょに遊んだ"],
    ["ゲーム", "🌐", "ブラウザゲーム", "ブラウザで遊べるゲームで遊んだ"],
    ["ゲーム", "🧮", "ボードゲーム", "ボードゲーム系で遊んだ"],
    ["ゲーム", "🕵️", "謎解き", "みんなで謎解きに挑戦"],
    ["ゲーム", "🎯", "ふだんやらないゲーム", "いつもと全然ちがうジャンルに挑戦"],
    ["ゲーム", "🗳️", "みんなで多数決", "遊ぶゲームを多数決で決めた"],
    ["勝負", "🥇", "1位をとる", "ゲームで1位になった"],
    ["勝負", "🏆", "3回勝つ", "勝負ゲームで3回勝った"],
    ["勝負", "🔥", "連勝する", "2回つづけて勝った"],
    ["勝負", "🎖️", "大逆転", "負けそうなところから逆転した"],
    ["勝負", "🤝", "先生に勝つ", "先生との勝負に勝った"],
    ["勝負", "🥈", "ギリギリの勝負", "最後までわからない接戦をした"],
    ["勝負", "🎰", "奇跡のプレイ", "みんながおどろくプレイが出た"],
    ["勝負", "🤡", "最下位から笑い", "最下位でもみんなを笑わせた"],
    ["勝負", "🫡", "全員と対戦", "その場の全員と1回は対戦した"],
    ["協力", "🛡️", "チームで勝つ", "チームを組んで勝った"],
    ["協力", "🩹", "仲間を助ける", "ピンチの仲間を助けた"],
    ["協力", "📣", "作戦を立てる", "みんなで作戦を考えて遊んだ"],
    ["協力", "🧭", "リーダーをやる", "チームのまとめ役をやった"],
    ["協力", "👶", "はじめての人に教える", "遊び方を教えてあげた"],
    ["協力", "📚", "教えてもらう", "遊び方を教えてもらった"],
    ["協力", "🤜", "ハイタッチ", "ナイスプレイをみんなでたたえ合った"],
    ["協力", "🎯", "全員でクリア", "1人も欠けずにクリアした"],
    ["時間", "⏰", "VCで3時間", "この週、VCで合計3時間いっしょに遊んだ"],
    ["時間", "🌅", "朝から遊ぶ", "朝のうちに遊んだ"],
    ["時間", "🌆", "夕方に遊ぶ", "夕方の時間に遊んだ"],
    ["時間", "🗓️", "3日遊ぶ", "この週、3日以上遊んだ"],
    ["時間", "📆", "毎日遊ぶ", "期間中、毎日だれかと遊んだ"],
    ["時間", "🎉", "週末に遊ぶ", "土日にみんなで遊んだ"],
    ["時間", "⏱️", "10分だけ遊ぶ", "すきま時間でサクッと遊んだ"],
    ["時間", "🌃", "日付がかわるまで", "0時まで遊んだ（無理しないでね）"],
    ["盛り上げ", "😆", "大笑いする", "みんなで大笑いした"],
    ["盛り上げ", "🎬", "名場面をつくる", "みんなが覚えている名場面が生まれた"],
    ["盛り上げ", "🎵", "BGMを流す", "雰囲気に合うBGMで盛り上げた"],
    ["盛り上げ", "🎙️", "ナレーション役", "ゲームの進行役・司会をやった"],
    ["盛り上げ", "🎁", "ルールを考える", "オリジナルルールを作って遊んだ"],
    ["盛り上げ", "🏅", "MVPを決める", "遊んだあとにMVPを選んだ"],
    ["盛り上げ", "🎊", "大会をひらく", "ミニ大会・トーナメントをひらいた"],
    ["盛り上げ", "📷", "集合写真をとる", "みんなでスクショ集合写真をとった"],
    ["盛り上げ", "🎭", "キャラになりきる", "役になりきって遊んだ"],
    ["盛り上げ", "💥", "名言が生まれる", "みんなが真似したくなる一言が出た"],
    ["Discord", "💬", "チャットで募集", "テキストチャンネルで「遊ぶ人〜」と募集した"],
    ["Discord", "📌", "遊んだ報告", "遊んだことをチャンネルで報告した"],
    ["Discord", "🖼️", "スクショを投稿", "遊んだときのスクショを投稿した"],
    ["Discord", "😀", "リアクションする", "だれかの投稿にリアクションした"],
    ["Discord", "🔊", "VCにいちばん乗り", "だれもいないVCに最初に入った"],
    ["Discord", "📺", "画面共有で遊ぶ", "画面共有を使って遊んだ"],
    ["Discord", "🎧", "はじめてのVC", "まだ話したことのない人とVCで話した"],
    ["Discord", "🙏", "ありがとうを投稿", "遊んでくれた人にチャットでお礼"],
    ["TFT・合宿", "♟️", "TFTを教える", "TFTのコツをだれかに教えた"],
    ["TFT・合宿", "📈", "ランク戦をいっしょに", "ランク戦を見守り・応援し合った"],
    ["TFT・合宿", "👀", "観戦する", "だれかのプレイをVCで観戦した"],
    ["TFT・合宿", "🧠", "構成を相談する", "構成やオーグメントを相談した"],
    ["TFT・合宿", "📖", "座学に参加", "座学・勉強会に参加した"],
    ["TFT・合宿", "🎲", "ダブルアップ", "2人1組で遊んだ"],
    ["TFT・合宿", "🏫", "合宿のイベントに参加", "校内イベントに参加した"],
    ["TFT・合宿", "✍️", "寄せ書きを書く", "だれかに寄せ書きを書いた"],
    ["チャレンジ", "🚀", "自分で企画する", "自分で遊びの会を企画した"],
    ["チャレンジ", "🫣", "苦手なゲームに挑戦", "ちょっと苦手なゲームにも挑戦"],
    ["チャレンジ", "🧗", "むずかしいモード", "むずかしいモードに挑戦した"],
    ["チャレンジ", "🔤", "しばりプレイ", "ルールをしばって遊んだ"],
    ["チャレンジ", "🎲", "ランダムで決める", "ゲームやキャラをランダムで決めた"],
    ["チャレンジ", "🤐", "しゃべらず遊ぶ", "声なし・ジェスチャーだけで遊んだ"],
    ["チャレンジ", "🌀", "ふだん使わないキャラ", "いつもとちがうキャラ・役で遊んだ"],
    ["チャレンジ", "🏁", "最後まであきらめない", "負けそうでも最後までやりきった"],
    ["ほっこり", "☕", "まったり遊ぶ", "勝ち負け関係なくゆるく遊んだ"],
    ["ほっこり", "🍙", "ごはんの話をする", "好きな食べ物の話で盛り上がった"],
    ["ほっこり", "🐾", "ペットの話をする", "ペットや好きな動物の話をした"],
    ["ほっこり", "🌈", "好きなものを紹介", "自分の好きなものを紹介した"],
    ["ほっこり", "😴", "おやすみを言う", "遊んだあと「おやすみ」を言い合った"],
    ["ほっこり", "💐", "ほめられる", "だれかにほめてもらった"],
    ["ほっこり", "🌸", "楽しかったを伝える", "「楽しかった！」と伝えた"]
  ].map(([group, icon, label, desc]) => ({ group, icon, label, desc }));
  // コンプリートに必要なマスの数（ふつうのカードのとき）
  const stampNeed = cfg => (cfg.need > 0 ? Math.min(cfg.need, cfg.tasks.length) : cfg.tasks.length);
  // マスの並び：cells はお題IDの並び（FREE のマスは "__free"）。cols×rows のマス目
  const STAMP_FREE = "__free";
  function stampGrid(cfg) {
    const n = cfg.tasks.length, bingo = cfg.mode === "bingo";
    const cols = cfg.cols || Math.max(2, Math.min(5, Math.ceil(Math.sqrt(n + (bingo && cfg.free ? 1 : 0)))));
    const cells = cfg.tasks.map(t => t.id);
    // FREE は「正方形で奇数（3×3・5×5）」かつ「お題がちょうど1マス足りない」ときだけ真ん中に入る
    const free = bingo && cfg.free && cols % 2 === 1 && n + 1 === cols * cols;
    if (free) cells.splice((cols * cols - 1) / 2, 0, STAMP_FREE);
    return { cols, rows: Math.ceil(cells.length / cols), cells, free };
  }
  // そろったライン（たて・よこ・ななめ）。ライン＝cells の番号の配列
  function stampLines(cfg, stamps) {
    const g = stampGrid(cfg), has = i => g.cells[i] === STAMP_FREE || !!(stamps && stamps[g.cells[i]]);
    const L = [], { cols, rows, cells } = g, N = cells.length;
    if (rows < 2 && cols < 2) return { grid: g, lines: [] };
    for (let r = 0; r < rows; r++) { if ((r + 1) * cols > N) break; const a = Array.from({ length: cols }, (_, c) => r * cols + c); L.push(a); }
    for (let c = 0; c < cols; c++) { const a = []; for (let r = 0; r < rows; r++) if (r * cols + c < N) a.push(r * cols + c); if (a.length === rows && rows > 1) L.push(a); }
    if (rows === cols && N === cols * cols) { L.push(Array.from({ length: cols }, (_, i) => i * cols + i)); L.push(Array.from({ length: cols }, (_, i) => i * cols + (cols - 1 - i))); }
    return { grid: g, lines: L.filter(a => a.every(has)), all: L, has };
  }
  // いまの状態：count（押したマス）／lines（そろったライン数）／complete（達成）／full（ぜんぶうめた）
  function stampStatus(cfg, stamps) {
    const count = cfg.tasks.filter(t => stamps && stamps[t.id]).length;
    const ln = stampLines(cfg, stamps), lines = ln.lines.length;
    const bingo = cfg.mode === "bingo";
    const full = cfg.tasks.length > 0 && count >= cfg.tasks.length;
    const complete = bingo ? lines >= cfg.bingoNeed || full : count >= stampNeed(cfg);
    return { count, total: cfg.tasks.length, lines, lineList: ln.lines, grid: ln.grid, bingo, need: bingo ? cfg.bingoNeed : stampNeed(cfg), complete, full };
  }
  async function loadStampCfg() {
    const db = openDb();
    try {
      if (db) { const s = await db.collection("lboard_index").doc(STAMP_DOC).get(); return normStampCfg(s.exists ? s.data() : null); }
      return normStampCfg(JSON.parse(localStorage.getItem("mcc-lb2-" + STAMP_DOC) || "null"));
    } catch (e) { console.warn("スタンプの設定を読めませんでした", e); return normStampCfg(null); }
  }
  async function saveStampCfg(cfg) {
    if (!isAdmin()) throw new Error("スタンプカードの設定は管理者のみです");
    const c = normStampCfg(cfg); c.updatedAt = Date.now();
    const keep = { enabled: c.enabled, title: c.title, start: c.start, end: c.end, need: c.need, cols: c.cols, mode: c.mode, free: c.free, bingoNeed: c.bingoNeed, tasks: c.tasks, post: c.post,
      album: c.album, awardName: c.awardName, awardIcon: c.awardIcon, awardImg: c.awardImg, texts: c.texts, images: c.images, markStyle: c.markStyle, updatedAt: c.updatedAt };
    const db = openDb();
    if (db) await db.collection("lboard_index").doc(STAMP_DOC).set(keep, { merge: true });
    else localStorage.setItem("mcc-lb2-" + STAMP_DOC, JSON.stringify(Object.assign(normStampCfg(JSON.parse(localStorage.getItem("mcc-lb2-" + STAMP_DOC) || "null")), keep)));
    return c;
  }
  async function requestStampTestPost(kind) {
    if (!isAdmin()) throw new Error("この操作は管理者のみです");
    const db = openDb();
    if (!db) throw new Error("Firebase に接続していないため使えません");
    await db.collection("lboard_index").doc(STAMP_DOC).set({ testRequestAt: Date.now(), testKind: kind === "bingo" || kind === "full" ? kind : "both" }, { merge: true });
  }
  function normStampUser(u) {
    u = u || {};
    const stamps = {};
    Object.entries(u.stamps || {}).forEach(([k, v]) => {
      if (!v) return;
      stamps[k] = { at: v.at || 0, game: String(v.game || "").slice(0, 40), with: (Array.isArray(v.with) ? v.with : []).map(String).slice(0, 20), note: String(v.note || "").slice(0, 80) };
    });
    return { name: String(u.name || "—"), avatar: String(u.avatar || ""), stamps, completeAt: u.completeAt || 0, postedAt: u.postedAt || 0,
      fullAt: u.fullAt || 0, fullPostedAt: u.fullPostedAt || 0 };
  }
  async function loadStamps() {
    const db = openDb();
    let raw = null;
    try {
      if (db) { const s = await db.collection("lboard_index").doc(STAMPS_DOC).get(); raw = s.exists ? s.data() : null; }
      else raw = JSON.parse(localStorage.getItem("mcc-lb2-" + STAMPS_DOC) || "null");
    } catch (e) { console.warn("スタンプを読めませんでした", e); }
    const users = {};
    Object.entries((raw && raw.users) || {}).forEach(([id, u]) => { users[id] = normStampUser(u); });
    return { users };
  }
  /* スタンプを押す（本人。管理者はだれのでも）。押したあとコンプリートなら completeAt を書く */
  async function pressStamp(cfg, uid, who, taskId, data) {
    const me = Session.get(), myId = me && me.discord ? "u_" + me.discord.id : "";
    if (uid !== myId && !isAdmin()) throw new Error("自分のカードにだけ押せます");
    if (!/^u_[\w-]+$/.test(uid) || !/^[\w-]{1,24}$/.test(taskId)) throw new Error("IDが正しくありません");
    if (!cfg.tasks.some(t => t.id === taskId)) throw new Error("このお題はありません");
    const today = dayKey();
    if (!isAdmin() && (!cfg.enabled || today < cfg.start || today > cfg.end)) throw new Error("スタンプを押せるのは " + cfg.start + " 〜 " + cfg.end + " です");
    const st = { at: Date.now(), game: String((data && data.game) || "").trim().slice(0, 40),
      with: ((data && data.with) || []).map(String).filter(x => x !== uid).slice(0, 20), note: String((data && data.note) || "").trim().slice(0, 80) };
    const cur = (await loadStamps()).users[uid] || normStampUser(null);
    const before = stampStatus(cfg, cur.stamps);
    const after = Object.assign({}, cur.stamps, { [taskId]: st });
    const S = stampStatus(cfg, after);
    const patch = { name: String((who && who.name) || cur.name || "—"), avatar: String((who && who.avatar) || cur.avatar || ""), stamps: { [taskId]: st } };
    if (S.complete && !cur.completeAt) patch.completeAt = Date.now();
    if (S.full && !cur.fullAt) patch.fullAt = Date.now();
    const db = openDb();
    if (db) await db.collection("lboard_index").doc(STAMPS_DOC).set({ users: { [uid]: patch }, updatedAt: Date.now() }, { merge: true });
    else {
      const raw = JSON.parse(localStorage.getItem("mcc-lb2-" + STAMPS_DOC) || "{}"); raw.users = raw.users || {};
      const u = raw.users[uid] = raw.users[uid] || { stamps: {} };
      Object.assign(u, patch, { stamps: Object.assign({}, u.stamps || {}, patch.stamps) });
      localStorage.setItem("mcc-lb2-" + STAMPS_DOC, JSON.stringify(raw));
    }
    return { count: S.count, lines: S.lines, newLines: Math.max(0, S.lines - before.lines), complete: S.complete,
      justCompleted: !!patch.completeAt, justFull: !!patch.fullAt };
  }
  /* スタンプを消す（本人か管理者）。コンプリートでなくなり、まだお祝いを投稿していなければ completeAt も消す */
  async function removeStamp(cfg, uid, taskId) {
    const me = Session.get(), myId = me && me.discord ? "u_" + me.discord.id : "";
    if (uid !== myId && !isAdmin()) throw new Error("自分のカードのスタンプだけ消せます");
    const cur = (await loadStamps()).users[uid];
    if (!cur || !cur.stamps[taskId]) return;
    const rest = Object.assign({}, cur.stamps); delete rest[taskId];
    const S = stampStatus(cfg, rest);
    const drop = cur.completeAt && !cur.postedAt && !S.complete;
    const dropFull = cur.fullAt && !cur.fullPostedAt && !S.full;
    const db = openDb();
    if (db) {
      const FV = firebase.firestore.FieldValue, P = (...a) => new firebase.firestore.FieldPath(...a);
      const args = [P("users", uid, "stamps", taskId), FV.delete()];
      if (drop) args.push(P("users", uid, "completeAt"), FV.delete());
      if (dropFull) args.push(P("users", uid, "fullAt"), FV.delete());
      await db.collection("lboard_index").doc(STAMPS_DOC).update(...args);
    } else {
      const raw = JSON.parse(localStorage.getItem("mcc-lb2-" + STAMPS_DOC) || "{}");
      const u = raw.users && raw.users[uid]; if (u){ delete u.stamps[taskId]; if (drop) delete u.completeAt; if (dropFull) delete u.fullAt; }
      localStorage.setItem("mcc-lb2-" + STAMPS_DOC, JSON.stringify(raw));
    }
  }

  /* ---- 卒業式の投稿（chc-vc-bot の graduation-poster.js が投稿する） ----
     画像は管理コンソールの画面で作り、lboard_index/gradimg_<番号> に置く（1枚1ドキュメント・1MB未満）。
     lboard_index/gradpost に依頼（request・requestAt）を書くと、Bot が15秒以内に投稿を始める */
  async function saveGradImage(key, dataUrl, name) {
    if (!isAdmin()) throw new Error("この操作は管理者のみです");
    if (!/^gradimg_\d{1,3}$/.test(key)) throw new Error("画像の名前が正しくありません");
    if (String(dataUrl).length > 1000000) throw new Error("画像が大きすぎます（" + Math.round(String(dataUrl).length / 1024) + "KB）");
    const db = openDb();
    if (!db) { localStorage.setItem("mcc-lb2-" + key, "1"); return; }   // 試すとき（Firestore なし）は保存しない
    await db.collection("lboard_index").doc(key).set({ img: String(dataUrl), name: String(name || key).slice(0, 40), at: Date.now() });
  }
  async function requestGradPost(req) {
    if (!isAdmin()) throw new Error("この操作は管理者のみです");
    const at = Date.now();
    const doc = { requestAt: at, request: Object.assign({}, req, { at }), lastResult: "Bot の開始を待っています…", progress: "" };
    const db = openDb();
    if (db) await db.collection("lboard_index").doc("gradpost").set(doc, { merge: true });
    else localStorage.setItem("mcc-lb2-gradpost", JSON.stringify(doc));
    return at;
  }
  async function loadGradPost() {
    const db = openDb();
    try {
      if (db) { const s = await db.collection("lboard_index").doc("gradpost").get(); return s.exists ? s.data() : {}; }
      return JSON.parse(localStorage.getItem("mcc-lb2-gradpost") || "{}");
    } catch (e) { return {}; }
  }
  async function cancelGradPost() {
    if (!isAdmin()) throw new Error("この操作は管理者のみです");
    const db = openDb();
    if (db) await db.collection("lboard_index").doc("gradpost").set({ cancelAt: Date.now() }, { merge: true });
  }

  /* 1人ぶんの卒業証書の中身を、既存データから組み立てる。
       lp      … loadLpData()
       id      … "u_<discordId>"
       album   … normAlbum()
       extra   … { snap, exam, vcUsers, vcComp } （無いものは省略可）
     返り値は表示にも画像づくりにもそのまま使える形。 */
  function albumEntry(lp, id, album, extra) {
    extra = extra || {};
    const m = (lp.members || {})[id] || {};
    const h = (lp.hist || {})[id] || {};
    const S = album.start, E = album.end;
    const keys = Object.keys(h).filter(k => k <= E).sort();
    // 開校時：開始日以前の最後の記録（無ければ期間中の最初の記録）
    const before = keys.filter(k => k <= S);
    const startKey = before.length ? before[before.length - 1] : (keys.find(k => k >= S) || null);
    const endKey = keys.length ? keys[keys.length - 1] : null;
    const series = startKey ? keys.filter(k => k >= startKey).map(k => ({ day: k, v: h[k] })) : [];
    const startAbs = startKey ? h[startKey] : null;
    const endAbs = endKey ? h[endKey] : null;
    // 最新の記録なら、members の実ランク（GM/チャレも区別できる）を使う
    const allKeys = Object.keys(h).sort();
    const isLatest = endKey && endKey === allKeys[allKeys.length - 1] && m.tier;
    /* その日のランク。マスター以上（2800〜）は LP の数字だけではティアが分からないので
         1) その日に記録したティア（htier）  2) いまより LP が多い日は、いまのティア以上なのでいまのティア  3) どちらも無ければマスター */
    const ht = (lp.htier || {})[id] || {};
    const latestAbs = allKeys.length ? h[allKeys[allKeys.length - 1]] : null;
    const apexNow = /^(MASTER|GRANDMASTER|CHALLENGER)$/.test(m.tier || "") ? m.tier : "";
    const rankAt = (k, v) => {
      const r = rankOfAbs(v);
      if (!r || v < 2800) return r;
      const t = ht[k] || (apexNow && latestAbs != null && v >= latestAbs ? apexNow : "MASTER");
      return { tier: t, division: "", lp: Math.round(v - 2800) };
    };
    const endRank = isLatest ? { tier: m.tier, division: m.division || "", lp: m.lp | 0 } : rankAt(endKey, endAbs);
    let peak = null, bestDay = null;
    series.forEach((p, i) => {
      if (!peak || p.v > peak.v) peak = p;
      if (i > 0) {
        const d = p.v - series[i - 1].v;
        if (!bestDay || d > bestDay.delta) bestDay = { day: p.day, delta: d };
      }
    });
    const inPeriod = series.filter(p => p.day >= S);

    // 先生スナップショット（期間中の回だけ）
    let snap = null;
    if (extra.snap) {
      let total = 0, best = 0, n = 0;
      Object.entries(extra.snap.results || {}).forEach(([d, r]) => {
        if (d < S || d > E) return;
        const row = (r.rows || []).find(x => x.id === id);
        if (!row) return;
        n++; total += row.point | 0;
        if (row.rank && (!best || row.rank < best)) best = row.rank;
      });
      if (n) snap = { total, best, n, label: extra.snap.label || "先生スナップショット" };
    }
    const exam = extra.exam && extra.exam.players ? (extra.exam.players[id] || null) : null;
    // チャットで「ありがとう」などを言った回数（感謝ワード）
    const tu = (extra.thanksUsers || []).find(u => "u_" + u.id === id || u.id === id);
    const thanks = tu && tu.count ? tu.count : 0;
    // 合宿期間中の試合数（Worker が毎朝9:00に lboard_index/games へ数える）
    const games = extra.games && typeof extra.games[id] === "number" ? extra.games[id] : null;

    // VC（合計・いちばんいたVC・いっしょに過ごした仲間）
    let vc = null;
    const vu = (extra.vcUsers || []).find(u => "u_" + u.id === id || u.id === id);
    const comp = extra.vcComp && extra.vcComp.byUser ? (extra.vcComp.byUser[id] || {}) : {};
    const mates = Object.entries(comp).map(([oid, sec]) => ({ id: oid, seconds: sec }))
      .filter(x => x.seconds >= 60 && x.id !== id)
      .sort((a, b) => b.seconds - a.seconds).slice(0, 5);
    if (vu || mates.length) {
      vc = {
        seconds: vu ? vu.seconds : 0,
        topChannel: vu && vu.byChannel && vu.byChannel[0] ? vu.byChannel[0] : null,
        mates
      };
    }

    return {
      id, name: m.name || "—", avatar: m.avatar || "", riotId: m.riotId || "",
      roles: rolesOf(m),
      start: startAbs != null ? { day: startKey, abs: startAbs, rank: rankAt(startKey, startAbs) } : null,
      end: endAbs != null ? { day: endKey, abs: endAbs, rank: endRank } : null,
      gain: (startAbs != null && endAbs != null) ? endAbs - startAbs : null,
      peak: peak ? { day: peak.day, abs: peak.v, rank: peak.day === endKey ? endRank : rankAt(peak.day, peak.v) } : null,
      bestDay: bestDay && bestDay.delta > 0 ? bestDay : null,
      days: inPeriod.length,
      series,
      snap, exam, vc, thanks, games,
      comment: (album.comments || {})[id] || "",
      // この人がもらった特別賞（表示するかどうかは album.awardsOpen で決める）
      awards: (album.awards || []).filter(a => (a.winners || []).indexOf(id) >= 0)
    };
  }

  /* =============================================================
     入学許可書（admission.html）

     保存先: lboard_index/admission
       { enabled, date, term, body, tag, post, shareUrl, updatedAt }

     ・生徒ひとりずつに、入学許可書の画像を作って X に投稿してもらう
     ・post は X に投稿する文面。{name} {rank} {no} {date} が使える
     ・学籍番号は、メンバー名簿（lboard_index/members）に登録された順
     ============================================================= */

  /* =============================================================
     寄せ書き
       lboard_index/yosegaki … { msgs: { "<宛先ID>__<書いた人ID>": { to, from, text, color, at } } }
     宛先1人につき、書く人1人1枚（書き直すと上書き・空で保存すると消える）。
     生徒が自分の分だけ書き込む（profile_cards と同じ、merge で1件ずつ）。
     読めるのは卒業証書を公開してから（画面側で隠す）。
     ============================================================= */
  const YOSE_DOC = "yosegaki";
  const YOSE_LS_KEY = "mcc-lb2-yosegaki";
  const YOSE_MAX = 140;
  // ふせんの色（紙に描いても読めるよう、どれも明るめ）
  const YOSE_COLORS = ["#FFF1A8", "#FFD6DF", "#CDEBFF", "#D7F2CF", "#E6DAFF", "#FFE0BF"];
  function normYose(raw) {
    const out = {};
    Object.entries((raw && raw.msgs) || {}).forEach(([k, m]) => {
      if (!m || !m.to || !m.from) return;
      const text = String(m.text || "").trim().slice(0, YOSE_MAX);
      if (!text) return;
      out[k] = { key: k, to: String(m.to), from: String(m.from), text,
        color: Math.abs(m.color | 0) % YOSE_COLORS.length, at: m.at || 0 };
    });
    return out;
  }
  async function loadYosegaki() {
    try {
      const db = openDb();
      if (db) {
        const snap = await db.collection("lboard_index").doc(YOSE_DOC).get();
        return normYose(snap.exists ? snap.data() : null);
      }
      return normYose(JSON.parse(localStorage.getItem(YOSE_LS_KEY) || "null"));
    } catch (e) { console.warn("寄せ書きの読み込みに失敗", e); throw e; }
  }
  async function deleteYoseKey(key) {
    const db = openDb();
    if (db) {
      const ref = db.collection("lboard_index").doc(YOSE_DOC);
      try { await ref.update({ ["msgs." + key]: firebase.firestore.FieldValue.delete(), updatedAt: Date.now() }); }
      catch (e) { if (!/not-found|No document/i.test(String(e.code || e.message))) throw e; }
    } else {
      const raw = JSON.parse(localStorage.getItem(YOSE_LS_KEY) || "null") || { msgs: {} };
      delete raw.msgs[key];
      localStorage.setItem(YOSE_LS_KEY, JSON.stringify(raw));
    }
  }
  /* ログイン中の本人として、to さんへの寄せ書きを書く（text が空なら消す） */
  async function saveYosegaki(to, text, color) {
    const se = Session.get();
    if (!se || !se.discord || !se.discord.id) throw new Error("ログインしてから書いてください");
    const from = "u_" + se.discord.id;
    to = String(to || "");
    if (!/^u_\d+$/.test(to)) throw new Error("宛先が正しくありません");
    if (to === from) throw new Error("自分あてには書けません");
    const key = to + "__" + from;
    text = String(text || "").trim().slice(0, YOSE_MAX);
    if (!text) { await deleteYoseKey(key); return null; }
    const msg = { to, from, text, color: Math.abs(color | 0) % YOSE_COLORS.length, at: Date.now() };
    const db = openDb();
    if (db) {
      await db.collection("lboard_index").doc(YOSE_DOC)
        .set({ msgs: { [key]: msg }, updatedAt: Date.now() }, { merge: true });
    } else {
      const raw = JSON.parse(localStorage.getItem(YOSE_LS_KEY) || "null") || { msgs: {} };
      raw.msgs = raw.msgs || {};
      raw.msgs[key] = msg;
      localStorage.setItem(YOSE_LS_KEY, JSON.stringify(raw));
    }
    return Object.assign({ key }, msg);
  }
  /* 管理者：不適切な寄せ書きを消す */
  async function removeYosegaki(key) {
    if (!isAdmin()) throw new Error("寄せ書きの削除は管理者のみです");
    await deleteYoseKey(String(key || ""));
  }

  const ADM_DOC = "admission";
  const ADM_LS_KEY = "mcc-lb2-admission";
  function defaultAdmission() {
    return {
      enabled: true,
      homeBtn: true,            // HOMEのプロフィールの右に「入学許可書を開く」を出す
      teacherRoleIds: [],       // 講師（先生）のロール。空なら名前に「先生」「講師」が入っているロール
      date: "2026-10-25",
      term: "TFT合宿　SET18",   // 入学許可書のアイコンの下に印字する文字（空欄なら出さない）
      body: "あなたを本校の生徒として\n入学を許可します",
      tag: "TFT合宿",          // 画像の下に入るハッシュタグ（# は付けない）
      /* 講師用（講師任命書） */
      tTitle: "講師任命書",
      tBody: "あなたを本校の講師に\n任命します",
      tPost: "クラウドハッシュテイル校の講師に就任しました🎓\n生徒のみんなと一緒に高め合います！\n#TFT合宿",
      // 担当の生徒がまだ決まっていないときに出す文字
      tTbd: "お楽しみに",
      post: "クラウドハッシュテイル校に入学しました🎓\n入学時のランクは {rank}。ここから一緒に高め合います！\n#TFT合宿",
      shareUrl: "",
      updatedAt: 0
    };
  }
  function normAdmission(raw) {
    const d = defaultAdmission();
    raw = raw || {};
    const url = String(raw.shareUrl || "").trim();
    return {
      enabled: raw.enabled !== false,
      homeBtn: raw.homeBtn !== false,
      teacherRoleIds: (Array.isArray(raw.teacherRoleIds) ? raw.teacherRoleIds : []).map(x => String(x).trim()).filter(Boolean).slice(0, 20),
      date: /^\d{4}-\d{2}-\d{2}$/.test(String(raw.date || "")) ? String(raw.date) : d.date,
      term: String(raw.term == null ? d.term : raw.term).trim().slice(0, 20),
      body: String(raw.body == null ? d.body : raw.body).slice(0, 120),
      tag: String(raw.tag == null ? d.tag : raw.tag).trim().replace(/^[#＃]+/, "").slice(0, 30),
      tTitle: String(raw.tTitle || "").trim().slice(0, 12) || d.tTitle,
      tBody: String(raw.tBody == null ? d.tBody : raw.tBody).slice(0, 120),
      tPost: String(raw.tPost == null ? d.tPost : raw.tPost).slice(0, 280),
      tTbd: String(raw.tTbd == null ? d.tTbd : raw.tTbd).trim().slice(0, 20) || d.tTbd,
      post: String(raw.post == null ? d.post : raw.post).slice(0, 280),
      shareUrl: /^https?:\/\//i.test(url) ? url.slice(0, 300) : "",
      updatedAt: raw.updatedAt || 0
    };
  }
  async function loadAdmission() {
    try {
      const db = openDb();
      if (db) {
        const snap = await db.collection("lboard_index").doc(ADM_DOC).get();
        if (snap.exists) return normAdmission(snap.data());
      } else {
        const raw = localStorage.getItem(ADM_LS_KEY);
        if (raw) return normAdmission(JSON.parse(raw));
      }
    } catch (e) { console.warn("入学許可書の設定の読み込みに失敗", e); }
    const a = normAdmission(null);
    a.isDefault = true;
    return a;
  }
  async function saveAdmission(cfg) {
    if (!isAdmin()) throw new Error("入学許可書の設定は管理者のみです");
    const a = normAdmission(cfg);
    a.updatedAt = Date.now();
    const db = openDb();
    try {
      if (db) await db.collection("lboard_index").doc(ADM_DOC).set(a);
      else localStorage.setItem(ADM_LS_KEY, JSON.stringify(a));
    } catch (e) {
      throw new Error("入学許可書の設定を保存できませんでした（" + (e.code || e.message) + "）");
    }
    return a;
  }
  /* 講師かどうか。
       roleIds … 管理コンソール →「入学許可書」で選んだ「講師（先生）のロール」（loadAdmission().teacherRoleIds）
                 未選択のときは、名前に「先生」「講師」が入っているロールを講師のロールとみなす
       who     … 名簿（members）か LP名簿の1人ぶん、またはセッションの discord（roles を持っているもの） */
  function isTeacherOf(who, roleIds) {
    if (!who) return false;
    const ids = (roleIds || []).map(String).filter(Boolean);
    const rs = rolesOf(who);
    if (ids.length) return rs.some(r => ids.indexOf(String(r.id)) >= 0);
    return rs.some(r => /先生|講師/.test(r.name || ""));
  }
  // 講師のロール（入学許可書の設定から）
  async function loadTeacherRoleIds() {
    try { return (await loadAdmission()).teacherRoleIds || []; } catch (e) { return []; }
  }
  /* 学籍番号：名簿に登録された順（運営は除く）。{ "u_…": 1, … } */
  function studentNumbers(members) {
    const list = Object.values(members || {}).filter(isParticipant)
      .sort((a, b) => ((a.joinedAt || 0) - (b.joinedAt || 0)) || String(a.id).localeCompare(String(b.id)));
    const out = {};
    list.forEach((m, i) => { out[m.id] = i + 1; });
    return out;
  }
  /* 入学時のランク：入学日以前の最後の記録。無ければ最初の記録、それも無ければ今のランク */
  /* 入学時（講師は着任時）のランク
     ・入学日（例 10/25）の 23:45 の記録ができるまで … いまのランク（毎晩の集計・手動集計で変わる）
     ・その記録ができたあと                       … 入学日の記録で固定
     入学日に記録が無い人は、入学日より前の最後の記録 → それも無ければ入学日より後の最初の記録。 */
  function admissionRank(lp, id, date, fallback) {
    const h = ((lp && lp.hist) || {})[id] || {};
    const keys = Object.keys(h).sort();
    const m = ((lp && lp.members) || {})[id] || {};
    const now = () => latestRankOf(id, m.tier ? { tier: m.tier, division: m.division || "", lp: m.lp | 0 } : (fallback || null));
    const fixed = date && (h[date] != null || dayKey() > date);   // 入学日の記録ができた（または入学日を過ぎた）
    if (!fixed) return now();
    if (h[date] != null) return rankOfAbs(h[date]);
    const le = keys.filter(k => k <= date), ge = keys.filter(k => k > date);
    const k = le.length ? le[le.length - 1] : ge[0];
    return k != null ? rankOfAbs(h[k]) : now();
  }

  /* =============================================================
     Discord へ投げるメッセージの文面

     保存先: lboard_index/messages
       { promote:{head,line,foot}, schedule:{...}, snapshot:{...}, final:{...} }

     組み立て方はどれも同じ:
        head
        line × 件数
        （空行）foot
     head / foot は空にすればその行ごと出ません。

     {◯◯} は差し込み。使える名前は MSG_VARS を見てください。
     Worker 側にも同じ差し込み処理が入っています（fillW）。
     ★ 新しくDiscordへ投げるものを作るときは、必ずここに文面を足して
        管理コンソールから編集できるようにすること。
     ============================================================= */
  const MSG_KEYS = ["promote", "schedule", "snapshot", "final", "risingTotal", "risingDaily"];

  const RISING_VARS = {
    head: [["md", "集計した日 10/26"], ["wd", "曜日"], ["date", "2026-10-26"], ["base", "スタートの日 10/25"], ["n", "画像の人数"]],
    line: [["medal", "🥇🥈🥉"], ["rank", "順位"], ["name", "名前"], ["gain", "伸びたLP"], ["rankLabel", "🛡 MASTER 120LP"]],
    foot: [["md", "集計した日"], ["n", "画像の人数"]]
  };
  const MSG_META = {
    risingTotal: {
      name: "急上昇（スタートからの伸び）・画像つき",
      where: "連絡事項",
      when: "毎日23:50（その日23:45の集計のあと）。Bot（chc-vc-bot）が画像を添付して投稿。本文の明細は上位3人",
      vars: RISING_VARS
    },
    risingDaily: {
      name: "急上昇（1日の伸び）・画像つき",
      where: "連絡事項",
      when: "毎日23:50（その日23:45の集計のあと）。Bot（chc-vc-bot）が画像を添付して投稿。本文の明細は上位3人",
      vars: RISING_VARS
    },
    promote: {
      name: "ランクアップのお祝い",
      where: "連絡事項",
      when: "毎日23:45の集計でティアが上がった人がいたとき",
      vars: {
        head: [["count", "人数"]],
        line: [["emoji", "新ティアの絵文字"], ["name", "名前"], ["from", "前のティア"],
               ["to", "新しいティア"], ["rankLabel", "🛡 MASTER 135LP"],
               ["division", "ディビジョン"], ["lp", "LP"]],
        foot: [["count", "人数"]]
      }
    },
    schedule: {
      name: "きょうの予定",
      where: "連絡事項",
      when: "毎朝9:00（予定がある日だけ）",
      vars: {
        head: [["md", "10/25"], ["wd", "曜日"], ["date", "2026-10-25"],
               ["title", "予定表のタイトル"], ["count", "件数"]],
        line: [["mark", "⭐ または ・"], ["name", "予定の名前"], ["note", "メモ（あれば頭に空白つき）"]],
        foot: [["count", "件数"]]
      }
    },
    snapshot: {
      name: "先生スナップショットの結果",
      where: "連絡事項",
      when: "実施日の23:45",
      vars: {
        head: [["label", "呼び名"], ["maru", "①②…"], ["round", "回数"],
               ["md", "10/31"], ["date", "2026-10-31"],
               ["time", "実行した時刻 23:45"]],
        line: [["medal", "🥇🥈🥉"], ["rank", "順位"], ["name", "名前"],
               ["rankLabel", "🛡 MASTER 120LP（アイコンつき）"], ["point", "ポイント"]],
        foot: [["label", "呼び名"], ["maru", "①②…"]]
      }
    },
    final: {
      name: "代表先生の表彰",
      where: "連絡事項",
      when: "最終回の23:45（結果のすぐあと）",
      vars: {
        head: [["title", "表彰の名前"], ["label", "呼び名"], ["rounds", "全体の回数"], ["n", "選ばれる人数"],
               ["md", "10/31"], ["time", "実行した時刻 23:45"]],
        line: [["medal", "🥇🥈🥉"], ["rank", "順位"], ["name", "名前"],
               ["total", "合計ポイント"], ["detail", "（①4pt + ②3pt）"]],
        foot: [["title", "表彰の名前"], ["n", "人数"]]
      }
    }
  };

  function defaultMessages() {
    return {
      promote: {
        head: "🎊 **ランクアップのお知らせ** 🎊",
        line: "{emoji} **{name}** さんが **{to}** に昇格しました！（{from} → {to}）",
        foot: "おめでとうございます！"
      },
      schedule: {
        head: "🗓 **きょう {md}（{wd}）の予定**　― {title}",
        line: "{mark} **{name}**{note}",
        foot: "みなさん参加おまちしています！"
      },
      snapshot: {
        head: "📸 **{label}{maru}**　{md} {time} 時点",
        line: "{medal} **{rank}位　{name}**　{rankLabel}　**+{point}pt**",
        foot: "おつかれさまでした！"
      },
      risingTotal: {
        head: "📈 **急上昇プレイヤー**　スタート（{base}）から {md} までの伸び",
        line: "{medal} **{name}**　**+{gain}LP**　{rankLabel}",
        foot: "この調子で、みんなでランクを上げていこう！"
      },
      risingDaily: {
        head: "🔥 **{md}（{wd}）の1日の伸び**",
        line: "{medal} **{name}**　**+{gain}LP**　{rankLabel}",
        foot: ""
      },
      final: {
        head: "🏆 **{title} 決定！** 🏆\n{rounds}回の{label}の合計ポイントで、{title}{n}名が決まりました。",
        line: "{medal} **{name}**　**{total}pt**{detail}",
        foot: "おめでとうございます！ 代表としてよろしくお願いします 🎉"
      },
      updatedAt: 0
    };
  }

  function normMessages(raw) {
    raw = raw || {};
    const d = defaultMessages();
    /* ★ 投稿先は「連絡事項」の1つだけ。談話室への投稿は廃止しました。
       古い設定に channels.○○ = "chat" が残っていても、すべて連絡事項に揃えます。 */
    const out = { updatedAt: raw.updatedAt || 0, channels: {} };
    MSG_KEYS.forEach(k => {
      const a = raw[k] || {};
      out[k] = {
        head: typeof a.head === "string" ? a.head : d[k].head,
        line: (typeof a.line === "string" && a.line.trim()) ? a.line : d[k].line,
        foot: typeof a.foot === "string" ? a.foot : d[k].foot,
        // この日まで投稿しない（その日を含む・日本時間）。空なら止めない
        pause: /^\d{4}-\d{2}-\d{2}$/.test(a.pause || "") ? a.pause : ""
      };
      out.channels[k] = "notice";
    });
    return out;
  }
  /* 投稿先は連絡事項のみ（管理画面の表示用） */
  const MSG_CHANNELS = [
    { id: "notice", name: "連絡事項", note: "DISCORD_SCHEDULE_CHANNEL_ID" }
  ];
  function channelName() { return "連絡事項"; }

  /* 急上昇の画像投稿（chc-vc-bot の rising-poster.js）の設定と状態
       lboard_index/rising { enabled, total, daily, top, requestAt, requestDay,   ← 管理画面が書く
                             lastDay, lastAt, lastResult, handledAt }              ← Bot が書く */
  function normRising(raw) {
    raw = raw || {};
    return { enabled: raw.enabled !== false, total: raw.total !== false, daily: raw.daily !== false,
      top: Math.max(1, Math.min(10, raw.top | 0 || 6)),
      requestAt: raw.requestAt || 0, handledAt: raw.handledAt || 0,
      lastDay: raw.lastDay || "", lastAt: raw.lastAt || 0, lastResult: raw.lastResult || "" };
  }
  async function loadRising() {
    const db = openDb();
    if (!db) return normRising(null);
    const snap = await db.collection("lboard_index").doc("rising").get();
    return normRising(snap.exists ? snap.data() : null);
  }
  async function saveRising(c) {
    if (!isAdmin()) throw new Error("この操作は管理者のみです");
    const db = openDb();
    if (!db) throw new Error("Firebase に接続していないため保存できません");
    const n = normRising(c);
    await db.collection("lboard_index").doc("rising").set({ enabled: n.enabled, total: n.total, daily: n.daily, top: n.top }, { merge: true });
    return n;
  }
  /* 自動投稿のスイッチ（lboard_index/autopost）。Worker と Bot がこれを見て、オフの自動投稿は出さない
     （管理画面の「今すぐ投稿」「テスト投稿」はオフでも出る）。保存が無いときは下の既定 */
  const AUTOPOST_DEFAULT = { rankup: true, daily: true, total: false, schedule: false, snapshot: false, stamp: false };
  const AUTOPOST_META = [
    { k: "rankup",   name: "🎊 ランクアップ",            note: "毎晩23:45の集計で、ティアが上がった人" },
    { k: "daily",    name: "📈 今日の急上昇（1日の爆盛り）", note: "毎晩23:50、その日に伸びた人の画像" },
    { k: "total",    name: "🚀 急上昇プレイヤー（スタートから）", note: "毎晩23:50、基準日からの伸びの画像" },
    { k: "schedule", name: "🗓 きょうの予定",            note: "毎朝9:00、予定表にその日の予定があるとき" },
    { k: "snapshot", name: "📸 先生スナップショット",     note: "実施日の23:45の結果と表彰" },
    { k: "stamp",    name: "🎫 スタンプカードのお祝い",    note: "ビンゴ・コンプリートした人" }
  ];
  function normAutoPost(raw) {
    const o = {};
    Object.keys(AUTOPOST_DEFAULT).forEach(k => { o[k] = raw && typeof raw[k] === "boolean" ? raw[k] : AUTOPOST_DEFAULT[k]; });
    o.saved = !!raw;
    return o;
  }
  async function loadAutoPost() {
    const db = openDb();
    if (!db) return normAutoPost(null);
    const snap = await db.collection("lboard_index").doc("autopost").get();
    return normAutoPost(snap.exists ? snap.data() : null);
  }
  async function saveAutoPost(c) {
    if (!isAdmin()) throw new Error("この操作は管理者のみです");
    const db = openDb();
    if (!db) throw new Error("Firebase に接続していないため保存できません");
    const n = normAutoPost(c), w = { updatedAt: Date.now() };
    Object.keys(AUTOPOST_DEFAULT).forEach(k => { w[k] = n[k]; });
    await db.collection("lboard_index").doc("autopost").set(w);
    return normAutoPost(w);
  }
  // 「今すぐ投稿」：Bot が1分以内に拾って投稿する（一時停止は無視）
  async function requestRisingPost(day, dummy) {
    if (!isAdmin()) throw new Error("この操作は管理者のみです");
    const db = openDb();
    if (!db) throw new Error("Firebase に接続していないため使えません");
    await db.collection("lboard_index").doc("rising").set({ requestAt: Date.now(), requestDay: day || "", requestDummy: !!dummy }, { merge: true });
  }

  async function loadMessages() {
    try {
      const db = openDb();
      if (db) {
        const snap = await db.collection("lboard_index").doc("messages").get();
        if (snap.exists) return normMessages(snap.data());
      } else {
        const raw = localStorage.getItem("mcc-lb2-messages");
        if (raw) return normMessages(JSON.parse(raw));
      }
    } catch (e) { console.warn("メッセージ文面の読み込みに失敗", e); }
    const d = normMessages(defaultMessages());
    d.isDefault = true;
    return d;
  }

  async function saveMessages(msgs) {
    if (!isAdmin()) throw new Error("文面の編集は管理者のみです");
    const m = normMessages(msgs);
    m.updatedAt = Date.now();
    const db = openDb();
    try {
      if (db) await db.collection("lboard_index").doc("messages").set(m);
      else localStorage.setItem("mcc-lb2-messages", JSON.stringify(m));
    } catch (e) {
      throw new Error("文面を保存できませんでした（" + (e.code || e.message) + "）");
    }
    return m;
  }

  /* {name} を差し替える。Worker 側の fillW と同じ動き。 */
  function fillTemplate(tpl, vars) {
    return String(tpl == null ? "" : tpl).replace(/\{(\w+)\}/g, (m, k) =>
      (vars && vars[k] != null) ? String(vars[k]) : "");
  }
  /* head + 明細 + foot を1通にまとめる */
  function buildMessage(tpl, headVars, rows) {
    const head = fillTemplate(tpl.head, headVars).trim();
    const body = (rows || []).map(v => fillTemplate(tpl.line, v)).join("\n");
    const foot = fillTemplate(tpl.foot, headVars).trim();
    let out = "";
    if (head) out += head + "\n";
    out += body;
    if (foot) out += "\n\n" + foot;
    return out.trim();
  }

  /* 管理画面のプレビュー用のサンプル */
  function sampleMessageVars(key) {
    if (key === "risingTotal" || key === "risingDaily") return {
      head: { md: "10/26", wd: "月", date: "2026-10-26", base: "10/25", n: 6 },
      rows: [
        { medal: "🥇", rank: 1, name: "くまだ", gain: 172, rankLabel: "EMERALD IV 20LP" },
        { medal: "🥈", rank: 2, name: "みーろ", gain: 163, rankLabel: "EMERALD II 0LP" },
        { medal: "🥉", rank: 3, name: "ばけつ", gain: 154, rankLabel: "MASTER 393LP" }
      ]
    };
    if (key === "promote") return {
      head: { count: 2 },
      rows: [
        { emoji: "💠", name: "もと先生", from: "EMERALD", to: "DIAMOND", division: "IV", lp: 12,
          rankLabel: "DIAMOND IV 12LP" },
        { emoji: "👑", name: "すいちゃん", from: "DIAMOND", to: "MASTER", division: "", lp: 5,
          rankLabel: "MASTER 5LP" }
      ]
    };
    if (key === "schedule") return {
      head: { md: "10/25", wd: "日", date: "2026-10-25", title: "クラウドハッシュテイル校　スケジュール表", count: 2 },
      rows: [
        { mark: "⭐", name: "開校式", note: "　21:00集合" },
        { mark: "・", name: "校内イベント 〜謎解き〜", note: "" }
      ]
    };
    if (key === "snapshot") return {
      head: { label: "先生スナップショット", maru: "①", round: 1, md: "10/31", date: "2026-10-31", time: "23:45" },
      rows: [
        { medal: "🥇", rank: 1, name: "あ先生", rankLabel: "MASTER 120LP", point: 4 },
        { medal: "🥈", rank: 2, name: "い先生", rankLabel: "DIAMOND I 40LP", point: 3 },
        { medal: "🥉", rank: 3, name: "う先生", rankLabel: "DIAMOND III 10LP", point: 2 },
        { medal: "4️⃣", rank: 4, name: "え先生", rankLabel: "EMERALD I 80LP", point: 1 }
      ]
    };
    return {
      head: { title: "代表先生", label: "先生スナップショット", rounds: 2, n: 4, md: "10/31", time: "23:45" },
      rows: [
        { medal: "🥇", rank: 1, name: "い先生", total: 7, detail: "（①3pt + ②4pt）" },
        { medal: "🥈", rank: 2, name: "あ先生", total: 7, detail: "（①4pt + ②3pt）" },
        { medal: "🥉", rank: 3, name: "う先生", total: 3, detail: "（①2pt + ②1pt）" },
        { medal: "4️⃣", rank: 4, name: "お先生", total: 2, detail: "（②2pt）" }
      ]
    };
  }

  /* =============================================================
     集計・ヘルパー
     ============================================================= */
  function playerById(state, id) { return state.roster.find(p => p.id === id) || null; }
  function nameOf(state, id) { const p = playerById(state, id); return p ? p.name : "—"; }
  function avatarOf(state, id) { const p = playerById(state, id); return (p && p.discord && p.discord.avatar) || ""; }
  function hasRole(p, roleId) { return !!(p && Array.isArray(p.roles) && p.roles.some(r => r && r.id === roleId)); }

  // ボード上の全ロール一覧（pinnedOrder → position順）
  function rosterRoles(state) {
    const map = new Map();
    participants(state).forEach(p => (p.roles || []).forEach(r => {
      if (r && r.id && !map.has(r.id)) map.set(r.id, { id: r.id, name: r.name || r.id, color: r.color || 0, count: 0 });
    }));
    participants(state).forEach(p => (p.roles || []).forEach(r => {
      if (r && r.id && map.has(r.id)) map.get(r.id).count++;
    }));
    const pinned = ((CFG.roles || {}).pinnedOrder) || [];
    return [...map.values()].sort((a, b) => {
      const pa = pinned.indexOf(a.id), pb = pinned.indexOf(b.id);
      if (pa !== -1 || pb !== -1) return (pa === -1 ? 999 : pa) - (pb === -1 ? 999 : pb);
      return a.name.localeCompare(b.name, "ja");
    });
  }
  /* Worker からロール一覧が取れないときの代替カタログ。
     ログイン中の本人が持つロール（名前つき）＋ すでに選択済みのID ＋ roster にいる人のロール
     を寄せ集める。Bot 未設定でも公開範囲の設定だけは進められるようにするための逃げ道。 */
  function fallbackRoleCatalog(session, extraIds, state) {
    const map = new Map();
    const put = r => {
      if (!r || !r.id) return;
      const id = String(r.id);
      const prev = map.get(id);
      // 名前が分かっているものを優先して残す
      if (!prev || (prev.name === id && r.name)) {
        map.set(id, { id, name: r.name || id, color: r.color || 0 });
      }
    };
    const s = session || Session.get();
    ((s && s.discord && s.discord.roles) || []).forEach(put);
    if (state && Array.isArray(state.roster)) {
      state.roster.forEach(p => (p.roles || []).forEach(put));
    }
    (extraIds || []).forEach(id => put({ id: String(id), name: null, color: 0 }));
    return [...map.values()].sort((a, b) => a.name.localeCompare(b.name, "ja"));
  }

  function roleColorCss(color) {
    if (!color) return "var(--muted)";
    return "#" + Number(color).toString(16).padStart(6, "0");
  }

  function isPresent(state, matchIdx, pid) {
    const p = playerById(state, pid);
    if (!isParticipant(p)) return false;          // 運営ロールの人は参加扱いにしない
    const mt = state.matches[matchIdx];
    if (!mt) return true;
    const uid = isDouble(state) ? (teamOfPlayer(state, pid) || {}).id : pid;
    if (!uid) return false;                       // ダブルアップでペアが未設定
    return !Array.isArray(mt.present) ? true : mt.present.includes(uid);
  }
  // この試合に出る選手のID（ダブルアップでは参加チームの2人ぶん）
  function presentList(state, matchIdx) {
    const mt = state.matches[matchIdx];
    if (!mt) return [];
    if (isDouble(state)) {
      const ids = presentUnits(state, matchIdx);
      const out = [];
      ids.forEach(uid => teamMembers(state, uid).forEach(p => out.push(p.id)));
      return out;
    }
    const pool = participants(state);
    const set = new Set(!Array.isArray(mt.present) ? pool.map(p => p.id) : mt.present);
    return pool.filter(p => set.has(p.id)).map(p => p.id);
  }
  /* ★ この試合に出るユニットのID（ソロ=選手ID / ダブルアップ=チームID）。
     席に並べるのはこちら。 */
  function presentUnits(state, matchIdx) {
    const mt = state.matches[matchIdx];
    if (!mt) return [];
    const pool = unitsOf(state);
    const set = new Set(!Array.isArray(mt.present) ? pool : mt.present);
    return pool.filter(id => set.has(id));
  }

  /* 卓の順位。pid はユニットID（ソロ=選手 / ダブルアップ=チーム）。
     ダブルアップのときは members に2人ぶんの選手が入ります。 */
  function tableStandings(state, matchIdx, tableIdx) {
    const tb = state.matches[matchIdx].tables[tableIdx];
    const rows = [];
    tb.seats.forEach(uid => {
      if (!uid) return;
      const rank = tb.placements[uid] || null;
      rows.push({
        pid: uid, id: uid,
        name: unitName(state, uid),
        members: isDouble(state) ? teamMembers(state, uid) : [],
        rank, points: pointsFor(state.mode, rank)
      });
    });
    rows.sort((a, b) => (a.rank || 99) - (b.rank || 99));
    return { mode: state.mode, rows };
  }

  /* 全体順位。ダブルアップでは「チームの累計pt」になります
     （ポイントは人ではなくチームに付く、という決めごとのため）。 */
  function overallStandings(state) {
    const totals = {};
    const dbl = isDouble(state);
    unitsOf(state).forEach(uid => {
      totals[uid] = {
        pid: uid, id: uid, name: unitName(state, uid),
        members: dbl ? teamMembers(state, uid) : [],
        points: 0, games: 0
      };
    });
    state.matches.forEach(mt => mt.tables.forEach(tb => {
      tb.seats.forEach(uid => {
        if (!uid || !totals[uid]) return;
        const rank = tb.placements[uid];
        if (rank) { totals[uid].points += pointsFor(state.mode, rank); totals[uid].games += 1; }
      });
    }));
    const rows = Object.values(totals).filter(r => r.games > 0 || r.points > 0);
    const list = rows.length ? rows : Object.values(totals);
    list.sort((a, b) => b.points - a.points || b.games - a.games || a.name.localeCompare(b.name, "ja"));
    return list;
  }

  /* =============================================================
     Riot / Discord API（Worker 経由）
     ============================================================= */
  async function workerGet(path, params) {
    const cfg = effCfg();
    if (!cfg.workerUrl) throw new Error("Worker URL が未設定です（config.js または管理コンソール）");
    const u = new URL(cfg.workerUrl.replace(/\/$/, "") + path);
    Object.entries(params || {}).forEach(([k, v]) => u.searchParams.set(k, v));
    const res = await fetch(u.toString());
    if (!res.ok) {
      const t = await res.text().catch(() => "");
      throw new Error("API " + res.status + " " + t.slice(0, 160));
    }
    return res.json();
  }

  const Riot = {
    enabled() { return !!effCfg().workerUrl; },

    parseRiotId(riotId) {
      const m = (riotId || "").split("#");
      if (m.length !== 2 || !m[0].trim() || !m[1].trim()) throw new Error("Riot IDは Name#TAG 形式で入力してください");
      return { gameName: m[0].trim(), tagLine: m[1].trim() };
    },
    async account(gameName, tagLine) {
      return workerGet("/account", { gameName, tagLine, region: effCfg().region });
    },
    // TFTランク（RANKED_TFTを優先。無ければ他キューか null）
    // LoL のランク（ソロ/デュオ → フレックスの順）。ランクなしは null
    async lolRank(puuid) {
      const entries = await workerGet("/lol-rank", { puuid, platform: effCfg().platform });
      if (!Array.isArray(entries) || !entries.length) return null;
      const e = entries.find(x => x.queueType === "RANKED_SOLO_5x5") || entries.find(x => x.queueType === "RANKED_FLEX_SR") || entries[0];
      if (!e || !e.tier) return null;
      return { queue: e.queueType === "RANKED_FLEX_SR" ? "flex" : "solo", tier: e.tier, division: e.rank || "", lp: e.leaguePoints | 0,
        wins: e.wins || 0, losses: e.losses || 0 };
    },
    async rank(puuid) {
      const entries = await workerGet("/rank", { puuid, platform: effCfg().platform });
      if (!Array.isArray(entries) || !entries.length) return null;
      const pickQ = q => entries.find(e => e.queueType === q);
      const e = pickQ("RANKED_TFT") || pickQ("RANKED_TFT_DOUBLE_UP") || entries[0];
      if (!e) return null;
      return {
        queue: e.queueType || "",
        tier: e.tier || (e.ratedTier ? "RATED" : ""),   // ハイパーロール等はratedTier
        division: e.rank || "",
        lp: e.leaguePoints != null ? e.leaguePoints : (e.ratedRating != null ? e.ratedRating : 0),
        wins: e.wins || 0, losses: e.losses || 0
      };
    },
    // Riot ID → { gameName, tagLine, puuid, rank }
    async lookup(riotId) {
      const { gameName, tagLine } = this.parseRiotId(riotId);
      const acc = await this.account(gameName, tagLine);
      let rank = null;
      try { rank = await this.rank(acc.puuid); } catch (e) { console.warn("rank fetch failed", e); }
      return { gameName: acc.gameName || gameName, tagLine: acc.tagLine || tagLine, puuid: acc.puuid, rank };
    },
    async recentMatches(puuid, count) {
      return workerGet("/matches", { puuid, count: count || 20, region: effCfg().region });
    },
    async match(matchId) {
      return workerGet("/match", { matchId, region: effCfg().region });
    },

    /* 卓のメンバーを含む直近マッチを探して順位を返す。
       ★ 8人が全員このコミュニティの人とは限らないので、「全員揃ったマッチ」ではなく
         「最も多く一致したマッチ」を採用する。最低 min 人（既定2人）一致すればよい。

       players: [{pid, puuid}]（puuid未登録の人は最初から除外）
       opts: { min: 最低一致人数, count: 1人あたり見る試合数, budget: 詳細取得の上限 }
       戻り値: { matchId, placements:{pid:rank}, matched, total, missingPids } or null */
    /* 卓の順位を Riot の履歴から拾う。

       players = [{ pid, puuid }]                     … 個人戦
                 [{ pid, puuids:[puuid, puuid] }]     … ダブルアップ（pid はチームID）

       opts.mode === "doubleup" のときは、
         ・ダブルアップの試合（tft_game_type === "pairs"）だけを見る
         ・順位が 1〜8 で返ってきたら 1〜4 に直す（ceil(placement/2)）
         ・partner_group_id があれば、2人が同じ組かどうかも確かめる
       ※ Riot 側が 1〜4 と 1〜8 のどちらで返すかは試合によって変わりうるので、
         その場の最大値を見て決めています。 */
    async autoDetectTable(players, onProgress, opts) {
      opts = opts || {};
      const dbl = opts.mode === "doubleup";
      const min = Math.max(2, opts.min || 2);
      const count = opts.count || 20;
      const budget = opts.budget || 30;      // マッチ詳細の取得回数上限（レート制限対策）

      // 1件につき puuid が1個（個人戦）か2個（ダブルアップ）
      const puOf = p => (Array.isArray(p.puuids) && p.puuids.length)
        ? p.puuids.filter(Boolean)
        : (p.puuid ? [p.puuid] : []);

      const valid = players.filter(p => puOf(p).length);
      if (valid.length < min) {
        throw new Error(dbl
          ? ("ログイン済み（puuid登録済み）のチームが" + min + "組以上必要です。現在" + valid.length + "組")
          : ("ログイン済み（puuid登録済み）の選手が" + min + "人以上必要です。現在" + valid.length + "人"));
      }

      // 履歴を見る起点。先頭が未プレイでも拾えるよう複数人ぶん辿る
      const bases = [];
      valid.forEach(p => puOf(p).forEach(u => {
        if (bases.length < 3) bases.push({ pid: p.pid, puuid: u });
      }));
      const seen = new Set();
      let fetched = 0;
      let best = null;

      const isPairs = detail => {
        const info = detail.info || {};
        const q = String(info.queue_id == null ? "" : info.queue_id);
        return info.tft_game_type === "pairs" || q === "1150" || q === "1160";
      };

      for (const base of bases) {
        let ids = [];
        onProgress && onProgress(base.pid + " の履歴を取得中…");
        try { ids = await Riot.recentMatches(base.puuid, count); } catch (e) { continue; }

        for (const matchId of ids) {
          if (seen.has(matchId)) continue;
          seen.add(matchId);
          if (fetched >= budget) break;
          fetched++;
          onProgress && onProgress("照合中 " + fetched + "件目…");

          let detail;
          try { detail = await Riot.match(matchId); } catch (e) { continue; }
          // ダブルアップのときは、ダブルアップの試合だけを見る
          if (dbl && !isPairs(detail)) continue;
          const parts = (detail.info && detail.info.participants) || [];
          const partPuuids = new Set(parts.map(x => x.puuid));
          const hit = valid.filter(p => puOf(p).some(u => partPuuids.has(u)));
          if (hit.length < min) continue;

          const when = (detail.info && detail.info.game_datetime) || 0;
          if (!best || hit.length > best.hit.length || (hit.length === best.hit.length && when > best.when)) {
            best = { matchId, hit, parts, when, pairs: isPairs(detail) };
          }
          if (best.hit.length === valid.length) break;   // 全員揃ったら即決
        }
        if (best && best.hit.length === valid.length) break;
        if (fetched >= budget) break;
      }

      if (!best) return null;

      // ダブルアップ：1〜8で返ってきていたら1〜4に直す
      let scale = 1;
      if (dbl) {
        const mx = best.parts.reduce((a, x) => Math.max(a, x.placement | 0), 0);
        if (mx > 4) scale = 2;
      }
      const placements = {};
      const splitTeams = [];          // 2人が別チーム扱いになっていた（＝ペアが違う）
      best.hit.forEach(p => {
        const mine = best.parts.filter(x => puOf(p).includes(x.puuid));
        if (!mine.length) return;
        const raw = mine[0].placement | 0;
        placements[p.pid] = (scale === 2) ? Math.max(1, Math.ceil(raw / 2)) : raw;
        // partner_group_id が取れていて、2人の組が違うなら教える
        if (dbl && mine.length === 2) {
          const g0 = mine[0].partner_group_id, g1 = mine[1].partner_group_id;
          if (g0 != null && g1 != null && g0 !== g1) splitTeams.push(p.pid);
        }
      });
      const hitPids = new Set(best.hit.map(p => p.pid));
      return {
        matchId: best.matchId,
        placements,
        matched: best.hit.length,
        total: valid.length,
        missingPids: valid.filter(p => !hitPids.has(p.pid)).map(p => p.pid),
        // ダブルアップのときの追加情報
        doubleup: !!dbl,
        pairsMatch: !!best.pairs,
        scaled: scale === 2,          // 1〜8 → 1〜4 に直した
        splitTeams: splitTeams
      };
    }
  };

  const DiscordAuth = {
    enabled() { return !!effCfg().workerUrl; },
    // Discordログインへ移動（戻り先=現在のページ）
    login(returnUrl) {
      const cfg = effCfg();
      if (!cfg.workerUrl) throw new Error("Worker URL が未設定です（config.js）");
      const ret = returnUrl || (location.origin + location.pathname + location.search);
      location.href = cfg.workerUrl.replace(/\/$/, "") + "/auth/login?return=" + encodeURIComponent(ret);
    },
    // URLフラグメント #dc=... を読んで結果を返す（読んだら消す）
    consumeCallback() {
      const m = (location.hash || "").match(/#dc=([^&]+)/);
      if (!m) return null;
      history.replaceState(null, "", location.pathname + location.search);
      try {
        const s = m[1].replace(/-/g, "+").replace(/_/g, "/");
        const pad = s + "===".slice((s.length + 3) % 4);
        return JSON.parse(decodeURIComponent(escape(atob(pad))));
      } catch (e) { return { ok: false, error: "コールバックの解析に失敗しました" }; }
    },
    async guildRoles() {
      return workerGet("/roles", {});
    },
    // Botトークンでギルドメンバーを引く（本人の再ログインを待たずにロールを最新化できる）
    // → { inGuild, nick, roles:[{id,name,color}] }
    async guildMember(userId) {
      return workerGet("/member", { userId });
    },
    // ロール一覧のキャッシュ（名前・色の表示用。30分）
    async rolesCached(force) {
      const K = "mcc-lb2-roles-cache";
      try {
        const raw = localStorage.getItem(K);
        if (raw && !force) {
          const c = JSON.parse(raw);
          if (c && Array.isArray(c.roles) && Date.now() - (c.at || 0) < 30 * 60 * 1000) return c.roles;
        }
      } catch (e) { }
      const res = await this.guildRoles();
      const roles = (res && res.roles) || [];
      try { localStorage.setItem(K, JSON.stringify({ at: Date.now(), roles })); } catch (e) { }
      return roles;
    }
  };

  /* ---- ランク表示ヘルパー ---- */
  const TIER_COLORS = {
    IRON: "#8a8a8a", BRONZE: "#a86a3d", SILVER: "#9fb4c7", GOLD: "#e0a52e",
    PLATINUM: "#3fbaa5", EMERALD: "#2fae62", DIAMOND: "#5aa3e8",
    MASTER: "#b04ee0", GRANDMASTER: "#e04e4e", CHALLENGER: "#38c8e8", RATED: "#d94e97"
  };
  function rankLabel(rank) {
    if (!rank || !rank.tier) return "ランクなし";
    const div = /^(MASTER|GRANDMASTER|CHALLENGER|RATED)$/.test(rank.tier) ? "" : (" " + (rank.division || ""));
    return rank.tier + div + " " + (rank.lp | 0) + "LP";
  }
  function rankColor(rank) { return (rank && TIER_COLORS[rank.tier]) || "var(--muted)"; }

  /* =============================================================
     ランクアイコン（IRON 〜 CHALLENGER）

     ★ Riot の公式エンブレムは使っていません。自前で描いた紋章です。
       盾のかたち＋中の記号でティアを表します。

         IRON        …　横棒
         BRONZE      …　山 ×1
         SILVER      …　山 ×2
         GOLD        …　山 ×3
         PLATINUM    …　ひし形
         EMERALD     …　六角形
         DIAMOND     …　二重のひし形
         MASTER      …　王冠（3つ山）＋翼
         GRANDMASTER …　王冠＋台座＋翼
         CHALLENGER  …　王冠（5つ山）＋台座＋翼

     ・<defs> も グラデーションも使っていないので、
       同じページに何個置いてもIDがぶつかりません。
     ・色は自分で持っているのでライト／ダークどちらでもそのまま出せます。
     ・使い方:  el.innerHTML = C.rankIcon(player.rank) + C.rankLabel(player.rank);
       大きさは CSS の .rkico（ui.css）で文字に合わせています。
     ============================================================= */
  const SHIELD = "M12 2.4 L20.6 6.3 V12.9 C20.6 17.3 16.9 20.5 12 21.8 " +
                 "C7.1 20.5 3.4 17.3 3.4 12.9 V6.3 Z";
  const WING_L = "M3.1 8.6 L0.7 10.5 L3.1 12.4 Z";
  const WING_R = "M20.9 8.6 L23.3 10.5 L20.9 12.4 Z";
  const CROWN3 = "M7.5 16.6 L6.4 9.6 L9.5 11.9 L12 8.1 L14.5 11.9 L17.6 9.6 L16.5 16.6 Z";
  const CROWN5 = "M7.3 16.6 L6.2 9.4 L8.7 11.6 L10.3 8.6 L12 11.2 L13.7 8.6 " +
                 "L15.3 11.6 L17.8 9.4 L16.7 16.6 Z";
  const BASE   = "M7.6 18.1 H16.4";

  function chev(y) { return "M8.5 " + y + " L12 " + (y - 2.3) + " L15.5 " + y; }

  // ティアごとの中身。glyph = 白で描く部分
  const TIER_ART = {
    IRON:        { wings: false, strokes: ["M8.8 14 H15.2"], fills: [] },
    BRONZE:      { wings: false, strokes: [chev(15.2)], fills: [] },
    SILVER:      { wings: false, strokes: [chev(13.8), chev(16.6)], fills: [] },
    GOLD:        { wings: false, strokes: [chev(12.4), chev(15.2), chev(18)], fills: [] },
    PLATINUM:    { wings: false, strokes: [], fills: ["M12 9 L15.6 13 L12 17 L8.4 13 Z"] },
    EMERALD:     { wings: false, strokes: [],
                   fills: ["M12 8.8 L15.7 11 V15.4 L12 17.6 L8.3 15.4 V11 Z"] },
    DIAMOND:     { wings: false, strokes: ["M12 8.5 L16.1 13 L12 17.5 L7.9 13 Z"],
                   fills: ["M12 11.2 L14 13 L12 14.8 L10 13 Z"] },
    MASTER:      { wings: true,  strokes: [], fills: [CROWN3] },
    GRANDMASTER: { wings: true,  strokes: [BASE], fills: [CROWN3] },
    CHALLENGER:  { wings: true,  strokes: [BASE], fills: [CROWN5] },
    RATED:       { wings: true,  strokes: [], fills: ["M12 8.4 L13.9 12.3 L18.2 12.9 " +
                                                      "L15.1 15.9 L15.8 20.1 L12 18.1 " +
                                                      "L8.2 20.1 L8.9 15.9 L5.8 12.9 " +
                                                      "L10.1 12.3 Z"] }
  };

  function tierOf(rank) {
    const t = (rank && rank.tier) ? String(rank.tier).toUpperCase() : "";
    return TIER_ART[t] ? t : "";
  }

  /* =============================================================
     ★ ランクアイコンの差し替え

     Firestore の lboard_index/rankicons に、ティアごとの設定を持ちます。

       { tiers: {
           MASTER: { img: "data:image/png;base64,…",   // サイト用の画像（任意）
                     emoji: "<:master:123456789>" }    // Discord用の絵文字（任意）
         }, updatedAt }

     ・img を入れると、サイトのアイコンがその画像に置きかわります。
       空にすると自作の紋章（下のSVG）に戻ります。
     ・emoji は Discord の投稿でティア名の前に入ります。
       Discordは画像をテキストに埋め込めないため、絵文字コードを使います。
         ふつうの絵文字      👑
         サーバー絵文字      <:master:123456789012345678>
     ・画面はすぐ描きたいので localStorage にも控えを持ち、
       読み込みが終わったら差し替えます（loadRankIcons）。
     ============================================================= */
  const RKICON_LS = "mcc-lb2-rankicons";
  let RKICONS = { tiers: {}, updatedAt: 0 };
  try {
    const raw = localStorage.getItem(RKICON_LS);
    if (raw) RKICONS = normRankIcons(JSON.parse(raw));
  } catch (e) { }

  /* javascript: などを弾く。画像として使えるのは次の3つだけ。
       ・画像のデータURL（管理コンソールで「画像を選ぶ」「トリミング」をしたとき）
       ・https:// または http:// の画像URL
       ・同じサイト内の相対パス（例 rank/TFT_Regalia_Master.png）
     相対パスは「:」を含まない＝スキームが付けられないので安全。 */
  function okRankImg(v) {
    return /^data:image\/(png|jpeg|jpg|gif|webp|svg\+xml);/i.test(v) ||
           /^https?:\/\//i.test(v) ||
           /^[\w./-]+\.(png|jpe?g|gif|webp|svg)$/i.test(v);
  }
  /* 1ティアぶんの設定
       img   … 画面に出す画像（トリミングしたときは切り抜いた結果）
       src   … トリミングの元になる画像（URL か、アップロードした画像）
       crop  … 元画像のどこを使うか。{x,y,w,h} を 0〜1 の割合で（無ければ全体）
       emoji … Discord 用の絵文字コード
     元画像と範囲を残しておくので、トリミングはあとから何度でもやり直せる。 */
  function normRankIcons(raw) {
    raw = raw || {};
    const all = raw.tiers || {};
    const out = { tiers: {}, updatedAt: raw.updatedAt || 0 };
    const n01 = v => Math.min(1, Math.max(0, Number(v) || 0));
    Object.keys(TIER_ART).forEach(t => {
      const a = all[t] || {};
      const img = typeof a.img === "string" ? a.img.trim() : "";
      const src = typeof a.src === "string" ? a.src.trim() : "";
      const emoji = typeof a.emoji === "string" ? a.emoji.trim().slice(0, 60) : "";
      let crop = null;
      if (a.crop && typeof a.crop === "object") {
        const c = { x: n01(a.crop.x), y: n01(a.crop.y), w: n01(a.crop.w), h: n01(a.crop.h) };
        if (c.w > 0.01 && c.h > 0.01 && c.x + c.w <= 1.0001 && c.y + c.h <= 1.0001) crop = c;
      }
      const okImg = okRankImg(img), okSrc = okRankImg(src);
      if (okImg || emoji) {
        const e = { img: okImg ? img : "", emoji: emoji };
        if (okSrc) e.src = src;
        if (okSrc && crop) e.crop = crop;
        out.tiers[t] = e;
      }
    });
    return out;
  }
  function rankIconSet() { return JSON.parse(JSON.stringify(RKICONS)); }
  function rankIconOf(tier) { return (RKICONS.tiers || {})[tier] || { img: "", emoji: "" }; }
  function tierEmoji(tier) { return rankIconOf(tier).emoji || ""; }

  async function loadRankIcons() {
    try {
      const db = openDb();
      if (db) {
        const snap = await db.collection("lboard_index").doc("rankicons").get();
        if (snap.exists) {
          RKICONS = normRankIcons(snap.data());
          try { localStorage.setItem(RKICON_LS, JSON.stringify(RKICONS)); } catch (e) { }
        }
      }
    } catch (e) { console.warn("ランクアイコンの読み込みに失敗", e); }
    return rankIconSet();
  }
  /* ページを開いたら一度だけ最新を取りに行く。
     変わっていたら "lb-rankicons" を飛ばすので、各ページはそれで描き直す。 */
  function autoLoadRankIcons() {
    const before = JSON.stringify(RKICONS.tiers || {});
    loadRankIcons().then(() => {
      if (JSON.stringify(RKICONS.tiers || {}) === before) return;
      try { window.dispatchEvent(new CustomEvent("lb-rankicons", { detail: rankIconSet() })); }
      catch (e) { }
    }).catch(() => { });
  }
  if (typeof window !== "undefined") setTimeout(autoLoadRankIcons, 0);

  /* =============================================================
     ランクアイコンの見た目（v5.4）— 枠なし・大きめ

     ・登録画像のまわりに付いていた丸い背景／枠を外す（画像そのものだけを出す）
     ・紋章は横長なので、高さで大きさを決めて幅は画像なりにする
     ・HOMEのプロフィール帯をいちばん大きく

     ui.css より後に読み込まれるよう、ここから <style> を差し込んでいる。
     全ページが core.js を読むので、この1か所でサイト全体に効く。
     大きさを変えたいときは、下の --rk-* の数字だけ変えればよい。
     ============================================================= */
  (function injectRankIconCss() {
    if (typeof document === "undefined" || document.getElementById("rkico-v54")) return;
    /* ★ ムラを無くすため、すべてのアイコンを「同じ大きさの横長の箱」に入れる。
         箱の高さ = --rk-*、幅 = 高さ × --rk-ratio。
         紋章は形がティアごとに違う（ダイヤは横長、ゴールドは正方形寄り）ので、
         箱の中に収まる最大の大きさで真ん中に置く（object-fit: contain）。
         こうすると、どのティアでも文字の始まる位置がそろう。
         既定の盾（SVG）も同じ箱に入るので、画像あり／なしが混ざってもそろう。 */
    const css =
      ":root{--rk-ratio:1.45;--rk-base:1.7em;--rk-lg:2.2em;--rk-sm:1.5em;--rk-profile:2.6em}" +
      ".rkico{height:var(--rk-base);width:calc(var(--rk-base)*var(--rk-ratio));" +
        "vertical-align:-.5em;margin-right:.3em;flex:none;display:inline-block;object-fit:contain;object-position:center}" +
      ".rkico.lg{height:var(--rk-lg);width:calc(var(--rk-lg)*var(--rk-ratio));vertical-align:-.7em}" +
      ".rkico.sm{height:var(--rk-sm);width:calc(var(--rk-sm)*var(--rk-ratio));vertical-align:-.42em;margin-right:.22em}" +
      /* 登録画像：枠・背景・丸・余白をすべて外す */
      "img.rkico.custom{background:none!important;border:0!important;border-radius:0!important;" +
        "box-shadow:none!important;padding:0!important;outline:0!important}" +
      /* HOMEのプロフィール帯（#meRank）はいちばん大きく */
      "#meRank .rkico,.mecard .rank .rkico{height:var(--rk-profile);" +
        "width:calc(var(--rk-profile)*var(--rk-ratio));vertical-align:-.9em;margin-right:.4em}" +
      "#meRank,.mecard .rank{line-height:1.2}";
    const st = document.createElement("style");
    st.id = "rkico-v54";
    st.textContent = css;
    (document.head || document.documentElement).appendChild(st);
  })();

  async function saveRankIcons(set) {
    if (!isAdmin()) throw new Error("ランクアイコンの編集は管理者のみです");
    const m = normRankIcons(set);
    m.updatedAt = Date.now();
    const db = openDb();
    try {
      if (db) await db.collection("lboard_index").doc("rankicons").set(m);
    } catch (e) {
      throw new Error("ランクアイコンを保存できませんでした（" + (e.code || e.message) + "）");
    }
    RKICONS = m;
    try { localStorage.setItem(RKICON_LS, JSON.stringify(m)); } catch (e) { }
    return m;
  }

  /* ランクアイコンのSVG文字列を返す。
     rankIcon(rank)              → <svg class="rkico">…</svg>
     rankIcon(rank, { cls:"…" }) → class を足したいとき
     ランクが無い人は薄いグレーの空の盾になります（レイアウトが崩れないように）。 */
  function rankIcon(rank, opts) {
    opts = opts || {};
    const tier = tierOf(rank);
    const cls0 = "rkico" + (opts.cls ? " " + opts.cls : "");
    // ★ 管理コンソールで画像を登録していたら、そちらを使う
    const ov = tier ? rankIconOf(tier) : null;
    if (ov && ov.img && !opts.noOverride) {
      const t0 = rankLabel(rank);
      return '<img class="' + cls0 + ' custom" src="' + esc0(ov.img) + '"' +
             (opts.aria ? ' alt="' + esc0(t0) + '"' : ' alt="" aria-hidden="true"') +
             ' loading="lazy">';
    }
    const col = tier ? TIER_COLORS[tier] : "#9aa7b2";
    const art = tier ? TIER_ART[tier] : { wings: false, strokes: [], fills: [] };
    const cls = "rkico" + (opts.cls ? " " + opts.cls : "");
    const title = tier ? rankLabel(rank) : "ランクなし";
    const ink = "#fff";
    let p = "";
    if (art.wings) {
      p += '<path d="' + WING_L + '" fill="' + col + '" opacity=".75"/>';
      p += '<path d="' + WING_R + '" fill="' + col + '" opacity=".75"/>';
    }
    // 盾（本体）＋ 上半分の明るいハイライト
    p += '<path d="' + SHIELD + '" fill="' + col + (tier ? '"' : '" opacity=".45"') + '/>';
    p += '<path d="M12 2.4 L20.6 6.3 V11 H3.4 V6.3 Z" fill="#fff" opacity=".18"/>';
    art.fills.forEach(d => { p += '<path d="' + d + '" fill="' + ink + '" opacity=".95"/>'; });
    art.strokes.forEach(d => {
      p += '<path d="' + d + '" fill="none" stroke="' + ink + '" stroke-width="1.9" ' +
           'stroke-linecap="round" stroke-linejoin="round" opacity=".95"/>';
    });
    /* すぐ横にランク名の文字が出るので、読み上げは文字のほうに任せて
       アイコンは aria-hidden にする（同じことを2回読まれないように）。
       単独で置きたいときは { aria: true } を渡す。 */
    const a11y = opts.aria
      ? ' role="img" aria-label="' + esc0(title) + '"'
      : ' aria-hidden="true" focusable="false"';
    return '<svg class="' + cls + '" viewBox="0 0 24 24"' + a11y + '>' + p + '</svg>';
  }
  // 属性に入れる用の最小限のエスケープ
  function esc0(t) {
    return String(t == null ? "" : t)
      .replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
  }
  /* アイコン＋ラベルをまとめて返す。中身は innerHTML で入れてください。 */
  function rankIconLabel(rank, opts) {
    return rankIcon(rank, opts) + esc0(rankLabel(rank));
  }
  /* 一覧表示用（管理画面のプレビューなど） */
  function rankTiers() { return Object.keys(TIER_ART); }

  /* =============================================================
     TFT振り返り（review.html）の試合の形・集計
     ★ Bot（chc-vc-bot/rising-poster.js の「TFT振り返り」）にも同じ部品があるので、形を変えるときは両方そろえる
  
     Firestore（すべて lboard_index の中）
       review_<uid>   … 1人ぶんの試合 { uid, name, riotId, puuid, at, lastTs, m: { <試合ID>: "<JSON>" } }
                        試合は JSON 文字列で入れる（Firestore は「配列の中の配列」を保存できないため）
       review_s<セット> … みんなの統計用の集計 { users: { <uid>: "<JSON: { <キュー>: 集計 }>" }, at }
       review_idx     … 名簿 { users: { <uid>: { name, riotId, n, at, lastTs } }, sets: { "19": true }, at }
       review_dict    … 日本語名とアイコン { d: "<JSON: { <id>: [名前, アイコンのパス, コスト] }>", at }
       review_dictfix … 管理画面での名前・アイコンの補正 { f: { <id>: { n, i, by, at } } }（review_dict より優先）
       review_cfg     … 取り込みの状態 { requestAt, handledAt, lastAt, lastResult }
     ============================================================= */
  const ReviewCore = (function () {

  const MAX_KEEP = 400;             // 1人ぶん、いちばん新しい試合からこの数だけ残す（1ドキュメント1MBまでのため）
  const CD = "https://raw.communitydragon.org/latest/";
  const QG = { rank: "ランク", normal: "ノーマル", hyper: "ハイパーロール", du: "ダブルアップ", other: "その他" };
  const KINDS = ["comp", "aug", "trait", "unit", "item"];

  const docOf = uid => "review_" + uid;
  const sumDoc = set => "review_s" + set;

  function qg(m) {
    const q = +m.q, t = m.type || "";
    if (q === 1100) return "rank";
    if (q === 1130 || t === "turbo") return "hyper";
    if (q === 1150 || q === 1160 || t === "pairs") return "du";
    if (q === 1090) return "normal";
    return "other";
  }
  const shortVer = v => { const x = String(v || "").match(/(\d+\.\d+)/); return x ? x[1] : ""; };
  // 主特性：銀以上で発動している特性のうち、段階がいちばん高いもの
  function mainTrait(p) {
    const t = (p.tr || []).filter(t => t[2] > 0 && t[4] > 1).sort((a, b) => b[2] - a[2] || b[1] - a[1] || b[3] - a[3])[0];
    return t ? t[0] : "";
  }

  /* Riot の試合データ → 保存用の小さな形
     me  … 本人の詳しいデータ（順位・レベル・ダメージ・オーグメント・特性・盤面）
     lob … ほかの7人は名前・順位・レベル・主特性だけ（容量を抑えるため） */
  function compact(raw, puuid) {
    const info = (raw && raw.info) || {}, parts = info.participants || [];
    const mine = parts.find(p => p.puuid === puuid);
    if (!mine) return null;
    const tr = p => (p.traits || []).filter(t => t.style > 0).map(t => [t.name, t.num_units, t.style, t.tier_current, t.tier_total]);
    const name = p => p.riotIdGameName ? p.riotIdGameName + "#" + (p.riotIdTagline || "") : "プレイヤー";
    return {
      id: raw.metadata && raw.metadata.match_id,
      ts: info.game_datetime || 0, len: Math.round(info.game_length || 0),
      ver: shortVer(info.game_version), set: info.tft_set_number, q: info.queue_id != null ? info.queue_id : info.queueId, type: info.tft_game_type || "",
      me: {
        n: name(mine), pl: mine.placement, lv: mine.level, lr: mine.last_round, dmg: mine.total_damage_to_players || 0,
        gold: mine.gold_left || 0, elim: mine.players_eliminated || 0, te: Math.round(mine.time_eliminated || 0),
        aug: (mine.augments || []).filter(x => typeof x === "string"),
        tr: tr(mine),
        un: (mine.units || []).map(u => [u.character_id, u.tier || 1, u.rarity || 0, (u.itemNames || []).filter(x => typeof x === "string")])
      },
      lob: parts.filter(p => p !== mine).map(p => ({ n: name(p), pl: p.placement, lv: p.level, mt: mainTrait({ tr: tr(p) }) }))
        .sort((a, b) => a.pl - b.pl)
    };
  }

  // 保存してある JSON 文字列の試合をまとめて読む（新しい順）
  function parseMatches(mMap) {
    const out = [];
    Object.entries(mMap || {}).forEach(([id, s]) => {
      try { const m = typeof s === "string" ? JSON.parse(s) : s; if (m && m.me) { m.id = m.id || id; out.push(m); } } catch (e) { }
    });
    return out.sort((a, b) => b.ts - a.ts);
  }
  // 残す試合（新しいほうから MAX_KEEP 件）
  function keepIds(list) { return list.slice().sort((a, b) => b.ts - a.ts).slice(0, MAX_KEEP).map(m => m.id); }

  // 集計のキー（構成・オーグメント・特性・ユニット・アイテム）
  function keysOf(p, k) {
    switch (k) {
      case "comp": { const t = mainTrait(p); return t ? [t] : []; }
      case "aug": return Array.from(new Set(p.aug || []));
      case "trait": return Array.from(new Set((p.tr || []).filter(t => t[2] >= 2).map(t => t[0])));
      case "unit": return Array.from(new Set((p.un || []).map(u => u[0])));
      case "item": return Array.from(new Set((p.un || []).reduce((a, u) => a.concat(u[3] || []), [])));
    }
    return [];
  }

  /* みんなの統計用の集計（1人ぶん）
     { <セット>: { <キュー>: { n, sum, t4, w, dmg, lv, comp:{id:[回数,順位の合計,TOP4,1位]}, aug:{}, trait:{}, unit:{}, item:{} } } } */
  function aggregate(list) {
    const out = {};
    list.forEach(m => {
      if (m.set == null || !m.me) return;
      const s = String(m.set), g = qg(m), p = m.me, pl = p.pl | 0;
      const S = out[s] = out[s] || {};
      const A = S[g] = S[g] || { n: 0, sum: 0, t4: 0, w: 0, dmg: 0, lv: 0, comp: {}, aug: {}, trait: {}, unit: {}, item: {} };
      A.n++; A.sum += pl; if (pl <= 4) A.t4++; if (pl === 1) A.w++; A.dmg += p.dmg || 0; A.lv += p.lv || 0;
      KINDS.forEach(k => keysOf(p, k).forEach(key => {
        const r = A[k][key] = A[k][key] || [0, 0, 0, 0];
        r[0]++; r[1] += pl; if (pl <= 4) r[2]++; if (pl === 1) r[3]++;
      }));
    });
    return out;
  }
  // 名前とアイコンが要る id（集計のキー＋ほかの人の主特性）
  function idsOf(list) {
    const s = new Set();
    list.forEach(m => {
      const p = m.me || {};
      KINDS.forEach(k => keysOf(p, k).forEach(x => s.add(x)));
      (p.tr || []).forEach(t => s.add(t[0]));
      (m.lob || []).forEach(o => { if (o.mt) s.add(o.mt); });
    });
    return s;
  }

  /* CommunityDragon の日本語データ（ja_jp.json）から、ids の名前・アイコン・コストを取り出す
     ids を省略すると全部。アイコンは "game/" より後ろのパスだけ（容量を抑えるため） */
  /* id のゆるい形：前の「TFT19_」「Set19_」「DA_」などと、後ろの数字を取り、小文字だけにする
     例 TFT19_DA_KSante19 → ksante ／ TFT16_KSante → ksante ／ TFT_Item_InfinityEdge → infinityedge
     （試合データの id と、日本語データの id の書き方がちがうことがあるため） */
  const looseId = id => String(id || "").toLowerCase().replace(/^tft\d*_?/, "").replace(/^set\d+_?/, "")
    .replace(/^(augment|item|trait|champion)_/, "").replace(/^[a-z]{1,3}_/, "").replace(/^\d+/, "").replace(/\d+$/, "").replace(/[^a-z0-9]/g, "");
  const setNo = id => { const m = String(id || "").match(/^tft(\d+)/i) || String(id || "").match(/(\d+)$/); return m ? m[1] : ""; };
  /* base … アイコンの置き場所（省略＝latest。PBE のデータを使うときは "https://raw.communitydragon.org/pbe/"）
     戻り値 { <id>: [名前, アイコン, コスト, ゆるい一致なら 1] }
     ★ id がぴったり一致しないとき（別のセットの同じ名前のチャンピオンで代わりにしたとき）は、
        セットごとに絵がちがってバラバラになるので、アイコンは付けずに名前だけにする */
  function dictFrom(j, ids, base) {
    const all = {}, loose = {};
    const icon = p => p ? (base ? base + "game/" : "") + String(p).toLowerCase().replace(/\.(tex|dds)$/, ".png") : "";
    const put = (id, name, ic, cost) => {
      if (!id || !name) return;
      const old = all[id];
      if (old && old[1] && !ic) return;
      all[id] = [String(name), icon(ic), cost || 0];
    };
    (j.items || []).forEach(it => put(it.apiName, it.name, it.icon));
    const sets = [];
    if (j.sets) Object.values(j.sets).forEach(s => sets.push(s));
    if (Array.isArray(j.setData)) j.setData.forEach(s => sets.push(s));
    sets.forEach(s => {
      (s.champions || []).forEach(c => put(c.apiName, c.name, c.squareIcon || c.tileIcon || c.icon, c.cost));
      (s.traits || []).forEach(t => put(t.apiName, t.name, t.icon));
    });
    if (!ids) return all;
    // ゆるい形での索引（同じ名前がいくつかあるときは、アイコンがあって、セットの番号が大きいもの）
    Object.keys(all).forEach(id => {
      const k = looseId(id); if (!k) return;
      const cur = loose[k];
      if (!cur || (!all[cur][1] && all[id][1]) || (!!all[cur][1] === !!all[id][1] && (+setNo(id) || 0) > (+setNo(cur) || 0))) loose[k] = id;
    });
    const d = {};
    ids.forEach(id => {
      if (all[id]) { d[id] = all[id]; return; }
      const k = looseId(id), hit = k && loose[k];
      // ★ 別のセットのものでは代わりにしない（同じチャンピオンでもセットごとに名前や絵がちがう：ガリオ→マイティーロボ など）
      if (hit && setNo(hit) && setNo(hit) === setNo(id)) d[id] = [all[hit][0], "", all[hit][2], 1];
    });
    return d;
  }
  const iconUrl = p => p ? (/^https?:/.test(p) ? p : CD + "game/" + p) : "";
  // ID からセットの番号（TFT19_Ahri・DA_19_Ahri・DA_Ashe19 のどれでも 19）
  const setOfId = id => { const s = String(id || ""); const m = s.match(/^tft(\d+)/i) || s.match(/(?:^|_)(\d{1,2})_/) || s.match(/[a-z](\d{1,2})$/i); return m ? m[1] : ""; };


  /* ---- 構成（盤面）：8割のコマが同じなら同じ構成 ----
     review_b<セット> … みんなの盤面 { users: { <uid>: "<JSON { p: 'TFT19_', b: [[キュー, 順位, 'Jinx,Vi,…'], …] }>" } }
     review_comps    … 構成の名前（だれかが付けると全員に出る） { c: { <構成ID>: { u: [ユニットID…], n: 名前, by, byName, at } } } */
  const VER = 2;                      // 保存の形の版（上がったら、新しい試合が無くても集計を書き直す）
  const KEEP_BOARDS = 150;            // 1人・1セットあたり、新しい順にこの数だけ
  const GCODE = { rank: "r", normal: "n", hyper: "h", du: "d", other: "o" };
  const GNAME = { r: "rank", n: "normal", h: "hyper", d: "du", o: "other" };
  const boardDoc = set => "review_b" + set;
  // 盤面のユニット（同じユニットは1つ・召喚物などは除く・並べ替え済み）
  const unitSet = p => Array.from(new Set(((p && p.un) || []).map(u => u[0]).filter(id => id && !/summon|dummy|golem|spawn/i.test(id)))).sort();
  function boardsOf(list) {
    const bySet = {};
    list.forEach(m => { if (m.set != null && m.me) (bySet[m.set] = bySet[m.set] || []).push(m); });
    const out = {};
    Object.entries(bySet).forEach(([set, ms]) => {
      ms = ms.slice().sort((a, b) => b.ts - a.ts).slice(0, KEEP_BOARDS);
      const cnt = {};
      ms.forEach(m => unitSet(m.me).forEach(id => { const k = (id.match(/^TFT\d+_/) || [""])[0]; cnt[k] = (cnt[k] || 0) + 1; }));
      const p = Object.keys(cnt).sort((a, b) => cnt[b] - cnt[a])[0] || "";
      out[set] = JSON.stringify({ p, b: ms.map(m => [GCODE[qg(m)] || "o", m.me.pl | 0,
        unitSet(m.me).map(id => (p && id.indexOf(p) === 0) ? id.slice(p.length) : "~" + id).join(",")]) });
    });
    return out;
  }
  function parseBoards(str) {
    try {
      const j = typeof str === "string" ? JSON.parse(str) : str, p = j.p || "";
      return (j.b || []).map(x => ({ g: GNAME[x[0]] || "other", pl: x[1] | 0,
        u: String(x[2] || "").split(",").filter(Boolean).map(s => s[0] === "~" ? s.slice(1) : p + s).sort() }));
    } catch (e) { return []; }
  }
  const boardSim = (a, b) => { const B = new Set(b); let s = 0; a.forEach(x => { if (B.has(x)) s++; }); return s / Math.max(a.length, b.length, 1); };
  const compId = u => { let h = 0x811c9dc5; const s = u.join(","); for (let i = 0; i < s.length; i++) { h ^= s.charCodeAt(i); h = Math.imul(h, 16777619) >>> 0; } return "c" + h.toString(36); };
  /* 盤面をまとめる。boards = [{ u: [ユニットID…] }]、named = [{ id, u, n }]（名前のある構成が先に候補になる）
     いちばん多い盤面から順に、8割以上同じ構成があればそこへ、なければ新しい構成にする。戻り値 { comps, assign（boards と同じ順） } */
  function clusterBoards(boards, named) {
    const comps = (named || []).filter(c => c && c.n && Array.isArray(c.u) && c.u.length).map(c => ({ id: c.id, u: c.u.slice().sort(), n: c.n, named: true }));
    const key = b => b.u.join(","), freq = {};
    boards.forEach(b => { freq[key(b)] = (freq[key(b)] || 0) + 1; });
    const order = boards.map((b, i) => i).sort((i, j) => (freq[key(boards[j])] - freq[key(boards[i])]) || (boards[j].u.length - boards[i].u.length) || (key(boards[i]) < key(boards[j]) ? -1 : 1));
    const assign = new Array(boards.length).fill(null);
    order.forEach(i => {
      const u = boards[i].u;
      if (u.length < 3) return;
      let best = null, bs = 0;
      comps.forEach(c => { const s = boardSim(u, c.u); if (s > bs || (s === bs && best && c.named && !best.named)) { bs = s; best = c; } });
      if (best && bs >= 0.8) assign[i] = best;
      else { const c = { id: compId(u), u: u.slice(), n: "", named: false }; comps.push(c); assign[i] = c; }
    });
    return { comps, assign };
  }


  /* ---- プロの統計（review.html の「🏆 プロの統計」） ----
     review_pros … { list: [{ key, name, riotId, server }], st: { <key>: { at, n, puuid, rid, err, sum } } }
     プロの試合は review_<key>（key は p_…）に、メンバーと同じ形で入れる（みんなの統計には混ぜない） */
  const proKey = rid => "p_" + compId([String(rid || "").trim().toLowerCase()]).slice(1);
  // 試合ID（JP1_… KR_… NA1_… など）→ Riot の地域
  const regionOfMatch = id => {
    const p = String(id || "").split("_")[0].toUpperCase();
    if (/^(NA1|BR1|LA1|LA2)$/.test(p)) return "americas";
    if (/^(EUW1|EUN1|TR1|RU|ME1)$/.test(p)) return "europe";
    if (/^(OC1|PH2|SG2|TH2|TW2|VN2)$/.test(p)) return "sea";
    return "asia";
  };
  const PRO_SERVERS = [["jp", "日本（JP）", "asia"], ["kr", "韓国（KR）", "asia"], ["na", "北米（NA）", "americas"], ["br", "ブラジル（BR）", "americas"],
    ["lan", "ラテンアメリカ北（LAN）", "americas"], ["las", "ラテンアメリカ南（LAS）", "americas"], ["euw", "西ヨーロッパ（EUW）", "europe"],
    ["eune", "北・東ヨーロッパ（EUNE）", "europe"], ["tr", "トルコ（TR）", "europe"], ["me", "中東（ME）", "europe"],
    ["oce", "オセアニア（OCE）", "sea"], ["sea", "東南アジア（SEA）", "sea"], ["tw", "台湾（TW）", "sea"], ["vn", "ベトナム（VN）", "sea"]];
  const regionOfServer = s => (PRO_SERVERS.find(x => x[0] === s) || PRO_SERVERS[0])[2];
  // 一覧に出す成績：いちばん新しいセットのランク（ランクが無ければ全部）
  function quickSum(list) {
    const sets = Array.from(new Set(list.map(m => m.set))).filter(x => x != null).sort((a, b) => b - a);
    const st = sets[0];
    let a = list.filter(m => m.set === st);
    const r = a.filter(m => qg(m) === "rank");
    if (r.length) a = r;
    const n = a.length;
    if (!n) return null;
    const pls = a.map(m => m.me.pl | 0);
    return { set: st, q: r.length ? "rank" : "all", n, avg: pls.reduce((x, y) => x + y, 0) / n,
      t4: pls.filter(x => x <= 4).length / n, w: pls.filter(x => x === 1).length / n, last: (list[0] && list[0].ts) || 0 };
  }

  return { looseId, MAX_KEEP, CD, QG, KINDS, docOf, sumDoc, qg, mainTrait, compact, parseMatches, keepIds, keysOf, aggregate, idsOf, dictFrom, iconUrl, setOfId,
    VER, boardDoc, unitSet, boardsOf, parseBoards, boardSim, compId, clusterBoards,
    proKey, regionOfMatch, PRO_SERVERS, regionOfServer, quickSum };
  })();
  window.ReviewCore = ReviewCore;

  /* ---- TFT振り返り：Firestore の読み書きと、自分の試合の取り込み ---- */
  const RC = () => ReviewCore;
  async function rvGet(doc) {
    const db = openDb();
    if (!db) return null;
    const snap = await db.collection("lboard_index").doc(doc).get();
    return snap.exists ? snap.data() : null;
  }
  // 1人ぶんの試合（新しい順）
  async function loadReviewUser(uid) {
    const doc = RC().docOf(uid), d = await rvGet(doc);
    let matches = RC().parseMatches(d && d.m);
    // プロは全試合を半月ごとのドキュメントに分けて保存している（chunks: { "2026-12a": 試合数 }）
    const ks = Object.keys((d && d.chunks) || {});
    if (ks.length) {
      const parts = await Promise.all(ks.map(k => rvGet(doc + "__" + k).catch(() => null)));
      const seen = new Set(matches.map(x => x.id));
      parts.forEach(c => RC().parseMatches(c && c.m).forEach(x => { if (!seen.has(x.id)) { seen.add(x.id); matches.push(x); } }));
      matches.sort((a, b) => b.ts - a.ts);
    }
    return { uid, name: (d && d.name) || "", riotId: (d && d.riotId) || "", puuid: (d && d.puuid) || "", at: (d && d.at) || 0, lastTs: (d && d.lastTs) || 0, v: (d && d.v) || 0,
      matches };
  }
  async function loadReviewIdx() {
    const d = (await rvGet("review_idx")) || {};
    return { users: d.users || {}, sets: Object.keys(d.sets || {}).map(Number).filter(n => !isNaN(n)).sort((a, b) => b - a), at: d.at || 0 };
  }
  // あるセットの、みんなの集計 { <uid>: { <キュー>: 集計 } }
  async function loadReviewSum(set) {
    const d = (await rvGet(RC().sumDoc(set))) || {};
    const out = {};
    Object.entries(d.users || {}).forEach(([uid, s]) => { try { out[uid] = JSON.parse(s); } catch (e) { } });
    return out;
  }
  // あるセットの、みんなの盤面 { <uid>: [{ g, pl, u }] }
  async function loadReviewBoards(set) {
    const d = (await rvGet(RC().boardDoc(set))) || {};
    const out = {};
    Object.entries(d.users || {}).forEach(([uid, s]) => { out[uid] = RC().parseBoards(s); });
    return out;
  }
  // プロの一覧と取り込みの状態 { list: [{ key, name, riotId, server }], st: { <key>: {...} } }
  async function loadReviewPros() {
    const d = (await rvGet("review_pros")) || {};
    return { list: Array.isArray(d.list) ? d.list.filter(x => x && x.key && x.riotId) : [], st: d.st || {} };
  }
  async function saveReviewPros(list) {
    if (!isAdmin()) throw new Error("管理者のみです");
    const db = openDb();
    if (!db) throw new Error("データベースにつながっていません");
    const seen = new Set();
    const clean = (list || []).map(x => ({ name: String(x.name || "").trim().slice(0, 24), riotId: String(x.riotId || "").trim(), server: String(x.server || "jp") }))
      .filter(x => /^.+#.+$/.test(x.riotId)).map(x => Object.assign(x, { key: RC().proKey(x.riotId), name: x.name || x.riotId.split("#")[0] }))
      .filter(x => !seen.has(x.key) && seen.add(x.key));
    await db.collection("lboard_index").doc("review_pros").set({ list: clean, at: Date.now() }, { merge: true });
    return clean;
  }
  // 構成の名前 [{ id, u, n, by, byName, at }]
  async function loadReviewComps() {
    const d = (await rvGet("review_comps")) || {};
    return Object.entries(d.c || {}).map(([id, c]) => Object.assign({ id }, c || {})).filter(c => Array.isArray(c.u));
  }
  // 構成に名前をつける（だれでも。空にすると名前を外す）
  async function saveReviewComp(id, units, name, session) {
    const db = openDb();
    if (!db) throw new Error("データベースにつながっていません");
    const s = session || Session.get();
    const c = { u: units.slice().sort(), n: String(name || "").trim().slice(0, 24), by: s && s.discord ? "u_" + s.discord.id : "",
      byName: (s && s.discord && s.discord.name) || "", at: Date.now() };
    await db.collection("lboard_index").doc("review_comps").set({ c: { [id]: c } }, { merge: true });
    return Object.assign({ id }, c);
  }
  /* 日本語名とアイコン。管理画面の「名前・アイコンの補正」（review_dictfix）があれば、そちらを優先する
     raw=true … 補正をかける前のもの（{ d, fix }）を返す（管理画面用） */
  async function loadReviewDict(raw) {
    const [d, fx] = await Promise.all([rvGet("review_dict"), rvGet("review_dictfix").catch(() => null)]);
    let dict = {};
    try { dict = d && d.d ? JSON.parse(d.d) : {}; } catch (e) { dict = {}; }
    const fix = {};
    Object.entries((fx && fx.f) || {}).forEach(([id, f]) => { if (f && (f.n || f.i)) fix[id] = f; });
    if (raw) return { d: dict, fix };
    Object.entries(fix).forEach(([id, f]) => {
      if (!f || (!f.n && !f.i)) return;
      const o = dict[id] || [];
      dict[id] = [f.n || o[0] || "", f.i || o[1] || "", o[2] || 0, 9];
    });
    return dict;
  }
  // 補正をいつ変えたか（TFT振り返りが、この端末の日本語名を読み直すかどうかの判断に使う）
  async function loadReviewDictFixAt() {
    const fx = await rvGet("review_dictfix");
    return (fx && fx.at) || 0;
  }
  // 名前・アイコンの補正を保存（名前もアイコンも空なら補正を外す）
  async function saveReviewDictFix(id, name, icon, session) {
    const db = openDb();
    if (!db) throw new Error("データベースにつながっていません");
    id = String(id || "").trim();
    if (!id) throw new Error("ID がありません");
    const n = String(name || "").trim().slice(0, 40), i = String(icon || "").trim();
    if (i.length > 60000) throw new Error("アイコンの画像が大きすぎます");
    const s = session || Session.get();
    const v = n || i ? { n, i, by: (s && s.discord && s.discord.name) || "", at: Date.now() } : firebase.firestore.FieldValue.delete();
    await db.collection("lboard_index").doc("review_dictfix").set({ f: { [id]: v }, at: Date.now() }, { merge: true });
  }
  // 日本語名を足す（だれかが日本語データを読んだら、みんなのぶんにも足しておく）
  async function addReviewDict(add) {
    const db = openDb();
    if (!db || !add || !Object.keys(add).length) return;
    const cur = (await loadReviewDict(true)).d;   // 補正をかける前のもの（補正を review_dict に焼きこまない）
    let n = 0;
    // 足りないもの・アイコンが無いもの・仮のもの（3番目の印 1＝名前だけ／2＝LoLの絵）を、正しいもので置きかえる
    Object.entries(add).forEach(([k, v]) => { const o = cur[k]; if (!o || (!o[1] && v[1]) || ((o[3] === 1 || o[3] === 2) && !v[3])) { cur[k] = v; n++; } });
    if (n) await db.collection("lboard_index").doc("review_dict").set({ d: JSON.stringify(cur), at: Date.now() }, { merge: true });
    return n;
  }
  /* 1人ぶんの試合を保存して、みんなの集計（review_s<セット>）と名簿（review_idx）も更新する
     add … 新しく取った試合（compact の形）。cur … いま保存してある試合 */
  async function saveReviewUser(uid, info, cur, add) {
    const db = openDb();
    if (!db) throw new Error("データベースにつながっていません");
    const R = RC();
    const all = cur.concat(add).filter((m, i, a) => a.findIndex(x => x.id === m.id) === i);
    const keep = new Set(R.keepIds(all));
    const list = all.filter(m => keep.has(m.id)).sort((a, b) => b.ts - a.ts);
    const ref = db.collection("lboard_index").doc(R.docOf(uid));
    const base = { uid, name: info.name || "", riotId: info.riotId || "", puuid: info.puuid || "", at: Date.now(), lastTs: list.length ? list[0].ts : 0, v: R.VER };
    if (list.length < all.length) {     // 古い試合を落とす → まるごと書き直す
      const m = {}; list.forEach(x => { m[x.id] = JSON.stringify(x); });
      await ref.set(Object.assign(base, { m }));
    } else {
      const m = {}; add.forEach(x => { m[x.id] = JSON.stringify(x); });
      await ref.set(Object.assign(base, { m }), { merge: true });
    }
    const agg = R.aggregate(list);
    await Promise.all(Object.keys(agg).map(set =>
      db.collection("lboard_index").doc(R.sumDoc(set)).set({ users: { [uid]: JSON.stringify(agg[set]) }, at: Date.now() }, { merge: true })));
    const bd = R.boardsOf(list);
    await Promise.all(Object.keys(bd).map(set =>
      db.collection("lboard_index").doc(R.boardDoc(set)).set({ users: { [uid]: bd[set] }, at: Date.now() }, { merge: true })));
    const sets = {}; Object.keys(agg).forEach(k => { sets[k] = true; });
    await db.collection("lboard_index").doc("review_idx").set({
      users: { [uid]: { name: base.name, riotId: base.riotId, n: list.length, at: base.at, lastTs: base.lastTs } }, sets, at: Date.now() }, { merge: true });
    await syncBattleUser(uid, list).catch(e => console.warn("チーム対抗戦に反映できませんでした", e));
    return list;
  }
  /* 自分の試合を Riot から取り込む（Worker の /matches・/match を使う）
     log(文字) で進み具合を出す。戻り値は { added, list } */
  // Worker 経由で Riot に聞く（混んでいたら待ってやり直す）
  async function rvCall(path, params, log) {
    const cfg = effCfg();
    if (!cfg.workerUrl) throw new Error("Worker URL が未設定です");
    const u = new URL(cfg.workerUrl.replace(/\/$/, "") + path);
    Object.entries(params).forEach(([k, v]) => u.searchParams.set(k, v));
    if (!params.region) u.searchParams.set("region", cfg.region || "asia");
    for (let i = 0; ; i++) {
      const r = await fetch(u.toString());
      if (r.status === 429 && i < 5) { const w = Math.min(60, 10 * 2 ** i); if (log) log("混み合っているので " + w + "秒まって、もう一度…"); await new Promise(z => setTimeout(z, w * 1000)); continue; }
      if (!r.ok) {
        if (r.status === 401 || r.status === 403) throw new Error("Riot APIキーの期限切れの可能性があります（管理者に連絡してください）");
        throw new Error("API " + r.status);
      }
      return r.json();
    }
  }
  /* 試合の詳しい画面の「ロビー（8人）」用：8人全員のチャンピオン・特性・オーグメントを Riot から読む（保存はしない）
     戻り値 [{ puuid, n, pl, lv, aug, tr, un }]（順位順。tr・un の形は ReviewCore.compact の me と同じ） */
  const lobCache = {};
  async function loadReviewLobby(matchId) {
    if (lobCache[matchId]) return lobCache[matchId];
    const raw = await rvCall("/match", { matchId, region: RC().regionOfMatch(matchId) });   // 海外のプロの試合も読めるように、試合IDから地域を決める
    const parts = ((raw && raw.info) || {}).participants || [];
    const out = parts.map(p => ({
      puuid: p.puuid, n: p.riotIdGameName ? p.riotIdGameName + "#" + (p.riotIdTagline || "") : "プレイヤー",
      pl: p.placement, lv: p.level,
      aug: (p.augments || []).filter(x => typeof x === "string"),
      tr: (p.traits || []).filter(t => t.style > 0).map(t => [t.name, t.num_units, t.style, t.tier_current, t.tier_total]),
      un: (p.units || []).map(u => [u.character_id, u.tier || 1, u.rarity || 0, (u.itemNames || []).filter(x => typeof x === "string")])
    })).sort((a, b) => a.pl - b.pl);
    lobCache[matchId] = out;
    return out;
  }
  async function importReviewSelf(session, opts) {
    opts = opts || {};
    const log = opts.log || (() => {});
    if (!Session.isComplete(session)) throw new Error("ログインしてください");
    const call = (path, params) => rvCall(path, params, log);
    const uid = "u_" + session.discord.id, puuid = session.riot.puuid;
    const info = { name: session.discord.name || session.riot.gameName, riotId: session.riot.gameName + "#" + session.riot.tagLine, puuid };
    const cur = opts.cur || (await loadReviewUser(uid)).matches;
    const have = new Set(cur.map(m => m.id));
    log("試合のリストを読んでいます…");
    const ids = await call("/matches", { puuid, count: opts.count || 20 });
    if (!Array.isArray(ids)) throw new Error("試合のリストを読めませんでした");
    const todo = ids.filter(x => !have.has(x));
    log(ids.length + "試合のうち、新しい試合 " + todo.length + "件");
    const add = [];
    for (let i = 0; i < todo.length; i++) {
      try {
        const c = RC().compact(await call("/match", { matchId: todo[i] }), puuid);
        if (c && c.id) { add.push(c); log("✓ " + new Date(c.ts).toLocaleString("ja-JP", { month: "numeric", day: "numeric", hour: "2-digit", minute: "2-digit" }) + "　" + c.me.pl + "位"); }
      } catch (e) { log("✗ " + todo[i] + "：" + e.message); }
      if (opts.progress) opts.progress((i + 1) / todo.length);
      await new Promise(z => setTimeout(z, 120));
    }
    // 新しい試合があるとき・まだ保存が無いとき・保存の形が古いとき（opts.v）に書く
    const list = (add.length || !cur.length || (opts.v != null && opts.v !== RC().VER)) ? await saveReviewUser(uid, info, cur, add) : cur;
    return { added: add.length, list };
  }
  // 管理者：全員ぶんの取り込みを Bot にお願いする（1分以内に始まる）
  async function requestReviewAll() {
    if (!isAdmin()) throw new Error("管理者のみです");
    const db = openDb();
    if (!db) throw new Error("データベースにつながっていません");
    await db.collection("lboard_index").doc("review_cfg").set({ requestAt: Date.now() }, { merge: true });
  }
  // 管理者：プロの試合だけの取り込みを Bot にお願いする（keys を省くと全員。1分以内に始まる）
  async function requestReviewPros(keys) {
    if (!isAdmin()) throw new Error("管理者のみです");
    const db = openDb();
    if (!db) throw new Error("データベースにつながっていません");
    await db.collection("lboard_index").doc("review_cfg").set({ requestProAt: Date.now(), requestProKeys: (keys || []).filter(Boolean) }, { merge: true });
  }
  async function loadReviewCfg() { return (await rvGet("review_cfg")) || {}; }

  /* =============================================================
     ナンバービンゴ（bingo.html・トライアスロンの種目）
     lboard_index/bingo
       { status: "entry"（カード作成中）| "play"（ガチャ中）| "end",
         title,
         cards: { "u_<id>": { name, avatar, nums: [25個・1〜100・重なりなし・左上から右へ], at } },
         draws: [{ t: "n", n: 42, at } | { t: "p", u: "u_<id>", at }]（ガチャで出たもの。p＝その人の名前のくじ）,
         picks: { "u_<id>": { n, at } }（名前のくじが出た人が、自分で選んで開けた数字。その人のカードだけ開く）,
         updatedAt }
     ・カードの数字は本人が入れる（カード作成中だけ。管理者はいつでも）
     ・ガチャは管理者。数字 1〜100 と、カードを作った人の名前のくじ（1人1枚）から1つ出る
     ============================================================= */
  const BINGO_DOC = "bingo", BINGO_MAX = 100;
  function normBingo(d) {
    d = d || {};
    const cards = {};
    Object.entries(d.cards || {}).forEach(([k, c]) => {
      if (!c || !/^u_[\w-]+$/.test(k) || !Array.isArray(c.nums) || c.nums.length !== 25) return;
      cards[k] = { name: String(c.name || "—"), avatar: String(c.avatar || ""), nums: c.nums.map(Number), at: c.at || 0 };
    });
    const draws = (Array.isArray(d.draws) ? d.draws : []).filter(x => x && (x.t === "n" && x.n >= 1 && x.n <= BINGO_MAX || x.t === "p" && /^u_[\w-]+$/.test(x.u)));
    const picks = {};
    Object.entries(d.picks || {}).forEach(([k, p]) => { if (p && p.n >= 1 && p.n <= BINGO_MAX) picks[k] = { n: +p.n, at: p.at || 0 }; });
    return { status: ["entry", "play", "end"].includes(d.status) ? d.status : "entry", title: typeof d.title === "string" && d.title ? d.title : "ナンバービンゴ",
      cards, draws, picks, updatedAt: d.updatedAt || 0 };
  }
  // 5×5 のライン（たて5・よこ5・ななめ2）
  const BINGO_LINES = (() => {
    const L = [];
    for (let r = 0; r < 5; r++) L.push([0, 1, 2, 3, 4].map(c => r * 5 + c));
    for (let c = 0; c < 5; c++) L.push([0, 1, 2, 3, 4].map(r => r * 5 + c));
    L.push([0, 6, 12, 18, 24]); L.push([4, 8, 12, 16, 20]);
    return L;
  })();
  function bingoCheckNums(nums) {
    if (!Array.isArray(nums) || nums.length !== 25) return "25マスぜんぶに数字を入れてください";
    const n = nums.map(x => Number(x));
    if (n.some(x => !Number.isInteger(x) || x < 1 || x > BINGO_MAX)) return "数字は 1〜" + BINGO_MAX + " で入れてください";
    if (new Set(n).size !== 25) return "同じ数字が2回入っています";
    return "";
  }
  /* いまの状態。出た順に1つずつ見て、だれが何回目でビンゴしたかも出す
     返り値 { drawn: Set（出た数字）, step（ガチャの回数）, last（最後に出たもの）, users: { uid: { open:Set（開いたマスの番号）, lines, lineList, reach:Set, firstStep, pickable, pick } }, pool（残り） } */
  function bingoState(B) {
    const drawn = new Set(), users = {};
    Object.entries(B.cards).forEach(([uid, c]) => { users[uid] = { open: new Set(), lines: 0, lineList: [], reach: new Set(), firstStep: 0, pickable: false, pick: B.picks[uid] ? B.picks[uid].n : 0 }; });
    // 出来事を時間の順に（ガチャ・名前のくじで選んだ数字）
    const ev = B.draws.map((d, i) => ({ at: d.at || 0, i, d })).concat(Object.entries(B.picks).map(([u, p]) => ({ at: p.at || 0, i: 1e9, pick: u, n: p.n })))
      .sort((a, b) => a.at - b.at || a.i - b.i);
    let step = 0;
    const upd = uid => {
      const u = users[uid], c = B.cards[uid]; if (!u || !c) return;
      c.nums.forEach((n, k) => { if (drawn.has(n) || (u.pickedYet && n === u.pick)) u.open.add(k); });
      const ls = BINGO_LINES.filter(l => l.every(k => u.open.has(k)));
      u.lines = ls.length; u.lineList = ls;
      if (u.lines && !u.firstStep) u.firstStep = step;
    };
    ev.forEach(e => {
      if (e.d) {
        step++;
        if (e.d.t === "n") { drawn.add(e.d.n); Object.keys(users).forEach(upd); }
        else if (users[e.d.u]) users[e.d.u].pickable = true;
      } else if (users[e.pick]) { users[e.pick].pickedYet = true; upd(e.pick); }
    });
    Object.entries(users).forEach(([uid, u]) => {
      if (u.pick) u.pickable = false;
      // リーチ：あと1マスのライン
      BINGO_LINES.forEach(l => { const rest = l.filter(k => !u.open.has(k)); if (rest.length === 1) u.reach.add(rest[0]); });
      delete u.pickedYet;
    });
    const drawnP = new Set(B.draws.filter(d => d.t === "p").map(d => d.u));
    const pool = { nums: [], people: Object.keys(B.cards).filter(u => !drawnP.has(u)) };
    for (let n = 1; n <= BINGO_MAX; n++) if (!drawn.has(n)) pool.nums.push(n);
    return { drawn, step: B.draws.length, last: B.draws[B.draws.length - 1] || null, users, pool };
  }
  // 順位：先にビンゴした人（ガチャの回数が少ない）が上 → 同じ回なら、ライン数が多い → 開いたマスが多い
  //       ビンゴしていない人は、ビンゴした人より下（開いたマスが多い順）
  function bingoRanking(B, S) {
    S = S || bingoState(B);
    const rows = Object.keys(B.cards).map(uid => ({ uid, lines: S.users[uid].lines, first: S.users[uid].firstStep || 1e9, open: S.users[uid].open.size }));
    const cmp = (a, b) => a.first - b.first || b.lines - a.lines || b.open - a.open;
    rows.sort((a, b) => cmp(a, b) || String(B.cards[a.uid].name).localeCompare(String(B.cards[b.uid].name), "ja"));
    rows.forEach((r, i) => { const p = rows[i - 1]; r.rank = p && cmp(p, r) === 0 ? p.rank : i + 1; });
    return rows;
  }
  function bingoRef() { const db = openDb(); return db ? db.collection("lboard_index").doc(BINGO_DOC) : null; }
  async function loadBingo() {
    const ref = bingoRef();
    try {
      if (ref) { const s = await ref.get(); return normBingo(s.exists ? s.data() : null); }
      return normBingo(JSON.parse(localStorage.getItem("mcc-lb2-" + BINGO_DOC) || "null"));
    } catch (e) { console.warn("ビンゴを読めませんでした", e); return normBingo(null); }
  }
  // みんなの画面をいっしょに動かす（変わったらすぐ cb が呼ばれる）。返り値で止める
  function watchBingo(cb) {
    const ref = bingoRef();
    if (ref && ref.onSnapshot) return ref.onSnapshot(s => cb(normBingo(s.exists ? s.data() : null)), e => console.warn("bingo", e));
    let stop = false;
    const tick = async () => { if (stop) return; cb(await loadBingo()); setTimeout(tick, 4000); };
    tick();
    return () => { stop = true; };
  }
  async function bingoWrite(patch) {
    const ref = bingoRef();
    patch.updatedAt = Date.now();
    if (ref) await ref.set(patch, { merge: true });
    else {
      const raw = JSON.parse(localStorage.getItem("mcc-lb2-" + BINGO_DOC) || "{}");
      const deep = (a, b) => { Object.entries(b).forEach(([k, v]) => { if (v && typeof v === "object" && !Array.isArray(v) && a[k] && typeof a[k] === "object") deep(a[k], v); else if (v === null) delete a[k]; else a[k] = v; }); };
      deep(raw, JSON.parse(JSON.stringify(patch))); localStorage.setItem("mcc-lb2-" + BINGO_DOC, JSON.stringify(raw));
    }
  }
  const bingoDel = () => (typeof firebase !== "undefined" && firebase.firestore && firebase.firestore.FieldValue) ? firebase.firestore.FieldValue.delete() : null;
  // カードを保存（本人。カード作成中だけ。管理者はいつでも・だれのでも）
  async function saveBingoCard(uid, who, nums) {
    const me = Session.get(), myId = me && me.discord ? "u_" + me.discord.id : "";
    if (!/^u_[\w-]+$/.test(uid)) throw new Error("IDが正しくありません");
    if (uid !== myId && !isAdmin()) throw new Error("自分のカードだけ作れます");
    const err = bingoCheckNums(nums); if (err) throw new Error(err);
    const B = await loadBingo();
    if (B.status !== "entry" && !isAdmin()) throw new Error("もうビンゴが始まっているので、カードは変えられません");
    await bingoWrite({ cards: { [uid]: { name: String((who && who.name) || "—").slice(0, 40), avatar: String((who && who.avatar) || ""), nums: nums.map(Number), at: Date.now() } } });
  }
  async function removeBingoCard(uid) {
    if (!isAdmin()) throw new Error("管理者のみです");
    await bingoWrite({ cards: { [uid]: bingoDel() }, picks: { [uid]: bingoDel() } });
  }
  // ガチャ（管理者）。出たものを返す { t:"n", n } か { t:"p", u }
  async function bingoDraw() {
    if (!isAdmin()) throw new Error("ガチャは管理者だけが回せます");
    const B = await loadBingo(), S = bingoState(B);
    const pool = S.pool.nums.map(n => ({ t: "n", n })).concat(S.pool.people.map(u => ({ t: "p", u })));
    if (!pool.length) throw new Error("もう出せるものがありません");
    const a = new Uint32Array(1); (window.crypto || {}).getRandomValues ? crypto.getRandomValues(a) : (a[0] = Math.floor(Math.random() * 4294967295));
    const hit = Object.assign({}, pool[a[0] % pool.length], { at: Date.now() });
    await bingoWrite({ draws: B.draws.concat([hit]), status: "play" });
    return hit;
  }
  // ひとつ前のガチャを取り消す（管理者）。名前のくじなら、その人が選んだ数字も消す
  async function bingoUndo() {
    if (!isAdmin()) throw new Error("管理者のみです");
    const B = await loadBingo();
    if (!B.draws.length) return null;
    const last = B.draws[B.draws.length - 1];
    const patch = { draws: B.draws.slice(0, -1) };
    if (last.t === "p" && B.picks[last.u]) patch.picks = { [last.u]: bingoDel() };
    await bingoWrite(patch);
    return last;
  }
  // 名前のくじが出た人が、開けたい数字を選ぶ（本人。管理者は代わりに選べる）
  async function bingoPick(uid, n) {
    const me = Session.get(), myId = me && me.discord ? "u_" + me.discord.id : "";
    if (uid !== myId && !isAdmin()) throw new Error("自分のカードだけ選べます");
    const B = await loadBingo(), S = bingoState(B), u = S.users[uid], c = B.cards[uid];
    if (!u || !c) throw new Error("カードがありません");
    if (!u.pickable) throw new Error(u.pick ? "もう選んであります" : "あなたの名前のくじはまだ出ていません");
    const k = c.nums.indexOf(+n);
    if (k < 0) throw new Error("その数字はカードにありません");
    if (u.open.has(k)) throw new Error("そのマスはもう開いています");
    await bingoWrite({ picks: { [uid]: { n: +n, at: Date.now() } } });
  }
  async function bingoSetStatus(status) {
    if (!isAdmin()) throw new Error("管理者のみです");
    if (!["entry", "play", "end"].includes(status)) throw new Error("状態が正しくありません");
    await bingoWrite({ status });
  }
  // やり直し（管理者）。keepCards=true ならカードは残して、ガチャと選んだ数字だけ消す
  async function bingoReset(keepCards) {
    if (!isAdmin()) throw new Error("管理者のみです");
    const ref = bingoRef();
    const B = await loadBingo();
    const next = { status: "entry", title: B.title, cards: keepCards ? B.cards : {}, draws: [], picks: {}, updatedAt: Date.now() };
    if (ref) await ref.set(next);
    else localStorage.setItem("mcc-lb2-" + BINGO_DOC, JSON.stringify(next));
  }

  /* =============================================================
     トライアスロン（triathlon.html）
     lboard_index/tri         … 設定と結果（管理者）
       { title, sub, regOpen, events: [{ id, name, icon, img（アイコンの画像）, desc, src（"bingo"＝ナンバービンゴから自動／"stamp"＝スタンプビンゴから自動／"manual"＝手入力）,
           mode（"rank"＝順位を入れる／"high"＝数が多いほど上／"low"＝少ないほど上）, unit, link, linkLabel }],
         points: [1位の得点, 2位, ...], rest（それより下の順位の得点）,
         prizes: [{ rank, text }], prizeNote, special,
         results: { <種目ID>: { "u_<id>": 数 } }, updatedAt }
     lboard_index/tri_entries … 参加登録 { users: { "u_<id>": { name, avatar, at, by } } }
     ============================================================= */
  const TRI_DOC = "tri", TRI_ENT = "tri_entries";
  function defaultTriCfg() {
    return {
      title: "ハッシュテイル校 トライアスロン",
      sub: "3つの競技でてっぺんをめざせ！！",
      regOpen: true,
      events: [
        { id: "bingo", name: "ビンゴ", icon: "🎯", desc: "数字のガチャでマスを開けろ！", src: "bingo", mode: "high", unit: "ライン", link: "bingo.html", linkLabel: "ビンゴを開く" },
        { id: "roblox", name: "Roblox TFT", icon: "🧱", desc: "ロブロックス版TFTでガチンコ勝負！", src: "manual", mode: "rank", unit: "位", link: "", linkLabel: "" },
        { id: "secret", name: "ひみつの競技", icon: "❓", desc: "近日公開…！", src: "manual", mode: "rank", unit: "位", link: "", linkLabel: "" }
      ],
      points: [10, 8, 6, 5, 4, 3, 2, 1],
      rest: 1,
      prizes: [{ rank: "1位", text: "1/9の焼肉・BBQおごり" }, { rank: "2位", text: "焼肉・BBQ 半額おごり" }, { rank: "3位", text: "バトルパス" }],
      prizeNote: "焼肉に来られない人には、順位に相当する景品をプレゼント！",
      special: "特別賞もあるかも！？",
      results: {},
      opening: defaultTriOpening()
    };
  }
  /* 開会式スライド（opening.html）の中身。種目・景品・得点は上の設定をそのまま使う */
  function defaultTriOpening() {
    return {
      open: false,           // false のあいだは管理者だけが見られる
      sub: "開会式",
      practice: "〇/〇（〇）〜 〇/〇（〇）", practiceNote: "Roblox TFT の遊び方をためしたり、ビンゴのカードを作っておこう！",
      date: "〇/〇（〇） 〇〇:〇〇 〜", dateNote: "VCに集まって、3つのゲームで勝負！",
      games: {
        bingo: { secret: false, lines: ["1〜100の数字を25マスに入れて、自分だけのカードを作る", "ガチャで出た数字が自動で開く", "名前のくじが出たら、好きな数字を1つ開けられる！", "たて・よこ・ななめでビンゴ！ 早くビンゴした人が上"] },
        roblox: { secret: false, lines: ["ロブロックス版の TFT で勝負！", "試合の順位で得点が決まる", "Roblox のアカウントを用意しておこう"] },
        secret: { secret: true, lines: ["当日発表…！ お楽しみに！"] }
      },
      rules: ["3つのゲームの合計得点で総合順位が決まる（同点なら、いい順位をたくさん取った人が上）", "参加登録はサイトの「トライアスロン」ページから（HOME → 遊び場）", "順位と得点は、サイトでいつでも見られる", "みんなで楽しく！ マナーを守って遊ぼう"],
      closing: "てっぺんめざして、がんばろう！"
    };
  }
  function normTriOpening(o, events) {
    const d = defaultTriOpening(); o = o || {};
    const str = (v, def, n) => typeof v === "string" ? v.slice(0, n || 200) : def;
    const lines = (a, def) => (Array.isArray(a) ? a : def || []).map(x => String(x || "").slice(0, 80)).filter(Boolean).slice(0, 8);
    const games = {};
    (events || []).forEach(e => { const g = (o.games || {})[e.id] || d.games[e.id] || {}; games[e.id] = { secret: !!g.secret, lines: lines(g.lines, []) }; });
    return { open: !!o.open, sub: str(o.sub, d.sub, 30), practice: str(o.practice, d.practice, 60), practiceNote: str(o.practiceNote, d.practiceNote, 120),
      date: str(o.date, d.date, 60), dateNote: str(o.dateNote, d.dateNote, 120), games, rules: lines(o.rules, d.rules), closing: str(o.closing, d.closing, 120),
      slides: normTriSlides(o.slides, events) };
  }
  /* 開会式スライドの並び（スライドの編集で、順番・表示/非表示・文字・自由スライドを変えられる）
     slides: [{ id, type: "title"|"about"|"game"|"prizes"|"schedule"|"rules"|"closing"|"custom", on, ev（game の種目ID）, f: { 文字の上書き } }]
     ・決まったスライド（タイトルなど）は消せない（非表示にはできる）。種目のスライドは種目の数だけ自動で入る */
  const TRI_FIXED = ["title", "about", "prizes", "schedule", "rules", "closing"];
  function normTriSlideF(f) {
    const out = {};
    Object.entries(f && typeof f === "object" ? f : {}).slice(0, 30).forEach(([k, v]) => {
      if (!/^\w{1,20}$/.test(k)) return;
      const okImg = v => typeof v === "string" && (/^img:[\w-]{1,40}$/.test(v) || (v.length < 300000 && /^(data:image\/|https?:\/\/|assets\/)/.test(v)));
      if (typeof v === "boolean") out[k] = v;
      else if (typeof v === "number") out[k] = isFinite(v) ? Math.round(v * 1000) / 1000 : 0;
      else if (typeof v === "string") out[k] = ["img", "bg", "mas"].includes(k) ? (okImg(v) ? v : "") : v.slice(0, 300);
      // 置いた画像 [{ src, x, y（舞台の中の位置・%）, w（幅・%）, r（回転・度） }]
      else if (k === "imgs" && Array.isArray(v)) out[k] = v.filter(x => x && okImg(x.src)).slice(0, 12).map(x => ({ src: x.src,
        x: Math.max(-20, Math.min(120, +x.x || 50)), y: Math.max(-20, Math.min(120, +x.y || 50)), w: Math.max(2, Math.min(150, +x.w || 20)), r: Math.max(-180, Math.min(180, +x.r || 0)) }));
      else if (Array.isArray(v)) out[k] = v.slice(0, 12).map(x => x && typeof x === "object" ? { ic: String(x.ic || "").slice(0, 8), t: String(x.t || "").slice(0, 40), d: String(x.d || "").slice(0, 120) } : String(x == null ? "" : x).slice(0, 160));
    });
    return out;
  }
  /* スライドの画像は1枚ずつ別のドキュメント（lboard_index/triimg_<ID>）に置く（設定のドキュメントが1MBをこえないように）
     スライドの中では "img:<ID>" で指す */
  async function saveTriImg(dataUrl) {
    if (!isAdmin()) throw new Error("画像は管理者のみ入れられます");
    const v = /^data:image\/(png|jpeg|webp|gif);base64,/.test(String(dataUrl || "")) ? String(dataUrl) : "";
    if (!v) throw new Error("画像を読めませんでした");
    if (v.length > 900000) throw new Error("画像が大きすぎます（もう少し小さい画像にしてください）");
    const id = Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
    const db = openDb();
    if (db) await db.collection("lboard_index").doc("triimg_" + id).set({ img: v, at: Date.now() });
    else localStorage.setItem("mcc-lb2-triimg_" + id, v);
    return "img:" + id;
  }
  // "img:<ID>" の画像をまとめて読む { "img:<ID>": dataURL }
  async function loadTriImgs(refs) {
    const out = {}, db = openDb();
    await Promise.all([...new Set((refs || []).filter(r => /^img:[\w-]+$/.test(r)))].map(async r => {
      const id = r.slice(4);
      try {
        if (db) { const s = await db.collection("lboard_index").doc("triimg_" + id).get(); if (s.exists && s.data().img) out[r] = s.data().img; }
        else { const v = localStorage.getItem("mcc-lb2-triimg_" + id); if (v) out[r] = v; }
      } catch (e) { console.warn("スライドの画像を読めませんでした", r, e); }
    }));
    return out;
  }
  function normTriSlides(list, events) {
    const evIds = (events || []).map(e => e.id);
    let out = (Array.isArray(list) ? list : []).filter(x => x && (TRI_FIXED.includes(x.type) || x.type === "custom" || (x.type === "game" && evIds.includes(x.ev))))
      .slice(0, 40).map((x, i) => ({ id: /^[\w-]{1,24}$/.test(x.id) ? x.id : x.type + "_" + i, type: x.type, on: x.on !== false, ev: x.type === "game" ? x.ev : "", f: normTriSlideF(x.f) }));
    // 同じものが2つあれば後ろを消す
    const seen = new Set();
    out = out.filter(x => { const k = x.type === "custom" ? x.id : x.type + ":" + x.ev; if (seen.has(k)) return false; seen.add(k); return true; });
    const has = (t, ev) => out.some(x => x.type === t && (t !== "game" || x.ev === ev));
    // 決まったスライド・種目のスライドが足りなければ、ふつうの位置に足す
    const at = t => { const i = out.findIndex(x => x.type === t); return i < 0 ? out.length : i; };
    if (!has("title")) out.unshift({ id: "title", type: "title", on: true, ev: "", f: {} });
    if (!has("about")) out.splice(at("title") + 1, 0, { id: "about", type: "about", on: true, ev: "", f: {} });
    evIds.forEach(id => {
      if (has("game", id)) return;
      const lastGame = out.map(x => x.type).lastIndexOf("game");
      out.splice(lastGame >= 0 ? lastGame + 1 : at("about") + 1, 0, { id: "game_" + id, type: "game", on: true, ev: id, f: {} });
    });
    ["prizes", "schedule", "rules", "closing"].forEach(t => { if (!has(t)) { const i = t === "closing" ? out.length : at("closing"); out.splice(i, 0, { id: t, type: t, on: true, ev: "", f: {} }); } });
    return out;
  }
  function normTriCfg(c) {
    const d = defaultTriCfg(); c = c || {};
    const str = (v, def, n) => typeof v === "string" ? v.slice(0, n || 200) : def;
    const evs = (Array.isArray(c.events) && c.events.length ? c.events : d.events).slice(0, 6).map((e, i) => ({
      id: /^[\w-]{1,24}$/.test(e && e.id) ? e.id : "e" + (i + 1),
      name: str(e.name, "種目" + (i + 1), 30), icon: str(e.icon, "🏅", 8), desc: str(e.desc, "", 80),
      src: ["stamp", "bingo"].includes(e.src) ? e.src : "manual", mode: ["rank", "high", "low", "points"].includes(e.mode) ? e.mode : "rank",
      unit: str(e.unit, "", 10), link: str(e.link, "", 300), linkLabel: str(e.linkLabel, "", 20),
      // 卓に分けて何試合かする種目（例 Roblox：4人卓で3試合 → 合計点）
      fmt: e.fmt === "tables" ? "tables" : "", games: Math.max(1, Math.min(10, parseInt(e.games, 10) || 3)), tsize: Math.max(2, Math.min(12, parseInt(e.tsize, 10) || 4)),
      // アイコンの画像（あれば絵文字の代わりに出す）。data:image（管理者が入れた画像を縮めたもの）か URL
      img: typeof e.img === "string" && e.img.length < 300000 && /^(data:image\/|https?:\/\/|assets\/)/.test(e.img) ? e.img : ""
    }));
    const pts = (Array.isArray(c.points) ? c.points : d.points).map(Number).filter(n => isFinite(n)).slice(0, 50);
    return {
      title: str(c.title, d.title, 40) || d.title, sub: str(c.sub, d.sub, 60), regOpen: c.regOpen !== false,
      events: evs, points: pts.length ? pts : d.points, rest: isFinite(+c.rest) ? +c.rest : d.rest,
      // 景品の画像 img は "img:<ID>"（別のドキュメント・saveTriImg）か URL
      prizes: (Array.isArray(c.prizes) ? c.prizes : d.prizes).slice(0, 10).map(p => ({ rank: str(p && p.rank, "", 12), text: str(p && p.text, "", 60),
        img: p && typeof p.img === "string" && (/^img:[\w-]{1,40}$/.test(p.img) || /^(https?:\/\/|assets\/)/.test(p.img)) ? p.img : "" })),
      prizeNote: str(c.prizeNote, d.prizeNote, 120), special: str(c.special, d.special, 60),
      results: (c.results && typeof c.results === "object") ? c.results : {}, updatedAt: c.updatedAt || 0,
      matches: normTriMatches(c.matches),
      opening: normTriOpening(c.opening, evs)
    };
  }
  /* 卓と試合ごとの点数 matches: { <種目ID>: { tables: [[uid, ...], ...], scores: { uid: [1試合目, 2試合目, ...]（空は null） } } } */
  function normTriMatches(m) {
    const out = {};
    Object.entries(m && typeof m === "object" ? m : {}).forEach(([id, v]) => {
      if (!/^[\w-]{1,24}$/.test(id) || !v) return;
      const tables = (Array.isArray(v.tables) ? v.tables : (v.tables && typeof v.tables === "object" ? Object.values(v.tables) : [])).slice(0, 40)
        .map(t => (Array.isArray(t) ? t : (t && typeof t === "object" ? Object.values(t) : [])).filter(u => /^u_[\w-]+$/.test(u)).slice(0, 12));
      const scores = {};
      Object.entries(v.scores || {}).forEach(([u, a]) => {
        if (!/^u_[\w-]+$/.test(u)) return;
        scores[u] = (Array.isArray(a) ? a : Object.values(a || {})).slice(0, 10).map(x => x === "" || x == null || !isFinite(+x) ? null : +x);
      });
      out[id] = { tables, scores };
    });
    return out;
  }
  // 卓と点数を保存して、種目の結果（合計点）も入れる
  async function saveTriMatch(eventId, data) {
    if (!isAdmin()) throw new Error("管理者のみです");
    if (!/^[\w-]{1,24}$/.test(eventId)) throw new Error("種目IDが正しくありません");
    const m = normTriMatches({ [eventId]: data })[eventId] || { tables: [], scores: {} };
    // Firestore は配列の中の配列が入らないので、卓は { "0": [...], "1": [...] } の形で保存する
    const store = { tables: Object.fromEntries(m.tables.map((t, i) => [String(i), t])), scores: m.scores };
    const sums = {};
    Object.entries(m.scores).forEach(([u, a]) => { const v = a.filter(x => x != null); if (v.length) sums[u] = Math.round(v.reduce((x, y) => x + y, 0) * 1000) / 1000; });
    const db = openDb();
    if (db) {
      const ref = db.collection("lboard_index").doc(TRI_DOC);
      try { await ref.update({ ["matches." + eventId]: store, ["results." + eventId]: sums, updatedAt: Date.now() }); }
      catch (e) { await ref.set({ matches: { [eventId]: store }, results: { [eventId]: sums }, updatedAt: Date.now() }, { merge: true }); }
    } else {
      const raw = JSON.parse(localStorage.getItem("mcc-lb2-" + TRI_DOC) || "{}");
      raw.matches = raw.matches || {}; raw.matches[eventId] = store; raw.results = raw.results || {}; raw.results[eventId] = sums;
      localStorage.setItem("mcc-lb2-" + TRI_DOC, JSON.stringify(raw));
    }
    return { match: m, sums };
  }
  async function loadTri() {
    const db = openDb();
    try {
      if (db) {
        const [a, b] = await Promise.all([db.collection("lboard_index").doc(TRI_DOC).get(), db.collection("lboard_index").doc(TRI_ENT).get()]);
        const ent = {};
        Object.entries((b.exists && b.data().users) || {}).forEach(([k, v]) => { if (v && /^u_[\w-]+$/.test(k)) ent[k] = v; });
        return { cfg: normTriCfg(a.exists ? a.data() : null), entries: ent };
      }
      return { cfg: normTriCfg(JSON.parse(localStorage.getItem("mcc-lb2-" + TRI_DOC) || "null")), entries: (JSON.parse(localStorage.getItem("mcc-lb2-" + TRI_ENT) || "{}").users) || {} };
    } catch (e) { console.warn("トライアスロンを読めませんでした", e); return { cfg: normTriCfg(null), entries: {} }; }
  }
  // 設定を保存（結果は saveTriResult で。ここでは results を書きかえない）
  async function saveTriCfg(cfg) {
    if (!isAdmin()) throw new Error("管理者のみです");
    const c = normTriCfg(cfg);
    const keep = { title: c.title, sub: c.sub, regOpen: c.regOpen, events: c.events, points: c.points, rest: c.rest, prizes: c.prizes, prizeNote: c.prizeNote, special: c.special, opening: c.opening, updatedAt: Date.now() };
    const db = openDb();
    if (db) await db.collection("lboard_index").doc(TRI_DOC).set(keep, { merge: true });
    else localStorage.setItem("mcc-lb2-" + TRI_DOC, JSON.stringify(Object.assign(JSON.parse(localStorage.getItem("mcc-lb2-" + TRI_DOC) || "{}"), keep)));
    return c;
  }
  // ある種目の結果をまるごと保存 map = { "u_<id>": 数 }（空欄の人は入れない）
  async function saveTriResult(eventId, map) {
    if (!isAdmin()) throw new Error("管理者のみです");
    if (!/^[\w-]{1,24}$/.test(eventId)) throw new Error("種目IDが正しくありません");
    const clean = {};
    Object.entries(map || {}).forEach(([k, v]) => { if (/^u_[\w-]+$/.test(k) && v !== "" && v != null && isFinite(+v)) clean[k] = +v; });
    const db = openDb();
    if (db) {
      const ref = db.collection("lboard_index").doc(TRI_DOC);
      try { await ref.update({ ["results." + eventId]: clean, updatedAt: Date.now() }); }
      catch (e) { await ref.set({ results: { [eventId]: clean }, updatedAt: Date.now() }, { merge: true }); }
    } else {
      const raw = JSON.parse(localStorage.getItem("mcc-lb2-" + TRI_DOC) || "{}"); raw.results = raw.results || {}; raw.results[eventId] = clean;
      localStorage.setItem("mcc-lb2-" + TRI_DOC, JSON.stringify(raw));
    }
    return clean;
  }
  /* 参加登録（本人。管理者はだれでも）。on=false で取り消し */
  async function triRegister(uid, who, on) {
    const me = Session.get(), myId = me && me.discord ? "u_" + me.discord.id : "";
    if (!/^u_[\w-]+$/.test(uid)) throw new Error("IDが正しくありません");
    if (uid !== myId && !isAdmin()) throw new Error("自分の登録だけできます");
    const { cfg } = await loadTri();
    if (!cfg.regOpen && !isAdmin()) throw new Error("参加登録は締め切りました");
    const db = openDb();
    const v = { name: String((who && who.name) || "—").slice(0, 40), avatar: String((who && who.avatar) || ""), at: Date.now(), by: myId };
    if (db) {
      const ref = db.collection("lboard_index").doc(TRI_ENT);
      if (on) await ref.set({ users: { [uid]: v }, updatedAt: Date.now() }, { merge: true });
      else await ref.set({ users: { [uid]: firebase.firestore.FieldValue.delete() }, updatedAt: Date.now() }, { merge: true });
    } else {
      const raw = JSON.parse(localStorage.getItem("mcc-lb2-" + TRI_ENT) || "{}"); raw.users = raw.users || {};
      if (on) raw.users[uid] = v; else delete raw.users[uid];
      localStorage.setItem("mcc-lb2-" + TRI_ENT, JSON.stringify(raw));
    }
  }
  /* 順位と得点の計算
     stamps … loadStamps() の users（スタンプビンゴの種目）。stampCfg … loadStampCfg()。bingo … loadBingo()（ナンバービンゴの種目）
     返り値 { rows: [{ uid, total, rank, ev: { <種目ID>: { v, label, rank, pts } } }]（総合順位の順）, byEvent: { <種目ID>: rows } } */
  function triScore(cfg, entries, stampCfg, stamps, bingo) {
    const BS = bingo ? bingoState(bingo) : null;
    const uids = Object.keys(entries || {});
    const ptsOf = r => r == null ? 0 : (r - 1 < cfg.points.length ? cfg.points[r - 1] : cfg.rest);
    const rows = uids.map(uid => ({ uid, total: 0, rank: 0, ev: {} }));
    const byEvent = {};
    cfg.events.forEach(e => {
      // 比べる値（key は配列。前から順にくらべる）
      const list = [];
      rows.forEach(r => {
        let key = null, label = "";
        if (e.src === "bingo") {
          const u = BS && BS.users[r.uid];
          if (u && BS.step) {
            key = [u.firstStep || 1e9, -u.lines, -u.open.size];   // 先にビンゴした人が上
            label = u.firstStep ? u.firstStep + "回目でビンゴ・" + u.lines + "ライン" : "ビンゴなし・" + u.open.size + "マス";
          }
        } else if (e.src === "stamp") {
          const u = stamps && stamps[r.uid];
          if (u && stampCfg) {
            const S = stampStatus(stampCfg, u.stamps);
            if (S.count > 0) {
              key = [-S.lines, -S.count, u.completeAt || 9e15];
              label = S.lines + "ライン・" + S.count + "マス";
            }
          }
        } else {
          const v = ((cfg.results || {})[e.id] || {})[r.uid];
          if (v != null && v !== "" && isFinite(+v)) {
            // points … 入れた数がそのまま得点（多いほど上）
            key = [e.mode === "high" || e.mode === "points" ? -v : +v];
            label = e.mode === "rank" ? "入力 " + v + (e.unit || "位") : e.mode === "points" ? v + "点" : v + (e.unit || "");
            if (e.fmt === "tables") { const sc = (((cfg.matches || {})[e.id] || {}).scores || {})[r.uid] || []; label = "合計 " + v + "点（" + sc.slice(0, e.games).map(x => x == null ? "-" : x).join(" / ") + "）"; }
          }
        }
        r.ev[e.id] = { v: key, label, rank: null, pts: 0 };
        if (key) list.push(r);
      });
      const cmp = (a, b) => { const x = a.ev[e.id].v, y = b.ev[e.id].v; for (let i = 0; i < x.length; i++) if (x[i] !== y[i]) return x[i] - y[i]; return 0; };
      list.sort(cmp);
      list.forEach((r, i) => {
        const prev = list[i - 1];
        r.ev[e.id].rank = prev && cmp(prev, r) === 0 ? prev.ev[e.id].rank : i + 1;
        r.ev[e.id].pts = e.src === "manual" && e.mode === "points" ? +(((cfg.results || {})[e.id] || {})[r.uid]) || 0 : ptsOf(r.ev[e.id].rank);
      });
      byEvent[e.id] = list.slice();
    });
    rows.forEach(r => { r.total = cfg.events.reduce((a, e) => a + (r.ev[e.id].pts || 0), 0); r.played = cfg.events.filter(e => r.ev[e.id].rank).length; });
    // 総合：得点の合計 → 同点なら 1位の数 → 2位の数 …（それでも同じなら同じ順位）
    const best = r => cfg.events.map(e => r.ev[e.id].rank).filter(Boolean).sort((a, b) => a - b);
    const cmpT = (a, b) => {
      if (b.total !== a.total) return b.total - a.total;
      const x = best(a), y = best(b);
      for (let i = 0; i < Math.max(x.length, y.length); i++) { const p = x[i] || 99, q = y[i] || 99; if (p !== q) return p - q; }
      return 0;
    };
    rows.sort((a, b) => cmpT(a, b) || String((entries[a.uid] || {}).name || "").localeCompare(String((entries[b.uid] || {}).name || ""), "ja"));
    rows.forEach((r, i) => { const p = rows[i - 1]; r.rank = p && cmpT(p, r) === 0 ? p.rank : i + 1; });
    return { rows, byEvent };
  }

  /* =============================================================
     チーム対抗戦（battle.html・管理コンソール →「チーム対抗戦」）
     期間中のランク戦から、1人ずつ「連続する streak 戦（既定10）で合計点がいちばん高い区間」を採用し、
     チームで足して競う。streak 戦に届かない人は、全試合の合計。

     lboard_index/battle
       { open（false のあいだは管理者だけが見られる）, title, note, start, end（ミリ秒・0＝未設定）,
         streak, points: [1位の点, …, 8位の点], mode: "sum"（全員の合計）| "avg"（1人あたりの平均）| "top"（上位 topN 人の合計）, topN,
         teams: [{ id, name, color, bonus（チーム戦などで足す点）, members: ["u_<id>", …] }], updatedAt }
     lboard_index/battle_games … 期間中のランク戦の順位だけを抜き出したもの
       { users: { "u_<id>": "<JSON: [[試合の時刻（秒）, 順位], …] 古い順>" }, at }
       ★ TFT振り返りの試合（review_<uid>）から作る。書くのは Bot の定期の取り込み・本人の取り込み・管理画面の「集計し直す」。
         Bot（chc-vc-bot/rising-poster.js の battleRows）と同じ形にすること
     ============================================================= */
  const BATTLE_DOC = "battle", BATTLE_GAMES = "battle_games";
  const BATTLE_COLORS = ["#E9B417", "#4A90D9", "#E2604F", "#3FA66B", "#9B6BDF", "#EE8A3C", "#22A5B0", "#D9599B", "#7C8F2E", "#5A6FD6",
    "#B3693A", "#2E8F7A", "#C0445E", "#7A7F8C", "#A08A1F"];
  function normBattle(d) {
    d = d || {};
    const int = (v, def, lo, hi) => { const n = Math.round(Number(v)); return v !== "" && v != null && isFinite(n) ? Math.max(lo, Math.min(hi, n)) : def; };
    const seen = new Set(), ids = new Set();
    const teams = (Array.isArray(d.teams) ? d.teams : []).filter(Boolean).slice(0, 40).map((t, i) => {
      let id = /^[\w-]{1,24}$/.test(t.id || "") ? t.id : "t" + (i + 1);
      while (ids.has(id)) id += "x";
      ids.add(id);
      return {
        id, name: String(t.name || "").trim().slice(0, 30) || "チーム" + (i + 1),
        color: /^#[0-9a-f]{6}$/i.test(t.color || "") ? t.color : BATTLE_COLORS[i % BATTLE_COLORS.length],
        bonus: int(t.bonus, 0, -9999, 9999),
        // 1人は1チームだけ
        members: (Array.isArray(t.members) ? t.members : []).map(String).filter(u => /^u_[\w-]+$/.test(u) && !seen.has(u) && seen.add(u))
      };
    });
    const pts = Array.isArray(d.points) && d.points.length === 8 ? d.points : [8, 7, 6, 5, 4, 3, 2, 1];
    return {
      open: d.open === true, title: String(d.title || "").trim().slice(0, 40) || "チーム対抗戦", note: String(d.note || "").slice(0, 300),
      start: int(d.start, 0, 0, 1e14), end: int(d.end, 0, 0, 1e14),
      streak: int(d.streak, 10, 1, 100), points: pts.map((p, i) => int(p, 8 - i, 0, 999)),
      mode: ["sum", "avg", "top"].includes(d.mode) ? d.mode : "sum", topN: int(d.topN, 5, 1, 99),
      teams, updatedAt: Number(d.updatedAt) || 0
    };
  }
  // 保存してある試合（compact の形）→ 期間中のランク戦の [時刻（秒）, 順位]（古い順）
  function battleRows(cfg, list) {
    return (list || []).filter(m => m && m.me && ReviewCore.qg(m) === "rank" && m.me.pl >= 1 && m.me.pl <= 8 &&
      cfg.start && m.ts >= cfg.start && (!cfg.end || m.ts <= cfg.end))
      .map(m => [Math.floor(m.ts / 1000), m.me.pl]).sort((a, b) => a[0] - b[0]);
  }
  function normBattleGames(d) {
    const users = {};
    Object.entries((d && d.users) || {}).forEach(([uid, s]) => {
      try {
        const a = typeof s === "string" ? JSON.parse(s) : s;
        if (Array.isArray(a)) users[uid] = a.filter(x => Array.isArray(x) && x[0] > 0 && x[1] >= 1 && x[1] <= 8).sort((x, y) => x[0] - y[0]);
      } catch (e) { }
    });
    return { users, at: (d && d.at) || 0 };
  }
  /* 1人ぶんの点。rows … [時刻（秒）, 順位]（古い順）
     戻り値 { rows（期間内だけ）, pts: [各試合の点], n, best, from, to（採用区間・両端をふくむ番号。試合なしは -1）, full, need }
     need … streak 戦に届いている人が、次の1試合で点を更新するのに必要な順位（何位以内か。0＝次の1試合では更新できない。届いていない人は null） */
  function battleBest(cfg, rows) {
    const list = (rows || []).filter(r => cfg.start && r[0] * 1000 >= cfg.start && (!cfg.end || r[0] * 1000 <= cfg.end));
    const pts = list.map(r => cfg.points[r[1] - 1] || 0), n = pts.length, k = cfg.streak;
    if (n < k) return { rows: list, pts, n, best: pts.reduce((a, b) => a + b, 0), from: n ? 0 : -1, to: n - 1, full: false, need: null };
    let sum = 0, best = -1, from = 0;
    for (let i = 0; i < n; i++) {
      sum += pts[i];
      if (i >= k) sum -= pts[i - k];
      if (i >= k - 1 && sum > best) { best = sum; from = i - k + 1; }
    }
    const tail = pts.slice(n - k + 1).reduce((a, b) => a + b, 0);   // 次の試合と組になる、直近 k-1 戦
    let need = 0;
    for (let r = 8; r >= 1; r--) if (tail + cfg.points[r - 1] > best) { need = r; break; }
    return { rows: list, pts, n, best, from, to: from + k - 1, full: true, need };
  }
  /* 全体の集計 → { teams: [{ …チーム, rank, total, base, people: [uid…点の高い順], done（streak 戦に届いた人数） }], people: { uid: battleBest＋team } } */
  function battleScore(cfg, games) {
    const people = {};
    const teams = cfg.teams.map(t => {
      t.members.forEach(u => { people[u] = Object.assign({ uid: u, team: t.id }, battleBest(cfg, (games.users || {})[u])); });
      const ord = t.members.slice().sort((a, b) => people[b].best - people[a].best || people[b].n - people[a].n);
      const use = cfg.mode === "top" ? ord.slice(0, cfg.topN) : ord;
      const sum = use.reduce((a, u) => a + people[u].best, 0);
      const base = cfg.mode === "avg" ? (ord.length ? Math.round(sum / ord.length * 10) / 10 : 0) : sum;
      return Object.assign({}, t, { people: ord, used: use.length, base, total: Math.round((base + t.bonus) * 10) / 10, done: ord.filter(u => people[u].full).length });
    });
    teams.sort((a, b) => b.total - a.total);   // 同点は、設定した並び順のまま
    teams.forEach((t, i) => { t.rank = i && teams[i - 1].total === t.total ? teams[i - 1].rank : i + 1; });
    return { teams, people };
  }
  const battleLs = n => "mcc-lb2-" + n;
  async function battleGet(name) {
    const db = openDb();
    if (!db) return JSON.parse(localStorage.getItem(battleLs(name)) || "null");
    const s = await db.collection("lboard_index").doc(name).get();
    return s.exists ? s.data() : null;
  }
  async function loadBattle() { return normBattle(await battleGet(BATTLE_DOC)); }
  async function loadBattleGames() { return normBattleGames(await battleGet(BATTLE_GAMES)); }
  // 設定と試合のどちらかが変わるたびに cb(cfg, games)。返り値で止める
  function watchBattle(cb, onErr) {
    const db = openDb();
    let cfg = null, games = null;
    const fire = () => { if (cfg && games) cb(cfg, games); };
    if (!db) {
      let stop = false;
      const tick = async () => { if (stop) return; cfg = await loadBattle(); games = await loadBattleGames(); fire(); setTimeout(tick, 5000); };
      tick();
      return () => { stop = true; };
    }
    const err = e => { console.warn("チーム対抗戦を読めませんでした", e); if (onErr) onErr(e); };
    const col = db.collection("lboard_index");
    const a = col.doc(BATTLE_DOC).onSnapshot(s => { cfg = normBattle(s.exists ? s.data() : null); fire(); }, err);
    const b = col.doc(BATTLE_GAMES).onSnapshot(s => { games = normBattleGames(s.exists ? s.data() : null); fire(); }, err);
    return () => { a(); b(); };
  }
  async function saveBattle(cfg) {
    if (!isAdmin()) throw new Error("管理者のみです");
    const c = normBattle(cfg);
    if (c.start && c.end && c.end <= c.start) throw new Error("終了は、開始よりあとの日時にしてください");
    if (c.open && !c.start) throw new Error("公開するには、開始の日時を入れてください");
    c.updatedAt = Date.now();
    const db = openDb();
    if (db) await db.collection("lboard_index").doc(BATTLE_DOC).set(c);
    else localStorage.setItem(battleLs(BATTLE_DOC), JSON.stringify(c));
    return c;
  }
  // map = { uid: rows }。入れた人のぶんだけ書きかえる
  async function putBattleGames(map) {
    const users = {};
    Object.entries(map).forEach(([u, rows]) => { users[u] = JSON.stringify(rows); });
    if (!Object.keys(users).length) return;
    const db = openDb();
    if (db) await db.collection("lboard_index").doc(BATTLE_GAMES).set({ users, at: Date.now() }, { merge: true });
    else {
      const cur = JSON.parse(localStorage.getItem(battleLs(BATTLE_GAMES)) || "{}");
      localStorage.setItem(battleLs(BATTLE_GAMES), JSON.stringify({ users: Object.assign(cur.users || {}, users), at: Date.now() }));
    }
  }
  // 1人ぶんの試合が増えたとき（saveReviewUser から）
  async function syncBattleUser(uid, list) {
    const cfg = await loadBattle();
    if (cfg.start && cfg.teams.some(t => t.members.includes(uid))) await putBattleGames({ [uid]: battleRows(cfg, list) });
  }
  /* 管理者：TFT振り返りに保存してある試合から、チームに入っている全員ぶんを作り直す（期間を変えたとき用。Riot には聞かない）
     戻り値 { ok, none: [保存された試合が無い人], fail: [読めなかった人] } */
  async function rebuildBattleGames(onProgress) {
    if (!isAdmin()) throw new Error("管理者のみです");
    const cfg = await loadBattle();
    if (!cfg.start) throw new Error("先に開始の日時を保存してください");
    const uids = [].concat(...cfg.teams.map(t => t.members)), map = {}, none = [], fail = [];
    for (let i = 0; i < uids.length; i++) {
      try {
        const r = await loadReviewUser(uids[i]);
        if (r.matches.length) map[uids[i]] = battleRows(cfg, r.matches); else none.push(uids[i]);
      } catch (e) { fail.push(uids[i]); }
      if (onProgress) onProgress(i + 1, uids.length);
    }
    await putBattleGames(map);
    return { ok: Object.keys(map).length, none, fail };
  }
  /* 強さが近くなるように n チームに分ける。people = [{ id, abs }]
     強い順に n 人ずつ区切り、区切りの中でランダムに配る。80回ためして、合計の差がいちばん小さいもの → [[id…], …]（人数の差は1人まで） */
  function battleSplit(people, n) {
    const list = people.slice().sort((a, b) => b.abs - a.abs);
    let best = null, bestGap = Infinity;
    for (let k = 0; k < 80; k++) {
      const out = Array.from({ length: n }, () => []), sum = Array(n).fill(0);
      for (let i = 0; i < list.length; i += n) {
        const slots = out.map((_, j) => j);
        for (let a = n - 1; a > 0; a--) { const b = Math.floor(Math.random() * (a + 1)); [slots[a], slots[b]] = [slots[b], slots[a]]; }
        list.slice(i, i + n).forEach((p, j) => { out[slots[j]].push(p.id); sum[slots[j]] += p.abs; });
      }
      const avg = sum.map((s, j) => out[j].length ? s / out[j].length : 0), gap = Math.max(...avg) - Math.min(...avg);
      if (gap < bestGap) { bestGap = gap; best = out; }
    }
    return best || [];
  }

  /* ---- 公開 ---- */
  window.LBCore = {
    loadSets, saveSets, normSets, cachedSets, currentSet, chooseSet, canSeeSet, inSetRoles, startNewSet, campLpSeason, SET_SCOPED, SET_SCOPED_NAMES, SET_COPY_DEFAULT,
    VERSION: "5.3",           // 各ページはこれを見て core.js が古くないか判定する
    SEATS_PER_TABLE,
    pointsFor, makeStore,
    playerById, nameOf, avatarOf,
    hasRole, rosterRoles, roleColorCss, fallbackRoleCatalog,
    isStaff, isParticipant, participants, staffRoleIds,
    isAdmin, isAdminConfigured, adminConfig,
    normVisibility, canViewBoard, visibilityLabel,
    listAllBoards, createBoard, deleteBoard, slugify,
    defaultHomeConfig, normHomeConfig, loadHomeConfig, saveHomeConfig, canSeeEntry, TINTS,
    normChild, noLink,
    cachedHomeConfig, homeConfigKey, watchHomeConfig,
    absLP, absToLabel, absToShort, rankShort, tierLines, dayKey, shiftDay, jstNow,
    loadLpData, loadLpSeason, loadLpCamp, startLpSeason, CAMP_LP_SEASON, recordLp, recordLpForSelf, registerLpMember, markLpCollected, deleteLpDay, resetLpHistory, refreshLpRolesFromDiscord, refreshMyRoles, setLpBaseline, setLpEndAt, lpEndDay, lpEnded, lpHistOf, lpHtierOf, lpSeries, lpStats, lpDailyRising,
    lpAwardStats, lpAwardRank, LP_AWARD_KINDS, AWARD_SRCS, awardPeriod, loadAwardData, awardList, vcCoachSec, coachTokens, vcTeacherChannels, loadAwardShow, saveAwardShow, loadAwardPrizeImgs, saveAwardPrizeImg, awardPrizeKey, awardPrizeKeys, normAwardShow, defaultAwardShow, lpaLabel,
    lpRange, daysBetween, syncLpRoles,
    lpGroupOrder, lpGroupIndex, lpSectionLabel, saveLpGroups,
    loadMembers, registerMember, syncMyRank, seasonRank, refreshSeasonCut, inSeason, loadLatestRanks, applyLatestRanks, latestRankOf, updateGlobalMember, removeGlobalMember,
    PROFILE_THEMES, PROFILE_PATTERNS,
    PROFILE_MAX_FREE, PROFILE_MAX_GALLERY, PROFILE_MAX_BYTES,
    PROFILE_REQUIRED, PROFILE_CATS, missingRequired, tacticsUrlFor,
    defaultProfile, normProfile, loadProfiles, loadProfile, saveProfile,
    loadProfileCards, cardOf, normCard,
    setProfileHidden, deleteProfile, profileBytes, profileThemeCss, profileScore,
    safeUrl, safeImg,
    defaultSchedule, normSchedule, loadSchedule, saveSchedule,
    scheduleWeeks, eventsOn, upcomingEvents, weekdayOf, startOfWeek, endOfWeek, WEEK_JA,
    loadThanksConfig, saveThanksConfig, loadThanksRange, THANKS_DEFAULT, loadCampGames,
    loadVcMeta, loadVcRange, vcMonthsBetween, vcHm, vcColor, vcIcon, vcAvatars, loadVcCompanions, loadExamScores, rankOfAbs,
    defaultStampCfg, normStampCfg, STAMP_IDEAS, loadStampCfg, saveStampCfg, requestStampTestPost, loadStamps, pressStamp, removeStamp, stampNeed, stampGrid, stampLines, stampStatus, STAMP_FREE,
    normBingo, BINGO_LINES, bingoCheckNums, bingoState, bingoRanking, loadBingo, watchBingo, saveBingoCard, removeBingoCard, bingoDraw, bingoUndo, bingoPick, bingoSetStatus, bingoReset,
    BATTLE_COLORS, normBattle, battleRows, battleBest, battleScore, battleSplit, loadBattle, loadBattleGames, watchBattle, saveBattle, putBattleGames, rebuildBattleGames,
    saveTriImg, loadTriImgs, saveTriMatch, defaultTriCfg, normTriCfg, loadTri, saveTriCfg, saveTriResult, triRegister, triScore,
    defaultAlbum, normAlbum, loadAlbum, saveAlbum, albumEntry, saveGradImage, requestGradPost, loadGradPost, cancelGradPost,
    YOSE_MAX, YOSE_COLORS, loadYosegaki, saveYosegaki, removeYosegaki,
    defaultAdmission, normAdmission, loadAdmission, saveAdmission, studentNumbers, admissionRank, isTeacherOf, loadTeacherRoleIds,
    defaultSnapshot, normSnapshot, loadSnapshot, saveSnapshot,
    snapshotStandings, snapshotRound, snapshotDone,
    MSG_KEYS, MSG_META, defaultMessages, normMessages, loadMessages, saveMessages,
    loadRising, saveRising, requestRisingPost, loadAutoPost, saveAutoPost, AUTOPOST_META, requestSnapshotImage, deleteSnapshotResults,
    loadPromoteImg, savePromoteImgMode, requestPromoteImage, schedulePromote, cancelPromote, loadPromoteManual, loadPromoteRuns, loadBotCfg, saveBotCfg,
    LOL_ROLES, loadLol, saveLolPlayer, deleteLolPlayer, VALO_ROLES, loadValo, saveValoPlayer, deleteValoPlayer,
    fillTemplate, buildMessage, sampleMessageVars, MSG_CHANNELS, channelName,
    isPresent, presentList, presentUnits,
    isDouble, slotCount, SEATS_PER_TABLE_SOLO: 8, TEAMS_PER_TABLE, TEAM_SIZE,
    teamsOf, teamById, teamOfPlayer, teamMembers, teamLabel, unpairedPlayers,
    unitsOf, unitName, unitPlayers, unitOfPlayer,
    tableStandings, overallStandings,
    Riot, DiscordAuth, RiotConfig, Session,
    loadReviewUser, loadReviewLobby, loadReviewIdx, loadReviewBoards, loadReviewComps, saveReviewComp, loadReviewPros, saveReviewPros, loadReviewSum, loadReviewDict, loadReviewDictFixAt, saveReviewDictFix, addReviewDict, saveReviewUser, importReviewSelf, requestReviewAll, requestReviewPros, loadReviewCfg,
    rankLabel, rankColor, rankIcon, rankIconLabel, rankTiers,
    loadRankIcons, saveRankIcons, rankIconSet, rankIconOf, tierEmoji, normRankIcons
  };
})();
