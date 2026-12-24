# Chaoxing Mouse Agent（超星学习通课程自动操作扩展）

在浏览器里以「虚拟光标 + 自然移动 + 平滑点击」操作页面对象的 MV3 扩展：按标题正则与未完成数字角标识别课程目录，进入章节后找到视频并等待播放完毕，自然点击「章节测验」完成作答提交，再点击左上角「返回课程」回到目录继续下一章；播放、作答与返回过程中会模拟鼠标滚轮。

## 功能

- **目录扫描**：按标题正则（默认 `^\d+\.\d+`，覆盖全部数字章节）匹配章节；扫描时先模拟鼠标滚轮从目录顶部滑到底部，在滚动过程中收集所有章节，锁定**未完成且不带绿色 ✓**（如橙色数字角标 `2`）的章节入队；带绿色 ✓ 的已完成章节自动跳过。
- **进入章节**：兼容 `<a href>` 直接跳转、JS 点击委托（`data-href`）与超星真实目录写法（iframe 内 `div.chapter_item[onclick="toOld(...)"]`、`getTeacherAjax` 右侧章节目录、`posCatalog_name`）；`toOld` / `changeDisplayContent` 通过后台 `scripting.executeScript({ world: 'MAIN' })` 在页面主世界调用站点自身函数。
- **视频播放**：跨 iframe 找到 `<video>`，虚拟光标沿三次贝塞尔曲线自然移动到播放按钮/视频中心，派发完整鼠标事件序列点击并播放；轮询 `ended` / 进度到末尾判定播放完毕；播放期间周期性发送 `WheelEvent` 并滚动容器。
- **已完成自动跳过**：处理分页前读取各 frame 的可见「任务点已完成 / 任务点未完成」文字与 `aria-label`；当前分页全部已完成时不再播放视频，直接自然点击「2 章节测验」去做题；若当前就是已完成的章节测验则跳过作答。
- **视频内弹题**：播放期间检测题目 frame 与本 frame 弹题，自动调用 DeepSeek 作答并确认，然后恢复播放。
- **章节测验**：支持旧版顶部标签以及真实 `studentstudy` 页面 `#prev_tab li[cardid]` 多任务点分页：先自然移动并点击页面上的「2 章节测验」等分页标签，轮询 `#cardId` 确认切换，未生效时再回退调用 `changeDisplayContent`；作答前模拟滚轮浏览题目。抽取题目（单选/多选/判断/填空/简答），真实题目 DOM（`div.TiMu` / `.newZy_TItle` / `.Zy_ulTop li` / `aria-checked="true"` / 判断题 `data="true|false"`），调用 DeepSeek 返回 JSON 答案，按答案平滑点选对应选项；作答后自动提交并点击顶层确认弹窗 `#popok`。
- **返回课程继续循环**：章节提交完成后，自然移动点击页面左上角「返回课程」，回到课程目录后由 `topBack` **重新模拟滚轮浏览目录**并锁定下一个未完成章节继续循环，直到目录中没有待完成章节；未找到该按钮时回退直接打开目录 URL；目录在新标签页打开时旧标签页不会误停任务。
- **侧边栏面板**：API Key、模型（deepseek-v4-pro / deepseek-flash，保留 deepseek-chat / deepseek-reasoner 兼容）、API Base、章节正则、静音播放、实时状态与日志。

## 技术栈

| 层 | 选型 |
|---|---|
| 扩展规范 | Chrome / Edge 116+ / **Firefox 142+ Manifest V3**；Chrome/Edge 用 `npm run build:chromium` 生成未打包目录与商店 ZIP，Firefox 用 `npm run build:firefox` 生成 XPI |
| 语言 | 原生 JavaScript（UMD 纯函数模块可被 Node 单测） |
| 页面注入 | content script，`all_frames: true`，ID 幂等注入 |
| 后台 | Chrome Service Worker / Firefox Event Page（同一份 `background.js`，通过 `browser \|\| chrome` 适配，状态机、跨 frame 路由、DeepSeek 代理） |
| 面板 | Chrome Side Panel / Firefox `sidebar_action`（同一份 `sidepanel.html/.css/.js`） |
| 存储 | `chrome.storage.local`（API Key/模型/Base）、`chrome.storage.session`（运行状态） |
| AI | DeepSeek OpenAI 兼容接口 `POST {base}/chat/completions`；`deepseek-v4-pro`（V4 Pro）与 `deepseek-flash`（V4.1 Flash）开启 `response_format: json_object`、不传 `temperature`；旧版 `deepseek-chat` 传 `temperature: 0.2` 并开启 JSON 输出，`deepseek-reasoner` 保持兼容 |
| 测试 | Node 纯函数单测 + Playwright（默认 `channel: 'msedge'`，可用 `CXA_BROWSER=chrome` / `edge` / `chromium` 切换，加载真实扩展）+ 本地 mock 课程站/mock DeepSeek |

