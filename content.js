/**
 * Chaoxing Mouse Agent — content script（注入所有 frame）
 * 顶层 frame：编排（扫描目录 → 进入章节 → 播放视频 → 章节测验 → 返回目录）
 * 任意 frame：响应 FRAME_PING / FRAME_CMD（视频状态、题目抽取、平滑作答）
 */
(() => {
  'use strict';
  if (globalThis.__CXA_LOADED__) return;
  globalThis.__CXA_LOADED__ = true;

  // Firefox 用 browser.*（Promise 原生），Chrome/Edge 用 chrome.*
  const api = globalThis.browser || globalThis.chrome;
  const P = globalThis.CXAPure || window.CXAPure;
  if (!P) {
    console.warn('[CXA] CXAPure missing');
    return;
  }
  const {
    norm,
    CHAPTER_TITLE_RE,
    isQuizTabLabel,
    bezier,
    buildQuizPrompt,
    parseAnswers,
    chooseOptionIndexes,
    chapterTitleOk,
  } = P;

  const IS_TOP = window.top === window;

  // ============================================================
  // 基础工具
  // ============================================================
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const rand = (a, b) => a + Math.random() * (b - a);

  function isVisible(el) {
    if (!el || typeof el.getBoundingClientRect !== 'function') return false;
    const r = el.getBoundingClientRect();
    if (r.width < 2 || r.height < 2) return false;
    const cs = getComputedStyle(el);
    if (cs.display === 'none' || cs.visibility === 'hidden' || cs.opacity === '0') return false;
    return true;
  }

  function area(el) {
    if (!el || typeof el.getBoundingClientRect !== 'function') return 0;
    const r = el.getBoundingClientRect();
    return Math.max(0, r.width) * Math.max(0, r.height);
  }

  // ============================================================
  // 模拟滚轮（WheelEvent + 真实滚动位置变化）
  // ============================================================
  function pickScrollable() {
    const se = document.scrollingElement || document.documentElement;
    if (se && se.scrollHeight - window.innerHeight > 40) return se;
    const els = [...document.querySelectorAll('div, main, section, article')];
    let best = null;
    let bestArea = 0;
    for (const el of els) {
      if (!el || el.scrollHeight <= el.clientHeight + 40) continue;
      const cs = getComputedStyle(el);
      if (!/(auto|scroll|overlay)/.test(cs.overflowY || '')) continue;
      const a = area(el);
      if (a > bestArea && a > innerWidth * innerHeight * 0.15) {
        bestArea = a;
        best = el;
      }
    }
    return best || se;
  }

  async function wheelScrollEl(el, msg = {}) {
    const dy = Math.max(-3000, Math.min(6000, Number(msg.dy) || 320));
    const steps = Math.max(2, Math.min(16, Number(msg.steps) || (Math.abs(dy) > 300 ? 7 : 4)));
    const back = msg.back !== false;
    if (!el) return { scrolled: 0, maxScroll: 0 };
    const isDoc = el === document.scrollingElement || el === document.documentElement;
    const max = Math.max(0, el.scrollHeight - (isDoc ? window.innerHeight : el.clientHeight));
    if (max < 20) return { scrolled: 0, maxScroll: max };
    const start = Math.max(0, el.scrollTop || 0);
    const target = Math.min(max, Math.max(0, start + dy));
    const distance = target - start;
    if (Math.abs(distance) < 1) return { scrolled: 0, maxScroll: max };

    const sendWheel = (delta) => {
      const x = rand(innerWidth * 0.3, innerWidth * 0.7);
      const y = rand(innerHeight * 0.35, innerHeight * 0.65);
      const under = document.elementFromPoint(x, y) || document.body || document.documentElement;
      if (!under) return;
      try {
        under.dispatchEvent(
          new WheelEvent('wheel', {
            deltaY: delta,
            deltaX: 0,
            clientX: x,
            clientY: y,
            bubbles: true,
            cancelable: true,
            view: window,
          })
        );
      } catch (e) {
        /* ignore */
      }
    };

    for (let i = 1; i <= steps; i++) {
      const goal = start + (distance * i) / steps;
      const d = Math.round(goal - (el.scrollTop || 0));
      if (d) {
        el.scrollTop = Math.max(0, Math.min(max, (el.scrollTop || 0) + d));
        sendWheel(d);
      }
      await sleep(rand(55, 120));
    }

    if (back) {
      await sleep(rand(180, 380));
      for (let i = steps; i >= 1; i--) {
        const goal = start + (distance * (i - 1)) / steps;
        const d = Math.round(goal - (el.scrollTop || 0));
        if (d) {
          el.scrollTop = Math.max(0, Math.min(max, (el.scrollTop || 0) + d));
          sendWheel(-d);
        }
        await sleep(rand(35, 80));
      }
      return { scrolled: Math.abs(distance), maxScroll: max, restored: true };
    }
    return { scrolled: Math.abs(distance), maxScroll: max, restored: false };
  }

  async function wheelScrollCmd(msg = {}) {
    const el = pickScrollable();
    return await wheelScrollEl(el, msg);
  }

  // ============================================================
  // PPT / 文档对象识别与滚轮遍历
  // ============================================================
  function pptContextInfo() {
    const url = String(location.href || '');
    let inFrame = null;
    try {
      inFrame = window.frameElement;
    } catch (e) {
      inFrame = null;
    }
    const frameCls = inFrame
      ? String(inFrame.id || '') + ' ' + String(inFrame.className || '') + ' ' + String(inFrame.getAttribute('src') || '')
      : '';
    const urlHit =
      /\/ananas\/modules\/(?:ppt|pdf)(?:\/|\?|$)/i.test(url) ||
      /(?:^|\/)(?:panView|panview|insertdoc|officeonline|pptshow|pptview|pdfviewer)(?:[/.?]|$)/i.test(url) ||
      /module-ppt\.html/i.test(url);
    const frameHit = /panView|insertdoc-online-(?:ppt|pdf)|pptPlayer|ppt-player|ppt-wrap|ans-ppt|module-ppt/i.test(
      frameCls
    );
    const domNodes = [
      ...document.querySelectorAll(
        '#panView, iframe#panView, .pptPlayer, #pptPlayer, .ppt-wrap, .ans-ppt, ' +
          'iframe.insertdoc-online-ppt, iframe.insertdoc-online-pdf, iframe[class*="insertdoc"], ' +
          'iframe[src*="/ananas/modules/ppt/"], iframe[src*="/ananas/modules/pdf/"]'
      ),
    ].filter(isVisible);
    return { isPpt: urlHit || frameHit || domNodes.length > 0, urlHit, frameHit, domHit: domNodes.length > 0 };
  }

  function findPptScrollTarget() {
    const root = document.scrollingElement || document.documentElement;
    const viewH = window.innerHeight || document.documentElement.clientHeight || 0;
    if (root && root.scrollHeight - viewH > 40) return { el: root, isDoc: true, viewH };
    const selectors = [
      '#panView',
      '.pptPlayer',
      '#pptPlayer',
      '.ppt-wrap',
      '.ans-ppt',
      '.swiper-container',
      '.pdfViewer',
      '#pdfViewer',
      '[class*="ppt"]',
      '[class*="panView"]',
      'div, section, main, article',
    ];
    let best = null;
    let bestScore = 0;
    for (const sel of selectors) {
      for (const el of document.querySelectorAll(sel)) {
        if (!isVisible(el) || el.children.length > 400) continue;
        const max = Math.max(0, el.scrollHeight - el.clientHeight);
        if (max <= 40 || el.clientHeight < 80) continue;
        const cs = getComputedStyle(el);
        if (!/(auto|scroll|overlay)/.test(cs.overflowY || '')) continue;
        const score = max * Math.min(1, area(el) / 100000 + 0.2);
        if (score > bestScore) {
          bestScore = score;
          best = el;
        }
      }
      if (best) break;
    }
    return best ? { el: best, isDoc: false, viewH: best.clientHeight || viewH } : null;
  }

  function pptInfo() {
    const info = pptContextInfo();
    if (!info.isPpt) return { ...info, scrollable: false };
    const target = findPptScrollTarget();
    if (!target) return { ...info, scrollable: false };
    const max = Math.max(0, target.el.scrollHeight - (target.isDoc ? window.innerHeight : target.el.clientHeight));
    return {
      ...info,
      scrollable: max > 40,
      maxScroll: max,
      scroller: target.isDoc ? 'document' : String(target.el.id || target.el.className || target.el.tagName || ''),
      frameUrl: location.href,
    };
  }

  // 把虚拟鼠标停到 PPT 对象上，逐屏派发滚轮事件并带动滚动容器，直到整个 PPT 底部
  async function wheelWalkPptCmd(msg = {}) {
    const target = findPptScrollTarget();
    const info = pptContextInfo();
    if (!info.isPpt) return { ...info, walked: false, scrollable: false, reason: 'not_ppt' };
    if (!target) return { ...info, walked: false, scrollable: false, reason: 'no_scrollable_ppt' };
    if (target.isDoc) {
      try {
        target.el.scrollTop = 0;
      } catch (e) {
        window.scrollTo(0, 0);
      }
    } else {
      try {
        target.el.scrollTop = 0;
        target.el.scrollIntoView({ block: 'center', inline: 'nearest' });
      } catch (e) {
        /* ignore */
      }
    }
    await sleep(160);

    const isDoc = target.isDoc;
    const viewH = () => (isDoc ? window.innerHeight : target.el.clientHeight) || 400;
    const maxOf = () => Math.max(0, target.el.scrollHeight - viewH());
    let rect = isDoc
      ? { left: 0, top: 0, width: window.innerWidth, height: window.innerHeight }
      : target.el.getBoundingClientRect();
    const clampX = (v) => Math.max(12, Math.min(window.innerWidth - 12, v));
    const clampY = (v) => Math.max(12, Math.min(window.innerHeight - 12, v));
    const left = Math.max(12, rect.left);
    const top = Math.max(12, rect.top);
    const right = Math.min(window.innerWidth - 12, rect.left + rect.width);
    const bottom = Math.min(window.innerHeight - 12, rect.top + rect.height);
    const baseX = clampX((left + right) / 2 || window.innerWidth / 2);
    const baseY = clampY((top + bottom) / 2 || window.innerHeight / 2);

    await naturalMoveTo(baseX, baseY);
    await sleep(rand(90, 180));
    log(`鼠标已悬停在 PPT 对象上（${Math.round(baseX)}, ${Math.round(baseY)}），开始模拟滚轮遍历`);

    const stepFor = () => Math.max(180, Math.min(900, Math.round(viewH() * 0.82)));
    let wheelCount = 0;
    let moves = 0;
    let bottomChecks = 0;
    let lastMax = 0;
    const t0 = Date.now();
    const hardLimit = 60000;

    for (let guard = 0; guard < 260; guard++) {
      const max = maxOf();
      lastMax = max;
      const cur = Math.max(0, target.el.scrollTop || 0);
      const remaining = max - cur;
      if (remaining <= 3) {
        bottomChecks++;
        if (bottomChecks >= 2) break;
        await sleep(450);
        continue;
      }
      bottomChecks = 0;
      const delta = Math.min(stepFor(), Math.max(120, remaining));
      const x = clampX(baseX + rand(-18, 18));
      const y = clampY(baseY + rand(-14, 14));
      // 保持虚拟光标仍位于 PPT 对象内，并派发真实坐标的 mousemove
      placeCursor(x, y);
      const under = document.elementFromPoint(x, y) || target.el;
      try {
        under.dispatchEvent(
          new MouseEvent('mousemove', { bubbles: true, clientX: x, clientY: y, view: window })
        );
      } catch (e) {
        /* ignore */
      }
      // 先派发滚轮事件让站点/播放器收到外部滚轮信号，再同步滚动容器保证遍历真正推进
      try {
        under.dispatchEvent(
          new WheelEvent('wheel', {
            deltaY: delta,
            deltaX: 0,
            clientX: x,
            clientY: y,
            bubbles: true,
            cancelable: true,
            view: window,
          })
        );
      } catch (e) {
        /* ignore */
      }
      const before = target.el.scrollTop || 0;
      try {
        target.el.scrollTop = Math.min(max, before + delta);
      } catch (e) {
        if (isDoc) window.scrollBy(0, delta);
      }
      await sleep(rand(110, 220));
      wheelCount++;
      if ((target.el.scrollTop || 0) > before + 1) moves++;
      if (Date.now() - t0 > hardLimit) break;
    }

    const finalMax = maxOf();
    const finalTop = Math.max(0, target.el.scrollTop || 0);
    const atBottom = finalTop >= finalMax - 3;
    // 到底后再补一次滚轮事件，触发部分阅读器的懒加载/结束上报
    try {
      const x = clampX(baseX);
      const y = clampY(baseY);
      placeCursor(x, y);
      const under = document.elementFromPoint(x, y) || target.el;
      under.dispatchEvent(
        new WheelEvent('wheel', {
          deltaY: 400,
          deltaX: 0,
          clientX: x,
          clientY: y,
          bubbles: true,
          cancelable: true,
          view: window,
        })
      );
    } catch (e) {
      /* ignore */
    }
    await sleep(300);
    return {
      ...info,
      scrollable: true,
      walked: true,
      wheelCount,
      moves,
      maxScroll: Math.max(finalMax, lastMax),
      finalTop,
      atBottom,
      scroller: isDoc ? 'document' : String(target.el.id || target.el.className || target.el.tagName || ''),
      frameUrl: location.href,
    };
  }

  // 读取当前 frame 中可见的任务点完成状态
  function taskStatusCmd() {
    let completed = false;
    let unfinished = false;

    // 1) 权威标记：aria-label / title
    const labeled = [...document.querySelectorAll('[aria-label*="任务点"], [title*="任务点"]')];
    for (const el of labeled) {
      if (!isVisible(el)) continue;
      const label = norm(el.getAttribute('aria-label') || el.getAttribute('title') || '');
      if (label.includes('任务点已完成')) completed = true;
      if (label.includes('任务点未完成')) unfinished = true;
    }

    // 2) 页面可见文字（例如截图中的绿色 ✓ 任务点已完成）
    try {
      const walker = document.createTreeWalker(
        document.body || document.documentElement,
        NodeFilter.SHOW_TEXT
      );
      let node;
      while ((node = walker.nextNode())) {
        const t = norm(node.nodeValue || '');
        if (!t || t.length > 30) continue;
        if (!t.includes('任务点已完成') && !t.includes('任务点未完成')) continue;
        const el = node.parentElement;
        if (el && isVisible(el)) {
          if (t.includes('任务点已完成')) completed = true;
          if (t.includes('任务点未完成')) unfinished = true;
        }
      }
    } catch (e) {
      /* ignore */
    }

    return { completed, unfinished };
  }

  function log(text, level = 'info') {
    try {
      const p = api.runtime.sendMessage({ type: 'bg.log', text, level });
      if (p && p.catch) p.catch(() => {});
    } catch (e) {
      /* extension context invalidated */
    }
    // console.log('[CXA]', text);
  }

  async function send(msg) {
    try {
      return await api.runtime.sendMessage(msg);
    } catch (e) {
      return { error: String((e && e.message) || e) };
    }
  }

  async function getState() {
    return await send({ type: 'bg.getState' });
  }

  async function getFrames() {
    const r = await send({ type: 'bg.queryFrames' });
    return Array.isArray(r) ? r : [];
  }

  async function callFrame(frameId, payload, timeoutMs) {
    return await send({ type: 'bg.callFrame', frameId, payload, timeoutMs });
  }

  // ============================================================
  // 虚拟光标 + 自然移动 + 平滑点击
  // ============================================================
  const cursor = { x: null, y: null, els: null };

  function ensureCursor() {
    if (cursor.els && cursor.els.host && document.documentElement.contains(cursor.els.host)) {
      return cursor.els;
    }
    const host = document.createElement('div');
    host.id = '__cxa_cursor_host';
    host.style.cssText =
      'position:fixed;left:0;top:0;width:0;height:0;z-index:2147483647;pointer-events:none;';
    const ring = document.createElement('div');
    ring.style.cssText =
      'position:fixed;left:0;top:0;width:34px;height:34px;margin-left:-17px;margin-top:-17px;' +
      'border-radius:50%;border:1.5px solid rgba(64,140,255,.75);pointer-events:none;';
    const dot = document.createElement('div');
    dot.style.cssText =
      'position:fixed;left:0;top:0;width:12px;height:12px;margin-left:-6px;margin-top:-6px;' +
      'border-radius:50%;background:rgba(40,110,255,.9);box-shadow:0 0 0 3px rgba(40,110,255,.25);pointer-events:none;';
    host.append(ring, dot);
    (document.body || document.documentElement).appendChild(host);
    cursor.els = { host, ring, dot };
    return cursor.els;
  }

  function placeCursor(x, y) {
    const c = ensureCursor();
    c.dot.style.left = x + 'px';
    c.dot.style.top = y + 'px';
    c.ring.style.left = x + 'px';
    c.ring.style.top = y + 'px';
    cursor.x = x;
    cursor.y = y;
  }

  /**
   * 三次贝塞尔轨迹 + ease-in-out，每帧派发 mousemove，末端到达目标
   */
  function naturalMoveTo(tx, ty) {
    const sx = cursor.x == null ? rand(innerWidth * 0.35, innerWidth * 0.65) : cursor.x;
    const sy = cursor.y == null ? rand(innerHeight * 0.3, innerHeight * 0.6) : cursor.y;
    if (cursor.x == null) placeCursor(sx, sy);
    const dx = tx - sx;
    const dy = ty - sy;
    const dist = Math.hypot(dx, dy);
    if (dist < 2) {
      placeCursor(tx, ty);
      return Promise.resolve();
    }
    const dur = Math.min(1000, Math.max(240, dist * rand(0.7, 1.05)));
    const nx = -dy / dist;
    const ny = dx / dist;
    const bend = () => rand(-0.16, 0.16) * dist;
    const c1 = {
      x: sx + dx * rand(0.2, 0.4) + nx * bend(),
      y: sy + dy * rand(0.2, 0.4) + ny * bend(),
    };
    const c2 = {
      x: sx + dx * rand(0.6, 0.8) + nx * bend(),
      y: sy + dy * rand(0.6, 0.8) + ny * bend(),
    };
    const t0 = performance.now();
    return new Promise((resolve) => {
      let finished = false;
      const finish = () => {
        if (finished) return;
        finished = true;
        placeCursor(tx, ty);
        resolve();
      };
      const step = () => {
        if (finished) return;
        const t = Math.min(1, (performance.now() - t0) / dur);
        const e = t < 0.5 ? 2 * t * t : 1 - Math.pow(-2 * t + 2, 2) / 2;
        const x = bezier(sx, c1.x, c2.x, tx, e);
        const y = bezier(sy, c1.y, c2.y, ty, e);
        placeCursor(x, y);
        const under = document.elementFromPoint(x, y);
        if (under) {
          under.dispatchEvent(
            new MouseEvent('mousemove', { bubbles: true, clientX: x, clientY: y, view: window })
          );
        }
        if (t < 1) requestAnimationFrame(step);
        else finish();
      };
      try {
        requestAnimationFrame(step);
      } catch (e) {
        finish();
      }
      // 后台标签页 rAF 可能被暂停：看门狗保证不会永久卡住
      setTimeout(finish, dur + 250);
    });
  }

  async function smoothClick(el, opts = {}) {
    if (!el) throw new Error('smoothClick: element is null');
    if (typeof el.scrollIntoView === 'function') {
      el.scrollIntoView({ block: 'center', inline: 'center', behavior: 'smooth' });
      await sleep(260);
    }
    const r = el.getBoundingClientRect();
    const x = r.left + r.width * rand(0.35, 0.65);
    const y = r.top + r.height * rand(0.35, 0.65);
    await naturalMoveTo(x, y);
    await sleep(rand(70, 160));

    const base = { bubbles: true, cancelable: true, view: window, clientX: x, clientY: y, button: 0 };
    const fire = (type, isPointer) => {
      try {
        el.dispatchEvent(
          isPointer
            ? new PointerEvent(type, { ...base, pointerId: 1, pointerType: 'mouse', isPrimary: true })
            : new MouseEvent(type, base)
        );
      } catch (e) {
        /* ignore */
      }
    };
    fire('pointerover', true);
    fire('mouseover', false);
    fire('pointerdown', true);
    fire('mousedown', false);
    await sleep(rand(35, 80));
    fire('pointerup', true);
    fire('mouseup', false);
    if (opts.native !== false && typeof el.click === 'function') el.click();
  }

  // ============================================================
  // 章节列表扫描
  // ============================================================
  function cleanTitleText(titleEl, badge) {
    let t = norm(titleEl.textContent);
    if (!badge) return t;
    const bt = norm(badge.textContent);
    if (!bt) return t;
    if (t.endsWith(' ' + bt)) t = t.slice(0, -(bt.length + 1)).trim();
    else if (t.endsWith(bt) && t.length > bt.length + 4) t = t.slice(0, -bt.length).trim();
    return t;
  }

  function findBadge(row) {
    if (!row) return null;
    const hinted = row.querySelector(
      '.jobUnfinishCount, [class*="Unfinish"], [class*="unfinish"], [class*="JobUnfinish"]'
    );
    if (hinted && isVisible(hinted) && /\d/.test(hinted.textContent)) return hinted;

    const nodes = [...row.querySelectorAll('span, i, em, b, div, sup')];
    const cands = [];
    for (const n of nodes) {
      if (n.children.length) continue;
      if (!isVisible(n)) continue;
      const t = norm(n.textContent);
      if (!/^\d{1,3}$/.test(t)) continue;
      const cls = String(n.className || '');
      const cs = getComputedStyle(n);
      const round = parseFloat(cs.borderRadius) >= 6;
      const bg = cs.backgroundColor && cs.backgroundColor !== 'rgba(0, 0, 0, 0)' && cs.backgroundColor !== 'transparent';
      if (round || bg || /Unfinish|job|count|num|orange|jindu|catalog|icon/i.test(cls)) cands.push(n);
    }
    return cands[0] || null;
  }

  function countChapterTitles(root, regexStr) {
    const titles = new Set();
    for (const n of root.querySelectorAll('a, span, div, p, li')) {
      if (!isVisible(n)) continue;
      const t = norm(n.textContent);
      if (!t || t.length > 120 || !chapterTitleOk(t, regexStr)) continue;
      titles.add(t);
    }
    return titles.size;
  }

  function chapterLooksCompleted(row) {
    if (!row) return false;
    const nodes = [row, ...row.querySelectorAll('*')];
    for (const n of nodes) {
      if (!isVisible(n)) continue;
      const cls =
        String(n.className && n.className.baseVal != null ? n.className.baseVal : n.className || '') +
        ' ' +
        String(n.id || '');
      if (/unfinish|uncompleted|未完成/i.test(cls)) continue;
      const aria = String(
        (n.getAttribute && (n.getAttribute('aria-label') || n.getAttribute('title'))) || ''
      );
      if (/任务点已完成|已全部完成|已完成/.test(aria) && !/未完成/.test(aria)) return true;
      if (
        /icon[_\-]?Completed|icon[_\-]?complete|job[_\-]?(?:finish|done)|catalog[_\-]?completed|status[_\-]?done|completed|finished|done-icon|finish-icon/i.test(
          cls
        )
      ) {
        return true;
      }
      const txt = norm(n.textContent);
      if (/[✓✔]/.test(txt) && txt.length <= 4) {
        const styleText = String((n.getAttribute && n.getAttribute('style')) || '') + ' ' + cls;
        if (/Completed|complete|done|finish|完成/i.test(styleText)) return true;
        const rgb = getComputedStyle(n).color.match(/\d+/g);
        if (rgb && Number(rgb[1]) > Number(rgb[0]) + 15 && Number(rgb[1]) >= Number(rgb[2])) return true;
      }
    }
    return false;
  }

  function chapterLooksUnfinished(row, badge) {
    if (badge) {
      const n = Number(norm(badge.textContent));
      if (Number.isFinite(n) ? n > 0 : /\d/.test(norm(badge.textContent))) return true;
    }
    if (!row) return false;
    const nodes = [row, ...row.querySelectorAll('*')];
    for (const n of nodes) {
      if (!isVisible(n)) continue;
      const aria = String(
        (n.getAttribute && (n.getAttribute('aria-label') || n.getAttribute('title'))) || ''
      );
      if (/任务点未完成|待完成|未完成/.test(aria)) return true;
      const cls = String(n.className || '');
      if (/jobUnfinishCount|Unfinish|unfinish|uncompleted/i.test(cls)) return true;
      const txt = norm(n.textContent);
      if (/^\d+个?待完成任务点?$/.test(txt) || /^任务点未完成$/.test(txt)) return true;
    }
    return false;
  }

  function findChapterCandidates(regexStr) {
    const els = [...document.querySelectorAll('a, span, div, p, li')];
    const out = [];
    const seen = new Set();
    for (const el of els) {
      if (!isVisible(el)) continue;
      if (el.closest('#__cxa_cursor_host')) continue;
      const fullText = norm(el.textContent);
      if (!fullText || fullText.length > 120 || !chapterTitleOk(fullText, regexStr)) continue;
      // 取最深的标题载体
      const hasDeeper = [...el.children].some((c) => {
        if (!isVisible(c)) return false;
        const t = norm(c.textContent);
        return CHAPTER_TITLE_RE.test(t) && (t === fullText || fullText.startsWith(t));
      });
      if (hasDeeper) continue;

      let row = el.closest('.chapter_item, .posCatalog_select, li') || el.parentElement || el;
      let badge = findBadge(row);
      if (!badge) {
        // 向上扩大查找，但一旦祖先包含多个不同章节标题就停止，避免误把相邻章节的角标算到当前章节
        let cur = row;
        for (let i = 0; i < 5 && cur && cur !== document.body; i++) {
          cur = cur.parentElement;
          if (!cur || cur === document.body) break;
          if (countChapterTitles(cur, regexStr) > 1) break;
          const b = findBadge(cur);
          if (b) {
            badge = b;
            row = cur;
            break;
          }
        }
      }
      const title = cleanTitleText(el, badge);
      if (!chapterTitleOk(title, regexStr)) continue;

      const anchor = el.closest('a') || (el.tagName === 'A' ? el : null);
      let href = null;
      if (anchor && anchor.href && !/^javascript:/i.test(anchor.href) && anchor.href !== 'about:blank') {
        href = anchor.href;
      }
      let onclick = '';
      const onclickEl =
        (row && row.getAttribute && row.getAttribute('onclick') && row) ||
        (anchor && anchor.getAttribute && anchor.getAttribute('onclick') && anchor) ||
        (el.getAttribute && el.getAttribute('onclick') && el) ||
        null;
      if (onclickEl) onclick = String(onclickEl.getAttribute('onclick') || '').trim();
      const key = (href || title).slice(0, 300);
      if (seen.has(key)) continue;
      seen.add(key);
      const completed = chapterLooksCompleted(row);
      const unfinished = chapterLooksUnfinished(row, badge);
      out.push({
        title,
        href,
        onclick,
        key,
        hasBadge: !!badge,
        badgeText: badge ? norm(badge.textContent) : null,
        completed,
        unfinished,
        el,
        row,
      });
    }
    return out;
  }

  // ============================================================
  // 任务标签（视频 / 章节测验）
  // ============================================================
  function findTaskTab(label) {
    const els = [...document.querySelectorAll('li, a, span, button, div, p, [role="tab"]')].filter(isVisible);
    const re = new RegExp('^(\\d+)?' + label + '$');
    const matches = els.filter((el) => {
      const t = norm(el.textContent).replace(/\s+/g, '');
      return t.length <= 16 && re.test(t);
    });
    if (!matches.length) return null;
    const inTabBox = matches.filter((el) =>
      el.closest('.prev_ul, .tabtags, .prev_title, .chapter_head, .tab, [role="tab"], [class*="tab"], [class*="nav"]')
    );
    const pool = inTabBox.length ? inTabBox : matches;
    const onclick = pool.filter((el) => el.hasAttribute('onclick'));
    if (onclick.length) {
      onclick.sort((a, b) => area(a) - area(b));
      return onclick[0];
    }
    pool.sort((a, b) => area(a) - area(b));
    return pool[0].closest('a, button, li, [role="tab"]') || pool[0];
  }

  function findQuizTab() {
    // 精确匹配（含前置序号的任务标签）
    const els = [...document.querySelectorAll('li, a, span, button, div, p, [role="tab"]')].filter(isVisible);
    const matches = els.filter((el) => isQuizTabLabel(el.textContent));
    if (matches.length) {
      const inTabBox = matches.filter((el) =>
        el.closest('.prev_ul, .tabtags, .prev_title, .chapter_head, .tab, [role="tab"], [class*="tab"]')
      );
      const pool = inTabBox.length ? inTabBox : matches;
      const onclick = pool.filter((el) => el.hasAttribute('onclick'));
      if (onclick.length) {
        onclick.sort((a, b) => area(a) - area(b));
        return onclick[0];
      }
      pool.sort((a, b) => area(a) - area(b));
      return pool[0].closest('a, button, li, [role="tab"]') || pool[0];
    }
    return null;
  }

  // 超星知识卡片页的「页面(tab)」：#prev_tab li，带 title + cardid
  function getTabEls() {
    const sels = ['#prev_tab > li', '#prev_tab li', '[id="prev_tab"] li', '[id*="prev_tab"] li'];
    for (const sel of sels) {
      const els = [...document.querySelectorAll(sel)].filter(isVisible);
      if (els.length) return els;
    }
    return [];
  }

  function readCardId() {
    const el = document.querySelector('#cardId');
    if (!el) return '';
    const v =
      el.getAttribute('cardid') ||
      el.getAttribute('data-cardid') ||
      el.getAttribute('value') ||
      el.value ||
      norm(el.textContent);
    return v ? String(v).trim() : '';
  }

  function getTabInfos() {
    return getTabEls().map((li, i) => {
      const inner = li.querySelector('[cardid]');
      const cardid =
        li.getAttribute('cardid') ||
        li.getAttribute('data-cardid') ||
        (li.dataset && li.dataset.cardid) ||
        (inner && inner.getAttribute('cardid')) ||
        '';
      const title = norm(li.getAttribute('title') || li.textContent).replace(/^\d+\s*/, '') || '页面' + (i + 1);
      const cls = String(li.className || '');
      const active =
        /active|curr|(^|\s)on(\s|$)|selected|current/i.test(cls) || li.getAttribute('aria-selected') === 'true';
      return { index: i, title, cardid: String(cardid).trim(), active };
    });
  }

  // ============================================================
  // 视频
  // ============================================================
  function pickMedia() {
    const medias = [...document.querySelectorAll('video, audio')].filter(
      (v) => isVisible(v) || v.getClientRects().length > 0
    );
    if (!medias.length) return null;
    medias.sort((a, b) => area(b) - area(a));
    return medias[0];
  }

  function pickVideo() {
    return pickMedia();
  }

  function videoStatusInfo() {
    const v = pickMedia();
    if (!v) return { found: false };
    return {
      found: true,
      kind: v.tagName.toLowerCase(),
      paused: !!v.paused,
      ended: !!v.ended,
      currentTime: Number(v.currentTime) || 0,
      duration: Number(v.duration) || 0,
      readyState: v.readyState,
      muted: !!v.muted,
      pageUrl: location.href,
    };
  }

  function findPlayButton() {
    const sels = [
      '.vjs-big-play-button',
      '.prism-big-play-btn',
      '.play-btn',
      '.ansp-play',
      '.video-play',
      '[class*="big-play"]',
      '[class*="play-button"]',
      '[class*="playBtn"]',
    ];
    for (const sel of sels) {
      const found = [...document.querySelectorAll(sel)].filter(isVisible);
      if (found.length) return found[0];
    }
    return null;
  }

  async function framePlayVideo({ mute, resume } = {}) {
    const video = pickMedia();
    if (!video) return videoStatusInfo();
    const kind = video.tagName.toLowerCase();
    if (!resume) {
      video.scrollIntoView({ block: 'center', inline: 'center', behavior: 'smooth' });
      await sleep(280);
      const r = video.getBoundingClientRect();
      await naturalMoveTo(r.left + r.width * 0.5, r.top + r.height * 0.5);
      await sleep(rand(80, 160));
    }
    if (video.ended) return videoStatusInfo();
    if (mute) video.muted = true;

    if (!resume && kind === 'video') {
      const btn = findPlayButton();
      if (btn) {
        log('检测到播放按钮，自然移动并点击');
        await smoothClick(btn);
        await sleep(400);
        log('已点击播放按钮');
      } else {
        log('未找到大播放按钮，直接调用 play()');
      }
    }

    if (video.paused && !video.ended) {
      try {
        const p = video.play();
        if (p && p.catch) p.catch(() => {});
        await Promise.race([Promise.resolve(p), sleep(5000)]);
        log('已调用媒体 play()');
      } catch (e) {
        video.muted = true;
        try {
          const p2 = video.play();
          if (p2 && p2.catch) p2.catch(() => {});
          await Promise.race([Promise.resolve(p2), sleep(5000)]);
          log('静音重试 play() 成功');
        } catch (e2) {
          log('video.play() 被拦截：' + (e2 && e2.message ? e2.message : e2), 'warn');
        }
      }
    }
    await sleep(400);
    return videoStatusInfo();
  }

  // ============================================================
  // 测验抽取 / 作答
  // ============================================================
  let quizStore = null;

  function serializeQuiz(qs) {
    return qs.map((q) => ({
      index: q.index,
      type: q.type,
      title: q.title,
      options: q.options.map((o) => ({ label: o.label, text: o.text })),
    }));
  }

  function parseQuestionNode(node, index) {
    const titleSels = [
      '.Zy_TItle .fontLabel',
      '.Zy_TItle .clearfix',
      '.Zy_TItle',
      '.TiMu .fontLabel',
      '.mark_name',
      '.question-title',
      '.timuTitle',
      '.stem',
      '.subject-title',
      'h3',
    ];
    let titleEl = null;
    for (const sel of titleSels) {
      const c = [...node.querySelectorAll(sel)].find(isVisible);
      if (c && norm(c.textContent)) {
        titleEl = c;
        break;
      }
    }
    let title = norm(titleEl ? titleEl.textContent : node.textContent);
    title = title.replace(/^\d+\s*[、.．]?\s*/, '').slice(0, 600);

    let optEls = [];
    const optSels = [
      '.Zy_ulTop > li',
      '.Zy_ulTop li',
      '.answerList li',
      '.optionList li',
      'ul.Zy_ulTop li',
      '.ans-videoquiz-opts label',
      '.option',
      '.optionLi',
      'li.clearfix',
    ];
    for (const sel of optSels) {
      const list = [...node.querySelectorAll(sel)].filter(isVisible);
      const dedup = [];
      for (const li of list) {
        if (dedup.some((d) => d === li || d.contains(li) || li.contains(d))) continue;
        if (!norm(li.textContent)) continue;
        dedup.push(li);
      }
      if (dedup.length >= 2) {
        optEls = dedup;
        break;
      }
    }
    if (!optEls.length) {
      const wraps = [];
      for (const inp of node.querySelectorAll('input[type=radio], input[type=checkbox]')) {
        const w = inp.closest('label, li, .option, .choice') || inp.parentElement;
        if (w && isVisible(w) && !wraps.includes(w)) wraps.push(w);
      }
      if (wraps.length >= 2) optEls = wraps;
    }

    const options = optEls.map((li, j) => {
      const full = norm(li.textContent);
      let label = '';
      const lab = li.querySelector('.num_option, .num_option_dx, .option-label, .letter');
      if (lab) {
        const lt = norm(lab.textContent);
        if (/^[A-Ha-h]$/.test(lt)) label = lt.toUpperCase();
      }
      if (!label) {
        const m = full.match(/^\s*([A-Ha-h])[.、．:：\s]/);
        if (m) label = m[1].toUpperCase();
      }
      if (!label) label = String.fromCharCode(65 + j);
      let text = full;
      if (text.toUpperCase().startsWith(label)) {
        text = text.replace(new RegExp('^\\s*' + label + '[.、．:：\\s]*', 'i'), '').trim();
      }
      // 超星判断题：li 的 data="true"/"false"，文字可能受字体影响，统一归一为 对/错
      const dataVal = String(li.getAttribute('data') || '').toLowerCase();
      if (dataVal === 'true' || dataVal === 'false') {
        text = dataVal === 'true' ? '对' : '错';
      }
      return { label, text: text.slice(0, 400), el: li };
    });

    const all = norm(node.textContent);
    const typeLabel = norm((node.querySelector('.newZy_TItle') || {}).textContent || '');
    const typeSource = typeLabel || all.slice(0, 240);
    let type = '';
    if (/多选题|多项选择|不定项/.test(typeSource)) type = 'multi';
    else if (/判断题/.test(typeSource)) type = 'judge';
    else if (/填空题/.test(typeSource)) type = 'fill';
    else if (/简答题|论述题|问答题|名词解释|计算题|材料题/.test(typeSource)) type = 'essay';
    else if (/单选题|单项选择/.test(typeSource)) type = 'single';
    if (!type && options.length >= 2) {
      const joined = options.map((o) => o.text).join('|');
      if (options.length === 2 && /(^|\|)(对|错|正确|错误|√|×)($|\|)/.test(joined)) type = 'judge';
      else if (node.querySelector('input[type=checkbox]')) type = 'multi';
      else type = 'single';
    }
    if (!type && options.length === 0 && node.querySelector('textarea, input[type=text]')) type = 'fill';
    if (!type) type = 'text';

    const textEl =
      [...node.querySelectorAll('textarea, input[type=text], [contenteditable="true"]')].find(isVisible) || null;

    return { index, type, title, options, node, textEl };
  }

  function extractQuizStructure(root = document) {
    const containers = [];
    for (const sel of ['.TiMu', '.questionLi', '.subject', '.exam-question', '.singleQuesId', '.questionBox']) {
      const found = [...root.querySelectorAll(sel)].filter(isVisible);
      if (found.length) {
        containers.push(...found);
        break;
      }
    }
    const uniq = containers.filter((c) => !containers.some((o) => o !== c && c.contains(o)));
    const qs = [];
    uniq.forEach((node, i) => {
      const q = parseQuestionNode(node, i + 1);
      if (q) qs.push(q);
    });
    return qs;
  }

  function countQuizFast() {
    for (const sel of ['.TiMu', '.questionLi', '.subject', '.exam-question', '.singleQuesId', '.questionBox']) {
      const n = [...document.querySelectorAll(sel)].filter(isVisible).length;
      if (n) return n;
    }
    return 0;
  }

  function findVideoQuizRoot() {
    const sels = [
      '.ans-videoquiz',
      '[class*="videoquiz"]',
      '[class*="video-quiz"]',
      '.video-question',
      '.popup-quiz',
      '.ans-job-popup',
      '[class*="ans-videoquiz"]',
    ];
    for (const sel of sels) {
      const found = [...document.querySelectorAll(sel)].filter(
        (el) => isVisible(el) && norm(el.textContent).length > 5
      );
      if (found.length) return found[0];
    }
    const boxes = [...document.querySelectorAll('div, section')].filter(
      (el) =>
        isVisible(el) &&
        el.querySelector('input[type=radio], input[type=checkbox]') &&
        /确定|提交|下一题|继续播放|关闭/.test(el.textContent) &&
        norm(el.textContent).length < 1000
    );
    boxes.sort((a, b) => norm(a.textContent).length - norm(b.textContent).length);
    return boxes[0] || null;
  }

  function optionSelected(el) {
    if (!el) return false;
    const aria = el.getAttribute && el.getAttribute('aria-checked');
    if (aria === 'true') return true;
    if (aria === 'false') return false;
    const ariaIn = el.querySelector && el.querySelector('[aria-checked="true"]');
    if (ariaIn) return true;
    const cls = String(el.className || '');
    if (/check_answer|check_answer_dx|selected|active|curr|choose/i.test(cls)) return true;
    const inp = el.querySelector('input[type=radio], input[type=checkbox]');
    if (inp && inp.checked) return true;
    const parent = el.parentElement;
    if (parent && /check_answer|selected/i.test(String(parent.className || ''))) return true;
    const inner = el.querySelector && el.querySelector('.check_answer, .check_answer_dx');
    if (inner) return true;
    return false;
  }

  function setNativeValue(el, value) {
    if (el.tagName === 'TEXTAREA' || el.tagName === 'INPUT') {
      const proto = el.tagName === 'TEXTAREA' ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
      const desc = Object.getOwnPropertyDescriptor(proto, 'value');
      el.focus();
      if (desc && desc.set) desc.set.call(el, value);
      else el.value = value;
      el.dispatchEvent(new Event('input', { bubbles: true }));
      el.dispatchEvent(new Event('change', { bubbles: true }));
    } else if (el.isContentEditable) {
      el.focus();
      el.innerText = value;
      el.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertText', data: value }));
    }
  }

  async function selectOption(q, o) {
    if (!o || !o.el || !document.contains(o.el)) return false;
    await smoothClick(o.el);
    await sleep(rand(180, 320));
    if (!optionSelected(o.el)) {
      const inner = o.el.querySelector('.num_option, .num_option_dx, label, .option-label');
      if (inner) {
        await smoothClick(inner);
        await sleep(160);
      }
      if (!optionSelected(o.el)) {
        const inp = o.el.querySelector('input[type=radio], input[type=checkbox]');
        if (inp) {
          inp.click();
          await sleep(120);
        }
      }
    }
    return optionSelected(o.el);
  }

  async function applyAnswersFrame(answers) {
    if (!quizStore || !quizStore.length) return { applied: 0, error: 'no quiz store' };
    let applied = 0;
    const list = Array.isArray(answers) ? answers : [];
    for (const ans of list) {
      const q = quizStore.find((x) => x.index === Number(ans.index));
      if (!q) continue;
      const answer = String(ans.answer == null ? '' : ans.answer).trim();
      if (!answer) continue;

      if (q.options && q.options.length) {
        const idxs = chooseOptionIndexes(q.options, answer);
        if (!idxs.length) {
          log(`第${q.index}题答案「${answer}」未匹配任何选项`, 'warn');
          continue;
        }
        for (const oi of idxs) {
          const ok = await selectOption(q, q.options[oi]);
          applied++;
          log(`第${q.index}题 选择 ${q.options[oi].label}${ok ? '' : '（未确认选中状态）'}`);
        }
      } else if (q.type === 'fill') {
        const inputs = [...q.node.querySelectorAll('input[type=text], textarea')].filter(isVisible);
        const parts = answer.split(/[；;\n]+/).map((s) => s.trim()).filter(Boolean);
        for (let i = 0; i < inputs.length; i++) {
          const el = inputs[i];
          el.scrollIntoView({ block: 'center' });
          const r = el.getBoundingClientRect();
          await naturalMoveTo(r.left + r.width * 0.5, r.top + r.height * 0.5);
          await sleep(120);
          setNativeValue(el, parts[i] || answer);
          applied++;
        }
        log(`第${q.index}题 已填写 ${Math.min(inputs.length, Math.max(parts.length, 1))} 个空`);
      } else {
        const el =
          q.textEl ||
          [...q.node.querySelectorAll('textarea, input[type=text], [contenteditable="true"]')].find(isVisible);
        if (!el) {
          log(`第${q.index}题 未找到可填写输入框`, 'warn');
          continue;
        }
        el.scrollIntoView({ block: 'center' });
        const r = el.getBoundingClientRect();
        await naturalMoveTo(r.left + r.width * 0.5, r.top + r.height * 0.5);
        await sleep(120);
        setNativeValue(el, answer);
        applied++;
        log(`第${q.index}题 已填写文本答案`);
      }
    }
    return { applied };
  }

  async function clickByText(root, re) {
    const els = [...(root.querySelectorAll ? root.querySelectorAll('a, button, span, div, label, input[type=button], input[type=submit]') : [])].filter(isVisible);
    const hits = els.filter((el) => {
      const t = norm(el.textContent || el.value || '');
      return t && t.length <= 14 && re.test(t);
    });
    if (!hits.length) return { clicked: false };
    hits.sort((a, b) => area(a) - area(b));
    await smoothClick(hits[0]);
    log('点击按钮：' + norm(hits[0].textContent || hits[0].value));
    return { clicked: true };
  }

  async function confirmSubmit() {
    const popok = [...document.querySelectorAll('#popok, #workpop #popok, #workpop a.jb_btn')].filter(isVisible);
    if (popok.length) {
      log('确认弹窗：点击 #popok');
      await smoothClick(popok[0], { native: true });
      return { clicked: true, via: '#popok' };
    }
    const modals = [...document.querySelectorAll('.layui-layer, .modal, [class*="dialog"], [class*="confirm"], [class*="popup"]')].filter(isVisible);
    for (const m of modals) {
      const hit = [...m.querySelectorAll('a, button, span, .layui-layer-btn0, input[type=button]')]
        .filter(isVisible)
        .find((el) => /^(确定|确认|提交|是)$/.test(norm(el.textContent || el.value || '')));
      if (hit) {
        log('确认弹窗：点击 ' + norm(hit.textContent || hit.value));
        await smoothClick(hit);
        return { clicked: true };
      }
    }
    return { clicked: false };
  }

  async function dismissPopup() {
    const modals = [...document.querySelectorAll('.layui-layer, .modal, [class*="dialog"], [class*="popup"], [class*="mask"]')].filter(isVisible);
    for (const m of modals) {
      const hit = [...m.querySelectorAll('a, button, span, .layui-layer-btn0, input[type=button]')]
        .filter(isVisible)
        .find((el) => /^(确定|继续|继续学习|继续播放|知道了|关闭)$/.test(norm(el.textContent || el.value || '')));
      if (hit) {
        await smoothClick(hit);
        return { clicked: true };
      }
    }
    return { clicked: false };
  }

  function serializeChapterCandidates(list) {
    return list.map((c) => ({
      title: c.title,
      href: c.href,
      onclick: c.onclick || '',
      key: c.key,
      hasBadge: !!c.hasBadge,
      badgeText: c.badgeText || null,
      completed: !!c.completed,
      unfinished: !!c.unfinished,
    }));
  }

  async function scanChaptersWheelCmd(regexStr) {
    const map = new Map();
    const collect = () => {
      for (const c of findChapterCandidates(regexStr || '')) {
        const rec = serializeChapterCandidates([c])[0];
        const old = map.get(rec.key);
        if (!old) {
          map.set(rec.key, rec);
          continue;
        }
        old.hasBadge = old.hasBadge || rec.hasBadge;
        old.unfinished = old.unfinished || rec.unfinished;
        old.completed = old.completed || rec.completed;
        if (!old.badgeText && rec.badgeText) old.badgeText = rec.badgeText;
      }
    };

    const el = pickScrollable();
    const isDoc = el === document.scrollingElement || el === document.documentElement;
    const view = isDoc ? window.innerHeight : el ? el.clientHeight : window.innerHeight;
    const max = el ? Math.max(0, el.scrollHeight - view) : 0;
    const start = el ? Math.max(0, el.scrollTop || 0) : 0;
    let moves = 0;
    let scrolledToEnd = false;

    collect();
    if (el && max > 20) {
      if (start > 0) {
        el.scrollTop = 0;
        await sleep(160);
      }
      for (let guard = 0; guard < 160; guard++) {
        collect();
        const before = el.scrollTop || 0;
        if (before >= max - 6) {
          scrolledToEnd = true;
          break;
        }
        await wheelScrollEl(el, {
          dy: Math.max(240, Math.round(view * 0.78)),
          steps: 5,
          back: false,
        });
        await sleep(150);
        moves++;
        const after = el.scrollTop || 0;
        if (after <= before + 1) {
          const nowMax = Math.max(0, el.scrollHeight - view);
          if (before >= nowMax - 6) {
            scrolledToEnd = true;
            break;
          }
          el.scrollTop = Math.min(nowMax, before + Math.max(240, Math.round(view * 0.78)));
          await sleep(150);
          if ((el.scrollTop || 0) <= before + 1) break;
        }
      }
      collect();
      const finalTop = el.scrollTop || 0;
      if (finalTop >= Math.max(0, el.scrollHeight - view) - 6) scrolledToEnd = true;
      if ((el.scrollTop || 0) !== start) {
        el.scrollTop = Math.min(start, Math.max(0, el.scrollHeight - view));
        await sleep(120);
      }
    } else {
      scrolledToEnd = true;
    }

    return {
      chapters: [...map.values()],
      moves,
      maxScroll: max,
      scrolledToEnd,
      restoredTo: start,
    };
  }

  async function frameNavigateChapter(ch, regexStr) {
    const all = findChapterCandidates(regexStr || '');
    const c = all.find((x) => x.key === ch.key || norm(x.title) === norm(ch.title));
    if (!c) return { ok: false, error: '目录中找不到待进入章节：' + (ch.title || '') };
    let topBefore = '';
    try {
      topBefore = window.top.location.href;
    } catch (e) {
      topBefore = '';
    }
    try {
      if (c.row && c.row.querySelectorAll) {
        c.row.querySelectorAll('a[target]').forEach((a) => a.removeAttribute('target'));
      }
      await smoothClick(c.el);
      await sleep(700);
      await sleep(600);
    } catch (e) {
      return { ok: false, error: String((e && e.message) || e) };
    }
    let topAfter = '';
    try {
      topAfter = window.top.location.href;
    } catch (e) {
      topAfter = '';
    }
    return { ok: true, clicked: true, navigated: !!topBefore && topAfter !== topBefore };
  }

  // ============================================================
  // Frame 指令处理（所有 frame 生效）
  // ============================================================
  async function handleFrameCmd(msg) {
    switch (msg.cmd) {
      case 'videoStatus':
        return videoStatusInfo();
      case 'playVideo':
        return await framePlayVideo(msg);
      case 'extractQuiz': {
        const qs = extractQuizStructure(document);
        quizStore = qs;
        return { questions: serializeQuiz(qs) };
      }
      case 'detectVideoQuiz': {
        const root = findVideoQuizRoot();
        if (!root) return { questions: [] };
        let qs = extractQuizStructure(root);
        if (!qs.length) {
          const one = parseQuestionNode(root, 1);
          if (one) qs = [one];
        }
        quizStore = qs;
        return { questions: serializeQuiz(qs) };
      }
      case 'applyAnswers':
        return await applyAnswersFrame(msg.answers || []);
      case 'confirmQuizPopup':
        return await clickByText(document, /^(确定|提交|继续|继续学习|继续播放|知道了)$/);
      case 'clickStartQuiz':
        return await clickByText(document, /^(开始答题|开始测验|开始做题|去答题)$/);
      case 'submitQuiz': {
        const btn = [...document.querySelectorAll('a.btnSubmit, .btnSubmit, [onclick*="btnBlueSubmit"]')].filter(isVisible)[0];
        if (btn) {
          log('点击按钮：' + norm(btn.textContent || '提交'));
          await smoothClick(btn);
          return { clicked: true };
        }
        return await clickByText(document, /^(提交|提交答案|交卷|提交试卷)$/);
      }
      case 'confirmSubmit':
        return await confirmSubmit();
      case 'dismissPopup':
        return await dismissPopup();
      case 'scanChapters':
        return { chapters: serializeChapterCandidates(findChapterCandidates(msg.regex || '')) };
      case 'scanChaptersWheel':
        return await scanChaptersWheelCmd(msg.regex || '');
      case 'tabsInfo':
        return { tabs: getTabInfos(), cardId: readCardId() };
      case 'clickTab': {
        const els = getTabEls();
        const el = els[Number(msg.index) || 0];
        if (!el) return { clicked: false };
        await smoothClick(el);
        return { clicked: true, title: norm(el.getAttribute('title') || el.textContent) };
      }
      case 'clickVideoTab': {
        const el = findTaskTab('视频');
        if (!el) return { clicked: false };
        await smoothClick(el);
        return { clicked: true, text: norm(el.textContent) };
      }
      case 'clickQuizTab': {
        const el = findQuizTab();
        if (!el) return { clicked: false };
        await smoothClick(el);
        return { clicked: true, text: norm(el.textContent) };
      }
      case 'navigateChapter':
        return await frameNavigateChapter(msg.ch || {}, msg.regex || '');
      case 'pageText':
        return { text: norm((document.body && document.body.innerText) || '').slice(0, msg.limit || 6000) };
      case 'wheelScroll':
        return await wheelScrollCmd(msg);
      case 'pptInfo':
        return pptInfo();
      case 'walkPpt':
        return await wheelWalkPptCmd(msg);
      case 'taskStatus':
        return taskStatusCmd();
      default:
        return { error: 'unknown cmd: ' + msg.cmd };
    }
  }

  api.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
    if (!msg || typeof msg !== 'object') return false;
    if (msg.type === 'FRAME_PING') {
      sendResponse({
        ok: true,
        caps: {
          hasVideo: !!pickMedia(),
          hasMedia: !!pickMedia(),
          hasPpt: pptInfo().isPpt,
          quizCount: countQuizFast(),
          hasTabs: getTabInfos().length > 0,
          cardId: readCardId(),
        },
        docTitle: document.title,
        href: location.href,
      });
      return false;
    }
    if (msg.type === 'FRAME_CMD') {
      handleFrameCmd(msg)
        .then(sendResponse)
        .catch((e) => sendResponse({ error: String((e && e.stack) || e) }));
      return true;
    }
    return false;
  });

  // ============================================================
  // 顶层编排器
  // ============================================================
  if (!IS_TOP) return;

  let topBusy = false;

  async function scanCatalog(regexStr) {
    const local = await scanChaptersWheelCmd(regexStr || '');
    let best = { frameId: 0, all: local.chapters || [], moves: local.moves || 0 };
    const frames = await getFrames();
    for (const f of frames) {
      if (f.frameId === 0) continue;
      const r = await callFrame(
        f.frameId,
        { cmd: 'scanChaptersWheel', regex: regexStr || '' },
        90000
      );
      const chapters = r && Array.isArray(r.chapters) ? r.chapters : [];
      if (chapters.length > best.all.length) {
        best = { frameId: f.frameId, all: chapters, moves: (r && r.moves) || 0 };
      }
    }
    return best;
  }

  function parseOnclickArgs(expr) {
    const m = String(expr || '').match(/(?:toOld|changeDisplayContent)\s*\(([\s\S]*)\)/);
    if (!m) return null;
    const raw = m[1].trim();
    if (!raw) return [];
    const out = [];
    const re = /\s*('(?:\\'|[^'])*'|"(?:\\"|[^"])*"|[^,]+)\s*(?:,|$)/g;
    let mm;
    while ((mm = re.exec(raw))) {
      let v = mm[1].trim();
      if (/^'.*'$/.test(v) || /^".*"$/.test(v)) v = v.slice(1, -1);
      else if (/^-?\d+(\.\d+)?$/.test(v)) v = Number(v);
      out.push(v);
      if (re.lastIndex >= raw.length) break;
    }
    return out.length ? out : null;
  }

  async function getTabsInfoAnyFrame() {
    const frames = await getFrames();
    let cardId = '';
    for (const f of frames) {
      if (f.caps && f.caps.cardId) {
        cardId = String(f.caps.cardId);
        break;
      }
    }
    for (const f of frames) {
      if (!f.caps || !f.caps.hasTabs) continue;
      const r = await callFrame(f.frameId, { cmd: 'tabsInfo' }, 8000);
      if (r && Array.isArray(r.tabs) && r.tabs.length) {
        return { frameId: f.frameId, tabs: r.tabs, cardId: r.cardId || cardId, url: f.url || '' };
      }
    }
    return { frameId: null, tabs: [], cardId, url: '' };
  }

  async function tabChangedFrom(st) {
    if (!st || st.tabId == null) return false;
    const cur = await getState();
    return !!(cur && cur.tabId != null && cur.tabId !== st.tabId);
  }

  async function humanWheel(frames, opts = {}) {
    const re = /studentstudy|knowledge\/cards|ananas\/modules|mooc-ans\/work|work\/|\/real\/|chaoxing\.com/i;
    const list = (frames || [])
      .filter((f) => f && (f.frameId === 0 || re.test(String(f.url || ''))))
      .slice(0, 6);
    let n = 0;
    for (const f of list) {
      const r = await callFrame(
        f.frameId,
        {
          cmd: 'wheelScroll',
          dy: opts.dy || 420,
          steps: opts.steps || 7,
          back: opts.back !== false,
        },
        15000
      );
      if (r && r.scrolled) n++;
    }
    if (n && opts.log) log(opts.log);
    return n;
  }

  async function clickVideoTabAny() {
    const local = findTaskTab('视频');
    if (local) {
      await smoothClick(local);
      return { clicked: true, where: 'top' };
    }
    const frames = await getFrames();
    for (const f of frames) {
      const r = await callFrame(f.frameId, { cmd: 'clickVideoTab' }, 8000);
      if (r && r.clicked) return { clicked: true, where: 'frame ' + f.frameId };
    }
    return { clicked: false };
  }

  async function clickQuizTabAny() {
    const local = findQuizTab();
    if (local) {
      await smoothClick(local);
      return { clicked: true, where: 'top' };
    }
    const frames = await getFrames();
    for (const f of frames) {
      const r = await callFrame(f.frameId, { cmd: 'clickQuizTab' }, 8000);
      if (r && r.clicked) return { clicked: true, where: 'frame ' + f.frameId };
    }
    return { clicked: false };
  }

  function tabsParams(info) {
    const grab = (u) => {
      try {
        return new URL(u).searchParams;
      } catch (e) {
        return null;
      }
    };
    const p1 = grab(location.href) || new URLSearchParams();
    const p2 = info && info.url ? grab(info.url) : null;
    return {
      chapterId: p1.get('chapterId') || (p2 && (p2.get('knowledgeid') || p2.get('chapterId'))) || '',
      courseId: p1.get('courseId') || (p2 && (p2.get('courseid') || p2.get('courseId'))) || '',
      clazzid: p1.get('clazzid') || p1.get('clazzId') || (p2 && p2.get('clazzid')) || '',
    };
  }

  async function invokeChangeDisplay(frameId, params, idx, total) {
    const tries = [frameId];
    if (frameId !== 0) tries.push(0);
    let lastErr = '';
    for (const fid of tries) {
      const r = await send({
        type: 'bg.pageCall',
        frameId: fid,
        fnName: 'changeDisplayContent',
        args: [idx, total, params.chapterId, params.courseId, params.clazzid, ''],
      });
      if (r && r.ok) return { ok: true, frameId: fid };
      lastErr = (r && r.error) || lastErr;
    }
    return { ok: false, error: lastErr || 'changeDisplayContent 不可用' };
  }

  async function switchPageTab(info, i) {
    const tab = info.tabs[i];
    const params = tabsParams(info);
    log(`切换章节页面 ${i + 1}/${info.tabs.length}：${tab.title}`);
    let matched = false;
    const poll = async (rounds) => {
      for (let k = 0; k < rounds; k++) {
        await sleep(400);
        const now = await getTabsInfoAnyFrame();
        if (tab.cardid && now.cardId) {
          if (String(now.cardId) === String(tab.cardid)) return true;
        } else if (now.tabs[i] && now.tabs[i].active) {
          return true;
        } else if (!tab.cardid && k >= 5) {
          return true;
        }
      }
      return false;
    };

    // 先自然移动并点击页面上的「2 章节测验」等分页标签
    let clicked = false;
    try {
      const cr = await callFrame(info.frameId, { cmd: 'clickTab', index: i }, 10000);
      clicked = !!(cr && cr.clicked);
    } catch (e) {}
    if (clicked) {
      log('自然点击分页标签：' + (tab.title || '分页' + (i + 1)));
      matched = await poll(12);
    }
    // 点击未生效时回退调用站点 changeDisplayContent
    if (!matched) {
      log('点击分页后未切换，改为调用站点 changeDisplayContent', 'warn');
      const r = await invokeChangeDisplay(info.frameId, params, i, info.tabs.length);
      if (!r.ok) log('站点切页函数不可用（' + r.error + '）', 'warn');
      matched = await poll(12);
    }
    if (!matched) log('切页后未确认到目标卡片，继续尝试处理当前内容', 'warn');
    await sleep(1200);
    return await getTabsInfoAnyFrame();
  }

  async function waitModuleReady(maxMs) {
    const t0 = Date.now();
    let logged = false;
    while (Date.now() - t0 < maxMs) {
      const frames = await getFrames();
      if (
        frames.some((f) => f.caps && (f.caps.hasMedia || f.caps.hasVideo || f.caps.hasPpt || f.caps.quizCount > 0))
      ) {
        return frames;
      }
      if (!logged && Date.now() - t0 > 6000) {
        logged = true;
        log('等待章节内容加载（frames=' + frames.length + '）');
      }
      await sleep(700);
    }
    const frames = await getFrames();
    if (!frames.some((f) => f.caps && (f.caps.hasMedia || f.caps.hasPpt || f.caps.quizCount > 0))) {
      log('等待超时，未检测到媒体、PPT 或题目（frames=' + frames.length + '）', 'warn');
    }
    return frames;
  }

  async function currentTaskStatus(frames) {
    frames = frames || (await getFrames());
    let completed = false;
    let unfinished = false;
    for (const f of frames) {
      const r = await callFrame(f.frameId, { cmd: 'taskStatus' }, 8000);
      if (r && r.completed) completed = true;
      if (r && r.unfinished) unfinished = true;
    }
    return { completed, unfinished };
  }

  async function navigateChapterData(ch, regexStr, frameHint, scanned, st) {
    log('进入章节：' + ch.title);
    // 1) 旧版课程目录：div.chapter_item onclick="toOld(...)"，需在 MAIN world 调用站点自身函数
    if (ch.onclick && /toOld\s*\(/.test(ch.onclick) && frameHint != null) {
      const args = parseOnclickArgs(ch.onclick);
      if (args) {
        let r = null;
        for (const fid of frameHint === 0 ? [0] : [frameHint, 0]) {
          r = await send({ type: 'bg.pageCall', frameId: fid, fnName: 'toOld', args });
          if (r && r.ok) break;
        }
        if (r && r.ok) {
          log('已调用站点 toOld() 进入章节');
          await sleep(800);
          return true;
        }
        log('调用 toOld() 失败：' + ((r && r.error) || 'unknown') + '，回退点击', 'warn');
      }
    }
    // 2) 直接 URL：在顶层同标签打开，避免 target=_blank 丢失跟踪
    if (ch.href && /^https?:/i.test(ch.href)) {
      log('打开章节链接：' + ch.href.slice(0, 120));
      location.href = ch.href;
      return true;
    }
    let frameId = frameHint;
    let all = scanned;
    if (frameId == null || !Array.isArray(all) || !all.length) {
      const found = await scanCatalog(regexStr || '');
      frameId = found.frameId == null ? 0 : found.frameId;
      all = found.all;
    }
    const c = (all || []).find((x) => x.key === ch.key || norm(x.title) === norm(ch.title));
    if (!c) {
      log('目录中找不到待进入章节：' + ch.title, 'warn');
      return false;
    }
    if (frameId === 0) {
      const local = findChapterCandidates(regexStr || '');
      const lc = local.find((x) => x.key === ch.key || norm(x.title) === norm(ch.title));
      if (!lc) {
        log('顶层找不到该章节元素：' + ch.title, 'warn');
        return false;
      }
      const before = location.href;
      if (lc.row) lc.row.querySelectorAll('a[target]').forEach((a) => a.removeAttribute('target'));
      await smoothClick(lc.el);
      await sleep(1500);
      if (location.href === before && lc.row && lc.row !== lc.el) {
        await smoothClick(lc.row);
        await sleep(1500);
      }
      if (location.href === before) {
        await sleep(1200);
        if (await tabChangedFrom(st)) {
          log('章节已在新标签页打开，由新页面继续');
          return true;
        }
        log('点击后页面未跳转：' + ch.title, 'error');
        return false;
      }
      return true;
    }
    // 3) 章节目录在 iframe 中：在对应 frame 点击，顶层导航由站点脚本完成
    const callP = callFrame(frameId, { cmd: 'navigateChapter', ch, regex: regexStr || '' }, 5000);
    const r = await Promise.race([callP, sleep(1200).then(() => null)]);
    if (r && r.ok === false) {
      await sleep(800);
      if (await tabChangedFrom(st)) {
        log('章节已在新标签页打开，由新页面继续');
        return true;
      }
      log('章节目录点击失败：' + (r.error || ''), 'error');
      return false;
    }
    if (r && r.navigated === false && !ch.href) {
      log('iframe 内点击后页面未跳转，继续等待站点响应', 'warn');
    }
    await sleep(1000);
    return true;
  }

  /** 向 DeepSeek 提问并把答案应用到 frame 内的题目（quizStore 由 extract/detect 命令写入） */
  async function askAndApply(frameId, questions, st) {
    if (!questions || !questions.length) return 0;
    log(`提取到 ${questions.length} 道题，调用 DeepSeek（${st.model || 'deepseek-v4-pro'}）`);
    const resp = await send({
      type: 'bg.askDeepSeek',
      model: st.model,
      messages: [
        { role: 'system', content: '你是严谨的答题助手。只输出 JSON 数组，不要输出其他文字或 Markdown 代码围栏。' },
        { role: 'user', content: buildQuizPrompt(questions) },
      ],
    });
    if (!resp || resp.ok === false) {
      log('DeepSeek 调用失败：' + String((resp && resp.error) || JSON.stringify(resp)).slice(0, 240), 'error');
      return 0;
    }
    const answers = parseAnswers(resp.content, questions.length);
    if (!answers.length) {
      log('无法解析 DeepSeek 返回：' + String(resp.content || '').slice(0, 200), 'error');
      return 0;
    }
    const ap = await callFrame(
      frameId,
      { cmd: 'applyAnswers', answers },
      120000
    );
    if (ap && ap.error) log('作答执行出错：' + ap.error, 'error');
    log(`作答完成：填写 ${(ap && ap.applied) || 0} 项`);
    return (ap && ap.applied) || 0;
  }

  async function solveQuestionsInFrame(frameId, st) {
    const ex = await callFrame(frameId, { cmd: 'extractQuiz' }, 30000);
    if (!ex || !ex.questions || !ex.questions.length) {
      log('未在该区域提取到题目', 'warn');
      return 0;
    }
    return await askAndApply(frameId, ex.questions, st);
  }

  async function playOneVideo(frameId, st) {
    const opts = st.options || {};
    const maxMs = (opts.maxMinutesPerVideo || 120) * 60 * 1000;
    const t0 = Date.now();
    let lastTime = -1;
    let stallSince = Date.now();
    let readySince = 0;
    let lastLog = 0;
    let lastPopupSig = '';
    let lastPopupAt = 0;
    let resent = false;
    let lastWheel = 0;
    let wheelLogged = false;

    while (Date.now() - t0 < maxMs) {
      const live = await getState();
      if (!live || !live.running) return false;

      const s = await callFrame(frameId, { cmd: 'videoStatus' }, 15000);
      if (!s || s.found === false) {
        if (!resent) {
          resent = true;
          log('视频状态未就绪，稍后重试');
          await sleep(1000);
          continue;
        }
        log('视频对象已消失，结束该视频等待', 'warn');
        return false;
      }
      if (s.error) {
        log('读取视频状态失败：' + s.error, 'warn');
        await sleep(1200);
        continue;
      }

      if (s.ended || (s.duration > 0 && s.currentTime >= s.duration - 0.8 && s.currentTime > 0)) {
        log(`视频播放完毕：${Math.round(s.currentTime)}s / ${Math.round(s.duration)}s`);
        return true;
      }

      const ready = s.readyState >= 3 && s.duration > 0;
      if (!ready) {
        if (!readySince) readySince = Date.now();
        if (Date.now() - lastLog > 8000) {
          log(`媒体加载中（readyState=${s.readyState}，时长 ${s.duration || '?'}s），等待就绪`);
          lastLog = Date.now();
        }
        if (s.paused) {
          await framePlayReset(frameId, opts, true);
        }
        stallSince = Date.now();
        await sleep(1200);
        continue;
      }

      if (s.paused) {
        log('视频处于暂停，恢复播放');
        await framePlayReset(frameId, opts, true);
        stallSince = Date.now();
      } else if (s.currentTime !== lastTime) {
        lastTime = s.currentTime;
        stallSince = Date.now();
      }

      // 播放内弹题：优先看其它 frame 的题目，其次看本 frame 弹题容器
      const framesNow = await getFrames();
      const qf = framesNow.find((f) => f.caps && f.caps.quizCount > 0);
      if (qf) {
        const sig = qf.frameId + ':' + qf.caps.quizCount + ':' + norm((qf.caps && qf.caps.quizTitle) || '');
        if (sig !== lastPopupSig || Date.now() - lastPopupAt > 15000) {
          lastPopupSig = sig;
          lastPopupAt = Date.now();
          log('检测到视频内弹题，调用 DeepSeek 作答');
          const n = await solveQuestionsInFrame(qf.frameId, st);
          if (n) {
            await callFrame(qf.frameId, { cmd: 'confirmQuizPopup' }, 20000);
            await sleep(600);
            if (qf.frameId === frameId) {
              await framePlayReset(frameId, opts, true);
            }
          }
        }
      } else {
        const vq = await callFrame(frameId, { cmd: 'detectVideoQuiz' }, 20000);
        if (vq && vq.questions && vq.questions.length && Date.now() - lastPopupAt > 12000) {
          lastPopupAt = Date.now();
          log('检测到视频内弹题，调用 DeepSeek 作答');
          const n = await askAndApply(frameId, vq.questions, st);
          if (n) {
            await callFrame(frameId, { cmd: 'confirmQuizPopup' }, 20000);
            await sleep(600);
            await framePlayReset(frameId, opts, true);
          }
        } else {
          lastPopupSig = '';
        }
      }

      if (!s.paused && Date.now() - stallSince > 20000) {
        log('视频进度停滞超过 20s（已就绪），尝试重新播放');
        await framePlayReset(frameId, opts, true);
        await callFrame(frameId, { cmd: 'dismissPopup' }, 15000);
        stallSince = Date.now();
      }

      if (Date.now() - lastWheel > 15000) {
        lastWheel = Date.now();
        const wr = await callFrame(
          frameId,
          { cmd: 'wheelScroll', dy: Math.round(rand(70, 150)), steps: 4, back: true },
          15000
        );
        if (wr && wr.scrolled && !wheelLogged) {
          wheelLogged = true;
          log('播放期间模拟滚轮浏览');
        }
      }

      if (Date.now() - lastLog > 15000) {
        log(`视频播放中 ${Math.round(s.currentTime)}s / ${s.duration ? Math.round(s.duration) : '?'}s`);
        lastLog = Date.now();
      }
      await sleep(1200);
    }
    log('等待视频超时', 'warn');
    return false;
  }

  async function framePlayReset(frameId, opts, resume) {
    return await callFrame(
      frameId,
      { cmd: 'playVideo', mute: !!opts.muteVideo, resume: !!resume },
      30000
    );
  }

  async function solveQuizTab(st, onlyCurrent) {
    // 已经加载出题目
    let frames = await getFrames();
    let quizFrame = frames.find((f) => f.caps && f.caps.quizCount > 0);
    if (!quizFrame && onlyCurrent) {
      // 现代分页结构：只处理当前卡片，避免擅自切到别的分页
      for (let i = 0; i < 6 && !quizFrame; i++) {
        await sleep(800);
        frames = await getFrames();
        quizFrame = frames.find((f) => f.caps && f.caps.quizCount > 0);
      }
      if (!quizFrame) return;
    }
    if (!quizFrame) {
      const tab = findQuizTab();
      if (!tab) {
        log('当前章节没有「章节测验」标签，跳过');
        return;
      }
      log('找到「章节测验」标签，自然移动并点击');
      await smoothClick(tab);
      for (let i = 0; i < 22 && !quizFrame; i++) {
        await sleep(900);
        frames = await getFrames();
        quizFrame = frames.find((f) => f.caps && f.caps.quizCount > 0);
      }
    }
    if (!quizFrame) {
      log('点击章节测验后未检测到题目', 'warn');
      return;
    }
    const start = await callFrame(quizFrame.frameId, { cmd: 'clickStartQuiz' }, 20000);
    if (start && start.clicked) {
      log('点击「开始答题」，等待题目加载');
      await sleep(1500);
    }
    const wq = await callFrame(
      quizFrame.frameId,
      { cmd: 'wheelScroll', dy: 520, steps: 7, back: true },
      15000
    );
    if (wq && wq.scrolled) log('模拟滚轮浏览题目');
    const n = await solveQuestionsInFrame(quizFrame.frameId, st);
    if (!n) return;

    await sleep(600);
    const r = await callFrame(quizFrame.frameId, { cmd: 'submitQuiz' }, 20000);
    log(r && r.clicked ? '已点击提交按钮' : '未找到提交按钮', r && r.clicked ? 'info' : 'warn');
    await sleep(1000);
    const frames2 = await getFrames();
    let confirmed = false;
    for (const f of frames2) {
      const cr = await callFrame(f.frameId, { cmd: 'confirmSubmit' }, 15000);
      if (cr && cr.clicked) {
        confirmed = true;
        break;
      }
    }
    log(confirmed ? '已确认提交弹窗' : '未发现确认提交弹窗', confirmed ? 'info' : 'warn');
    await sleep(1500);
  }

  function findReturnCourseEl() {
    const els = [...document.querySelectorAll('a, button, span, div, p')].filter(isVisible);
    const hits = els.filter((el) => {
      const t = norm(el.textContent || '');
      return t && t.includes('返回课程') && t.length <= 10;
    });
    if (!hits.length) return null;
    hits.sort((a, b) => {
      const pa = a.tagName === 'A' || a.tagName === 'BUTTON' ? 0 : 1;
      const pb = b.tagName === 'A' || b.tagName === 'BUTTON' ? 0 : 1;
      return pa - pb || area(a) - area(b);
    });
    return hits[0];
  }

  async function returnToCatalog(listUrl, tabIdBefore) {
    const before = location.href;
    const btn = findReturnCourseEl();
    if (btn) {
      log('点击左上角「返回课程」');
      await smoothClick(btn);
      await sleep(1800);
      const cur = await getState();
      if (cur && tabIdBefore != null && cur.tabId != null && cur.tabId !== tabIdBefore) {
        log('已切换到课程目录标签页');
        return true;
      }
      if (cur && cur.phase === 'chapter' && cur.current) return true;
      if (location.href !== before) return true;
      log('点击「返回课程」后未跳转，直接打开课程目录', 'warn');
    } else {
      log('未找到「返回课程」按钮，直接打开课程目录', 'warn');
    }
    if (listUrl) {
      location.href = listUrl;
      return true;
    }
    return false;
  }

  async function playAllVideos(st) {
    const played = new Set();
    for (let round = 0; round < 12; round++) {
      const live = await getState();
      if (!live || !live.running) return;
      const frames = await getFrames();
      const vf = frames.find((f) => f.caps && f.caps.hasMedia && !played.has(f.frameId));
      if (!vf) break;
      played.add(vf.frameId);
      log(`检测到媒体对象（frame ${vf.frameId}），自然移动并播放`);
      await framePlayReset(vf.frameId, live.options || {}, false);
      const done = await playOneVideo(vf.frameId, live);
      if (!done) log('该媒体未正常播完，继续处理其它对象', 'warn');
    }
  }

  async function walkAllPpts(st) {
    const walked = new Set();
    for (let round = 0; round < 6; round++) {
      const live = await getState();
      if (!live || !live.running) return;
      const frames = await getFrames();
      const targets = frames.filter((f) => f.caps && f.caps.hasPpt && !walked.has(f.frameId));
      if (!targets.length) break;
      let didWalk = false;
      for (const pf of targets) {
        const liveNow = await getState();
        if (!liveNow || !liveNow.running) return;
        walked.add(pf.frameId);
        const pi = await callFrame(pf.frameId, { cmd: 'pptInfo' }, 8000);
        if (!pi || !pi.isPpt) continue;
        if (!pi.scrollable) {
          log(`检测到 PPT 容器（frame ${pf.frameId}），当前 frame 无需滚动，继续检查内层 frame`);
          continue;
        }
        log(`检测到 PPT 对象（frame ${pf.frameId}，${pi.scroller || 'ppt'}），将鼠标悬停并模拟滚轮遍历整个 PPT`);
        const res = await callFrame(pf.frameId, { cmd: 'walkPpt' }, 120000);
        if (!res || !res.walked) {
          log('PPT 滚轮遍历异常：' + ((res && (res.reason || res.error)) || '无响应'), 'warn');
          continue;
        }
        didWalk = true;
        log(`PPT 滚轮遍历完成（滚轮 ${res.wheelCount || 0} 次，${res.atBottom ? '已滚动到底部' : '未确认到底部'}）`);
        let marked = false;
        for (let i = 0; i < 8; i++) {
          const cur = await getState();
          if (!cur || !cur.running) return;
          const stt = await currentTaskStatus(await getFrames());
          if (stt.completed && !stt.unfinished) {
            log('检测到「任务点已完成」，PPT 浏览完成');
            marked = true;
            break;
          }
          await sleep(900);
        }
        if (!marked) log('PPT 已遍历到底，尚未读到完成标记，继续后续流程', 'warn');
      }
      if (!didWalk) {
        await sleep(500);
        const more = (await getFrames()).filter((f) => f.caps && f.caps.hasPpt && !walked.has(f.frameId));
        if (!more.length) break;
      }
      await sleep(600);
    }
  }

  function isQuizTabInfo(tab) {
    const title = String((tab && tab.title) || '');
    return isQuizTabLabel(title) || /测[验试]/.test(title);
  }

  async function topChapter(st) {
    const ch = st.current || { title: '当前章节', key: 'current' };
    log(`开始处理章节：${ch.title}`);
    await sleep(900);
    let info = { frameId: null, tabs: [], cardId: '', url: '' };
    for (let i = 0; i < 12; i++) {
      info = await getTabsInfoAnyFrame();
      if (info.tabs.length) break;
      if (findTaskTab('视频') || findQuizTab()) break;
      await sleep(700);
    }
    await humanWheel(await getFrames(), {
      dy: 360,
      steps: 6,
      back: true,
      log: '模拟滚轮浏览章节',
    });

    if (info.tabs.length) {
      log(`检测到章节分页 ${info.tabs.length} 个：` + info.tabs.map((t) => t.title || ('分页' + (t.index + 1))).join(' | '));
      const total = info.tabs.length;

      // 第一阶段：处理视频/音频等非测验分页，看完再进入章节测验
      for (let i = 0; i < total; i++) {
        const live = await getState();
        if (!live || !live.running) return;
        let cur = await getTabsInfoAnyFrame();
        if (!cur.tabs.length) {
          log('分页信息丢失，跳过剩余分页', 'warn');
          break;
        }
        const tab = cur.tabs[i] || info.tabs[i];
        if (!tab) continue;
        if (isQuizTabInfo(tab)) {
          log(`跳过测验分页，留到最后作答：${tab.title}`);
          continue;
        }
        const activeNow = cur.tabs[i] && cur.tabs[i].active;
        if (!activeNow) {
          cur = await switchPageTab(cur, i);
        } else {
          log(`处理分页 ${i + 1}/${cur.tabs.length}：${cur.tabs[i].title}`);
        }
        const readyFrames = await waitModuleReady(20000);
        await humanWheel(readyFrames, { dy: 300, steps: 5, back: true });
        await sleep(600);
        const status = await currentTaskStatus(readyFrames);
        if (status.completed && !status.unfinished) {
          log(`检测到「任务点已完成」，跳过当前分页：${tab.title}`);
          continue;
        }
        await playAllVideos(st);
        await walkAllPpts(st);
      }

      // 第二阶段：视频全部看完后，再处理章节测验并自动提交
      const live = await getState();
      if (!live || !live.running) return;
      let cur2 = await getTabsInfoAnyFrame();
      const quizIdx = cur2.tabs.findIndex(isQuizTabInfo);
      if (quizIdx >= 0) {
        const activeNow = cur2.tabs[quizIdx] && cur2.tabs[quizIdx].active;
        if (!activeNow) {
          cur2 = await switchPageTab(cur2, quizIdx);
        } else {
          log(`处理分页 ${quizIdx + 1}/${cur2.tabs.length}：${cur2.tabs[quizIdx].title}`);
        }
        const readyFrames = await waitModuleReady(20000);
        await humanWheel(readyFrames, { dy: 300, steps: 5, back: true });
        await sleep(600);
        const status = await currentTaskStatus(readyFrames);
        if (status.completed && !status.unfinished) {
          log('检测到「任务点已完成」，当前分页为章节测验，跳过作答');
        } else {
          await solveQuizTab(st, true);
        }
      } else {
        log('未检测到章节测验分页，结束本章', 'warn');
      }
    } else {
      let frames = await getFrames();
      if (!frames.some((f) => f.caps && (f.caps.hasMedia || f.caps.hasPpt || f.caps.quizCount > 0))) {
        const r = await clickVideoTabAny();
        if (r.clicked) {
          log('切换到「视频」标签');
          await sleep(2000);
        }
      }
      const readyFrames = await waitModuleReady(20000);
      await humanWheel(readyFrames, { dy: 300, steps: 5, back: true });
      await playAllVideos(st);
      await walkAllPpts(st);
      await solveQuizTab(st, false);
    }

    const res = await send({ type: 'bg.chapterDone', key: ch.key, title: ch.title });
    await returnToCatalog(res && res.listUrl, st && st.tabId);
  }

  async function scanPendingChapters(regex, doneKeys) {
    let found = { frameId: 0, all: [] };
    for (let i = 0; i < 14; i++) {
      found = await scanCatalog(regex || '');
      if (found.all.length) break;
      await sleep(900);
    }
    const all = found.all || [];
    const pending = all.filter((c) => !c.completed && (c.hasBadge || c.unfinished));
    log(
      `模拟滚轮扫描目录（滚轮 ${found.moves || 0} 次）：匹配标题 ${all.length} 个，待完成（无绿色对勾）${pending.length} 个` +
        (pending.length ? '：' + pending.map((c) => c.title).join(' | ') : '')
    );
    const done = new Set(doneKeys || []);
    const queue = pending
      .filter((c) => !done.has(c.key))
      .map((c) => ({ title: c.title, href: c.href, key: c.key, onclick: c.onclick || '', frameId: found.frameId }));
    return { found, all, queue };
  }

  async function topScan(st) {
    log('扫描课程目录...');
    await sleep(600);
    const { found, all, queue } = await scanPendingChapters(st.regex || '', st.doneKeys || []);
    const res = await send({ type: 'bg.scanDone', queue });
    if (!res || !res.next) return;
    const ok = await navigateChapterData(res.next, st.regex || '', found.frameId, all, st);
    if (!ok) {
      if (!(await tabChangedFrom(st))) await send({ type: 'bg.stop' });
      return;
    }
  }

  async function topBack(st) {
    log('返回目录，重新滚轮浏览目录并锁定下一个待完成章节');
    await sleep(800);
    const { found, all, queue } = await scanPendingChapters(st.regex || '', st.doneKeys || []);
    const res = await send({ type: 'bg.scanDone', queue });
    if (!res || !res.next) return;
    const ok = await navigateChapterData(res.next, st.regex || '', found.frameId, all, st);
    if (!ok && !(await tabChangedFrom(st))) await send({ type: 'bg.stop' });
  }

  async function topRun() {
    if (topBusy) return;
    topBusy = true;
    try {
      const st = await getState();
      if (!st || !st.running) return;
      if (st.phase === 'boot') {
        await topScan(st);
      } else if (st.phase === 'chapter') {
        await topChapter(st);
      } else if (st.phase === 'back') {
        await topBack(st);
      }
    } catch (e) {
      log('编排异常：' + String((e && e.stack) || e), 'error');
    } finally {
      topBusy = false;
    }
  }

  api.runtime.onMessage.addListener((msg) => {
    if (!msg || msg.type !== 'AGENT_RUN') return false;
    topRun().catch(() => {});
    return false;
  });

  // 页面加载后通知后台，并自动续跑（跨页导航时由后台 phase 驱动）
  setTimeout(() => {
    send({ type: 'content.topReady', href: location.href, title: document.title }).catch(() => {});
    topRun().catch(() => {});
  }, 600);
})();
