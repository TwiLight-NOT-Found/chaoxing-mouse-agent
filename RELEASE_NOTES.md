# Chaoxing Mouse Agent v0.1.8

## 下载（三个版本）

| 浏览器 | 资产 | 安装方式 |
|---|---|---|
| Chrome 116+ | `chaoxing-mouse-agent-0.1.8-chrome.zip` | 解压后打开 `chrome://extensions`，开启开发者模式，点击“加载已解压的扩展程序”选择解压目录 |
| Edge 116+ | `chaoxing-mouse-agent-0.1.8-edge.zip` | 解压后打开 `edge://extensions`，开启开发人员模式，点击“加载解压缩的扩展”选择解压目录 |
| Firefox 142+ | `chaoxing-mouse-agent-0.1.8-signed.xpi` | 已通过 AMO 签名，在 `about:addons` 齿轮菜单选择“从文件安装附加组件” |

## SHA256 校验

```text
fc6d5160cc0926e14fc5c69e63a9e857c266a312f40f7908460dc76628834cef  chaoxing-mouse-agent-0.1.8-chrome.zip
fc6d5160cc0926e14fc5c69e63a9e857c266a312f40f7908460dc76628834cef  chaoxing-mouse-agent-0.1.8-edge.zip
d57af05ab9f03467a226a978ca647ad74db80750d47ef192d34b6e5838a2a969  chaoxing-mouse-agent-0.1.8-signed.xpi
```

Windows 校验示例：

```powershell
Get-FileHash -Algorithm SHA256 .\chaoxing-mouse-agent-0.1.8-chrome.zip
Get-FileHash -Algorithm SHA256 .\chaoxing-mouse-agent-0.1.8-edge.zip
Get-FileHash -Algorithm SHA256 .\chaoxing-mouse-agent-0.1.8-signed.xpi
```

## 本版更新

- **PPT 自动浏览**：跨多层 iframe 识别 `ananas/modules/ppt/`、`insertdoc-online-ppt`、`#panView`，虚拟鼠标悬停在 PPT 内容区上方，派发滚轮从顶部逐步滚动到底部，再等待任务点“已完成”标记后才进入章节测验。
- **定时启停**：侧栏新增“定时启动 / 定时停止 / 启用定时启停”，后台使用 `chrome.alarms` / `browser.alarms` 注册一次性闹钟；支持跨午夜时间窗、保存时位于时间窗内立即启动、浏览器重启后重新布防。
- **修复停止消息过滤**：扩展页面（侧栏/扩展标签页）发出的停止消息不再被旧课程标签页过滤逻辑误忽略。
- 其余保留：目录页滚轮逐屏扫描、待完成章节锁定、自然鼠标移动与平滑点击、视频播放等待、章节测验自动作答提交、确认弹窗、返回课程循环；DeepSeek `deepseek-v4-pro` / `deepseek-flash` 支持。
- Chrome / Edge 116+ 与 Firefox 142+ Manifest V3 适配；Chrome Side Panel、Edge 侧边栏、Firefox Sidebar 统一面板。

## 验证

- `npm test`（纯函数单测）通过
- `npm run e2e` / `npm run e2e:real` / `npm run e2e:catalog` / `npm run e2e:ppt` 通过
- Firefox `web-ext lint`：0 errors / 0 warnings / 0 notices
- Firefox AMO unlisted 签名成功