## 目录结构

```
chaoxing-agent/
├── manifest.json          # MV3 清单：权限、host_permissions、content_scripts、side_panel
├── manifest.firefox.json  # Firefox 版清单：background.scripts + sidebar_action + gecko 配置
├── icons/                 # 工具栏与扩展图标（16/32/48/128）
├── background.js          # 状态机 + 跨 frame 路由 + DeepSeek 代理
├── content.js             # 主逻辑：目录扫描/虚拟光标/视频/测验/编排（顶层 frame 编排，任意 frame 响应命令）
├── lib/pure.js            # 纯函数：贝塞尔、标题匹配、答案解析、选项匹配、Prompt 构建
├── sidepanel.html/.css/.js# 侧边栏 UI
├── mock/                  # 离线测试站：旧版 list.html 等 + real/ 真实超星结构（目录 iframe、studentstudy 多分页、四题型）
├── test/pure.test.js      # 单元测试
├── test/e2e.mjs           # 端到端测试（旧版 mock）
├── test/e2e-real.mjs      # 端到端测试（真实超星结构 mock）
├── test/browser-compat.mjs# Chrome/Edge sidePanel、权限与侧栏页面冒烟测试
├── scripts/build-chromium.mjs # 生成 dist/chrome、dist/edge 与商店 ZIP
├── scripts/build-firefox.mjs # 生成 dist/firefox 并打包 .xpi
├── dist/                  # Chrome / Edge / Firefox 构建产物（生成）
├── dist/crx/              # 自托管 CRX3、update.xml、企业策略与分发说明
├── keys/                  # CRX 签名私钥（勿提交、勿打包）
└── test-artifacts/        # e2e 截图（运行后生成）
```

## 架构

```
Side Panel ──bg.start──▶ Background Service Worker ◀──bg.* 消息── Content Script(顶层 frame)
                               │  ├─ chrome.storage.session: agentState(phase/queue/current/doneKeys/logs)
                               │  ├─ bg.queryFrames / bg.callFrame ──▶ chrome.tabs.sendMessage({frameId})
                               │  └─ bg.askDeepSeek ──POST──▶ DeepSeek API (Key 只在后台，页面脚本不接触)
                               ▼
                        各 iframe Content Script（视频状态/播放、题目抽取、平滑作答、按钮点击）
```

- 状态机：`boot`（目录扫描入队）→ `chapter`（处理当前章节）→ `back`（返回目录取下一章）→ `done`。每次整页导航后，新页面的顶层 content script 会向后台取状态自动续跑。
- 跨 frame：后台用 `chrome.webNavigation.getAllFrames` + `FRAME_PING` 发现 frame；`FRAME_CMD` 下发 `videoStatus / playVideo / extractQuiz / detectVideoQuiz / applyAnswers / clickStartQuiz / submitQuiz / confirmSubmit / tabsInfo / clickTab / scanChapters / navigateChapter` 等命令；`bg.pageCall` 在主世界调用站点脚本函数。
- 自然移动：`naturalMoveTo` 用三次贝塞尔（随机控制点 + 法向弯曲）与 ease-in-out，距离决定 240–1000ms，每帧 `mousemove`；`smoothClick` 先 `scrollIntoView`，派发 `pointerover/mouseover/pointerdown/mousedown →(35–80ms)→ pointerup/mouseup → el.click()`。

## 安装与使用

