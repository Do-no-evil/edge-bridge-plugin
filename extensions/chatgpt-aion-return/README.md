# ChatGPT Aion Bridge Return

浏览器扩展（Manifest V3）：把本机 Bridge 已确认的**任务完成回传**，投递到你明确绑定的那一条 ChatGPT 对话里。

它只做这一件事。不发任务、不选模型、不改 ChatGPT 的行为，也不读你的聊天内容——正文由 Bridge 生成，扩展只负责按 Bridge 的判定把它送进页面，并如实回报页面发生了什么。

另有一件附属的事：**把 ChatGPT 在已绑定对话里生成的文件原样交给 Bridge**（见下文「生成文件导入」）。只有 ChatGPT 调用了 `import_generated_file`、Bridge 登记了请求时才会发生，读的也只是那一条对话的消息记录（用来核对文件确实属于它）。

## 它解决的问题

ChatGPT 负责研究与复核，本机 Agent（AionUi 会话或 Multica issue）负责执行。执行完的那一轮结果要回到 ChatGPT 的那条对话里继续，才谈得上多轮。手工做这件事就是「复制结果 → 切标签页 → 粘贴 → 发送」，一轮一次。

这个扩展把那一步接过来：

- 扩展轮询本机 Bridge（`http://127.0.0.1:8766`），拿到已确认、且指向当前绑定对话的回传事件；
- 内容脚本把正文写进 ChatGPT 的输入框，按配置决定是**直接发送**还是**只填入等你确认**；
- 页面回报的结果（已发出 / 生成中退回队列 / 写不进去需人工处理 / 结果不明）逐条记进投递台账，同一事件绝不重复投递。

## 前提

需要一个在 `127.0.0.1:8766` 上提供 `/v1/*` 接口的本地 Bridge。扩展本身不含 Bridge，也不内置任何凭据。

首次使用在扩展弹窗点「连接本机 Bridge」完成授权，凭据只存在本机 `chrome.storage.local`，可随时在设置页「撤销本机授权」。

## 安装（未上架，手动加载）

1. 打开 `chrome://extensions`（Edge 为 `edge://extensions`）；
2. 打开右上角「开发者模式」；
3. 点「加载已解压的扩展程序」，选择本仓库根目录（含 `manifest.json` 的那一层）；
4. 在扩展弹窗里点「连接本机 Bridge」。

`manifest.json` 里的 `key` 字段是扩展公钥，用来固定扩展 ID（`chrome.storage.local` 里的授权、绑定缓存都挂在它下面）。不要删——删掉之后扩展会变成另一个 ID，已有授权和缓存全部失效。

## 权限与范围

| 权限 | 用途 |
| --- | --- |
| `storage` | 本机设备凭据、界面偏好、投递台账 |
| `alarms` | 轮询本机 Bridge 的定时器 |
| `scripting` | 在已打开的 ChatGPT 页签里执行投递 |
| `https://chatgpt.com/*`、`https://www.chatgpt.com/*` | 只在 ChatGPT 页面注入内容脚本 |
| `http://127.0.0.1:8766/*` | 只与本机 Bridge 通信 |

没有远程服务器，没有第三方依赖，不发任何遥测。诊断记录只写环节名、事件 ID、时间、结果码——正文、对话内容、设备凭据、标签页标题一律不写。

## 目录

```
manifest.json            MV3 清单
background/              service worker 与后台控制器
  service-worker.js      装配、消息转发、闹钟
  controller.js          状态读取、绑定变更、轮询编排
  delivery.js            单条回传的投递状态机
  tabs.js                页签通道
content/                 注入 ChatGPT 页面的内容脚本
  chatgpt-adapter.js     页面适配（找输入框、点发送、判读渲染）
  generated-file-fetch.js 生成文件原字节（只在 Bridge 登记了导入请求时运行）
  content-entry.js       与后台的消息通道
popup/                   工具栏弹窗（绑定 / 解绑 / 传附件）
settings/                设置页（授权、暂停回传、绑定管理、诊断）
shared/                  后台与扩展页面共用
  protocol.js            消息类型与回传结构校验
  bridge-client.js       访问本机 Bridge 的唯一 HTTP 客户端
  storage.js             扩展存储的唯一读写入口
  diagnostics.js         投递环节诊断
  attachment-upload.js   附件上传
return-template.mjs      回传正文模板（与 Bridge 共用同一份）
approval-complete.html/js  桥接完成提示页
```

## 生成文件导入（0.10.0 起）

ChatGPT 自己生成的文件（ImageGen 图片、Python 在 `/mnt/data` 生成的 PDF/DOCX/HTML/ZIP 等），平台不会像用户上传的附件那样给 MCP 工具注入下载地址，Bridge 也没有凭据去 OpenAI 取。唯一合法拿到原字节的地方，是你自己已登录的 ChatGPT 页面。

1. ChatGPT 调 `import_generated_file`（只传 `file_id` 或 `sandbox_path`），Bridge 登记请求；
2. 扩展在下一轮轮询（presence 心跳约 20 秒一次，闹钟每分钟一次）里 `GET /v1/generated-files/pending` 并领取；
3. 内容脚本 `content/generated-file-fetch.js` 在 ChatGPT 页面里，用页面自己下载文件时走的那组同源接口：先读这条对话的消息记录，确认文件引用出现在这条对话里；再向下载接口要原文件地址并取字节；按文件头核对类型（HTML 错误页、类型不符一律拒绝），PNG/JPEG 的宽高和消息里登记的原图尺寸对不上就判为预览图并拒绝；
4. 后台分块读走字节、核对哈希，走与「传附件」完全相同的 `/v1/transfers/*`（size + SHA-256），再把 `transfer_id` 回报给 Bridge，由 Bridge 按传输台账复核后记成 committed。

这组 `/backend-api` 接口是 ChatGPT 网页内部使用的，没有公开契约；平台改版导致取不到时，扩展会如实回报 `download_endpoint_unavailable` 等错误码，不会拿预览图顶替。

## 状态与判定的边界

- **绑定以 Bridge 为准。** 本地那副本只用于首屏渲染，每次读状态都会被 Bridge 的结果覆盖。解绑是用户的最终决定，任何心跳或轮询都不会把它复活。
- **结果不明的事件不自动重发。** 只由用户在弹窗里确认后重排——一条消息没送出去却留下要人工清理的记录，比漏投更糟。
- **送达 ≠ 回复。** 回复由页面上真实渲染出来的轮次证明，不由输入框清空推断。

## 版本

当前 `0.10.1`。
