/**
 * Background Service Worker：
 * - 保存编排状态（phase / queue / current / doneKeys / logs）
 * - 通过 webNavigation + tabs.sendMessage 跨 iframe 查询与调用 content script
 * - 代理 DeepSeek Chat Completions（API Key 只存在后台）
 * - Chrome/Edge 使用 sidePanel，Firefox 使用 sidebar_action + action.onClicked
 */

const api = globalThis.browser || globalThis.chrome;
// Firefox 不支持 sidePanel，storage.session 在旧版本也不存在；统一做回退
const stateStore = api.storage.session || api.storage.local;

const DEFAULT_OPTIONS = { muteVideo: true, autoSubmit: true, maxMinutesPerVideo: 120 };

function freshState() {
  return {
    running: false,
    phase: 'idle', // idle | boot | chapter | back | done
  regex: '^\\d+\\.\\d+',
    listUrl: null,
    queue: [],
    current: null,
    doneKeys: [],
    model: 'deepseek-v4-pro',
    options: { ...DEFAULT_OPTIONS },
    logs: [],
    tabId: null,
    startedAt: null,
  };
}

let state = null;
let saveTimer = null;

async function loadState() {
  if (state) return state;
  const { agentState } = await stateStore.get('agentState');
  state = agentState || freshState();
  if (!state.options) state.options = { ...DEFAULT_OPTIONS };
  return state;
}

function broadcastState() {
  try {
    const p = api.runtime.sendMessage({ type: 'STATE', state });
    if (p && p.catch) p.catch(() => {});
  } catch (e) {
    /* no receiver */
  }
}

async function saveState() {
  await stateStore.set({ agentState: state });
  broadcastState();
}

function scheduleSave() {
  if (saveTimer) return;
  saveTimer = setTimeout(() => {
    saveTimer = null;
    saveState().catch(() => {});
  }, 250);
}

function pushLog(text, level = 'info') {
  const entry = { t: Date.now(), level, text: String(text == null ? '' : text) };
  state.logs.push(entry);
  if (state.logs.length > 400) state.logs.splice(0, state.logs.length - 400);
  try {
    const p = api.runtime.sendMessage({ type: 'LOG', entry });
    if (p && p.catch) p.catch(() => {});
  } catch (e) {
    /* no receiver */
  }
  scheduleSave();
}

function withTimeout(promise, ms) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`timeout ${ms}ms`)), ms);
    Promise.resolve(promise).then(
      (v) => {
        clearTimeout(timer);
        resolve(v);
      },
      (e) => {
        clearTimeout(timer);
        reject(e);
      }
    );
  });
}

async function pingFrame(tabId, frameId) {
  try {
    return await withTimeout(
      api.tabs.sendMessage(tabId, { type: 'FRAME_PING' }, { frameId }),
      800
    );
  } catch (e) {
    return null;
  }
}

async function queryFrames(tabId) {
  let frames = [];
  try {
    frames = (await api.webNavigation.getAllFrames({ tabId })) || [];
  } catch (e) {
    return [];
  }
  const out = [];
  await Promise.all(
    frames.map(async (f) => {
      const r = await pingFrame(tabId, f.frameId);
      if (r && r.ok) {
        out.push({
          frameId: f.frameId,
          url: f.url,
          caps: r.caps || { hasVideo: false, quizCount: 0 },
          docTitle: r.docTitle || '',
          href: r.href || f.url,
        });
      }
    })
  );
  out.sort((a, b) => a.frameId - b.frameId);
  return out;
}