1. 打开 `chrome://extensions` 或 `edge://extensions`，右上角开启「开发者模式」。
2. 先构建（或直接使用根目录）：`npm run build:chrome` / `npm run build:edge` / `npm run build:chromium`。点击「加载已解压的扩展程序」，选择 `dist/chrome`、`dist/edge` 或根目录 `chaoxing-agent`（均含 `manifest.json`）；不需要先打包。
3. 打开超星课程目录页（如截图中的 `mooc2-ans.chaoxing.com/mooc2-ans/mycourse/stu?...`）。
4. 点击浏览器工具栏中的扩展图标打开侧边栏：
   - 填 **DeepSeek API Key**（`sk-...`，只保存在本机 `chrome.storage.local`）；
   - 模型默认 `deepseek-v4-pro`（V4 Pro）；追求更快速度可选 `deepseek-flash`（V4.1 Flash）；两者都会开启 JSON 输出，旧版 `deepseek-chat` / `deepseek-reasoner` 继续保留；
   - 章节标题正则默认 `^\d+\.\d+`（处理全部数字章节），可改为例如 `^1\.(3|4|5)` 精确限定；
   - 「静音播放」默认勾选；作答后自动提交已固定开启（无单独开关），流程为 视频 → 章节测验 → 自动提交 → 返回课程 → 重新滚轮浏览目录，循环到全部完成。
5. 点击「开始」。面板会显示当前章节、队列剩余、已完成数与日志。
6. 随时点「停止」暂停；重新点「开始」则重新扫描（之前本会话完成的 key 会去重）。

### Chrome / Edge 

1. 构建产物（版本与 `manifest.json` 同步，当前 `0.1.7`）：

   ```powershell
   npm run build:chromium   # 同时生成 Chrome 与 Edge
   npm run build:chrome     # 仅 Chrome
   npm run build:edge       # 仅 Edge
   ```

   - 未打包目录：`dist/chrome/`、`dist/edge/`（可直接加载已解压扩展）。
   - 商店上传包：`dist/chaoxing-mouse-agent-0.1.7-chrome.zip`、`dist/chaoxing-mouse-agent-0.1.7-edge.zip`（`manifest.json` 位于压缩包根目录，可直接上传 Chrome Web Store / Edge Add-ons）。
2. 工具栏入口已适配：Chrome / Edge 通过 `chrome.sidePanel.setPanelBehavior({ openPanelOnActionClick: true })` 让点击扩展图标直接打开侧栏；若该 API 不可用，自动回退到 `sidePanel.open()`，再回退到带当前课程 `tabId` 的独立弹窗。Firefox 继续使用 `sidebar_action.toggle()`。
3. Chrome / Edge 的 `host_permissions` 安装时通常自动授予；若在扩展详情页关闭了网站访问权限，点「开始」会提示到「扩展详情 → 网站访问权限」开启超星站点与 DeepSeek 接口访问后重试。
4. 兼容性测试：`npm run compat`（默认 Edge）；安装 Chrome 后可用 `$env:CXA_BROWSER='chrome'; npm run compat` 或 `node test/e2e.mjs` 验证同一套 Chromium 代码路径。


### Firefox

1. 构建：`node scripts/build-firefox.mjs`（或 `npm run build:firefox`），产物：
   - `dist/firefox/`：未打包扩展目录；
   - `dist/chaoxing-mouse-agent-0.1.7-firefox.xpi`：已打包的 XPI。
2. 临时加载（无需签名）：打开 `about:debugging#/runtime/this-firefox` → 「临时载入附加组件…」→ 选择 `dist/firefox/manifest.json`（或直接选 XPI）。
3. 打开超星课程目录页，点击工具栏的扩展图标（或菜单 → 侧栏 → Chaoxing Mouse Agent）打开侧栏；首次点「开始」时 Firefox 会弹出主机权限授权提示，点「允许」。
4. 正式长期安装需要 AMO 签名：在 <https://addons.mozilla.org/developers/addon/api/key/> 生成 JWT API Key / Secret 后运行：

   ```powershell
   $env:WEB_EXT_API_KEY="user:xxxxx:xxx"      # JWT issuer
   $env:WEB_EXT_API_SECRET="xxxxx"            # JWT secret
   npm run sign:firefox                       # 提交 unlisted 渠道，产物在 dist/signed/
   ```

   也可把凭据写入项目根目录 `.amo-credentials.json`（`{"apiKey":"...","apiSecret":"..."}`，勿提交/勿打包）。签名后的 XPI 才能装进正式版 Firefox；调试也可用 `npx web-ext run --source-dir dist/firefox`。
