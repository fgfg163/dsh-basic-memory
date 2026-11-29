# @fgfg163/dsh-basic-memory

> **⚠️ 作者已放弃使用 dsh-basic-memory，本仓库代码仅供参考。**

[DeepSeek Harness](https://github.com/deepseek-ai/dsh) 上的 [Basic Memory](https://basicmemory.com) 采集与召回：每个工作区每天一个会话笔记，边说边写；外加每轮从知识库召回并注入。

> English: [README.md](README.md)

## 为什么要有它

Basic Memory 官方提供 Claude Code、Codex、Pi、OpenClaw、Hermes 的集成，**没有一个是 DSH 插件**：

- **OpenClaw 插件**有真正的 `autoCapture`，但它绑在 OpenClaw 的 `memory` 槽位上。
- **Claude Code / Codex 钩子**（`bm install …`）只往本地 inbox 写生命周期信封——事件名、session id、cwd。官方文档明说信封「不是转录，也不是知识图谱笔记」。装了它不等于有对话记忆。
- **MCP**（`@deepseek-ai/dsh-mcp-client`）只把 `bm_*` 工具交给 agent，**没人调用就不写**。

这个插件补上 DSH 缺的两半：自己监听会话事件写入，以及每轮检索注入。

## 记什么

| 记录 | 不记录 |
|---|---|
| 用户提问，每轮一条 | 模型思考过程（reasoning） |
| 助手可见回复，每轮一条 | 工具调用与工具输出 |
| | 被注入的上下文块（记忆召回、系统提醒） |

思考过程和工具流量占了转录的绝大部分，却是事后检索最没用的部分。那些在 DSH 自己的会话日志里存着全量。

## 笔记结构

```
dsh/index.md                        一行一天，链到当天的笔记
dsh/2026-11-27-e-gem12-dsh.md       当天、该工作区
```

每行带本地时间和说话人：

```markdown
- 22:48 **主人**：base memory 能不能自动记录？
- 22:48 **小灵助手**：可以，但现在这套接法不会……
```

笔记只追加、不重写。当天第一次写入时创建，创建返回的 checksum 让后续每次追加都以插件上次见到的版本为条件。

## 召回

每轮取用户提问作为查询，把最相关的命中注入到回复之前。

**默认排除 transcript 笔记。** `bm_search` 按**笔记**粒度排序：一天的流水笔记有一百多行，在关键词密度上会压过三行的决策笔记，然后整篇被拖进 prompt。在真实知识库上实测，查「记忆插件怎么做召回」时 transcript 笔记排第一。排除之后召回才有用——流水笔记仍可手工检索，只是不参与自动注入。想放宽或收紧就改 `recall.excludeTypes`。

注入块走 `@fgfg163/dsh-prompt-slot` 的 `request` 通道，追加在 system prompt 之外，且不写进会话日志。缺这个插件时召回保持关闭（`recall.withoutSlot: "off"`）：另外两条路分别是每轮重建 system prompt（会让 DeepSeek 的上下文缓存失效）和每轮往历史里塞一条常驻 `user/message`，默认都不划算。

## 配置

全部字段可在插件设置页热改，无需重启：

| 字段 | 默认 | 含义 |
|---|---|---|
| `url` | `http://100.120.120.160:8765/mcp` | Basic Memory MCP 端点 |
| `project` | `main` | 目标项目 |
| `timeoutMs` | `15000` | 单次请求超时 |
| `capture.enabled` | `true` | 采集总开关 |
| `capture.captureUser` | `true` | 记录提问 |
| `capture.captureAssistant` | `true` | 记录回复 |
| `capture.maxChars` | `600` | 单行字符上限 |
| `capture.flushDelayMs` | `1200` | 一轮结束后延迟写入 |
| `capture.maintainIndex` | `true` | 维护 `dsh/index.md` |
| `recall.enabled` | `false` | 召回总开关 |
| `recall.limit` | `5` | 向服务端要的条数 |
| `recall.maxChars` | `3000` | 整块上限 |
| `recall.entryMaxChars` | `500` | 单条上限 |
| `recall.minQueryChars` | `8` | 短于此不召回 |
| `recall.excludeTypes` | `transcript` | 不参与召回的笔记类型 |
| `recall.placement` | `after` | 注入在提问之前还是之后 |

`capture` 与 `recall` 是两个独立的块，所以一台机器可以只写不读，或只读不写。

## 隐私

- `<private>…</private>` 区间在离开进程前替换为 `[REDACTED]`。
- 匹配 `password`、`secret`、`token`、`api_key`、`authorization`、`credential` 的 JSON 键替换为 `[REDACTED_SECRET]`。
- 对应块关闭时不采集、不召回。

## 失败行为

两半都是失败开放、发出即忘，与 Basic Memory 自己的钩子一致。连不上、服务慢、笔记格式异常都不该打断对话，所以每次写入与检索都有包裹，错误只记一条日志然后丢弃。写入按会话串行，两轮不会交错追加到同一笔记。

## 安装

```bash
# 在 DSH profile 目录下
pnpm add @fgfg163/dsh-basic-memory
```

bundle 通过 `cordis.patch.yml` 自行注册。装完重启宿主。

Basic Memory 必须通过 **streamable-http** 传输可达。官方镜像默认是 `--transport sse`，DSH 不支持：

```bash
docker run -d --name basic-memory -p 8765:8000 \
  -v /path/to/data:/app/data \
  ghcr.io/basicmachines-co/basic-memory:latest \
  mcp --transport streamable-http --host 0.0.0.0 --port 8000
```

## 测试

```bash
node test/unit.mjs          # 采集：路径、slug、脱敏、frontmatter
node test/recall.mjs        # 召回：解析、过滤、块合成
node test/integration.mjs   # 用真实服务端驱动 apply()
```

集成测试写进 `dsh/` 下一个一次性工作区 slug，断言四件事：两轮都落库、注入块没落库、思考过程没落库、frontmatter 只出现一次。

## 两半各自的坑

要扩展这个插件的话，两个数据结构陷阱值得知道，都是踩出来的：

- `user/message.content` 是**parts 数组**，不是字符串。直接字符串化得到 `"[object Object]"`，脱敏后变成空串，于是每条提问都被静默丢弃。
- 用 `output_format: "json"` 时，`bm_search` 把 JSON 文档放在回复的**文本部分**；`structuredContent.result` 里是同一份数据已经渲染成列表的样子。只读结构化字段会让每次查询都像「什么都没匹配到」。

另外 `bm_edit` 的 `isError` 不是可靠的成败信号：成功的追加和 `NOT_FOUND` **都返回 `isError: true`**。要看回复文本的前缀来分支。

## 许可

Apache-2.0
