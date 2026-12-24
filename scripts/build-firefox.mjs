/**
 * 构建 Firefox 版本并打包为 .xpi：
 *   node scripts/build-firefox.mjs
 * 产物：
 *   dist/firefox/                      （未打包目录，可直接“临时载入附加组件”）
 *   dist/chaoxing-mouse-agent-<v>-firefox.xpi
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFileSync } from 'node:child_process';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const DIST = path.join(ROOT, 'dist');
const OUT_DIR = path.join(DIST, 'firefox');

const manifest = JSON.parse(fs.readFileSync(path.join(ROOT, 'manifest.firefox.json'), 'utf8'));
const version = manifest.version || '0.0.0';
const XPI = path.join(DIST, `chaoxing-mouse-agent-${version}-firefox.xpi`);

fs.mkdirSync(DIST, { recursive: true });
fs.rmSync(OUT_DIR, { recursive: true, force: true });
fs.mkdirSync(OUT_DIR, { recursive: true });

/** 需要打进扩展的文件映射：[源文件, 包内路径] */
const FILES = [
  ['manifest.firefox.json', 'manifest.json'],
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

for (const [src, dst] of FILES) {
  const from = path.join(ROOT, src);
  const to = path.join(OUT_DIR, dst);
  fs.mkdirSync(path.dirname(to), { recursive: true });
  fs.copyFileSync(from, to);
}

// 简单的一致性检查：包内不能残留 Chrome 专用的 side_panel / service_worker 配置
const outManifest = JSON.parse(fs.readFileSync(path.join(OUT_DIR, 'manifest.json'), 'utf8'));
if (outManifest.background && outManifest.background.service_worker) {
  throw new Error('Firefox 清单不应包含 background.service_worker');
}
if (outManifest.side_panel) throw new Error('Firefox 清单不应包含 side_panel');

// 用 .NET ZipFile 生成 xpi（xpi 即 zip，manifest.json 必须位于压缩包根目录）
const ps = `
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.IO.Compression.FileSystem
$src = $env:CXA_SRC_DIR
$dst = $env:CXA_XPI_PATH
if (Test-Path -LiteralPath $dst) { Remove-Item -LiteralPath $dst -Force }
[System.IO.Compression.ZipFile]::CreateFromDirectory($src, $dst, [System.IO.Compression.CompressionLevel]::Optimal, $false)
`;
const shell = process.platform === 'win32' ? 'pwsh' : 'powershell';
execFileSync(
  shell,
  ['-NoProfile', '-NonInteractive', '-Command', ps],
  {
    stdio: 'inherit',
    env: { ...process.env, CXA_SRC_DIR: OUT_DIR, CXA_XPI_PATH: XPI },
  }
);

const size = fs.statSync(XPI).size;
console.log(`Firefox 目录: ${OUT_DIR}`);
console.log(`Firefox XPI : ${XPI} (${size} bytes)`);
for (const f of fs.readdirSync(OUT_DIR, { recursive: true })) {
  console.log('  - ' + f);
}
