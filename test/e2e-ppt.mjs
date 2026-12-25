/**
 * 端到端离线测试：真实 Edge 加载扩展 + 本地 mock 课程页 + 本地 mock DeepSeek API。
 * 运行：node test/e2e.mjs
 */
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const MOCK = path.join(ROOT, 'mock');
const ARTIFACTS = path.join(ROOT, 'test-artifacts');
const require = createRequire(import.meta.url);

function loadPlaywright() {
  const candidates = [];
  if (process.env.PLAYWRIGHT_MODULE) candidates.push(process.env.PLAYWRIGHT_MODULE);
  candidates.push('playwright');
  const cacheRoot = path.join(process.env.LOCALAPPDATA || '', 'npm-cache', '_npx');
  if (fs.existsSync(cacheRoot)) {
    for (const d of fs.readdirSync(cacheRoot)) {
      candidates.push(path.join(cacheRoot, d, 'node_modules', 'playwright'));
    }
  }
  for (const c of candidates) {
    try {
      return require(c);
    } catch (e) {
      /* try next */
    }
  }
  throw new Error('未找到 playwright 模块，设置 PLAYWRIGHT_MODULE 指向 playwright 包目录');
}

const { chromium } = loadPlaywright();

// ---------------- 本地 mock 站点 + mock DeepSeek ----------------
const apiCalls = [];
const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.webm': 'video/webm',
};

function answerFor(block) {
  const m = block.match(/类型:(\w+)/);
  const type = m ? m[1] : '';
  if (type === 'multi') return 'AC';
  if (type === 'judge') return '错';
  if (type === 'single') return 'A';
  if (type === 'fill') return '合理膳食；适量运动';
  return 'A';
}

