# 小咪叮 · 鲸鲸主动发消息插件

按群名 / 人名 / 备注 / wxid 或会话 ID，向指定群聊或个人主动发消息。

| 项 | 值 |
|---|---|
| 插件 ID | `xmding`（显示名「小咪叮」） |
| 作者 | atroy |
| 版本 | 2.0.5 |
| 协议 | `whale-plugin/1` · level 4（node-full，最小客户端 4.3.0） |
| 能力 | `tool.run@1`（manual）、`app.start@1` / `app.stop@1`（observe） |
| 依赖宿主能力 | contacts.list / message.send / message.sendImage / message.status / relay.* |

> v2.0.5 起，转发监听**由宿主 relay 代管**，插件自身不再用 `node:http` 监听端口，也不再读取宿主 config/token。这是从 v1.1.1（旧 Api4 自监听版）升级后的行为；升级原因是旧自监听路径在当前宿主上不再生效。

---

## 安装

从「插件市场 → 从本地安装」选择 `dist/xmding-2.0.5.zip`，然后在「已安装」卡片点「启用」并授权。

**前置条件**：宿主总开关 `features.plugins` 必须为 `true`（可用宿主自带入口 `POST /api/features {"key":"plugins","value":true}` 开启）。关闭时 4 级运行时根本不加载插件。

授权后宿主会生成 `grant.json`（`build.js --local` 会自动算好并写入），撤销授权即自动关闭 relay 监听。

<details>
<summary>本地试装（开发调试用）</summary>

```bash
node build.js --local
```

直接写入 `<WhaleGirl>/data/plugins/xmding/`：生成 `plugin.json` / `plugin.js` / `grant.json` / `data/settings.json`，并清理旧的 `flow.json` / `flow-grant.json` / `.enabled`。

</details>

---

## 外部转发（宿主 relay 代管）

```
局域网调用方 (带 x-bot-token)
       │ HTTP :8790
       ▼
[宿主 relay 监听器 0.0.0.0:8790]   ← relay.start@1 创建，随授权撤销自动关闭
       │ ① 校验 x-bot-token
       │ ② 转发 body/headers
       ▼
127.0.0.1:<server.port>/api/plugins/run
       ▼
tool.run@1 → 微信
```

插件在 `app.start@1` 里调 `relay.start@1({bind,port})` 启动监听，`app.stop@1` 调 `relay.stop@1`。**插件不再自己监听、不再读宿主 config/token**——这些全部交给宿主，升级宿主不会失效。

### 配置

在 `<WhaleGirl>/data/plugins/xmding/data/settings.json`（或构建时合并的 `settings.local.json`）里配：

```json
{ "keepNewline": true, "relayEnabled": true, "relayBind": "0.0.0.0", "relayPort": 8790 }
```

| 项 | 默认 | 说明 |
|---|---|---|
| `keepNewline` | `true` | `true`=正文换行原样传给宿主；`false`=把 `\n` 压成空格。真正换行还需宿主走前台通道，见「多行文本」 |
| `relayEnabled` | `true` | 是否开启受管转发 |
| `relayBind` | `0.0.0.0` | 绑定地址：`127.0.0.1` / `0.0.0.0` / `::1` |
| `relayPort` | `8790` | 监听端口，0–65535 |

配置在插件授权时注入；改完需重新授权或重启插件生效（可用 `action=ping` 查当前 relay 状态）。

### 调用示例

```bash
curl -s -X POST "http://<局域网IP>:8790/" \
  -H "x-bot-token: <与宿主相同的 token>" -H "Content-Type: application/json" \
  --data-binary @payload.json
# payload.json: {"capability":"tool.run@1","id":"xmding","input":{"action":"send","to":"文件传输助手","text":"你好"}}
```

- `GET /healthz` 或 `/health`：健康检查，返回监听状态与版本（**不需要** token）。
- 鉴权：宿主 relay 用 `x-bot-token` 校验，用宿主 `gateway.wechat.inboundToken` 那把 token；不匹配返回 401。
- ⚠️ 安全：`0.0.0.0` + token 意味着**能访问该端口且拿到 token 的人**都能以你的身份发消息。请仅在内网开放，不要暴露到公网；需要公网时请再套 SSH 隧道 / 反向代理 + HTTPS。

---

## 调用

新协议 `/api/plugins/run` 的请求体必须带 `capability`：

```json
{ "capability": "tool.run@1", "id": "xmding", "input": { "action": "send", "to": "久客研发中心", "text": "开会了" } }
```

本机地址 `http://127.0.0.1:8787/api/plugins/run`，认证头 `x-bot-token`（取自 `config.json` → `gateway.wechat.inboundToken`）。局域网调用请使用上面的 relay 入口。

