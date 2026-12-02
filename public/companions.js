// 像素伙伴：输入框上面站一排小人，每位 AI 一个，按它现在的状态动起来。
// 造型数据在 companion-sprites.js：有 20×20 的像素图，也有高清的逐帧图、整张精灵表和平滑小图标，混在一排里显示。
// - 干活中：这个群里它有一轮正在跑（含分身）
// - 等确认：当前聊天里有它的换档申请，还没点「同意 / 不用换」
// - 其余时候待命
// 点小人 = @ 它；按住左右拖 = 换位置（顺序存在本机）。默认关，在「设置 → 外观」里打开。
// 只读 app.js 里的 S、currentConv 等全局状态，不改服务端；手机上不显示，免得挡住输入框。
(() => {
  const KEY_ON = 'clawchat.companions';
  const KEY_STYLE = 'clawchat.companions.style';
  const KEY_ORDER = 'clawchat.companions.order';
  const STYLES = ['chibi', 'studio']; // Q 版形象（默认）、精致微雕
  const PX = 20; // 像素造型是 20×20
  const HD = 88; // 高清造型画在 88×88 上，显示成 40 像素，Retina 屏也清楚
  const STATES = ['idle', 'working', 'waiting'];
  // 每个状态多久换一帧（毫秒）：待命慢慢呼吸，干活快一点，等确认中间
  const FRAME_MS = { idle: 900, working: 260, waiting: 520 };
  const STATE_TEXT = { idle: () => tr('待命'), working: () => tr('干活中'), waiting: () => tr('等你确认') };

  const store = {
    get: (k) => { try { return localStorage.getItem(k); } catch { return null; } },
    set: (k, v) => { try { v == null ? localStorage.removeItem(k) : localStorage.setItem(k, v); } catch {} },
  };
  const enabled = () => store.get(KEY_ON) === '1';
  const styleId = () => (STYLES.includes(store.get(KEY_STYLE)) ? store.get(KEY_STYLE) : 'chibi');
  const reduced = window.matchMedia('(prefers-reduced-motion: reduce)');
  const narrow = window.matchMedia('(max-width: 600px)');

  let box = null; // #companions
  let timer = null;
  let sig = ''; // 上一次画的「谁、什么状态、什么风格」，变了才重画
  const items = new Map(); // agent -> { el, canvas, ctx, state, frame, at, key }

  function savedOrder() {
    try {
      const v = JSON.parse(store.get(KEY_ORDER) || '[]');
      return Array.isArray(v) ? v.filter((a) => typeof a === 'string') : []; // 存坏了（比如被改成 {}）就当没存过
    } catch { return []; }
  }

  // 造型按本体取：Claude2、Claude3 用 Claude 的造型
  function spriteOf(agent) {
    const all = window.COMPANION_SPRITES?.[styleId()] || {};
    return all[agent] || all[typeof baseOf === 'function' ? baseOf(agent) : agent] || null;
  }

  // 当前聊天里站哪几位：群里是群成员，私聊里只有那一位
  function who(conv) {
    if (!conv) return [];
    const list = conv.dm ? [conv.dm] : (conv.room.members || []).filter((a) => a !== 'user');
    const order = savedOrder();
    const rank = (a) => (order.includes(a) ? order.indexOf(a) : 1000 + list.indexOf(a));
    return list.filter((a) => spriteOf(a)).sort((x, y) => rank(x) - rank(y));
  }

  function stateOf(agent, conv) {
    // 只算显示在这个聊天里的那一轮：在私聊里干活，群里的小人照旧待命（和气泡里「正在干活」一致）
    const runs = typeof convRuns === 'function' ? convRuns(conv) : (S.runs || []).filter((r) => r.roomId === conv.roomId);
    if (runs.some((r) => r.agent === agent)) return 'working';
    // 联合群里对方请它动手，正等老板点「允许这一次」
    const ja = S.jointApproval;
    if (ja && ja.roomId === conv.roomId && ja.agentId === agent && !conv.dm) return 'waiting';
    const msgs = S.messages?.get(conv.key) || [];
    for (let i = msgs.length - 1; i >= 0 && i >= msgs.length - 200; i--) {
      const m = msgs[i];
      if (m.action?.type !== 'switch' || m.action.agent !== agent) continue;
      if (!msgs.some((x) => x.switchOf === m.seq)) return 'waiting';
      break;
    }
    return 'idle';
  }

  // 图片只取一次：取到了重画用到它的小人，取不到（比如没装 ChatGPT.app）记下来改画备用图标
  const images = new Map(); // url -> { img, ok, failed }
  function image(url) {
    let e = images.get(url);
    if (e) return e;
    e = { img: new Image(), ok: false, failed: false };
    e.img.decoding = 'async';
    e.img.onload = () => { e.ok = true; redraw(); };
    e.img.onerror = () => { e.failed = true; redraw(); };
    e.img.src = url;
    images.set(url, e);
    return e;
  }
  function redraw() {
    for (const it of items.values()) draw(it);
  }

  const kindOf = (sp) => sp?.kind || 'pixels';
  const frameIndex = (it) => STATES.indexOf(it.state) * 2 + (it.frame % 2); // 每个状态两帧

  function drawPixels(it, sp) {
    const frames = sp.s?.[it.state] || sp.s?.idle;
    if (!frames) return;
    const rows = frames[it.frame % frames.length].split('/');
    const ctx = it.ctx;
    ctx.clearRect(0, 0, PX, PX);
    for (let y = 0; y < rows.length; y++) {
      const row = rows[y];
      for (let x = 0; x < row.length; x++) {
        const c = sp.p[row[x]];
        if (!c || row[x] === '.' || row[x] === ' ') continue;
        ctx.fillStyle = c;
        ctx.fillRect(x, y, 1, 1);
      }
    }
  }

  // 把图里的一块等比缩进画布，留一点边
  function drawImage(it, img, sx, sy, sw, sh) {
    const ctx = it.ctx;
    ctx.clearRect(0, 0, HD, HD);
    const k = Math.min(HD / sw, HD / sh);
    const w = sw * k, h = sh * k;
    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = 'high';
    ctx.drawImage(img, sx, sy, sw, sh, (HD - w) / 2, HD - h, w, h);
  }

  // 平滑小图标：Cursor 的立方体、API 的尖括号；Codex 桌宠取不到时 ChatGPT 用一个圆脸小方块
  function drawSymbol(it, id) {
    const ctx = it.ctx;
    ctx.clearRect(0, 0, HD, HD);
    ctx.save();
    ctx.scale(HD / 96, HD / 96);
    ctx.translate(10, 12);
    ctx.fillStyle = id === 'cursor' ? '#e6e8ed' : id === 'gpt' ? '#4f7cff' : '#5d6c87';
    ctx.beginPath();
    ctx.roundRect(0, 0, 76, 76, 18);
    ctx.fill();
    ctx.lineCap = 'round';
    ctx.lineJoin = 'round';
    if (id === 'cursor') {
      ctx.translate(17, 14);
      ctx.strokeStyle = '#343d4e';
      ctx.lineWidth = 3;
      ctx.beginPath();
      ctx.moveTo(21, 0); ctx.lineTo(43, 12); ctx.lineTo(43, 37); ctx.lineTo(21, 49); ctx.lineTo(0, 37); ctx.lineTo(0, 12); ctx.closePath();
      ctx.stroke();
      ctx.beginPath();
      ctx.moveTo(0, 12); ctx.lineTo(21, 24); ctx.lineTo(43, 12); ctx.moveTo(21, 24); ctx.lineTo(21, 49);
      ctx.stroke();
    } else if (id === 'gpt') {
      ctx.fillStyle = '#fff';
      const blink = it.state === 'idle' && it.frame % 2 === 1;
      for (const x of [27, 49]) {
        ctx.beginPath();
        if (blink) ctx.rect(x - 4, 33, 8, 2.5);
        else ctx.ellipse(x, 34, 4, 5.5, 0, 0, Math.PI * 2);
        ctx.fill();
      }
      ctx.strokeStyle = '#fff';
      ctx.lineWidth = 3.5;
      ctx.beginPath();
      ctx.arc(38, 46, 8, 0.2 * Math.PI, 0.8 * Math.PI);
      ctx.stroke();
    } else {
      ctx.strokeStyle = '#f4f7ff';
      ctx.lineWidth = 4;
      ctx.beginPath();
      ctx.moveTo(27, 25); ctx.lineTo(16, 38); ctx.lineTo(27, 51); ctx.moveTo(49, 25); ctx.lineTo(60, 38); ctx.lineTo(49, 51); ctx.moveTo(43, 22); ctx.lineTo(34, 54);
      ctx.stroke();
    }
    ctx.restore();
  }

  function draw(it) {
    const sp = spriteOf(it.agent);
    if (!sp || !it.state) return;
    const kind = kindOf(sp);
    if (kind === 'pixels') return drawPixels(it, sp);
    if (kind === 'symbol') return drawSymbol(it, sp.id);
    if (kind === 'frames') {
      const e = image(`${sp.base}-${frameIndex(it)}.webp`);
      if (e.ok) drawImage(it, e.img, 0, 0, e.img.naturalWidth, e.img.naturalHeight);
      return;
    }
    if (kind === 'sheet') {
      const e = image(sp.src);
      if (e.failed) return drawSymbol(it, sp.fallback);
      if (!e.ok) return;
      const [col, row] = sp.cells[frameIndex(it)] || sp.cells[0];
      const w = e.img.naturalWidth / sp.cols, h = e.img.naturalHeight / sp.rows;
      drawImage(it, e.img, col * w, row * h, w, h);
    }
  }

  // 逐帧图提前把六帧都取下来，换状态时不闪
  function preload(agent) {
    const sp = spriteOf(agent);
    if (kindOf(sp) === 'frames') for (let i = 0; i < 6; i++) image(`${sp.base}-${i}.webp`);
    if (kindOf(sp) === 'sheet') image(sp.src);
  }

  function label(agent, state) {
    return tr('{name} · {state}（点一下 @ 它，按住左右拖可以换位置）', { name: agentName(agent), state: STATE_TEXT[state]() });
  }

  function build(list) {
    box.textContent = '';
    items.clear();
    for (const agent of list) {
      const el = document.createElement('button');
      el.type = 'button';
      el.className = 'companion';
      el.dataset.agent = agent;
      const pixels = kindOf(spriteOf(agent)) === 'pixels';
      const canvas = document.createElement('canvas');
      canvas.width = canvas.height = pixels ? PX : HD;
      canvas.className = pixels ? 'pixels' : 'smooth';
      el.classList.toggle('static', kindOf(spriteOf(agent)) === 'symbol'); // 小图标没有逐帧动画，靠 CSS 动一动
      el.appendChild(canvas);
      preload(agent);
      box.appendChild(el);
      items.set(agent, { agent, el, canvas, ctx: canvas.getContext('2d'), state: '', frame: 0, at: 0 });
    }
  }

  // 看一眼现在的状态：成员变了重建，状态变了换动画
  function sync() {
    if (!box) return;
    const conv = typeof currentConv === 'function' ? currentConv() : null;
    const show = enabled() && !narrow.matches && !!conv;
    box.hidden = !show;
    if (!show) { sig = ''; return; }
    const list = who(conv);
    const states = list.map((a) => stateOf(a, conv));
    const next = `${styleId()}|${conv.key}|${list.join(',')}`;
    if (next !== sig) {
      sig = next;
      build(list);
    }
    const now = Date.now();
    list.forEach((agent, i) => {
      const it = items.get(agent);
      if (!it) return;
      const state = states[i];
      if (it.state !== state) {
        it.state = state;
        it.frame = 0;
        it.at = now;
        it.el.dataset.state = state;
        it.el.title = label(agent, state);
        it.el.setAttribute('aria-label', it.el.title);
        draw(it);
      } else if (!reduced.matches && now - it.at >= FRAME_MS[state]) {
        it.frame++;
        it.at = now;
        draw(it);
      }
    });
  }

  function start() {
    stop();
    sync();
    if (enabled()) timer = setInterval(() => !document.hidden && sync(), 130);
  }

  function stop() {
    clearInterval(timer);
    timer = null;
  }

  // 点 = @ 它；按住左右拖 = 换位置。拖动超过 4 像素才算拖，不然算点
  function bindPointer() {
    let drag = null;
    box.addEventListener('pointerdown', (e) => {
      const el = e.target.closest('.companion');
      if (!el || e.button !== 0) return;
      drag = { el, x: e.clientX, moved: false, id: e.pointerId };
      el.setPointerCapture(e.pointerId);
    });
    box.addEventListener('pointermove', (e) => {
      if (!drag || e.pointerId !== drag.id) return;
      const dx = e.clientX - drag.x;
      if (!drag.moved && Math.abs(dx) < 4) return;
      drag.moved = true;
      drag.el.classList.add('dragging');
      drag.el.style.transform = `translateX(${dx}px)`;
    });
    const end = (e) => {
      if (!drag || e.pointerId !== drag.id) return;
      const { el, moved } = drag;
      drag = null;
      el.classList.remove('dragging');
      el.style.transform = '';
      if (!moved) return mention(el.dataset.agent);
      if (e.type === 'pointercancel') return;
      // 按松手的位置插到对应的地方
      const others = [...box.querySelectorAll('.companion')].filter((x) => x !== el);
      const after = others.find((x) => { const r = x.getBoundingClientRect(); return e.clientX < r.left + r.width / 2; });
      box.insertBefore(el, after || null);
      const now = [...box.querySelectorAll('.companion')].map((x) => x.dataset.agent);
      const rest = savedOrder().filter((a) => !now.includes(a));
      store.set(KEY_ORDER, JSON.stringify([...now, ...rest]));
      sig = ''; // 下次按新顺序重建
    };
    box.addEventListener('pointerup', end);
    // 键盘：Tab 到小人上按 Enter / 空格，按钮会发 click（detail 是 0），这时也 @ 它；鼠标点的已经在上面处理了
    box.addEventListener('click', (e) => {
      const el = e.target.closest('.companion');
      if (el && e.detail === 0) mention(el.dataset.agent);
    });
    box.addEventListener('pointercancel', end);
  }

  function mention(agent) {
    const input = document.getElementById('input');
    if (!input) return;
    const conv = currentConv();
    if (conv && !conv.dm && typeof insertMention === 'function') insertMention(agentName(agent), input);
    input.focus();
  }

  function mount() {
    const composer = document.getElementById('composer');
    if (!composer || box) return;
    box = document.createElement('div');
    box.id = 'companions';
    box.className = 'companions';
    box.hidden = true;
    composer.prepend(box);
    bindPointer();
    narrow.addEventListener?.('change', sync);
    // 别的窗口改了设置：跟着变
    window.addEventListener('storage', (e) => { if ([KEY_ON, KEY_STYLE, KEY_ORDER].includes(e.key)) { sig = ''; start(); } });
    start();
  }

  // 给「设置 → 外观」用的开关
  window.clawCompanions = {
    STYLES,
    enabled,
    style: styleId,
    setEnabled(on) { store.set(KEY_ON, on ? '1' : null); sig = ''; start(); },
    setStyle(id) { store.set(KEY_STYLE, STYLES.includes(id) ? id : null); sig = ''; start(); },
  };

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', mount);
  else mount();
})();