const server = http.createServer((req, res) => {
  const url = new URL(req.url, 'http://127.0.0.1');
  const cors = {
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Headers': 'Content-Type, Authorization',
    'Access-Control-Allow-Methods': 'POST, OPTIONS',
  };
  if (req.method === 'OPTIONS') {
    res.writeHead(204, cors);
    res.end();
    return;
  }
  if (url.pathname === '/v1/chat/completions' && req.method === 'POST') {
    let raw = '';
    req.on('data', (c) => (raw += c));
    req.on('end', () => {
      let payload = null;
      try {
        payload = JSON.parse(raw);
      } catch (e) {
        /* keep null */
      }
      const userText = JSON.stringify((payload && payload.messages) || [])
        .replace(/\\n/g, '\n')
        .replace(/\\"/g, '"');
      const parts = userText.split(/(?=【第\d+题】)/);
      const answers = [];
      for (const p of parts) {
        const mm = p.match(/^【第(\d+)题】/);
        if (!mm) continue;
        answers.push({ index: Number(mm[1]), answer: answerFor(p) });
      }
      const content = JSON.stringify(answers);
      apiCalls.push({ payload, answers, content });
      res.writeHead(200, { 'Content-Type': 'application/json', ...cors });
      res.end(
        JSON.stringify({
          id: 'mock-' + apiCalls.length,
          object: 'chat.completion',
          choices: [
            {
              index: 0,
              message: { role: 'assistant', content },
              finish_reason: 'stop',
            },
          ],
        })
      );
    });
    return;
  }
  let p = decodeURIComponent(url.pathname);
  if (p === '/') p = '/list.html';
  if (p === '/favicon.ico') {
    res.writeHead(204);
    res.end();
    return;
  }
  const file = path.normalize(path.join(MOCK, p.replace(/^\/+/, '')));
  if (!file.startsWith(MOCK) || !fs.existsSync(file) || fs.statSync(file).isDirectory()) {
    res.writeHead(404);
    res.end('not found');
    return;
  }
  res.writeHead(200, { 'Content-Type': MIME[path.extname(file)] || 'application/octet-stream' });
  fs.createReadStream(file).pipe(res);
});

await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
const port = server.address().port;
const base = `http://127.0.0.1:${port}`;
console.log('[e2e] mock server:', base);

fs.mkdirSync(ARTIFACTS, { recursive: true });
const profileDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cxa-e2e-'));
const headless = process.env.HEADED !== '1';
// 默认用本机 Edge；CXA_BROWSER=chrome 用 Chrome；CXA_BROWSER=chromium 用 Playwright 自带 Chromium
const browserChannel = process.env.CXA_BROWSER || 'msedge';

const messages = [];
function logStep(s) {
  console.log('[e2e] ' + s);
}

let context = null;
let panel = null;
let page = null;
let exitCode = 0;

async function readState() {
  return await panel.evaluate(async () => {
    const got = await chrome.storage.session.get('agentState');
    return got.agentState || null;
  });
}

try {
  const launchOptions = {
    headless,
    viewport: { width: 1366, height: 900 },
    args: [
      `--disable-extensions-except=${ROOT}`,
      `--load-extension=${ROOT}`,
      '--no-first-run',
      '--no-default-browser-check',
    ],
  };
  if (browserChannel !== 'chromium') launchOptions.channel = browserChannel;
  context = await chromium.launchPersistentContext(profileDir, launchOptions);

  let sw = context.serviceWorkers()[0];
  if (!sw) {
    sw = await context.waitForEvent('serviceworker', { timeout: 20000 });
  }
  const extId = new URL(sw.url()).host;
  logStep('extension loaded, id=' + extId + ', sw=' + sw.url());

  page = await context.newPage();
  page.on('console', (m) => {
    if (m.type() === 'error') messages.push('[page:error] ' + m.text());
  });
  page.on('pageerror', (e) => messages.push('[page:pageerror] ' + e.message));
  await page.goto(base + '/real/catalog.html?ppt=1', { waitUntil: 'load' });
  await page.waitForTimeout(1200);

  const tabId = await page.evaluate(() => ({})).then(async () => {
    // 用 service worker 查 tabId（只调用一次）
    try {
      return await sw.evaluate(async (match) => {
        const tabs = await chrome.tabs.query({});
        const t = tabs.find((x) => (x.url || '').includes(match));
        return t ? t.id : null;
      }, `127.0.0.1:${port}/real/catalog.html`);
    } catch (e) {
      return null;
    }
  });
  logStep('course tabId=' + tabId);
  if (tabId == null) throw new Error('未能定位课程标签页 tabId');

  panel = await context.newPage();
  panel.on('console', (m) => {
    if (m.type() === 'error') messages.push('[panel:error] ' + m.text());
  });
  panel.on('pageerror', (e) => messages.push('[panel:pageerror] ' + e.message));
  await panel.goto(`chrome-extension://${extId}/sidepanel.html?tabId=${tabId}`, { waitUntil: 'load' });
  await panel.waitForSelector('#start');

  await panel.fill('#key', 'sk-e2e-test');
  await panel.selectOption('#model', 'deepseek-chat');
  await panel.fill('#base', base + '/v1');
  await panel.fill('#regex', '^1\\.\\d+');
  await panel.check('#mute');

  // ---- 定时启停：启用当前时间窗，验证到点自动启动 + alarms 创建 ----
  const now = new Date();
  const nowM = now.getHours() * 60 + now.getMinutes();
  const hhmm = (m) => {
    const v = ((m % 1440) + 1440) % 1440;
    return String(Math.floor(v / 60)).padStart(2, '0') + ':' + String(v % 60).padStart(2, '0');
  };
  const schedStart = hhmm(nowM - 1);
  const schedStop = hhmm(nowM + 30);
  await panel.waitForTimeout(400);
  await panel.fill('#schedStart', schedStart);
  await panel.fill('#schedStop', schedStop);
  await panel.check('#schedEnabled');
  await panel.click('#saveSchedule');
  logStep(`schedule saved (${schedStart}-${schedStop}), waiting for scheduled auto start ...`);
  let scheduledStarted = false;
  let scheduleDeadline = Date.now() + 25000;
  while (Date.now() < scheduleDeadline) {
    const stNow = await readState();
    const texts = stNow && stNow.logs ? stNow.logs.map((e) => e.text) : [];
    if (stNow && stNow.running && texts.some((t) => t.includes('定时启动（'))) {
      scheduledStarted = true;
      break;
    }
    await page.waitForTimeout(300);
  }
  const schInfo = await panel.evaluate(() => chrome.runtime.sendMessage({ type: 'bg.getSchedule' }));
  const alarms = await sw.evaluate(() => chrome.alarms.getAll());
  const earlyChecks = [
    ['保存定时后返回 enabled 且 activeNow', !!(schInfo && schInfo.ok && schInfo.schedule && schInfo.schedule.enabled && schInfo.activeNow)],
    ['创建 cxa-schedule-start / cxa-schedule-stop 两个 alarm',
      alarms.some((a) => a.name === 'cxa-schedule-start') && alarms.some((a) => a.name === 'cxa-schedule-stop')],
    ['处于时间窗内保存定时会自动启动任务', scheduledStarted],
  ];
  logStep('schedule auto start = ' + scheduledStarted + ', alarms = ' + alarms.map((a) => a.name).join(','));
  // 验证停止按钮可暂停定时启动的任务
  await panel.click('#stop');
  let stoppedByButton = false;
  let stopDeadline = Date.now() + 6000;
  while (Date.now() < stopDeadline) {
    const stNow = await readState();
    if (stNow && !stNow.running && stNow.phase === 'idle') {
      stoppedByButton = true;
      break;
    }
    await page.waitForTimeout(250);
  }
  earlyChecks.push(['停止按钮可暂停定时启动的任务', stoppedByButton]);
  await page.waitForTimeout(500);
  // 重新加载课程目录，清理上一次启动可能留下的页面状态
  await page.goto(base + '/real/catalog.html?ppt=1', { waitUntil: 'load' });
  await page.waitForTimeout(1200);

  await panel.click('#start');
  logStep('start clicked, waiting for done ...');

  const deadline = Date.now() + 300000;
  let lastPhase = '';
  let lastLogCount = -1;
  let state = null;
  while (Date.now() < deadline) {
    state = await readState();
    if (state) {
      if (state.phase !== lastPhase) {
        lastPhase = state.phase;
        logStep(`phase=${state.phase} current=${state.current ? state.current.title : '-'} done=${state.doneKeys.length}`);
      }
      if (state.logs && state.logs.length !== lastLogCount) {
        const fresh = state.logs.slice(Math.max(0, lastLogCount));
        lastLogCount = state.logs.length;
        for (const e of fresh.slice(-3)) console.log(`[ext ${e.level}] ${e.text}`);
      }
      if (state.phase === 'done' && !state.running) break;
    }
    await page.waitForTimeout(700);
  }

  if (!state || state.phase !== 'done') {
    throw new Error('任务未在超时前完成，最终状态：' + JSON.stringify({ phase: state && state.phase, running: state && state.running }));
  }

  // ---- 断言 ----
  const fullLogs = state.logs.map((e) => e.text).join('\n');
  console.log('\n===== 扩展日志（末尾 60 条）=====');
  console.log(state.logs.slice(-60).map((e) => `[${e.level}] ${e.text}`).join('\n'));

  const doneText = JSON.stringify(state.doneKeys);
  const checks = [
    ['doneKeys 包含 1.3/1.4/1.5', ['1\\.3', '1\\.4', '1\\.5'].every((s) => new RegExp(s).test(doneText))],
    ['doneKeys 数量=3', state.doneKeys.length === 3],
    ['DeepSeek 调用 3 次', apiCalls.length === 3],
    ['每次请求含4题', apiCalls.every((c) => c.answers.length === 4)],
    ['日志含调用 toOld ×3', (fullLogs.match(/已调用站点 toOld\(\) 进入章节/g) || []).length >= 3],
    ['日志含切页 ×3', (fullLogs.match(/切换章节页面/g) || []).length >= 3],
    ['日志含自然点击分页标签 ×3', (fullLogs.match(/自然点击分页标签/g) || []).length >= 3],
    ['日志含作答完成 ×3', (fullLogs.match(/作答完成：填写 5 项/g) || []).length >= 3],
    ['日志含确认 #popok ×3', (fullLogs.match(/确认弹窗：点击 #popok/g) || []).length >= 3],
    ['日志含点击提交 ×3', (fullLogs.match(/已点击提交按钮/g) || []).length >= 3],
    ['日志含模拟滚轮浏览章节 ×3', (fullLogs.match(/模拟滚轮浏览章节/g) || []).length >= 3],
    ['日志含模拟滚轮浏览题目 ×3', (fullLogs.match(/模拟滚轮浏览题目/g) || []).length >= 3],
    ['日志含点击左上角返回课程 ×3', (fullLogs.match(/点击左上角「返回课程」/g) || []).length >= 3],
    ['日志含鼠标悬停 PPT 对象 ×3', (fullLogs.match(/鼠标已悬停在 PPT 对象上/g) || []).length >= 3],
    ['日志含 PPT 滚轮遍历完成 ×3', (fullLogs.match(/PPT 滚轮遍历完成/g) || []).length >= 3],
    ['日志含 PPT 任务点完成 ×3', (fullLogs.match(/PPT 浏览完成/g) || []).length >= 3],
  ];
  checks.push(...earlyChecks);
  for (const c of checks) logStep((c[1] ? 'PASS' : 'FAIL') + ' - ' + c[0]);

  const lastSubmit = await page.evaluate(() => localStorage.getItem('cxa_last_submit'));
  const confirmCount = await page.evaluate(() => localStorage.getItem('cxa_confirm_count'));
  const pptDoneCount = await page.evaluate(() => localStorage.getItem('cxa_ppt_done_count'));
  const pptWheelRaw = await page.evaluate(() => localStorage.getItem('cxa_ppt_wheel'));
  const pptLastDoneRaw = await page.evaluate(() => localStorage.getItem('cxa_ppt_last_done'));
  logStep('lastSubmit=' + lastSubmit + ' confirmCount=' + confirmCount);
  logStep('pptDoneCount=' + pptDoneCount + ' pptWheel=' + pptWheelRaw + ' pptLastDone=' + pptLastDoneRaw);
  checks.push([
    '本地提交答案 单选A/多选AC/判断错(B)/填空合理膳食',
    lastSubmit === JSON.stringify({ 1: 'A', 2: 'AC', 3: 'B', 4: '合理膳食' }),
  ]);
  checks.push(['确认弹窗确认 3 次', confirmCount === '3']);
  let pptWheel = null;
  let pptLastDone = null;
  try { pptWheel = JSON.parse(pptWheelRaw || 'null'); } catch (e) {}
  try { pptLastDone = JSON.parse(pptLastDoneRaw || 'null'); } catch (e) {}
  checks.push(['三个章节的 PPT 均通过滚轮遍历完成', pptDoneCount === '3']);
  checks.push(['滚轮事件落在 PPT 对象内部', !!(pptWheel && pptWheel.inside && pptWheel.underId === 'pptContent' && pptWheel.count >= 1)]);
  checks.push(['PPT 已滚动到底部', !!(pptLastDone && pptLastDone.scrollTop + pptLastDone.viewport >= pptLastDone.scrollHeight - 5)]);

  // 关闭定时并验证 alarms 清理
  await panel.uncheck('#schedEnabled');
  await panel.click('#saveSchedule');
  await panel.waitForTimeout(500);
  const schOff = await panel.evaluate(() => chrome.runtime.sendMessage({ type: 'bg.getSchedule' }));
  const alarmsOff = await sw.evaluate(() => chrome.alarms.getAll());
  checks.push(['关闭定时后 schedule.enabled=false', !!(schOff && schOff.schedule && schOff.schedule.enabled === false)]);
  checks.push(['关闭定时后 alarms 已清理', alarmsOff.length === 0]);

  await panel.screenshot({ path: path.join(ARTIFACTS, 'e2e-ppt-panel.png') });
  await page.screenshot({ path: path.join(ARTIFACTS, 'e2e-ppt-page.png') });

  const failed = checks.filter((c) => !c[1]);
  if (failed.length) throw new Error('断言失败: ' + failed.map((f) => f[0]).join('; '));
  logStep('ALL E2E CHECKS PASSED');
} catch (e) {
  exitCode = 1;
  console.error('[e2e] FAILED:', e && e.stack ? e.stack : e);
  if (panel) {
    try {
      await panel.screenshot({ path: path.join(ARTIFACTS, 'e2e-ppt-failure-panel.png') });
    } catch (e2) {}
  }
  if (page) {
    try {
      await page.screenshot({ path: path.join(ARTIFACTS, 'e2e-ppt-failure-page.png') });
    } catch (e2) {}
  }
  try {
    if (panel) {
      const st = await readState();
      if (st) {
        console.log('===== 失败时扩展日志 =====');
        console.log(st.logs.map((e) => `[${e.level}] ${e.text}`).join('\n'));
      }
    }
  } catch (e2) {}
  if (messages.length) console.log('===== 浏览器控制台错误 =====\n' + messages.join('\n'));
} finally {
  try {
    if (context) await context.close();
  } catch (e) {}
  server.close();
  try {
    fs.rmSync(profileDir, { recursive: true, force: true });
  } catch (e) {}
}
process.exit(exitCode);