/** 在页面的 MAIN world 执行站点函数（如超星的 changeDisplayContent / toOld） */
async function pageCall(tabId, frameId, fnName, args) {
  if (!api.scripting || typeof api.scripting.executeScript !== 'function') {
    return { ok: false, error: 'scripting API unavailable' };
  }
  try {
    const results = await api.scripting.executeScript({
      target: { tabId, frameIds: [frameId] },
      world: 'MAIN',
      func: (name, callArgs) => {
        try {
          const fn = globalThis[name];
          if (typeof fn !== 'function') return { ok: false, error: 'not a function: ' + name };
          fn.apply(globalThis, Array.isArray(callArgs) ? callArgs : []);
          return { ok: true };
        } catch (e) {
          return { ok: false, error: String((e && e.stack) || e) };
        }
      },
      args: [fnName, Array.isArray(args) ? args : []],
    });
    const r = results && results[0] ? results[0].result : null;
    return r || { ok: false, error: 'empty result' };
  } catch (e) {
    return { ok: false, error: String((e && e.message) || e) };
  }
}

/** 确认内容脚本是否已注入；若未注入则尝试补注入（用于 Firefox 主机权限/页面刷新异常） */
async function ensureContentInjected(tabId, reason) {
  const alive = !!(await pingFrame(tabId, 0));
  if (alive) return true;
  if (!api.scripting || typeof api.scripting.executeScript !== 'function') {
    pushLog('页面脚本未就绪，且无 scripting 权限：' + (reason || ''));
    return false;
  }
  try {
    await api.scripting.executeScript({
      target: { tabId, allFrames: true },
      files: ['lib/pure.js', 'content.js'],
    });
    await new Promise((r) => setTimeout(r, 500));
    const ok = !!(await pingFrame(tabId, 0));
    if (ok) pushLog('已补注入页面脚本：' + (reason || ''));
    else pushLog('补注入后页面脚本仍未响应：' + (reason || ''), 'warn');
    return ok;
  } catch (e) {
    pushLog(
      '补注入页面脚本失败：' + String((e && e.message) || e) + '（请确认已授予超星站点权限）',
      'error'
    );
    return false;
  }
}

