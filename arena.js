/* Shared tournament shell. Page-specific forms and data stores keep their own listeners. */
(() => {
  "use strict";
  const C = window.LBCore;
  const page = document.body.dataset.arena;
  const session = C.Session.get();
  if (!session || page === 'menu') return;
  const $ = id => document.getElementById(id);
  const top = document.querySelector('.wrap > .top');
  const brand = top.querySelector('.brand');
  const nav = document.createElement('nav');
  nav.className = 'arena-nav';
  nav.setAttribute('aria-label','メインナビゲーション');
  const logo = document.createElement('a');
  logo.className = 'arena-logo';
  logo.href = 'home.html';
  logo.innerHTML = '<img src="assets/emblem.png" alt=""><span>クラウドハッシュテイル校<small>TFT BOOTCAMP</small></span>';
  const account = document.createElement('details');
  account.className = 'arena-account';
  account.innerHTML = '<summary><img alt=""><span></span><b>⚙</b></summary><div class="arena-options"></div>';
  const user = session.discord || {};
  account.querySelector('span').textContent = user.name || user.username || 'メニュー';
  const avatar = account.querySelector('img');
  avatar.src = user.avatar || 'assets/emblem.png';
  avatar.onerror = () => {avatar.onerror=null; avatar.src='assets/emblem.png'};
  const options = account.lastElementChild;
  const setLink = document.createElement('a');
  setLink.href = 'menu.html';
  setLink.textContent = (C.currentSet()?.name || '合宿') + ' ／ メインメニュー';
  options.append(setLink);
  const banner = document.createElement('div');
  banner.className = 'arena-banner';
  banner.innerHTML = '<a href="home.html">‹ HOME</a>';
  top.after(banner);
  if (page === 'home') {
    brand.querySelector('.brandmark').remove();
    options.append(brand);
    banner.hidden = true;
    banner.append(document.createElement('h1'));
  } else {
    banner.append(brand.querySelector('h1'));
    if ($('boardIdLabel')) options.append(brand.querySelector('.sub'));
    brand.remove();
  }
  for (const el of [...top.children]) {
    if (el.id === 'shareBtn' || el.id === 'syncBadge') banner.append(el);
    else if (el.matches('.spacer, a[href="home.html"]')) el.remove();
    else options.append(el);
  }
  if ($('themeBtn')) $('themeBtn').title = 'テーマ切り替え';
  if (page === 'home') {
    const profile = document.querySelector('.mecard');
    $('pops').parentElement.after($('meCerts'));
    options.prepend(profile);
  }
  top.append(logo,nav,account);
  document.addEventListener('click', e => {if (!account.contains(e.target)) account.open=false});
  document.addEventListener('keydown', e => {if (e.key==='Escape') account.open=false});
  document.addEventListener('DOMContentLoaded', () => $('setChip')?.remove());
  const primary = ['schedule','members','lp','review'];
  function key(t) {
    const url = t.url.split(/[?#]/)[0].replace(/^\.\//,'').replace(/\.html$/,'');
    return [...primary,'boards'].includes(url) ? url : t.id;
  }
  function visible(t) {return t.enabled && C.canSeeEntry(t,session)}
  function link(t,cls) {
    const children = t.children?.length;
    const disabled = !children && C.noLink(t.url);
    const el = document.createElement(disabled ? 'div' : 'a');
    el.className = cls;
    el.dataset.kind = key(t);
    if (disabled) {
      el.setAttribute('aria-disabled','true');
      el.title = t.soon ? '準備中' : 'リンク先が未設定です';
    } else {
      el.href = children ? 'home.html#group=' + encodeURIComponent(t.id) : t.url;
      if (!children && t.external) { el.target='_blank'; el.rel='noopener'; }
      el.title = t.soon ? '近日公開' : t.desc || t.name;
    }
    return el;
  }
  function renderNav(home) {
    nav.replaceChildren();
    home.tiles.filter(visible).forEach(t => {
      if (!primary.includes(key(t))) return;
      const a = link(t,'nav-link');
      a.textContent=t.name;
      if (a.hasAttribute('aria-disabled')) a.textContent+='（準備中）';
      if (key(t)===page) a.setAttribute('aria-current','page');
      nav.append(a);
    });
  }
  if (page !== 'home') {
    const cached = C.cachedHomeConfig();
    if (cached) renderNav(cached);
    C.loadHomeConfig().then(renderNav).catch(()=>{});
    return;
  }

  const main = document.createElement('div');
  main.className='arena-main';
  const tiles=$('pops');
  tiles.before(main);
  const extras = document.createElement('div');
  extras.className = 'arena-extra';
  tiles.after(extras);
  let scores, events, boards, config, makeChildren, makeIcon;
  function renderHome(home,kidsPanel,iconEl) {
    config=home; makeChildren=kidsPanel; makeIcon=iconEl;
    renderNav(home);
    $('homeTitle').textContent=home.title;
    $('homeSub').textContent=home.subtitle;
    document.title=home.title.slice(0,30)+' ｜ HOME';
    main.replaceChildren();
    tiles.replaceChildren();
    extras.replaceChildren();
    const available=home.tiles.filter(visible);
    const group=new URLSearchParams(location.hash.slice(1)).get('group');
    const current=available.find(t=>t.id===group && t.children?.length);
    document.body.classList.toggle('arena-group',!!current);
    banner.hidden=!current;
    if(current) {
      banner.querySelector('h1').textContent=current.name;
      document.title=current.name+' ｜ '+home.title;
      const panel=kidsPanel(current);
      panel.classList.add('open');
      panel.querySelector('.kids-close').onclick=()=>{location.hash=''};
      tiles.append(panel);
      return;
    }
    for(const t of available) {
      const id=key(t);
      if (id==='boards' && !t.children?.length && !main.querySelector('.arena-event')) {
        const el=link(t,'arena-event');
        el.innerHTML='<div><strong></strong><span></span><b></b></div>';
        el.querySelector('strong').textContent=t.name;
        el.querySelector('b').textContent=el.getAttribute('aria-disabled') ? el.title : t.name+'　→';
        main.prepend(el);
        const target=el.querySelector('strong');
        if (el.hasAttribute('aria-disabled') || t.soon) continue;
        boards ||= C.listAllBoards().then(list=>list.filter(b=>C.canViewBoard(b.visibility,session)).length);
        boards.then(n=>{
          if(n && !el.querySelector('span').textContent) el.querySelector('span').textContent='参加できる大会 '+n+'件';
        }).catch(()=>{});
        if (available.some(item=>key(item)==='schedule' && !item.soon && !C.noLink(item.url))) {
          events ||= C.loadSchedule().then(s=>s.isDefault ? [] : C.upcomingEvents(s));
          events.then(list=>{
            const e=list.find(x=>/大会|対抗戦|カップ|トーナメント|杯/.test(x.name));
            if (!e) return;
            target.textContent=e.name;
            if(e.name.length>5) target.classList.add('long');
            el.querySelector('span').textContent=e.date.slice(5).replace('-', '.')+'　'+(e.note||'');
          }).catch(()=>{});
        }
      } else if(id==='lp' && !t.soon && !t.children?.length && !C.noLink(t.url) && !main.querySelector('.arena-leaders')) {
        const el=link(t,'arena-leaders');
        const label=document.createElement('h2');
        label.textContent=t.name;
        const list=document.createElement('div');
        list.textContent='読み込み中…';
        el.append(label,list);
        main.append(el);
        scores ||= loadScores();
        scores.then(rows=>renderScores(list,rows)).catch(()=>{list.textContent='ランキングを見る →'});
      } else if(!primary.includes(id) || id==='review') {
        const el=link(t,'arena-tile');
        const label=document.createElement('strong');
        label.textContent=t.name;
        el.append(label);
        if(el.hasAttribute('aria-disabled')) {
          const hint=document.createElement('small');
          hint.textContent=el.title;
          el.append(hint);
        }
        if(['review','toolbox','playground'].includes(id)) tiles.append(el);
        else { el.append(iconEl(t)); extras.append(el); }
      }
    }
  }

  async function loadScores() {
    const current=await C.loadLpData();
    let season=C.currentSet()?.lpSeason;
    if (season==null) {
      try {season=localStorage.getItem('mcc-lp-season')} catch {}
    }
    const lp=season && current.seasons?.some(x=>x.key===season) ? await C.loadLpSeason(season) : current;
    const frozen=C.lpEnded(lp);
    return Object.values(lp.members||{}).filter(m=>C.inSetRoles(m.roles||[])).map(m=>{
      const stats=C.lpStats(lp,m.id);
      let abs=m.abs, rank=m;
      if(frozen) {
        const h=C.lpHistOf(lp,m.id), d=Object.keys(h).sort().pop();
        if(d) {
          abs=h[d]; rank=C.rankOfAbs(abs);
          const tier=C.lpHtierOf(lp,m.id,d);
          if (tier && rank) rank.tier=tier;
        }
      }
      return {name:m.name,abs,rank,delta:stats.dayDelta};
    }).filter(x=>x.abs!=null && x.rank?.tier)
      .sort((a,b)=>b.abs-a.abs || String(a.name).localeCompare(String(b.name),'ja')).slice(0,4);
  }
  function renderScores(list,rows) {
    if (!rows.length) {list.textContent='集計前です　ランキングを見る →'; return}
    list.replaceChildren();
    rows.forEach(({name,rank,delta},i)=>{
      const tr=document.createElement('div');
      tr.className='arena-score';
      tr.innerHTML='<i>0'+(i+1)+'</i>'+C.rankIcon(rank)+'<strong></strong><span></span><b title="前日からの増減"></b>';
      tr.querySelector('strong').textContent=name;
      tr.querySelector('span:last-of-type').textContent=C.rankShort(rank);
      tr.lastChild.textContent=delta==null?'—':(delta>0?'+':'')+delta;
      if(delta<0)tr.lastChild.style.color='var(--danger)';
      list.append(tr);
    });
  }
  window.addEventListener('hashchange',()=>{
    if (config) { renderHome(config,makeChildren,makeIcon); window.scrollTo(0,0); }
  });
  window.renderArenaHome=renderHome;
})();