5. Firefox 侧栏与 Chrome 共用同一套逻辑：目录扫描、自然光标、视频、章节测验、DeepSeek 均相同；如遇数据采集声明提示，清单中已声明 `websiteContent`（题目文本会发送到用户配置的 DeepSeek API）。

## 发布包与 SHA256（v0.1.7）

GitHub Release：<https://github.com/TwiLight-NOT-Found/chaoxing-mouse-agent/releases/tag/v0.1.7>

| 浏览器 | 发布文件 | SHA256 |
|---|---|---|
| Chrome | `chaoxing-mouse-agent-0.1.7-chrome.zip` | `047fd67db357792b7a63ad0489c85e6d517cb06fc47b8b5814b165cd1bada0b2` |
| Edge | `chaoxing-mouse-agent-0.1.7-edge.zip` | `047fd67db357792b7a63ad0489c85e6d517cb06fc47b8b5814b165cd1bada0b2` |
| Firefox 142+ | `chaoxing-mouse-agent-0.1.7-signed.xpi` | `29a0066e8eec757d3c272c147974d2ff197968c4873160893f23bf2c49931093` |

校验文件：[SHA256SUMS.txt](SHA256SUMS.txt)；发布说明：[RELEASE_NOTES.md](RELEASE_NOTES.md)。

## 在超星页面上的注意事项

- **只操作匹配章节**：目录页会模拟滚轮逐屏扫描并锁定全部待完成章节；已完成条目自动跳过。
- **真实目录结构**：目录常位于 `frame_content-zj` 子 iframe，条目为 `div.chapter_item#cur<id>[onclick="toOld(...)"]`（`href` 为 `javascript:;`），点击会经 `/mycourse/transfer?...&enc=<toOld 参数>` 跳到 `mooc1.chaoxing.com/mycourse/studentstudy?...`；扩展直接解析 `onclick` 参数并在主世界调用 `toOld`，不再拼接页面 URL 的 enc。
- **真实章节分页**：`studentstudy` 页面通过 `#prev_tab li[cardid]` + `changeDisplayContent(idx,total,chapterId,courseId,clazzid,'')` 切页；主内容链路为 `iframe#iframe`（`knowledge/cards`）→ 任务模块 iframe（`ananas/modules/video|audio|...`）→ `video/audio`。扩展先模拟鼠标点击分页标签（失败再调用 `changeDisplayContent`），等待模块媒体/题目加载后再播放与作答，视频点击 `.vjs-big-play-button`，并以媒体 `ended` / 播放进度判定播放完毕。
- **模拟滚轮**：`wheelScroll` 命令在可滚动容器或文档上分步修改 `scrollTop` 并派发 `WheelEvent('wheel', {deltaY})`，可按 `back` 回滚到原位；用于章节浏览、题目浏览与播放期间保持页面活跃。
- **完成状态检测**：`taskStatus` 命令汇总各 frame 的可见完成标记（`aria-label` / `title` 与文本节点），当前分页 completed 且无 unfinished 时跳过视频播放并转去点击「章节测验」；`aria-label` 是超星的权威标记，不能仅看 `ans-job-icon-clear` 之类的样式类。
- **多标签页与返回**：点击章节后若站点在新标签页打开 `studentstudy`，后台会接管新标签页，旧标签页不再发送 `bg.stop`。章节完成后点击左上角「返回课程」，回到原课程目录继续下一章。
- **真实题目 DOM**：`div.TiMu`、标题 `.newZy_TItle`、选项 `.Zy_ulTop li`（`aria-checked="true"` 表示已选）；判断题 `data="true"/"false"`；提交按钮 `a.btnSubmit`；确认弹窗在顶层 frame 的 `div.maskDiv#workpop` / `a#popok`。
- **选择器位置**：目录/角标：`content.js` 的 `findBadge`、`findChapterCandidates`；任务标签：`findTaskTab`、`findQuizTab`；分页：`getTabEls`、`getTabInfos`、`readCardId`；题目/选项：`extractQuizStructure`、`parseQuestionNode`。真实页面 class 不同时只需改这些函数。
- **无法绕过的页面交互**：人机验证、滑块、登录失效等需要手动处理；扩展会卡在等待或超时暂停，处理后可重新开始。
- **浏览器扩展能力边界**：扩展不能移动操作系统级真实鼠标指针；这里的「鼠标」是页面内虚拟光标 + 合成事件。若某站点只接受 `isTrusted` 事件，可升级为 `chrome.debugger` + CDP `Input.dispatchMouseEvent`（`smoothClick` 与 `naturalMoveTo` 已隔离，便于替换）。
- **子任务类型**：视频结束后才开始章节测验；若章节里没有「章节测验」标签会记录「跳过」。多视频/更多题型逻辑已在 `playAllVideos`、`applyAnswersFrame` 中按通用方式编写，但真实站点结构差异可能需要补选择器。

