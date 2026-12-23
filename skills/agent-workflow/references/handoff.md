## 交接与接手

恢复 Comet 变更以官方状态为准。显式要求交接时只补充变更标识、未决事项和官方记录位置。

按用户要求执行 `agent-workflow handoff "实际短题"`，默认 `docs/workflow/handoff/HANDOFF_YYYYMMDD_HHmm_短题.md`，以指定路径和输出为准。核对现场、派发、验证和流程材料，当轮补齐各节。

运行 `agent-workflow validate handoff`，自定义文件附相对路径。回复附文档链接和独立代码块内的完整提示词。新会话用 `agent-workflow handoff` 读取最近提示，核对现场和下一步。

### 长任务按需取上下文

已有资料够用就跳过。Comet 变更优先用官方返回的上下文请求。普通长任务如需反复取资料，确认允许使用官方配置的知识与记忆来源后，在项目根目录执行：

```sh
agent-workflow comet task . --task "目标" --path 相对路径 --session 接收方会话标识 --context-mode snapshot --context-budget 4000
```

预算按需调整，未知路径省略 `--path`。标识按任务和接收方区分，不用凭据。仅当同一接收方仍保有上文且有新资料要查时，沿用标识改用 `incremental`。换人、交接、压缩或遗忘后重新取 `snapshot`。空输出也可能受预算限制，必要时扩大预算或查原文。返回的项目索引可能包含其他模块。按需查证，勿轮询。
