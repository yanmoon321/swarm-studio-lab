---
name: agent-workflow
description: 在已接入 agent-workflow 的项目中安排开发分工、复验外部交付、调整角色和模型、查询项目历史或交接未完成工作。
---

# 项目协作

用户指令和项目权限优先。执行者只处理分工，禁止再派发。Swarm 工作成员先看消息板中的目标、成员和职责，按本轮可用工具协商接口。没有实时通道时在 JSON 回执的 to 列表中点名。按验证者反馈修复，返回实测和缺口。以下仅供主会话使用。

Claude Code 主会话直接用原生 Agent 工具派出由 Claude 承担的分工，禁止再启动 claude CLI，做法见[安排开发](references/dispatch.md)的“Claude Code 主会话”。以下 delegate 用法适用于其他主会话，或 Claude 主会话委派给其他平台。

各平台的主会话判断需要子代理时，优先自行执行 `agent-workflow delegate "目标、约束和验收要求" --host <主会话所在平台>`，已授权开发加 `--write`。按角色和 swarmPlatforms 配置混合分工，用户临时指定多个执行平台时重复传 `--platform 平台名`。Swarm 自动规划、分工、沟通、验收并定向返工。等待结果并核对证据，禁止要求用户准备任务书或手动运行。无需子代理时不启动。

普通开发已选全员受限工具、角色模型和档位已明确、可写文件清楚时，可用 `--write --preset fast --isolated-tools all`，每个授权文件传一次 `--scope`。把可公开的完整目标、相对路径和必验命令写进首条任务即可。可直派给一名作者时，目标和授权清单里都明确指定的一个新模块可直接创建，不必先建空文件。新模块须能单独调用验证。已有私有需求或接口契约时用 `--context-file`，不要复制到消息板。沿用已选人数、平台和会话，不自行切换。

无启动提示时先核对未结任务。只读接手用 `agent-workflow status --pending`，首次获准开发用 `agent-workflow ensure --host <当前平台>` 同时获取分工规则，详情加 `--json`。

仅在用户指定 Comet 或续接该变更时按官方技能执行。Shape 明确确认后，普通 Native Build 需协作时由主会话在官方工作区直接执行 `agent-workflow delegate --write --comet <变更名> --session <真实会话标识> --host <当前平台>`。沿用平台与模型参数，需要独立验收加 `--review independent`。无需用户抄写目标或准备任务书。Supervisor 接管的任务不重复派发。Claude Code 主会话不走此命令派给 Claude，按官方任务领取 Build 后用原生子代理实现，再由主会话回报。

按最后一条 comet 回执继续官方 Verify。Swarm 内部通过仅交付候选。核对原请求、文档和每项证据，复用匹配的检查，补足缺口，再按官方模板回报。若待项目复查，先完成关联审查和 done，再用同一命令续交。回报异常先查官方状态，仍是同一 Build 才续交。正式退回后用同一命令续接新 Build，保持目标为空以复用可核验的分工，只派相关作者，复验全部条目。确需改动其他模块时，核实范围后加 `--replan` 重新分工。用户验收、归档和 Git 交付遵循官方技能。

只读当前操作需要的说明。下列命令均用 `agent-workflow`。

- [安排开发](references/dispatch.md) 只读直做，小改先 assess，扩围复评。大任务按完整目标派发，禁止拆小或事后补派。
- [复验外部任务](references/verification.md) 仅外部任务复验通过后用 `done`。按需返工、恢复或关闭。
- [配置角色和平台](references/configuration.md) 按需核对模型、档位和备用平台。
- [复用项目知识](references/knowledge.md) 回顾或改关键模块前查 `search`。长任务按需复用上下文。普通实质需求复验完成后用 `history add` 留档一次，Comet 沿用官方归档。关键入口改变时核对索引。
- [交接](references/handoff.md) 用户要求交接或接手时使用。