async function askDeepSeek(messages, model) {
  const cfg = await api.storage.local.get(['deepseekKey', 'deepseekModel', 'deepseekBase']);
  const key = String(cfg.deepseekKey || '').trim();
  if (!key) return { ok: false, error: '未配置 DeepSeek API Key（在侧边栏填写并保存）' };
  const useModel = String(model || cfg.deepseekModel || 'deepseek-v4-pro').trim();
  const base = String(cfg.deepseekBase || 'https://api.deepseek.com').trim().replace(/\/+$/, '');
  const isV4 = /^deepseek-v4/i.test(useModel) || /^deepseek-flash/i.test(useModel);
  const body = { model: useModel, messages, stream: false };
  if (!isV4) body.temperature = 0.2;
  if (isV4 || useModel.startsWith('deepseek-chat')) {
    body.response_format = { type: 'json_object' };
  }
  try {
    const res = await fetch(`${base}/chat/completions`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${key}`,
      },
      body: JSON.stringify(body),
    });
    const data = await res.json().catch(() => null);
    if (!res.ok) {
      const detail = data && data.error && data.error.message ? data.error.message : JSON.stringify(data).slice(0, 200);
      return { ok: false, error: `HTTP ${res.status}: ${detail}` };
    }
    const content = data && data.choices && data.choices[0] && data.choices[0].message
      ? data.choices[0].message.content || ''
      : '';
    return { ok: true, content, model: useModel };
  } catch (e) {
    return { ok: false, error: e && e.message ? e.message : String(e) };
  }
}

// ---------------- 定时启停（chrome.alarms / browser.alarms） ----------------
const SCHEDULE_START = 'cxa-schedule-start';
const SCHEDULE_STOP = 'cxa-schedule-stop';
const DEFAULT_SCHEDULE = {
  enabled: false,
  start: '08:00',
  stop: '22:00',
  tabId: null,
  url: '',
  regex: '^\\d+\\.\\d+',
  model: 'deepseek-v4-pro',
  options: { ...DEFAULT_OPTIONS },
};

function parseHHMM(value) {
  const m = /^(\d{1,2}):(\d{2})$/.exec(String(value || '').trim());
  if (!m) return null;
  const h = Number(m[1]);
  const mi = Number(m[2]);
  if (h > 23 || mi > 59) return null;
  return h * 60 + mi;
}

function localTimeOn(ms, minutes) {
  const d = new Date(ms);
  d.setHours(Math.floor(minutes / 60), minutes % 60, 0, 0);
  return d.getTime();
}

function nextLocalOccurrence(minutes, nowMs) {
  let t = localTimeOn(nowMs, minutes);
  if (t <= nowMs + 1000) {
    const d = new Date(nowMs);
    d.setDate(d.getDate() + 1);
    d.setHours(Math.floor(minutes / 60), minutes % 60, 0, 0);
    t = d.getTime();
  }
  return t;
}

function scheduleWindowActive(schedule, nowMs) {
  const a = parseHHMM(schedule && schedule.start);
  const b = parseHHMM(schedule && schedule.stop);
  if (a == null || b == null || a === b) return false;
  const d = new Date(nowMs);
  const cur = d.getHours() * 60 + d.getMinutes();
  return a < b ? cur >= a && cur < b : cur >= a || cur < b;
}

function computeScheduleTimes(schedule, nowMs = Date.now()) {
  const a = parseHHMM(schedule && schedule.start);
  const b = parseHHMM(schedule && schedule.stop);
  if (a == null || b == null || a === b) return null;
  const activeNow = scheduleWindowActive(schedule, nowMs);
  const nextStart = nextLocalOccurrence(a, nowMs);
  let nextStop;
  if (activeNow) {
    nextStop = localTimeOn(nowMs, b);
    if (nextStop <= nowMs + 1000) {
      const d = new Date(nowMs);
      d.setDate(d.getDate() + 1);
      d.setHours(Math.floor(b / 60), b % 60, 0, 0);
      nextStop = d.getTime();
    }
  } else {
    nextStop = localTimeOn(nextStart, b);
    if (nextStop <= nowMs + 1000) {
      const d = new Date(nextStart);
      d.setDate(d.getDate() + 1);
      d.setHours(Math.floor(b / 60), b % 60, 0, 0);
      nextStop = d.getTime();
    }
  }
  return { nextStart, nextStop, activeNow };
}

async function getSchedule() {
  const { schedule } = await api.storage.local.get('schedule');
  const s = schedule || {};
  return {
    ...DEFAULT_SCHEDULE,
    ...s,
    options: { ...DEFAULT_OPTIONS, ...(s.options || {}) },
  };
}

async function clearScheduleAlarms() {
  if (!api.alarms) return;
  try {
    await api.alarms.clear(SCHEDULE_START);
  } catch (e) {
    /* ignore */
  }
  try {
    await api.alarms.clear(SCHEDULE_STOP);
  } catch (e) {
    /* ignore */
  }
}

async function applyScheduleAlarms(schedule) {
  if (!api.alarms) return null;
  await clearScheduleAlarms();
  if (!schedule || !schedule.enabled) return null;
  const times = computeScheduleTimes(schedule);
  if (!times) return null;
  try {
    const p1 = api.alarms.create(SCHEDULE_START, { when: times.nextStart });
    if (p1 && p1.catch) p1.catch(() => {});
  } catch (e) {
    /* ignore */
  }
  try {
    const p2 = api.alarms.create(SCHEDULE_STOP, { when: times.nextStop });
    if (p2 && p2.catch) p2.catch(() => {});
  } catch (e) {
    /* ignore */
  }
  return times;
}

async function ensureScheduleArmed() {
  if (!api.alarms) return;
  const sch = await getSchedule();
  if (!sch.enabled) return;
  let a = null;
  let b = null;
  try {
    a = await api.alarms.get(SCHEDULE_START);
  } catch (e) {
    /* ignore */
  }
  try {
    b = await api.alarms.get(SCHEDULE_STOP);
  } catch (e) {
    /* ignore */
  }
  if (a && b) return;
  await applyScheduleAlarms(sch);
}

function isCourseUrl(url) {
  const u = String(url || '');
  return (
    /^https?:\/\/(?:[^/]+\.)?chaoxing\.com(?::\d+)?\//i.test(u) ||
    /^https?:\/\/(?:localhost|127\.0\.0\.1)(?::\d+)?\//i.test(u)
  );
}

async function resolveScheduleTab(schedule) {
  if (schedule && schedule.tabId != null) {
    try {
      const tab = await api.tabs.get(schedule.tabId);
      if (tab && isCourseUrl(tab.url)) return tab;
    } catch (e) {
      /* 标签页已关闭，继续查找 */
    }
  }
  try {
    const activeTabs = await api.tabs.query({ active: true, lastFocusedWindow: true });
    const active = activeTabs && activeTabs[0];
    if (active && isCourseUrl(active.url)) return active;
  } catch (e) {
    /* ignore */
  }
  try {
    const all = await api.tabs.query({});
    const hit = (all || []).find((t) => isCourseUrl(t.url));
    if (hit) return hit;
  } catch (e) {
    /* ignore */
  }
  return null;
}

async function runScheduledStart(reason) {
  await loadState();
  const sch = await getSchedule();
  if (!sch.enabled) return { ok: false, error: '定时未启用' };
  const times = computeScheduleTimes(sch);
  if (!times || !times.activeNow) {
    pushLog(`定时启动（${reason || '计划任务'}）触发，但当前不在启停时间窗内，跳过`, 'warn');
    return { ok: false, skipped: true };
  }
  if (state.running) {
    pushLog('定时启动触发，任务已在运行');
    return { ok: true, alreadyRunning: true };
  }
  const tab = await resolveScheduleTab(sch);
  if (!tab || tab.id == null) {
    pushLog('定时启动失败：未找到课程标签页，请先在课程页打开侧栏并保存定时设置', 'error');
    return { ok: false, error: '未找到课程标签页' };
  }
  pushLog(`定时启动（${reason || '计划任务'}）：${String(tab.url || '').slice(0, 120)}`);
  return await handle(
    {
      type: 'bg.start',
      tabId: tab.id,
      url: tab.url,
      regex: sch.regex || '^\\d+\\.\\d+',
      model: sch.model || 'deepseek-v4-pro',
      options: { ...DEFAULT_OPTIONS, ...(sch.options || {}) },
    },
    {}
  );
}

async function runScheduledStop(reason) {
  await loadState();
  if (!state.running) return { ok: true, alreadyStopped: true };
  pushLog(`定时停止（${reason || '计划任务'}）`);
  return await handle({ type: 'bg.stop' }, {});
}

async function handle(msg, sender) {
  switch (msg.type) {
    case 'content.topReady': {
      await loadState();
      if (msg.href && state.running) {
        pushLog(`页面就绪：${String(msg.href).slice(0, 140)}`);
        const sid = sender && sender.tab && sender.tab.id;
        if (sid != null && state.tabId !== sid) {
          state.tabId = sid;
          pushLog('已切换到新的课程标签页');
          await saveState();
        }
      }
      return state;
    }
    case 'bg.getState': {
      await loadState();
      return state;
    }
    case 'bg.log': {
      await loadState();
      pushLog(msg.text, msg.level || 'info');
      return { ok: true };
    }
    case 'bg.start': {
      await loadState();
      const tabId = msg.tabId;
      let alive = false;
      try {
        const r = await withTimeout(
          api.tabs.sendMessage(tabId, { type: 'FRAME_PING' }, { frameId: 0 }),
          900
        );
        alive = !!(r && r.ok);
      } catch (e) {
        alive = false;
      }
      if (!alive) {
        alive = await ensureContentInjected(tabId, '启动时');
      }
      if (!alive) {
        state.running = false;
        state.phase = 'idle';
        await saveState();
        return { ok: false, error: '页面脚本未就绪：请确认已允许超星站点权限，并刷新当前课程页后重试' };
      }
      const oldLogs = state.logs || [];
      state = freshState();
      state.logs = oldLogs.slice(-50);
      state.running = true;
      state.phase = 'boot';
    state.regex = msg.regex || '^\\d+\\.\\d+';
      state.model = msg.model || 'deepseek-v4-pro';
      state.options = { ...DEFAULT_OPTIONS, ...(msg.options || {}) };
      state.listUrl = msg.url || null;
      state.tabId = tabId;
      state.startedAt = Date.now();
      await saveState();
      pushLog('任务启动');
      try {
        await withTimeout(
          api.tabs.sendMessage(tabId, { type: 'AGENT_RUN' }, { frameId: 0 }),
          1500
        );
      } catch (e) {
        state.running = false;
        state.phase = 'idle';
        await saveState();
        pushLog('唤醒页面脚本失败：' + (e && e.message ? e.message : e), 'error');
        return { ok: false, error: '唤醒页面脚本失败' };
      }
      return { ok: true };
    }
    case 'bg.stop': {
      await loadState();
      const sid = sender && sender.tab && sender.tab.id;
      // 旧标签页残留的 stop 不应停掉新标签页任务；但扩展自身页面（侧栏/测试页）的 stop 必须生效
      const senderUrl = String((sender && sender.url) || '');
      const fromExtensionPage = /^(?:chrome|moz|edge)-extension:\/\//i.test(senderUrl) || !sender;
      if (!fromExtensionPage && sid != null && state.tabId != null && sid !== state.tabId) {
        return { ok: true, ignored: true };
      }
      state.running = false;
      state.phase = 'idle';
      state.current = null;
      await saveState();
      pushLog('任务已暂停');
      return { ok: true };
    }
    case 'bg.scanDone': {
      await loadState();
      state.queue = Array.isArray(msg.queue) ? msg.queue : [];
      if (state.queue.length) {
        const next = state.queue.shift();
        state.current = next;
        state.phase = 'chapter';
        pushLog(`待处理队列 ${state.queue.length + 1} 项，先进入：${next.title}`);
        await saveState();
        return { next, remaining: state.queue.length };
      }
      state.current = null;
      state.phase = 'done';
      state.running = false;
      pushLog('目录中已无待完成章节，课程全部完成');
      await saveState();
      return { next: null, remaining: 0 };
    }
    case 'bg.popNext': {
      await loadState();
      if (!state.running) return { next: null };
      if (state.queue.length) {
        const next = state.queue.shift();
        state.current = next;
        state.phase = 'chapter';
        pushLog(`进入下一章：${next.title}`);
        await saveState();
        return { next, remaining: state.queue.length };
      }
      state.current = null;
      state.phase = 'done';
      state.running = false;
      pushLog('全部章节任务处理完毕');
      await saveState();
      return { next: null, remaining: 0 };
    }
    case 'bg.chapterDone': {
      await loadState();
      if (msg.key && !state.doneKeys.includes(msg.key)) state.doneKeys.push(msg.key);
      state.current = null;
      state.phase = 'back';
      pushLog(`章节完成：${msg.title || msg.key || ''}`);
      await saveState();
      return { ok: true, listUrl: state.listUrl };
    }
    case 'bg.queryFrames': {
      const tabId = sender.tab && sender.tab.id;
      if (tabId == null) return [];
      return await queryFrames(tabId);
    }
    case 'bg.callFrame': {
      const tabId = sender.tab && sender.tab.id;
      if (tabId == null) return { error: 'no tab' };
      const frameId = msg.frameId == null ? sender.frameId : msg.frameId;
      if (frameId == null) return { error: 'no frameId' };
      try {
        const r = await withTimeout(
          api.tabs.sendMessage(
            tabId,
            { type: 'FRAME_CMD', ...(msg.payload || {}) },
            { frameId }
          ),
          msg.timeoutMs || 20000
        );
        return r || { error: 'empty response' };
      } catch (e) {
        return { error: e && e.message ? e.message : String(e) };
      }
    }
    case 'bg.pageCall': {
      const tabId = msg.tabId != null ? msg.tabId : sender.tab && sender.tab.id;
      if (tabId == null) return { ok: false, error: 'no tab' };
      const frameId = msg.frameId == null ? 0 : msg.frameId;
      return await pageCall(tabId, frameId, msg.fnName, msg.args || []);
    }
    case 'bg.askDeepSeek': {
      return await askDeepSeek(msg.messages || [], msg.model);
    }
    case 'bg.getSchedule': {
      const schedule = await getSchedule();
      const times = schedule.enabled ? computeScheduleTimes(schedule) : null;
      return {
        ok: true,
        schedule,
        nextStart: times ? times.nextStart : null,
        nextStop: times ? times.nextStop : null,
        activeNow: !!(times && times.activeNow),
      };
    }
    case 'bg.setSchedule': {
      const raw = msg.schedule || {};
      const schedule = {
        enabled: !!raw.enabled,
        start: String(raw.start || ''),
        stop: String(raw.stop || ''),
        tabId: raw.tabId != null ? raw.tabId : null,
        url: String(raw.url || ''),
        regex: String(raw.regex || '^\\d+\\.\\d+'),
        model: String(raw.model || 'deepseek-v4-pro'),
        options: { ...DEFAULT_OPTIONS, ...(raw.options || {}) },
      };
      if (schedule.enabled) {
        const a = parseHHMM(schedule.start);
        const b = parseHHMM(schedule.stop);
        if (a == null || b == null) return { ok: false, error: '定时时间格式无效，请使用 HH:MM' };
        if (a === b) return { ok: false, error: '启动时间与停止时间不能相同' };
      }
      await api.storage.local.set({ schedule });
      let times = null;
      if (schedule.enabled) times = await applyScheduleAlarms(schedule);
      else await clearScheduleAlarms();
      if (schedule.enabled && times && times.activeNow) {
        setTimeout(() => {
          runScheduledStart('定时启用：当前处于启停时间窗内').catch(() => {});
        }, 450);
      }
      return {
        ok: true,
        schedule,
        nextStart: times ? times.nextStart : null,
        nextStop: times ? times.nextStop : null,
        activeNow: !!(times && times.activeNow),
      };
    }
    default:
      return { error: 'unknown message: ' + msg.type };
  }
}

api.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (!msg || typeof msg.type !== 'string') return false;
  if (!msg.type.startsWith('bg.') && !msg.type.startsWith('content.')) return false;
  handle(msg, sender)
    .then((r) => sendResponse(r))
    .catch((e) => sendResponse({ ok: false, error: String((e && e.stack) || e) }));
  return true;
});

if (api.alarms && api.alarms.onAlarm) {
  api.alarms.onAlarm.addListener((alarm) => {
    if (!alarm || (alarm.name !== SCHEDULE_START && alarm.name !== SCHEDULE_STOP)) return;
    (async () => {
      const sch = await getSchedule();
      if (!sch.enabled) return;
      if (alarm.name === SCHEDULE_START) {
        await runScheduledStart('定时启动');
      } else {
        await runScheduledStop('定时停止');
      }
      await applyScheduleAlarms(await getSchedule());
    })().catch(() => {});
  });
}

if (api.runtime && api.runtime.onStartup) {
  api.runtime.onStartup.addListener(() => {
    ensureScheduleArmed().catch(() => {});
  });
}

if (api.runtime && api.runtime.onInstalled) {
  api.runtime.onInstalled.addListener(() => {
    ensureScheduleArmed().catch(() => {});
  });
}

ensureScheduleArmed().catch(() => {});

// ---------------- Chrome / Edge / Firefox 侧栏入口适配 ----------------
// Chrome / Edge：优先使用 sidePanel.setPanelBehavior 让点击工具栏图标打开侧栏；
// 旧版本或浏览器 API 不可用时，回退到 sidePanel.open，再回退到独立弹窗。
// 弹窗回退会带上当前 tabId，保证 sidepanel.js 能定位到课程标签页。
let chromiumPanelReady = false;

async function setupChromiumSidePanel() {
  if (!api.sidePanel || typeof api.sidePanel.setPanelBehavior !== 'function') return false;
  try {
    await api.sidePanel.setPanelBehavior({ openPanelOnActionClick: true });
    chromiumPanelReady = true;
    return true;
  } catch (e) {
    chromiumPanelReady = false;
    return false;
  }
}

function openFallbackPanel(tab) {
  if (!api.windows || typeof api.windows.create !== 'function') return;
  const tabId = tab && tab.id != null ? tab.id : '';
  const url = api.runtime.getURL('sidepanel.html' + (tabId !== '' ? `?tabId=${encodeURIComponent(tabId)}` : ''));
  try {
    const p = api.windows.create({ url, type: 'popup', width: 430, height: 760 });
    if (p && p.catch) p.catch(() => {});
  } catch (e) {
    /* ignore */
  }
}

// Firefox：点击工具栏图标打开 / 收起 sidebar_action
if (api.action && api.sidebarAction && typeof api.sidebarAction.toggle === 'function') {
  try {
    api.action.onClicked.addListener(() => {
      try {
        const p = api.sidebarAction.toggle();
        if (p && p.catch) p.catch(() => {});
      } catch (e) {
        /* ignore */
      }
    });
  } catch (e) {
    /* ignore */
  }
} else if (api.sidePanel) {
  // Chrome / Edge
  setupChromiumSidePanel();
  if (api.runtime && api.runtime.onInstalled) {
    api.runtime.onInstalled.addListener(() => {
      setupChromiumSidePanel();
    });
  }
  if (api.action && api.action.onClicked) {
    api.action.onClicked.addListener(async (tab) => {
      if (chromiumPanelReady) return;
      if (typeof api.sidePanel.open === 'function') {
        try {
          await api.sidePanel.open(tab && tab.windowId != null ? { windowId: tab.windowId } : {});
          return;
        } catch (e) {
          /* 回退到独立弹窗 */
        }
      }
      openFallbackPanel(tab);
    });
  }
} else if (api.action && api.action.onClicked) {
  // 没有 sidePanel/sidebar_action 的旧版 Chromium：使用独立弹窗
  api.action.onClicked.addListener((tab) => openFallbackPanel(tab));
}

// 页面导航跟踪：记录跳转、接管新标签页、必要时补注入内容脚本
if (api.tabs && api.tabs.onUpdated) {
  api.tabs.onUpdated.addListener((tabId, changeInfo, tab) => {
    if (!changeInfo.url && changeInfo.status !== 'complete') return;
    (async () => {
      await loadState();
      if (!state.running) return;
      const url = changeInfo.url || (tab && tab.url) || '';
      const isSandbox = /chaoxing\.com|localhost|127\.0\.0\.1/.test(url);
      if (changeInfo.url) {
        if (tabId === state.tabId || isSandbox) {
          pushLog(`页面跳转：${url.slice(0, 140)}`);
        }
        if (
          tabId !== state.tabId &&
          /chaoxing\.com/.test(url) &&
          /studentstudy|mycourse|knowledge\/cards|ananas\/modules|mooc-ans\//.test(url)
        ) {
          state.tabId = tabId;
          pushLog('接管新的课程标签页');
          await saveState();
        }
      }
      if (changeInfo.status === 'complete' && tabId === state.tabId) {
        setTimeout(async () => {
          try {
            await loadState();
            if (!state.running) return;
            const alive = !!(await pingFrame(tabId, 0));
            if (!alive) {
              await ensureContentInjected(tabId, url.slice(0, 100));
              return;
            }
            try {
              await api.tabs.sendMessage(tabId, { type: 'AGENT_RUN' }, { frameId: 0 });
            } catch (e) {
              /* ignore */
            }
          } catch (e) {
            /* ignore */
          }
        }, 900);
      }
    })().catch(() => {});
  });
}
