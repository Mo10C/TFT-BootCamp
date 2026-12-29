/* Shared tournament shell. Page-specific forms and data stores keep their own listeners. */
(() => {
  "use strict";
  const C = window.LBCore;
  const page = document.body.dataset.arena;
  // Keep headings and content driven by the current page and HOME settings.
  const leagues = ['boards','index','lp','battle'];
  document.body.classList.toggle('league', leagues.includes(page));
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
    options.prepend(profile);
  }
  top.append(logo,nav,account);
  document.addEventListener('click', e => {if (!account.contains(e.target)) account.open=false});
  document.addEventListener('keydown', e => {if (e.key==='Escape') account.open=false});
  document.addEventListener('DOMContentLoaded', () => $('setChip')?.remove());
  // Header and HOME share the same destinations and order.
  const tabs = new Map([
    ['members','メンバー紹介'], ['schedule','予定表'], ['lp','LPランキング'],
    ['review','振り返り'], ['toolbox','ツール'], ['playground','遊び場']
  ]);
  function key(t) {
    const url = t.url.split(/[?#]/)[0].replace(/^\.\//,'').replace(/\.html$/,'');
    return tabs.has(url) || url === 'boards' ? url : t.id;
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
  const onAwards = () => page === 'home' && location.hash === '#awards';
  function renderNav(home, group) {
    nav.replaceChildren();
    const active = group ? key(group) : page === 'battle' ? 'playground' : page;
    for (const [id, label] of tabs) {
      const tile = home.tiles.find(t => key(t) === id && visible(t));
      if (!tile) continue;
      const a = link(tile,'nav-link');
      a.textContent = label;
      if (a.hasAttribute('aria-disabled')) a.textContent += '（準備中）';
      if (id === active) a.setAttribute('aria-current','page');
      nav.append(a);
    }
  }
  if (page !== 'home') {
    const cached = C.cachedHomeConfig();
    if (cached) renderNav(cached);
    C.loadHomeConfig().then(renderNav).catch(()=>{});
    return;
  }

  const slides = window.createHomeSlides($('homeSlides'));
  const tiles=$('pops');
  const extras = document.createElement('div');
  extras.className = 'arena-extra';
  tiles.after(extras);
  let config, makeChildren, makeIcon;
  function renderHome(home,kidsPanel,iconEl) {
    config=home; makeChildren=kidsPanel; makeIcon=iconEl;
    $('homeTitle').textContent=home.title;
    $('homeSub').textContent=home.subtitle;
    document.title=home.title.slice(0,30)+' ｜ HOME';
    tiles.replaceChildren();
    extras.replaceChildren();
    const available=home.tiles.filter(visible);
    const group=new URLSearchParams(location.hash.slice(1)).get('group');
    const current=available.find(t=>t.id===group && t.children?.length);
    renderNav(home,current);
    const awards=onAwards();
    document.body.dataset.room = awards ? 'awards' : current ? key(current) : 'lounge';
    $('awardsPanel').hidden=!awards;
    document.body.classList.toggle('arena-group',!!current || awards);
    banner.hidden=!current && !awards;
    // Use the same visibility and link rules as the navigation, including role restrictions.
    const slideLink = kind => {
      const tile = available.find(t => key(t) === kind && !t.soon && !t.children?.length && !C.noLink(t.url));
      return tile ? link(tile, 'slide-panel') : null;
    };
    if (current || awards) slides.hide();
    else slides.show(slideLink('lp'), slideLink('schedule'));
    if (awards) {
      banner.querySelector('h1').textContent='賞状';
      document.title='賞状 ｜ '+home.title;
      return;
    }
    if(current) {
      banner.querySelector('h1').textContent=current.name;
      document.title=current.name+' ｜ '+home.title;
      const panel=kidsPanel(current);
      panel.classList.add('open');
      panel.querySelector('.kids-close').onclick=()=>{location.hash=''};
      tiles.append(panel);
      return;
    }
    const cards = [...tabs.keys(), 'boards', 'awards'];
    const awardsTile = {id:'awards', name:'賞状', url:'home.html#awards'};
    const entries = [...available, awardsTile];
    entries.sort((a,b) => cards.indexOf(key(a)) - cards.indexOf(key(b)));
    for (const t of entries) {
      const id = key(t);
      const el = link(t,'arena-tile');
      const label = document.createElement('strong');
      label.textContent = tabs.get(id) || t.name;
      el.append(label);
      if (el.hasAttribute('aria-disabled')) {
        const hint = document.createElement('small');
        hint.textContent = el.title;
        el.append(hint);
      }
      if (cards.includes(id)) tiles.append(el);
      else { el.append(iconEl(t)); extras.append(el); }
    }
  }

  window.addEventListener('hashchange',()=>{
    if (config) { renderHome(config,makeChildren,makeIcon); window.scrollTo(0,0); }
  });
  window.renderArenaHome=renderHome;
})();