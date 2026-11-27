# Changelog

## 0.1.0

### English

**Added**

- Capture: one transcript note per workspace per calendar day, appended live as the conversation proceeds. Records the user's prompt and the assistant's visible reply; deliberately excludes reasoning, tool calls and tool output.
- Recall: per-turn retrieval against Basic Memory, injected ahead of the reply through `@fgfg163/dsh-prompt-slot`'s `request` channel, so the block neither breaks the provider cache nor grows the session history.
- `dsh/index.md`, maintained once per workspace-day, linking each day's notes.
- `<private>` redaction and secret-looking JSON key redaction before anything leaves the process.
- Fail-open writes and retrievals: a dead server costs one turn's capture or recall, never the conversation.

**Notes**

- `capture` and `recall` are independent config blocks, so a machine can write without reading or read without writing.
- Recall excludes `transcript` notes by default. `bm_search` ranks notes rather than lines, so a busy day's transcript outranks short decision notes on keyword density and floods the prompt. The daily notes remain searchable by hand.

### 中文

**新增**

- 采集：每个工作区每个自然日一个会话笔记，随对话实时追加。记录用户提问与助手可见回复；有意排除思考过程、工具调用与工具输出。
- 召回：每轮对 Basic Memory 检索，经 `@fgfg163/dsh-prompt-slot` 的 `request` 通道注入到回复之前，既不破坏上下文缓存，也不增长会话历史。
- `dsh/index.md`，每个工作区每天维护一次，链接当天的笔记。
- 离开进程前对 `<private>` 区间与形似密钥的 JSON 键做脱敏。
- 写入与检索均失败开放：服务端挂掉只损失当轮的采集或召回，不影响对话。

**注意**

- `capture` 与 `recall` 是独立配置块，一台机器可以只写不读或只读不写。
- 召回默认排除 `transcript` 笔记。`bm_search` 按笔记粒度排序，一天的流水笔记在关键词密度上会压过简短的决策笔记并淹没 prompt。流水笔记仍可手工检索。