## 测试

```powershell
# 纯函数单测（无需浏览器）
node test/pure.test.js

# Chrome/Edge 兼容性冒烟测试（默认 Edge，可设 CXA_BROWSER=chrome / edge / chromium）
npm run compat

# 端到端：真实 Edge 加载扩展 + 本地 mock 站点 + 本地 mock DeepSeek API
node test/e2e.mjs
# 想看着它跑： $env:HEADED='1'; node test/e2e.mjs
# 用 Chrome 跑同一套测试： $env:CXA_BROWSER='chrome'; node test/e2e.mjs

# 端到端：真实超星结构 mock（目录 iframe + toOld + 多分页 + 四题型）
node test/e2e-real.mjs

# 端到端：目录页滚轮扫描 + 锁定全部无绿色对勾待完成章节
node test/e2e-catalog.mjs

# 构建浏览器包
npm run build:chromium
npm run build:firefox
```

e2e 会断言：只入队 1.3/1.4/1.5（跳过 1.1/1.2 已完成与 2.1 范围外）、使用 `deepseek-v4-pro` 且请求带 `response_format=json_object` 且不传 `temperature`、每章调用 1 次 DeepSeek（共 3 次）、下拉框含 `deepseek-flash` 与 `deepseek-v4-pro`、默认 `deepseek-v4-pro`、页面不存在自动提交单选框、视频播放完毕 → 章节测验 → 自动点击提交与确认弹窗 → 点击左上角「返回课程」→ 返回后重新滚轮浏览目录（3 次返回、4 次目录扫描）、本地提交答案 `{"1":"A","2":"B"}`、最终 `phase=done`；并额外验证 `deepseek-flash` 请求参数。`e2e-real.mjs` 断言真实结构：3 章、每章 4 题（单选/多选/判断/填空）、旧版 `deepseek-chat` 请求保留 `temperature=0.2` 与 JSON 输出、1.3 视频已完成时检测到「任务点已完成」并跳过播放直接点击章节测验、其余章节点击视频播放按钮、调用 `toOld` 与 `changeDisplayContent`、自然点击分页标签、模拟滚轮浏览章节与题目、点击左上角返回课程、顶层 `#popok` 确认、提交答案 `{"1":"A","2":"AC","3":"B","4":"合理膳食"}`。`e2e-catalog.mjs` 断言：默认正则 `^\d+\.\d+`，目录扫描时真实派发滚轮从顶到底再恢复原位，识别 1.1–2.4 共 9 个数字章节，排除绿色对勾的 1.1/1.2，并锁定 1.3/1.4/1.5/2.1/2.2/2.3/2.4 共 7 个待完成章节。截图输出到 `test-artifacts/`。

## 风险与边界

- 这是浏览器自动化工具，**最终是否使用、用在什么课程上由使用者自行决定**，请遵守所在平台与学校的规定。
- DeepSeek 生成的答案不保证正确；本扩展默认且固定自动提交章节测验。
- API Key 仅保存在本机扩展存储中；请勿在共享设备上保存。
