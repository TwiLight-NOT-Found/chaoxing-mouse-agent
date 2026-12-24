/**
 * 构建 Chrome / Edge 版本并打包为商店上传用 zip：
 *   node scripts/build-chromium.mjs chrome   # 仅 Chrome
 *   node scripts/build-chromium.mjs edge     # 仅 Edge
 *   node scripts/build-chromium.mjs all      # 两者都构建（默认）
 * 产物：
 *   dist/chrome/ 或 dist/edge/                       （可直接“加载已解压的扩展程序”）
 *   dist/chaoxing-mouse-agent-<v>-chrome.zip / -edge.zip
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFileSync } from 'node:child_process';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const DIST = path.join(ROOT, 'dist');

const arg = String(process.argv[2] || 'all').toLowerCase();
const TARGETS = arg === 'all' ? ['chrome', 'edge'] : [arg];
for (const target of TARGETS) {
  if (!['chrome', 'edge'].includes(target)) {
    throw new Error(`未知目标：${arg}（可选 chrome / edge / all）`);
  }
}

const manifest = JSON.parse(fs.readFileSync(path.join(ROOT, 'manifest.json'), 'utf8'));
const version = manifest.version || '0.0.0';

const FILES = [
  ['manifest.json', 'manifest.json'],
  ['background.js', 'background.js'],
  ['content.js', 'content.js'],
  ['sidepanel.html', 'sidepanel.html'],
  ['sidepanel.css', 'sidepanel.css'],
  ['sidepanel.js', 'sidepanel.js'],
  ['lib/pure.js', 'lib/pure.js'],
  ['icons/icon16.png', 'icons/icon16.png'],
  ['icons/icon32.png', 'icons/icon32.png'],
  ['icons/icon48.png', 'icons/icon48.png'],
  ['icons/icon128.png', 'icons/icon128.png'],
];

const ps = `
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.IO.Compression.FileSystem
$src = $env:CXA_SRC_DIR
$dst = $env:CXA_ZIP_PATH
if (Test-Path -LiteralPath $dst) { Remove-Item -LiteralPath $dst -Force }
[System.IO.Compression.ZipFile]::CreateFromDirectory($src, $dst, [System.IO.Compression.CompressionLevel]::Optimal, $false)
`;
const shell = process.platform === 'win32' ? 'pwsh' : 'powershell';

for (const target of TARGETS) {
  const outDir = path.join(DIST, target);
  const zipPath = path.join(DIST, `chaoxing-mouse-agent-${version}-${target}.zip`);
  fs.mkdirSync(DIST, { recursive: true });
  fs.rmSync(outDir, { recursive: true, force: true });
  fs.mkdirSync(outDir, { recursive: true });

  for (const [src, dst] of FILES) {
    const from = path.join(ROOT, src);
    const to = path.join(outDir, dst);
    if (!fs.existsSync(from)) throw new Error(`缺少构建文件：${from}`);
    fs.mkdirSync(path.dirname(to), { recursive: true });
    fs.copyFileSync(from, to);
  }

  // 一致性检查：Chromium 包必须使用 MV3 service_worker + side_panel
  const outManifest = JSON.parse(fs.readFileSync(path.join(outDir, 'manifest.json'), 'utf8'));
  if (!outManifest.background || !outManifest.background.service_worker) {
    throw new Error('Chrome/Edge 清单缺少 background.service_worker');
  }
  if (!outManifest.side_panel || !outManifest.side_panel.default_path) {
    throw new Error('Chrome/Edge 清单缺少 side_panel.default_path');
  }
  if (outManifest.sidebar_action) throw new Error('Chrome/Edge 清单不应包含 sidebar_action');

  execFileSync(
    shell,
    ['-NoProfile', '-NonInteractive', '-Command', ps],
    {
      stdio: 'inherit',
      env: { ...process.env, CXA_SRC_DIR: outDir, CXA_ZIP_PATH: zipPath },
    }
  );

  console.log(`${target === 'chrome' ? 'Chrome' : 'Edge'} 目录: ${outDir}`);
  console.log(`${target === 'chrome' ? 'Chrome' : 'Edge'} ZIP : ${zipPath} (${fs.statSync(zipPath).size} bytes)`);
}
