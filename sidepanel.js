// Firefox 用 browser.*（Promise 原生），Chrome/Edge 用 chrome.*
const api = globalThis.browser || globalThis.chrome;
const $ = (id) => document.getElementById(id);
let state = null;
let tabIdOverride = null;

(async () => {
  const params = new URLSearchParams(location.search);
  if (params.get('tabId')) tabIdOverride = Number(params.get('tabId'));

  const cfg = await api.storage.local.get(['deepseekKey', 'deepseekModel', 'deepseekBase']);
  if (cfg.deepseekKey) $('key').value = cfg.deepseekKey;
  if (cfg.deepseekModel) {
    const sel = $('model');
    if ([...sel.options].some((o) => o.value === cfg.deepseekModel)) sel.value = cfg.deepseekModel;
  }
  $('base').value = cfg.deepseekBase || 'https://api.deepseek.com';

  const st = await api.runtime.sendMessage({ type: 'bg.getState' });
  if (st && !st.error) render(st);
})();

$('save').onclick = async () => {
  await saveCfg();
  flash('配置已保存');
};
$('start').onclick = async () => {
  // 用户手势里先确认主机权限：Firefox 首次需要运行时申请，Chrome/Edge 检查已授予状态
  if (!(await ensureHostOrigins())) return;
  await saveCfg();
  let tabId = tabIdOverride;
  let tabUrl = null;
  if (tabId == null) {
    const [tab] = await api.tabs.query({ active: true, currentWindow: true });
    if (!tab) return alert('没有活动标签页');
    tabId = tab.id;
    tabUrl = tab.url;
  } else {
    try {
      const t = await api.tabs.get(tabId);
      tabUrl = t.url;
    } catch (e) {
      tabUrl = null;
    }
  }
  const res = await api.runtime.sendMessage({
    type: 'bg.start',
    tabId,
    url: tabUrl,
    regex: $('regex').value.trim() || '^\\d+\\.\\d+',
    model: $('model').value,
    options: {
      muteVideo: $('mute').checked,
      autoSubmit: true,
    },
  });
  if (res && res.ok === false) alert(res.error || '启动失败');
};
$('stop').onclick = async () => {
  await api.runtime.sendMessage({ type: 'bg.stop' });
};

api.runtime.onMessage.addListener((msg) => {
  if (msg && msg.type === 'STATE' && msg.state) render(msg.state);
  if (msg && msg.type === 'LOG' && msg.entry) {
    if (!state) state = { logs: [] };
    state.logs = state.logs || [];
    state.logs.push(msg.entry);
    renderLogs(state.logs);
  }
});

async function saveCfg() {
  await api.storage.local.set({
    deepseekKey: $('key').value.trim(),
    deepseekModel: $('model').value,
    deepseekBase: $('base').value.trim() || 'https://api.deepseek.com',
  });
}

async function ensureHostOrigins() {
  if (!api.permissions || typeof api.permissions.contains !== 'function') return true;
  const isFirefox = typeof api.runtime.getBrowserInfo === 'function';
  const origins = [
    'https://api.deepseek.com/*',
    'https://*.chaoxing.com/*',
    'http://localhost/*',
    'http://127.0.0.1/*',
  ];
  try {
    if (await api.permissions.contains({ origins })) return true;
  } catch (e) {
    /* 权限查询失败时继续走申请/提示流程 */
  }
  if (isFirefox && typeof api.permissions.request === 'function') {
    try {
      // Firefox MV3 的 host_permissions 需要在用户手势里运行时申请
      const granted = await api.permissions.request({ origins });
      if (granted) return true;
    } catch (e) {
      /* 某些版本对已授予的主机权限会直接抛异常，下面给出明确提示 */
    }
  }
  alert(
    isFirefox
      ? '需要授予超星站点与 DeepSeek 接口访问权限才能运行，请在工具栏扩展菜单中允许后重试。'
      : '请在扩展详情页开启「网站访问权限」（允许超星站点与 DeepSeek 接口）后重试。'
  );
  return false;
}

function flash(text) {
  const old = document.title;
  document.title = text;
  setTimeout(() => (document.title = old), 1200);
}

function render(st) {
  state = st;
  const phase = st.phase || 'idle';
  const badge = $('phaseBadge');
  badge.textContent = st.running ? phase : phase === 'done' ? 'done' : 'idle';
  badge.className = 'badge ' + (st.running ? 'running' : phase === 'done' ? 'done' : '');
  $('current').textContent = st.current ? st.current.title : '-';
  $('queueLen').textContent = String((st.queue && st.queue.length) || 0);
  $('doneLen').textContent = String((st.doneKeys && st.doneKeys.length) || 0);
  renderLogs(st.logs || []);
}

function renderLogs(logs) {
  const box = $('logs');
  const atBottom = box.scrollTop + box.clientHeight >= box.scrollHeight - 30;
  box.innerHTML = '';
  for (const e of logs) {
    const div = document.createElement('div');
    div.className = 'log-line ' + (e.level || 'info');
    const tm = document.createElement('span');
    tm.className = 'tm';
    const d = new Date(e.t);
    tm.textContent = `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}:${String(
      d.getSeconds()
    ).padStart(2, '0')}`;
    const tx = document.createElement('span');
    tx.textContent = e.text;
    div.append(tm, tx);
    box.appendChild(div);
  }
  if (atBottom) box.scrollTop = box.scrollHeight;
}