### send · 发消息

```json
{ "capability": "tool.run@1", "id": "xmding", "input": { "action": "send", "to": "久客研发中心", "text": "开会了" } }
```

| 字段 | 说明 |
|---|---|
| `action` | `"send"`（必填，用于派发） |
| `to` | 群名 / 人名 / 备注 / wxid / `xxx@chatroom`，**必须唯一命中** |
| `chatId` | 直接给会话 ID，跳过名称匹配（最稳） |
| `text` | 正文，≤ 4000 字。**三种 delivery 都必填** |
| `chatType` | `group` / `private`，仅影响搜索范围 |
| `delivery` | `text`（默认）/ `image` / `voice` |
| `file` | 仅 `delivery: "image"` 时使用，本机**绝对路径** |
| `dryRun` | `true` = 只解析目标不发送（返回 `resolved` / `planned`，不排队） |
| `keepNewline` | 由插件 settings 控制；`false` 时把 `\n` 压成空格 |

错误码：`missing_text` / `text_too_long` / `invalid_delivery` / `missing_target` / `invalid_target` / `target_not_found` / `ambiguous_target`（带 `candidates`）/ `missing_file` / `invalid_file`。

### 多行文本

在 `text` 里直接写换行即可：

```json
{ "capability": "tool.run@1", "id": "xmding", "input": { "action": "send", "to": "文件传输助手", "text": "第一行\n第二行\n第三行" } }
```

**换行能否真正落地，取决于两个开关，缺一不可：**

1. 插件 settings `keepNewline=true`（默认）——`plugin.js:106` 只在 `keepNewline=false` 时把 `\n` 压成空格；为 `true` 时插件把 `\n` 原样传给宿主。
2. **宿主发送通道**——这是关键。宿主的后台发送器 `bridge/bg_sender.py:1462` 会把 `\n` 强制折叠成空格（`re.sub(r"[ \t]*\n[ \t\n]*", " ", ...)`），所以只要还走后台通道，单条消息里的换行一定被吃掉。只有走**前台剪贴板通道**，`\n` 才会原样粘贴进输入框，在同一个气泡内分成多行。

> 已按方案 A 关闭宿主后台发送：把 `data\config.json` 与根目录 `config.json` 的 `wechat.backgroundSend` 都改为 `false`（备份 `D:\dsh\default\config.json.bak-20261211`）。桥接真正读的是 `data\config.json`（`bridge/engine.py:63`），改完约 3 秒会打「配置已热更新」日志即生效，无需重启桥接。
>
> **代价**：这是全局开关。此后所有发给桥接的消息都走前台通道，每条会抢微信焦点、准备约 5~10 秒，发送期间不要动鼠标键盘。这是不改宿主代码前提下，单条消息内真换行的唯一路径。

特殊字符路线（U+0085 NEL 等）已实测无效——微信不把它们渲染成换行，不要再用。

**回滚**：把两份 `config.json` 的 `backgroundSend` 改回 `true`（根目录那份可直接用备份覆盖），等一条「配置已热更新」日志即恢复后台零焦点发送；此时换行会退回成空格。

### 发图片

```json
{
  "capability": "tool.run@1", "id": "xmding",
  "input": {
    "action": "send", "to": "文件传输助手", "delivery": "image",
    "file": "C:\\Users\\me\\Pictures\\chart.png", "text": "这是今天的报表"
  }
}
```

1. **`text` 仍然必填**。
2. **`file` 必须是绝对路径**（相对路径 `ENOENT`）。
3. 单张 ≤ 4 MB，常见格式（png / jpg / gif）。
4. 需 `features.stickers: true`；关闭时返回 `send_rejected`。

图片走表情包投递通道，与文字通道独立，回执终态是 **`confirmed`**。

### 发语音

```json
{
  "capability": "tool.run@1", "id": "xmding",
  "input": { "action": "send", "to": "文件传输助手", "delivery": "voice", "text": "这段话会被合成为语音发出去" }
}
```

`text` 是 TTS 朗读内容。前置条件：语音总开关 `data/voice-send.json` 的 `Enabled:true`、TTS Provider/Key、**微信主窗在前台且目标会话在前台**。语音不适合无人值守批量发送。

⚠️ 回执可能骗人：`confirmed` / `sent_unconfirmed` 只代表「交给语音工作进程并开始录音」，以微信里实际收到为准。

### status · 查回执

```json
{ "capability": "tool.run@1", "id": "xmding", "input": { "action": "status", "id": "<send 返回的 id>" } }
```

### list · 搜联系人 / 群

```json
{ "capability": "tool.run@1", "id": "xmding", "input": { "action": "list", "q": "研发", "chatType": "group" } }
```

### ping · 探活

