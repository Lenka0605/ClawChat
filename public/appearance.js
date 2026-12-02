/* 外观设置：配色、强调色、圆角、柔和渐变背景。只在这个浏览器里生效，存在 localStorage。 */
(() => {
  const root = document.documentElement;
  const KEY = {
    palette: 'clawchat.appearance.palette',
    accent: 'clawchat.appearance.accent',
    radius: 'clawchat.appearance.radius',
    bg: 'clawchat.appearance.bgEffect',
  };
  const COMPANION_STYLES = [
    { id: 'chibi', label: 'Q 版形象' },
    { id: 'studio', label: '精致微雕' },
  ];
  const PALETTES = [
    { id: 'default', label: '默认', swatch: 'p-default' },
    { id: 'graphite', label: '石墨', swatch: 'p-graphite' },
    { id: 'mist', label: '雾青', swatch: 'p-mist' },
    { id: 'dune', label: '暖沙', swatch: 'p-dune' },
  ];
  const ACCENTS = [
    { id: 'blue', label: '钴蓝', color: '#007aff' },
    { id: 'iris', label: '鸢尾', color: '#6558d8' },
    { id: 'pine', label: '松绿', color: '#0d7f6f' },
    { id: 'amber', label: '琥珀', color: '#ad6500' },
    { id: 'graphite', label: '石墨灰', color: '#59616d' },
  ];
  const RADII = [
    { id: 'standard', label: '标准' },
    { id: 'compact', label: '紧凑' },
    { id: 'round', label: '圆润' },
  ];
  const CHECK = '<svg viewBox="0 0 12 12" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="m2.4 6.3 2.4 2.4 4.8-5.2"/></svg>';
  const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
  const oneOf = (list, value, fallback) => (list.some((x) => x.id === value) ? value : fallback);
  const read = (key, fallback) => {
    try { return localStorage.getItem(key) || fallback; } catch { return fallback; }
  };
  const write = (key, value) => {
    try { value ? localStorage.setItem(key, value) : localStorage.removeItem(key); } catch {}
  };
  const state = {
    palette: oneOf(PALETTES, read(KEY.palette, 'default'), 'default'),
    accent: oneOf(ACCENTS, read(KEY.accent, 'blue'), 'blue'),
    radius: oneOf(RADII, read(KEY.radius, 'standard'), 'standard'),
    bg: read(KEY.bg, '') === 'soft',
  };

  const syncMeta = () => {
    const meta = document.querySelector('#theme-color');
    const bg = getComputedStyle(root).getPropertyValue('--bg').trim();
    if (meta && bg) meta.setAttribute('content', bg);
  };

  const apply = () => {
    // 默认值不写属性，保持原来的浅色/深色外观完全不变
    const attr = (name, value, fallback) => {
      if (value === fallback) delete root.dataset[name];
      else root.dataset[name] = value;
    };
    attr('palette', state.palette, 'default');
    attr('accent', state.accent, 'blue');
    attr('radius', state.radius, 'standard');
    attr('bg', state.bg ? 'soft' : '', '');
    syncMeta();
  };

  // 主题按钮是 app.js 管的；这里只跟着它的 data-theme 变化更新地址栏颜色
  new MutationObserver(syncMeta).observe(root, { attributes: true, attributeFilter: ['data-theme', 'data-palette', 'data-accent', 'data-radius', 'data-bg'] });
  try {
    matchMedia('(prefers-color-scheme: dark)').addEventListener('change', syncMeta);
  } catch {}

  function build() {
    const box = document.querySelector('#appearance-extra');
    if (!box || box.dataset.built === '1') return;
    box.dataset.built = '1';
    const t = (s) => (typeof tr === 'function' ? tr(s) : s);
    const paletteHtml = PALETTES.map((p) => `<button type="button" class="palette-option" data-appearance-palette="${p.id}" role="radio" aria-checked="${state.palette === p.id}"><span class="palette-swatch ${p.swatch}"></span><span>${esc(t(p.label))}</span></button>`).join('');
    const accentHtml = ACCENTS.map((a) => `<button type="button" class="accent-option" data-appearance-accent="${a.id}" role="radio" aria-checked="${state.accent === a.id}" style="--swatch:${a.color}" aria-label="${esc(t(a.label))}"><span class="accent-dot">${CHECK}</span><span>${esc(t(a.label))}</span></button>`).join('');
    const radiusHtml = RADII.map((r) => `<option value="${r.id}"${state.radius === r.id ? ' selected' : ''}>${esc(t(r.label))}</option>`).join('');
    box.innerHTML = `<section class="form-section appearance-extra">
      <h3>${esc(t('配色与细节'))}</h3>
      <div class="group-box">
        <div class="form-row"><span>${esc(t('配色方案'))}<small>${esc(t('和浅色、深色一起使用'))}</small></span><div class="palette-row" role="radiogroup" aria-label="${esc(t('配色方案'))}">${paletteHtml}</div></div>
        <div class="form-row"><span>${esc(t('强调色'))}</span><div class="accent-row" role="radiogroup" aria-label="${esc(t('强调色'))}">${accentHtml}</div></div>
        <label class="form-row"><span>${esc(t('圆角'))}</span><select id="appearance-radius">${radiusHtml}</select></label>
        <label class="form-row"><span>${esc(t('柔和渐变背景'))}<small>${esc(t('淡淡的强调色光晕，默认关'))}</small></span><input type="checkbox" id="appearance-bg-effect" class="switch"${state.bg ? ' checked' : ''}></label>
      </div>
      <p class="hint">${esc(t('只影响这个浏览器；配色会跟浅色、深色一起变。'))}</p>
    </section>`;

    const sync = () => {
      box.querySelectorAll('[data-appearance-palette]').forEach((b) => b.setAttribute('aria-checked', String(b.dataset.appearancePalette === state.palette)));
      box.querySelectorAll('[data-appearance-accent]').forEach((b) => b.setAttribute('aria-checked', String(b.dataset.appearanceAccent === state.accent)));
      const sel = box.querySelector('#appearance-radius');
      if (sel) sel.value = state.radius;
      const bg = box.querySelector('#appearance-bg-effect');
      if (bg) bg.checked = state.bg;
    };
    box.querySelectorAll('[data-appearance-palette]').forEach((b) => {
      b.onclick = () => { state.palette = b.dataset.appearancePalette; write(KEY.palette, state.palette === 'default' ? '' : state.palette); apply(); sync(); };
    });
    box.querySelectorAll('[data-appearance-accent]').forEach((b) => {
      b.onclick = () => { state.accent = b.dataset.appearanceAccent; write(KEY.accent, state.accent === 'blue' ? '' : state.accent); apply(); sync(); };
    });
    const sel = box.querySelector('#appearance-radius');
    if (sel) sel.onchange = () => { state.radius = oneOf(RADII, sel.value, 'standard'); write(KEY.radius, state.radius === 'standard' ? '' : state.radius); apply(); sync(); };
    const bg = box.querySelector('#appearance-bg-effect');
    if (bg) bg.onchange = () => { state.bg = bg.checked; write(KEY.bg, state.bg ? 'soft' : ''); apply(); sync(); };
    // 给像素伙伴等后续外观项留一个稳定挂载点（我们不会覆盖它）
    let more = document.querySelector('#appearance-more');
    if (more && more.previousElementSibling !== box) box.after(more);
    syncMeta();
    requestAnimationFrame(syncMeta);
    buildCompanions();
  }

  // 像素伙伴由 companions.js 负责画；这里只放设置项，调用它给的接口
  function buildCompanions() {
    const box = document.querySelector('#appearance-more');
    const api = window.clawCompanions;
    if (!box || !api || box.dataset.built === '1') return;
    box.dataset.built = '1';
    const t = (s) => (typeof tr === 'function' ? tr(s) : s);
    const on = api.enabled();
    const style = api.style();
    const styleHtml = COMPANION_STYLES.map((s) => `<option value="${s.id}"${style === s.id ? ' selected' : ''}>${esc(t(s.label))}</option>`).join('');
    box.innerHTML = `<section class="form-section appearance-extra">
      <h3>${esc(t('像素伙伴'))}</h3>
      <div class="group-box">
        <label class="form-row"><span>${esc(t('显示在输入框上方'))}<small>${esc(t('点一下小人就能 @ 它'))}</small></span><input type="checkbox" id="appearance-companions" class="switch"${on ? ' checked' : ''}></label>
        <label class="form-row"><span>${esc(t('造型'))}</span><select id="appearance-companion-style">${styleHtml}</select></label>
      </div>
      <p class="hint">${esc(t('手机上不显示，免得挡住输入框。'))}</p>
    </section>`;
    const cb = box.querySelector('#appearance-companions');
    if (cb) cb.onchange = () => api.setEnabled(cb.checked);
    const sel = box.querySelector('#appearance-companion-style');
    if (sel) sel.onchange = () => api.setStyle(COMPANION_STYLES.some((s) => s.id === sel.value) ? sel.value : 'chibi');
  }

  apply();
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', build, { once: true });
  else build();
})();
