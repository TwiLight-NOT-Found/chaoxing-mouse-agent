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
  await page.goto(base + '/list.html', { waitUntil: 'load' });
  await page.waitForTimeout(1200);

  const tabId = await page.evaluate(() => ({})).then(async () => {
    // 用 service worker 查 tabId（只调用一次）
    try {
      return await sw.evaluate(async (match) => {
        const tabs = await chrome.tabs.query({});
        const t = tabs.find((x) => (x.url || '').includes(match));
        return t ? t.id : null;
      }, `127.0.0.1:${port}/list.html`);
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
  const modelOptions = await panel
    .locator('#model option')
    .evaluateAll((opts) => opts.map((o) => o.value));
  const defaultModel = await panel.inputValue('#model');
  const submitBoxes = await panel.locator('#submit').count();

  await panel.fill('#key', 'sk-e2e-test');
  await panel.selectOption('#model', 'deepseek-v4-pro');
  await panel.fill('#base', base + '/v1');
  await panel.fill('#regex', '^1\\.\\d+');
  await panel.check('#mute');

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
    ['DeepSeek 调用 3 次（每章 1 次）', apiCalls.length === 3],
    ['每次请求含2题', apiCalls.every((c) => c.answers.length === 2)],
    ['请求模型为 deepseek-v4-pro', apiCalls.every((c) => c.payload && c.payload.model === 'deepseek-v4-pro')],
    ['V4 请求开启 JSON 输出', apiCalls.every((c) => c.payload && c.payload.response_format && c.payload.response_format.type === 'json_object')],
    ['V4 请求不传无效 temperature', apiCalls.every((c) => c.payload && !('temperature' in c.payload))],
    ['下拉框包含 Pro V4 与 Flash V4.1', modelOptions.includes('deepseek-v4-pro') && modelOptions.includes('deepseek-flash')],
    ['默认模型为 deepseek-v4-pro', defaultModel === 'deepseek-v4-pro'],
    ['已取消自动提交单选框', submitBoxes === 0],
    ['日志含视频播放完毕 ×3', (fullLogs.match(/视频播放完毕/g) || []).length >= 3],
    ['日志含作答完成 ×3', (fullLogs.match(/作答完成：填写 2 项/g) || []).length >= 3],
    ['日志含点击提交 ×3', (fullLogs.match(/已点击提交按钮/g) || []).length >= 3],
    ['日志含确认提交弹窗 ×3', (fullLogs.match(/已确认提交弹窗/g) || []).length >= 3],
    ['日志含点击左上角「返回课程」×3', (fullLogs.match(/点击左上角「返回课程」/g) || []).length >= 3],
    ['日志含返回后重新滚轮浏览目录 ×3', (fullLogs.match(/返回目录，重新滚轮浏览目录/g) || []).length === 3],
    ['日志含模拟滚轮扫描目录 ×4（首次 + 每次返回）', (fullLogs.match(/模拟滚轮扫描目录/g) || []).length === 4],
  ];
  for (const c of checks) logStep((c[1] ? 'PASS' : 'FAIL') + ' - ' + c[0]);

  const lastSubmit = await page.evaluate(() => localStorage.getItem('cxa_last_submit'));
  const confirmCount = await page.evaluate(() => localStorage.getItem('cxa_confirm_count'));
  logStep('lastSubmit=' + lastSubmit + ' confirmCount=' + confirmCount);
  checks.push(['本地提交答案 {"1":"A","2":"B"}', lastSubmit === JSON.stringify({ 1: 'A', 2: 'B' })]);
  checks.push(['确认弹窗确认 3 次', confirmCount === '3']);

  // 额外验证 Flash V4.1 的请求参数
  await panel.evaluate(async (apiBase) => {
    await chrome.storage.local.set({ deepseekKey: 'sk-e2e-test', deepseekBase: apiBase });
    await chrome.runtime.sendMessage({
      type: 'bg.askDeepSeek',
      model: 'deepseek-flash',
      messages: [{ role: 'user', content: '测试' }],
    });
  }, base + '/v1');
  const flashCall = apiCalls[apiCalls.length - 1];
  checks.push(['Flash V4.1 请求模型为 deepseek-flash', flashCall && flashCall.payload && flashCall.payload.model === 'deepseek-flash']);
  checks.push([
    'Flash V4.1 请求开启 JSON 输出且不传 temperature',
    flashCall &&
      flashCall.payload &&
      flashCall.payload.response_format &&
      flashCall.payload.response_format.type === 'json_object' &&
      !('temperature' in flashCall.payload),
  ]);

  await panel.screenshot({ path: path.join(ARTIFACTS, 'e2e-panel.png') });
  await page.screenshot({ path: path.join(ARTIFACTS, 'e2e-page.png') });

  const failed = checks.filter((c) => !c[1]);
  if (failed.length) throw new Error('断言失败: ' + failed.map((f) => f[0]).join('; '));
  logStep('ALL E2E CHECKS PASSED');
} catch (e) {
  exitCode = 1;
  console.error('[e2e] FAILED:', e && e.stack ? e.stack : e);
  if (panel) {
    try {
      await panel.screenshot({ path: path.join(ARTIFACTS, 'e2e-failure-panel.png') });
    } catch (e2) {}
  }
  if (page) {
    try {
      await page.screenshot({ path: path.join(ARTIFACTS, 'e2e-failure-page.png') });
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
