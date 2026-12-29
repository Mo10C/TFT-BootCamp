/* HOME only. The schedule is optional and never occupies an empty slot. */
window.createHomeSlides = function(root) {
  "use strict";
  const C = window.LBCore;
  const interval = 7000;
  const track = root.querySelector('.slide-track');
  const lounge = track.firstElementChild;
  const controls = root.querySelector('.slide-controls');
  const picker = controls.querySelector('.slide-picker');
  const play = controls.querySelector('.slide-play');
  const reduced = matchMedia('(prefers-reduced-motion: reduce)');
  let current = 0, timer, midnight, paused = reduced.matches;
  let lpData, scheduleData, scheduleLink;
  const make = (tag, cls, text) => {
    const el = document.createElement(tag);
    el.className = cls;
    if (text != null) el.textContent = text;
    return el;
  };

  function restart() {
    clearTimeout(timer);
    if (paused || root.hidden || document.hidden || controls.hidden || track.contains(document.activeElement)) return;
    timer = setTimeout(() => go(current + 1), interval);
  }
  function go(index) {
    const count = track.children.length;
    current = (index + count) % count;
    track.style.transform = 'translateX(' + (-100 * current) + '%)';
    [...track.children].forEach((slide, i) => {
      slide.inert = i !== current;
      picker.children[i].setAttribute('aria-current', String(i === current));
    });
    restart();
  }
  function syncControls() {
    controls.hidden = track.children.length < 2;
    picker.replaceChildren(...[...track.children].map((slide, i) => {
      const button = make('button','slide-dot');
      button.type = 'button';
      button.setAttribute('aria-label', slide.getAttribute('aria-label') + 'を表示');
      button.onclick = () => go(i);
      return button;
    }));
    go(Math.min(current, track.children.length - 1));
  }
  function setPaused(value) {
    paused = value;
    play.classList.toggle('paused', paused);
    play.setAttribute('aria-label', paused ? '自動再生を開始' : '自動再生を停止');
    track.setAttribute('aria-live', paused ? 'polite' : 'off');
    restart();
  }
  controls.querySelector('.slide-prev').onclick = () => go(current - 1);
  controls.querySelector('.slide-next').onclick = () => go(current + 1);
  play.onclick = () => setPaused(!paused);
  setPaused(paused);
  reduced.addEventListener('change', e => setPaused(e.matches));
  document.addEventListener('visibilitychange', restart);
  root.addEventListener('focusin', restart);
  root.addEventListener('focusout', () => queueMicrotask(restart));
  root.addEventListener('keydown', e => {
    if (controls.hidden || !['ArrowLeft','ArrowRight'].includes(e.key)) return;
    e.preventDefault();
    go(current + (e.key === 'ArrowLeft' ? -1 : 1));
    picker.children[current].focus({preventScroll:true});
  });
  let touch;
  track.addEventListener('touchstart', e => {
    touch = e.touches.length === 1 ? e.touches[0] : null;
    clearTimeout(timer);
  }, {passive:true});
  track.addEventListener('touchcancel', restart);
  track.addEventListener('touchend', e => {
    const end = e.changedTouches[0];
    if (touch && Math.abs(end.clientX - touch.clientX) > Math.max(40, Math.abs(end.clientY - touch.clientY))) {
      if (e.cancelable) e.preventDefault();
      go(current + (end.clientX < touch.clientX ? 1 : -1));
    } else restart();
    touch = null;
  }, {passive:false});

  function panel(anchor, id, label, kicker, caption) {
    anchor.dataset.slide = id;
    anchor.setAttribute('aria-label', label);
    anchor.removeAttribute('title');
    const heading = make('div','slide-heading');
    heading.append(make('small','',kicker), make('h2','',label), make('p','',caption));
    const list = make('div','slide-list','読み込み中…');
    list.id = 'summary-' + id;
    anchor.setAttribute('aria-describedby', list.id);
    anchor.replaceChildren(heading, list);
    track.append(anchor);
    return list;
  }
  async function loadScores() {
    const active = await C.loadLpData();
    let season = C.currentSet()?.lpSeason;
    if (season == null) {
      try {season = localStorage.getItem('mcc-lp-season')} catch {}
    }
    return season && active.seasons?.some(x => x.key === season) ? C.loadLpSeason(season) : active;
  }
  function playerRows(lp) {
    const frozen = C.lpEnded(lp);
    return Object.values(lp.members || {}).filter(m => C.inSetRoles(m.roles || [])).map(m => {
      const stats = C.lpStats(lp,m.id);
      let abs = m.abs, rank = m;
      if (frozen) {
        const h = C.lpHistOf(lp,m.id), d = Object.keys(h).sort().pop();
        if (d) {
          abs = h[d]; rank = C.rankOfAbs(abs);
          const tier = C.lpHtierOf(lp,m.id,d);
          if (tier && rank) rank.tier = tier;
        }
      }
      // Same gain as the LP page's 急上昇 section, including seasons with a baseline.
      return {name:m.name, avatar:m.avatar, abs, rank, delta:stats.dayDelta,
        gain:lp.baseline ? stats.baseDelta : stats.dayDelta};
    });
  }
  function renderScores(list, rows, rising) {
    list.replaceChildren();
    if (!rows.length) {
      list.textContent = rising ? 'まだ上昇したプレイヤーはいません' : 'LPを集計中です';
      return;
    }
    rows.slice(0,4).forEach(({name,avatar,rank,delta,gain},i) => {
      const row = make('div','slide-player');
      const face = make('span','slide-avatar',Array.from(String(name || '?').trim())[0] || '?');
      if (avatar) {
        const img = new Image();
        img.alt = '';
        img.onerror = () => img.remove();
        img.src = avatar;
        face.append(img);
      }
      const tier = make('span','slide-tier');
      tier.innerHTML = C.rankIcon(rank);
      tier.append(C.rankShort(rank));
      const diff = rising ? gain : delta;
      const change = make('b','slide-delta',diff == null ? '—' : (diff > 0 ? '+' : '') + diff + ' LP');
      if (diff < 0) change.classList.add('negative');
      row.append(make('i','', '0' + (i+1)),face,make('strong','',name),tier,change);
      list.append(row);
    });
  }
  function addRankings(anchor) {
    const rising = anchor.cloneNode(false);
    rising.hash = 'cheer';
    const top = panel(anchor,'lp','LPランキング','LEADERBOARD','現在のランクと前回比');
    const up = panel(rising,'rising','急上昇ランキング','RISING STARS','前回計測からの伸び');
    lpData ||= loadScores();
    lpData.then(lp => {
      if (!top.isConnected) return;
      const players = playerRows(lp);
      if (lp.baseline) rising.querySelector('p').textContent = lp.startZero ?
        'アンランクからの伸び' : lp.baseline.replaceAll('-','/') + ' からの伸び';
      renderScores(top,players.filter(p => p.abs != null && p.rank?.tier)
        .sort((a,b) => b.abs-a.abs || String(a.name).localeCompare(String(b.name),'ja')),false);
      renderScores(up,players.filter(p => p.gain > 0)
        .sort((a,b) => b.gain-a.gain || b.abs-a.abs || String(a.name).localeCompare(String(b.name),'ja')),true);
    }).catch(() => {
      lpData = null;
      top.textContent = up.textContent = '集計データを取得できませんでした';
    });
  }

  const md = date => Number(date.slice(5,7)) + '/' + Number(date.slice(8));
  async function updateWeek(anchor) {
    const today = C.dayKey(), end = C.shiftDay(today,7);
    // Recheck after midnight in Japan, even when only the lounge is visible.
    midnight = setTimeout(() => {
      scheduleData = null;
      updateWeek(anchor);
    }, Date.parse(C.shiftDay(today,1) + 'T00:00:00+09:00') - Date.now() + 100);
    let events;
    try {
      scheduleData ||= C.loadSchedule();
      const data = await scheduleData;
      events = data.events.filter(e => e.date >= today && e.date < end);
    } catch {
      scheduleData = null;
      events = [];
    }
    if (anchor !== scheduleLink || today !== C.dayKey()) return;
    if (!events.length) {
      if (anchor.isConnected) { anchor.remove(); syncControls(); }
      return;
    }
    const range = md(today) + ' 〜 ' + md(C.shiftDay(today,6));
    const list = panel(anchor,'week','今後7日間の予定','SCHEDULE',range + '　全' + events.length + '件');
    list.replaceChildren();
    for (const e of events.slice(0,4)) {
      const row = make('div','slide-event');
      const date = make('time','',md(e.date) + '（' + C.WEEK_JA[C.weekdayOf(e.date)] + '）');
      date.dateTime = e.date;
      if (e.date === today) date.classList.add('today');
      const detail = make('div','');
      detail.append(make('strong','',(e.star ? '★ ' : '') + e.name));
      if (e.note) detail.append(make('span','',e.note));
      row.append(date,detail);
      list.append(row);
    }
    if (events.length > 4) anchor.querySelector('p').append('（ほか' + (events.length - 4) + '件）');
    syncControls();
  }
  function hide() {
    clearTimeout(timer);
    clearTimeout(midnight);
    scheduleLink = null;
    root.hidden = true;
    current = 0;
    track.replaceChildren(lounge);
  }
  function show(lp, schedule) {
    hide();
    root.hidden = false;
    if (lp) addRankings(lp);
    syncControls();
    scheduleLink = schedule;
    if (schedule) updateWeek(schedule);
  }
  return {show,hide};
};
