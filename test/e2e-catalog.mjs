/**
 * 目录滚轮扫描专项测试（真实 Edge 加载扩展 + 本地真实结构 mock 目录）。
 * 验证：默认正则为全部数字章节；命令会模拟滚轮从顶部滑到底部、恢复原位，
 * 并锁定所有“未完成且无绿色对勾”的章节（1.3/1.4/1.5/2.1/2.2/2.3/2.4），排除已完成 1.1/1.2。
 * 运行：node test/e2e-catalog.mjs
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
const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.webm': 'video/webm',
};

const server = http.createServer((req, res) => {
  const url = new URL(req.url, 'http://127.0.0.1');
  let p = decodeURIComponent(url.pathname);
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
fs.mkdirSync(ARTIFACTS, { recursive: true });
const profileDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cxa-e2e-catalog-'));
const headless = process.env.HEADED !== '1';
// 默认用本机 Edge；CXA_BROWSER=chrome 用 Chrome；CXA_BROWSER=chromium 用 Playwright 自带 Chromium
const browserChannel = process.env.CXA_BROWSER || 'msedge';

let context = null;
let panel = null;
let page = null;
let exitCode = 0;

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
  if (!sw) sw = await context.waitForEvent('serviceworker', { timeout: 20000 });
  const extId = new URL(sw.url()).host;

  page = await context.newPage();
  await page.goto(base + '/real/catalog.html', { waitUntil: 'load' });
  await page.waitForTimeout(1200);
  const catFrame = page.frames().find((f) => f.url().includes('catalog-frame.html'));
  if (!catFrame) throw new Error('未找到 catalog-frame.html iframe');

  const before = await catFrame.evaluate(() => {
    const last = document.querySelector('.chapter_item[title^="2.4"]');
    return {
      viewportH: window.innerHeight,
      scrollMax: document.scrollingElement.scrollHeight - window.innerHeight,
      lastTop: last ? last.getBoundingClientRect().top : -1,
      scrollTop: document.scrollingElement.scrollTop,
    };
  });
  console.log('[catalog] before scan:', JSON.stringify(before));

  const tabId = await sw.evaluate(async (match) => {
    const tabs = await chrome.tabs.query({});
    const t = tabs.find((x) => (x.url || '').includes(match));
    return t ? t.id : null;
  }, `127.0.0.1:${port}/real/catalog.html`);
  if (tabId == null) throw new Error('未能定位课程标签页 tabId');

  panel = await context.newPage();
  await panel.goto(`chrome-extension://${extId}/sidepanel.html?tabId=${tabId}`, {
    waitUntil: 'load',
  });
  await panel.waitForSelector('#start');
  const defaultRegex = await panel.inputValue('#regex');

  const scan = await panel.evaluate(async (tid) => {
    const frames = await new Promise((resolve) =>
      chrome.webNavigation.getAllFrames({ tabId: tid }, resolve)
    );
    const cf = frames.find((f) => String(f.url || '').includes('catalog-frame.html'));
    if (!cf) return { error: 'catalog frame not found in webNavigation' };
    return await chrome.tabs.sendMessage(
      tid,
      { type: 'FRAME_CMD', cmd: 'scanChaptersWheel', regex: '^\\d+\\.\\d+' },
      { frameId: cf.frameId }
    );
  }, tabId);
  console.log('[catalog] scan result:', JSON.stringify(scan));

  const after = await catFrame.evaluate(() => ({
    wheelCount: window.__wheelCount || 0,
    scrollTop: document.scrollingElement.scrollTop,
    scrollMax: document.scrollingElement.scrollHeight - window.innerHeight,
  }));
  console.log('[catalog] after scan:', JSON.stringify(after));

  const chapters = (scan && scan.chapters) || [];
  const pending = chapters
    .filter((c) => !c.completed && (c.hasBadge || c.unfinished))
    .map((c) => c.title);
  const completed = chapters.filter((c) => c.completed).map((c) => c.title);
  const pendingTitles = [
    '1.3 养成健康的生活习惯',
    '1.4 我国的公共卫生事业与健康中国战略',
    '1.5 大学健康教育的主要内容与意义',
    '2.1 现代健康的概念',
    '2.2 国人及高校学生的主要健康问题',
    '2.3 健康决策与健康管理',
    '2.4 行为改变的成功步骤',
  ];
  const checks = [
    ['默认正则为全部数字章节 ^\\d+\\.\\d+', defaultRegex === '^\\d+\\.\\d+'],
    ['扫描前 2.4 在视口外（需要滚轮）', before.scrollMax > 0 && before.lastTop > before.viewportH],
    ['模拟滚轮次数 > 0', (scan && scan.moves) > 0 && after.wheelCount > 0],
    ['滚轮滑到底部', !!(scan && scan.scrolledToEnd)],
    ['扫描后恢复原位', after.scrollTop === 0],
    ['完整识别 9 个数字章节', chapters.length === 9],
    ['已完成绿色对勾 1.1/1.2 被识别为 completed', completed.length === 2],
    [
      '锁定全部 7 个待完成无绿色对勾章节',
      pending.length === pendingTitles.length &&
        pendingTitles.every((t) => pending.includes(t)),
    ],
  ];
  for (const c of checks) console.log((c[1] ? '[PASS] ' : '[FAIL] ') + c[0]);
  console.log('[catalog] pending =', pending.join(' | '));
  console.log('[catalog] completed =', completed.join(' | '));

  await panel.screenshot({ path: path.join(ARTIFACTS, 'e2e-catalog-panel.png') });
  await page.screenshot({ path: path.join(ARTIFACTS, 'e2e-catalog-page.png') });

  const failed = checks.filter((c) => !c[1]);
  if (failed.length) throw new Error('断言失败: ' + failed.map((f) => f[0]).join('; '));
  console.log('[catalog] ALL CHECKS PASSED');
} catch (e) {
  exitCode = 1;
  console.error('[catalog] FAILED:', e && e.stack ? e.stack : e);
  if (panel) {
    try {
      await panel.screenshot({ path: path.join(ARTIFACTS, 'e2e-catalog-failure-panel.png') });
    } catch (e2) {}
  }
  if (page) {
    try {
      await page.screenshot({ path: path.join(ARTIFACTS, 'e2e-catalog-failure-page.png') });
    } catch (e2) {}
  }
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
