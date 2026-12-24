/**
 * 提交 AMO 签名（unlisted 渠道）：
 *   $env:WEB_EXT_API_KEY="user:..."; $env:WEB_EXT_API_SECRET="..."; npm run sign:firefox
 * 或在项目根目录放置 .amo-credentials.json（勿提交到版本库）：
 *   { "apiKey": "user:...", "apiSecret": "..." }
 *
 * 凭据页：https://addons.mozilla.org/developers/addon/api/key/
 * 说明：.xpi 由 Mozilla AMO 签发；未签名的 XPI 仅能通过 about:debugging 临时载入。
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const CRED_FILE = path.join(ROOT, '.amo-credentials.json');

function loadCreds() {
  let apiKey = process.env.WEB_EXT_API_KEY || process.env.AMO_JWT_ISSUER || '';
  let apiSecret = process.env.WEB_EXT_API_SECRET || process.env.AMO_JWT_SECRET || '';
  if ((!apiKey || !apiSecret) && fs.existsSync(CRED_FILE)) {
    try {
      const j = JSON.parse(fs.readFileSync(CRED_FILE, 'utf8'));
      apiKey = apiKey || j.apiKey || j.api_key || '';
      apiSecret = apiSecret || j.apiSecret || j.api_secret || '';
    } catch (e) {
      console.error(`无法解析 ${CRED_FILE}: ${e.message}`);
    }
  }
  return { apiKey, apiSecret };
}

const { apiKey, apiSecret } = loadCreds();
if (!apiKey || !apiSecret) {
  console.error('缺少 AMO API 凭据，尚未提交签名。');
  console.error('1) 打开 https://addons.mozilla.org/developers/addon/api/key/ 生成 JWT API Key 与 Secret；');
  console.error('2) 在 PowerShell 中设置并运行：');
  console.error('   $env:WEB_EXT_API_KEY="user:xxxxx:xxx"');
  console.error('   $env:WEB_EXT_API_SECRET="xxxxx"');
  console.error('   npm run sign:firefox');
  console.error('或把凭据写入项目根目录 .amo-credentials.json：{"apiKey":"...","apiSecret":"..."}（勿提交/勿打包）。');
  process.exit(2);
}

if (!process.argv.includes('--no-build')) {
  console.log('先构建 Firefox 目录与未签名 XPI ...');
  const build = spawnSync(process.execPath, [path.join(ROOT, 'scripts', 'build-firefox.mjs')], {
    cwd: ROOT,
    stdio: 'inherit',
  });
  if (build.status !== 0) process.exit(build.status ?? 1);
}

const SIGNED_DIR = path.join(ROOT, 'dist', 'signed');
fs.mkdirSync(SIGNED_DIR, { recursive: true });

const cmd = 'npx';
const args = [
  '--yes',
  'web-ext@latest',
  'sign',
  '--source-dir',
  path.join(ROOT, 'dist', 'firefox'),
  '--channel',
  'unlisted',
  '--artifacts-dir',
  SIGNED_DIR,
  '--timeout',
  '600000',
  '--no-input',
];

console.log('提交 AMO（unlisted）签名，请稍候 ...');
const res = spawnSync(process.platform === 'win32' ? 'npx.cmd' : cmd, args, {
  cwd: ROOT,
  stdio: 'inherit',
  shell: process.platform === 'win32',
  env: {
    ...process.env,
    WEB_EXT_API_KEY: apiKey,
    WEB_EXT_API_SECRET: apiSecret,
  },
});

if (res.status !== 0) {
  console.error(`签名失败（exit ${res.status}）。若提示 Unauthorized / Unknown JWT iss，请检查 API Key 是否为 AMO 的 JWT issuer。`);
  process.exit(res.status ?? 1);
}

console.log('签名完成，产物目录：' + SIGNED_DIR);
try {
  for (const f of fs.readdirSync(SIGNED_DIR)) {
    if (/\.xpi$/i.test(f)) console.log('  - ' + path.join(SIGNED_DIR, f));
  }
} catch (e) {
  /* ignore */
}