```json
{ "capability": "tool.run@1", "id": "xmding", "input": { "action": "ping" } }
```

返回 `version` / `level` / `removed`（已移除的自监听项）/ `relay` 状态。

### curl 范例

```bash
# 纯 ASCII 可内联
curl -s -X POST "http://127.0.0.1:8787/api/plugins/run" \
  -H "x-bot-token: <token>" -H "Content-Type: application/json" \
  -d '{"capability":"tool.run@1","id":"xmding","input":{"action":"ping"}}'

# 含中文用文件传，避免编码问题（UTF-8 无 BOM）
cat > /tmp/xm.json <<'EOF'
{"capability":"tool.run@1","id":"xmding","input":{"action":"send","to":"久客研发中心","text":"开会了","dryRun":true}}
EOF
curl -s -X POST "http://127.0.0.1:8787/api/plugins/run" \
  -H "x-bot-token: <token>" -H "Content-Type: application/json" \
  --data-binary @/tmp/xm.json
```

> **Windows PowerShell 5.1**：它会剥掉内联 `-d` 两侧的引号导致 JSON 错误。用 `curl.exe --% ...`，或走文件并 `[System.IO.File]::WriteAllText(..., New-Object System.Text.UTF8Encoding($false))`（避免 BOM）。

---

## 判断发送成功

`send` 返回 `queued: true` **只代表入队**。查 `status`：

| status | 含义 |
|---|---|
| `queued` / `pending` | 已入队，桥接还没取 |
| `sending` | 桥接正在发 |
| `submitted` / `done` | 文字：**发出去了**（`confirmed: true`） |
| `confirmed` | 图片：**发出去了**（`confirmed: true`） |
| `unconfirmed` | 未确认，按策略不自动重发 |
| `failed` / `expired` / `cancelled` | 失败 / 过期 / 取消 |

`confirmed` 字段同时覆盖文字和图片终态。⚠️ 语音例外：`confirmed` 不代表录音真的发出去了。

---

## 发送链路

本插件不操作微信窗口，只把消息交给内核的主动发送队列：

```
whale.call('message.send@1') → reminders 入队 → 桥接 /api/reminders/due → 零焦点通道 → 微信
```

依赖条件：内核在线（`/healthz`）、桥接在线（`/api/status` 里 `bridge.online`）、微信窗口非最小化、`features.plugins:true`、发图片另需 `features.stickers:true`。

---

## 兼容声明

本包为 `whale-plugin/1` level 4（`node-full`），`minAppVersion: 4.3.0`，不声明兼容旧 4.x 体系的 Api4 自监听版。旧版插件（v1.1.1）的 `appEpoch:1` 声明已废弃。

不设版本上限。已在已装 2.0.4 蓝本（同协议）基础上对齐行为。

---

## 开发

```bash
node build.js           # 生成 dist/xmding-<version>.zip + 校验信息 + grant 摘要
node build.js --local   # 额外部署到本机（含 grant.json），便于回归
node verify.js          # 独立校验包结构 / 清单 / 源码 / 授权摘要
node smoke.js           # 功能回归（对运行中的内核发真实请求）
node publish.js         # 构建 → 校验 → 提交 → 推送（旧版发版脚本，需核对适配新协议）
```

`build.js` 与 `verify.js` 的 ZIP 解析是两套独立实现，避免「自己写错自己验过」。构建固定时间戳，同输入产生相同字节。

安装包根目录只含 `plugin.json` 和 `plugin.js`（zip ≤ 16 MiB，代码 ≤ 8 MiB、UTF-8、CommonJS）。`grant.json` 由 `--local` 部署时生成，不进 zip。

`smoke.js` 的 token 读取优先级：环境变量 `XMDING_TOKEN` → 参数 `--token=xxx` → WhaleGirl `config.json`。

### 发布

`publish.js` 是旧版发版脚本，新协议下请核对后再用；或手动：

```bash
git add <改动文件>
git commit -F <写好提交信息的文件>
git push origin main
```

提交信息规范：一行中文一条改动，`<M/+/-> <路径>：<说明>`。推送走内网 `http://10.0.2.15`，不推 GitHub。

---

## 安全

`node-full` + 4 级授权意味着插件以当前 Windows 用户权限执行，可访问网络、文件、系统命令与宿主 API，但受 `grant.json` 约束（approvedCalls / approvedProviders / settings）。**JavaScript 不是沙箱**。

本插件仅用宿主受管能力：`contacts.list@1` / `message.send@1` / `message.sendImage@1` / `message.status@1` / `relay.*`；不再直接 `require('whale')` 或读取宿主 config。源码 `plugin.js` 完全可读，安装前建议自行审阅。relay 入口绑定 `0.0.0.0` 时务必配合 token 与内网隔离。
