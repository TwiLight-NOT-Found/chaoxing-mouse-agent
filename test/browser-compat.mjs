/**
 * Chrome / Edge 兼容性冒烟测试：
 * - 加载真实扩展，确认 MV3 service worker、sidePanel 行为、主机权限
 * - 打开侧栏页面确认模型选项与自动提交开关状态
 * 运行：node test/browser-compat.mjs
 * 可用 CXA_BROWSER=edge（默认）/ chrome / chromium
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const require = createRequire(import.meta.url);

function loadPlaywright() {
  const candidates = [];
  if (process.env.PLAYWRIGHT_MODULE) candidates.push(process.env.PLAYWRIGHT_MODULE);
  candidates.push('playwright');
  const cacheRoot = path.join(process.env.LOCALAPPDATA || '', 'npm-cache', '_npx');
  if (fs.existsSync(cacheRoot)) {
    for (const d of fs.readdirSync(cacheRoot)) candidates.push(path.join(cacheRoot, d, 'node_modules', 'playwright'));
  }
  for (const c of candidates) {
    try {
      return require(c);
    } catch (e) {
      /* try next */
    }
  }
  throw new Error('未找到 playwright 模块');
}

const { chromium } = loadPlaywright();
const browserChannel = process.env.CXA_BROWSER || 'msedge';
const headless = process.env.HEADED !== '1';
const profileDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cxa-compat-'));
const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
const checks = [];
const check = (name, ok, detail) => {
  checks.push({ name, ok: !!ok, detail });
  console.log(`[${ok ? 'PASS' : 'FAIL'}] ${name}${detail ? ' — ' + detail : ''}`);
};

let context = null;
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
  console.log(`[compat] browser=${browserChannel}, extension=${extId}`);

  let info = null;
  for (let i = 0; i < 20; i++) {
    info = await sw.evaluate(async () => {
      const manifest = chrome.runtime.getManifest();
      let behavior = null;
      let behaviorError = null;
      if (chrome.sidePanel && typeof chrome.sidePanel.getPanelBehavior === 'function') {
        try {
          behavior = await chrome.sidePanel.getPanelBehavior();
        } catch (e) {
          behaviorError = String((e && e.message) || e);
        }
      }
      let hostPermissions = null;
      try {
        hostPermissions = await chrome.permissions.contains({
          origins: [
            'https://api.deepseek.com/*',
            'https://*.chaoxing.com/*',
            'http://localhost/*',
            'http://127.0.0.1/*',
          ],
        });
      } catch (e) {
        hostPermissions = 'error: ' + String((e && e.message) || e);
      }
      let sidePanelOptions = null;
      if (chrome.sidePanel && typeof chrome.sidePanel.getOptions === 'function') {
        try {
          sidePanelOptions = await chrome.sidePanel.getOptions({});
        } catch (e) {
          sidePanelOptions = 'error: ' + String((e && e.message) || e);
        }
      }
      return {
        manifestVersion: manifest.manifest_version,
        version: manifest.version,
        hasSidePanel: !!chrome.sidePanel,
        hasSetPanelBehavior: !!(chrome.sidePanel && typeof chrome.sidePanel.setPanelBehavior === 'function'),
        hasGetPanelBehavior: !!(chrome.sidePanel && typeof chrome.sidePanel.getPanelBehavior === 'function'),
        behavior,
        behaviorError,
        hostPermissions,
        hasGetBrowserInfo: typeof chrome.runtime.getBrowserInfo === 'function',
        hasActionClick: !!(chrome.action && chrome.action.onClicked),
        sidePanelOptions,
      };
    });
    if (!info.hasGetPanelBehavior || (info.behavior && info.behavior.openPanelOnActionClick)) break;
    await new Promise((r) => setTimeout(r, 200));
  }

  check('MV3 service worker 正常启动', info && info.manifestVersion === 3);
  check('扩展版本与 package.json 一致', info.version === pkg.version, `${info.version} vs ${pkg.version}`);
  check('Chromium sidePanel API 存在', info.hasSidePanel && info.hasSetPanelBehavior);
  check(
    '点击工具栏图标打开侧栏已启用',
    info.hasGetPanelBehavior ? !!(info.behavior && info.behavior.openPanelOnActionClick) : true,
    info.behaviorError || JSON.stringify(info.behavior)
  );
  check('Chrome/Edge 不等同于 Firefox API', info.hasGetBrowserInfo === false);
  check('主机权限已授予', info.hostPermissions === true, String(info.hostPermissions));

  const panel = await context.newPage();
  const errors = [];
  panel.on('pageerror', (e) => errors.push(e.message));
  await panel.goto(`chrome-extension://${extId}/sidepanel.html`, { waitUntil: 'load' });
  await panel.waitForSelector('#start');
  const models = await panel.locator('#model option').evaluateAll((opts) => opts.map((o) => o.value));
  check('侧栏页面加载无异常', errors.length === 0, errors.join('; '));
  check('模型选项含 Pro V4 与 Flash V4.1', models.includes('deepseek-v4-pro') && models.includes('deepseek-flash'));
  check('无自动提交单选框', (await panel.locator('#submit').count()) === 0);

  const failed = checks.filter((c) => !c.ok);
  if (failed.length) {
    console.error(`[compat] ${failed.length} 项失败`);
    process.exitCode = 1;
  } else {
    console.log('[compat] ALL CHECKS PASSED');
  }
} catch (e) {
  console.error('[compat] ERROR:', (e && e.stack) || e);
  process.exitCode = 1;
} finally {
  if (context) await context.close().catch(() => {});
  try {
    fs.rmSync(profileDir, { recursive: true, force: true });
  } catch (e) {
    /* ignore */
  }
}
