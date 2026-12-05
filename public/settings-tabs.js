// 设置顶部的四个页签：选中背景平滑滑过去，内容轻轻淡入。
// 这个文件单独加载，不改 app.js；app.js 只负责切 aria-selected 和 hidden，这里跟着状态走。
(() => {
  const NAV = '#settings-tabs';
  const DIALOG = '#dlg-settings';
  const REDUCE = '(prefers-reduced-motion: reduce)';
  let nav = null;
  let dialog = null;
  let pill = null;
  let wait = 0;
  let observer = null;
  let resizeObserver = null;
  let justOpened = false;
  let openTimer = 0;

  const reduceMotion = () => !!window.matchMedia?.(REDUCE)?.matches;
  const selectedButton = () => nav?.querySelector('button[aria-selected="true"]') || null;

  function place(animate) {
    if (!nav || !pill) return;
    const button = selectedButton();
    if (!button || !dialog?.open || !nav.offsetWidth || !button.offsetWidth) {
      pill.style.opacity = '0';
      return;
    }
    const x = button.offsetLeft;
    const y = button.offsetTop;
    const width = button.offsetWidth;
    const height = button.offsetHeight;
    const moving = animate && !justOpened && !reduceMotion();
    if (!moving) nav.classList.add('no-tab-anim');
    pill.style.width = `${width}px`;
    pill.style.height = `${height}px`;
    pill.style.transform = `translate3d(${x}px, ${y}px, 0)`;
    pill.style.opacity = '1';
    if (!moving) {
      // 刚打开设置、或者缩放窗口时，位置直接摆正，不从旧位置滑过来
      requestAnimationFrame(() => requestAnimationFrame(() => nav?.classList.remove('no-tab-anim')));
    }
  }

  function schedule(animate) {
    cancelAnimationFrame(wait);
    wait = requestAnimationFrame(() => place(animate));
  }

  function mount() {
    if (nav) return;
    nav = document.querySelector(NAV);
    dialog = document.querySelector(DIALOG);
    if (!nav || !dialog) return;
    pill = document.createElement('span');
    pill.className = 'prefs-tab-pill';
    pill.setAttribute('aria-hidden', 'true');
    nav.prepend(pill);
    nav.classList.add('has-tab-pill');
    place(false);

    observer = new MutationObserver(() => schedule(true));
    observer.observe(nav, { subtree: true, childList: true, attributes: true, attributeFilter: ['aria-selected'] });

    resizeObserver = new ResizeObserver(() => schedule(false));
    resizeObserver.observe(nav);
    for (const button of nav.querySelectorAll('button')) resizeObserver.observe(button);
    window.addEventListener('resize', () => schedule(false), { passive: true });
    document.fonts?.ready.then(() => schedule(false));

    dialog.addEventListener('toggle', () => {
      clearTimeout(openTimer);
      if (!dialog.open) {
        justOpened = false;
        return;
      }
      // 打开设置：等窗口量出最终大小再定位；刚打开这一小会儿换了页也不播放滑动
      justOpened = true;
      schedule(false);
      requestAnimationFrame(() => schedule(false));
      openTimer = setTimeout(() => (justOpened = false), 120);
    });
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', mount, { once: true });
  else mount();
})();
