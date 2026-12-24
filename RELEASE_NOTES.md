# Chaoxing Mouse Agent v0.1.7

## 下载（三个版本）

| 浏览器 | 资产 | 安装方式 |
|---|---|---|
| Chrome | `chaoxing-mouse-agent-0.1.7-chrome.zip` | 解压后打开 `chrome://extensions`，开启开发者模式，点击“加载已解压的扩展程序”选择解压目录 |
| Edge | `chaoxing-mouse-agent-0.1.7-edge.zip` | 解压后打开 `edge://extensions`，开启开发人员模式，点击“加载解压缩的扩展”选择解压目录 |
| Firefox 142+ | `chaoxing-mouse-agent-0.1.7-signed.xpi` | 已通过 AMO 签名，在 `about:addons` 齿轮菜单选择“从文件安装附加组件” |

## SHA256 校验

```text
047fd67db357792b7a63ad0489c85e6d517cb06fc47b8b5814b165cd1bada0b2  chaoxing-mouse-agent-0.1.7-chrome.zip
047fd67db357792b7a63ad0489c85e6d517cb06fc47b8b5814b165cd1bada0b2  chaoxing-mouse-agent-0.1.7-edge.zip
29a0066e8eec757d3c272c147974d2ff197968c4873160893f23bf2c49931093  chaoxing-mouse-agent-0.1.7-signed.xpi
```

Windows 校验示例：

```powershell
Get-FileHash -Algorithm SHA256 .\chaoxing-mouse-agent-0.1.7-chrome.zip
Get-FileHash -Algorithm SHA256 .\chaoxing-mouse-agent-0.1.7-edge.zip
Get-FileHash -Algorithm SHA256 .\chaoxing-mouse-agent-0.1.7-signed.xpi
```

## 本版更新

- Chrome / Edge 116+ 与 Firefox 142+ Manifest V3 适配。
- Chrome Side Panel、Edge 侧边栏与 Firefox Sidebar 统一面板。
- 目录扫描自动滚轮、未完成章节锁定、视频播放/章节测验/返回课程完整循环。
- DeepSeek `deepseek-v4-pro` 与 `deepseek-flash` 模型支持。
- 默认自动提交、任务点完成状态识别与自然鼠标点击。
