# 开发分工

已有 Comet 变更先读官方状态。Supervisor 分配的子任务沿用其工作树、依赖、复验与恢复，不再用 run、retry 或 done 管同一项。宿主 Hook 要求任务书时，引用官方材料并写清本次范围，保留权限检查。普通任务不因安装了 Comet 而启动变更。

先查实现。按工作量派发，按独立成果拆分。统一八种语言的同一词条可一起验证。改一处权限判断可直做，需复测允许与拒绝。重写单个解析器也可能需要派发。不要仅凭文件数、行数或技术名称判断。

### 小改直做

首次业务写入前自行登记，编号从启动或写入提示取。无 Hook 同样判断。流程材料可先写。

```sh
agent-workflow assess <会话编号> direct "更新确认按钮" "同步按钮文案和悬停样式" "同一组件可在已有页面一次核对" src/label.json src/button.css
```

范围内可连续编辑。扩围用 `extend` 替代 `direct`，保留目标原文，列新增文件、工作及共同验证理由。新请求重判，续做沿用原范围。达到验收项阈值或文件达阈值且跨目录时，在理由写明“不可拆分：实际关联和共同验证方式”，或转派。

用户明确要求主会话实现、流程指定身份或没有可用平台时说明真实原因。工作扩大应派发剩余部分，不因方便、耦合或派发失败擅自接管。禁止虚构依据、改运行记录、换工具或用 Shell 绕过。

### Claude Code 主会话

由 Claude 承担的分工直接用原生 Agent 工具，沿用当前会话的登录、权限和进度显示。`delegate`、`swarm`、`run` 会拒绝在 Claude Code 会话里再启动 claude CLI。

- 调研派 Explore，无需任务书。
- 实现先按 `agent-workflow template TASK` 写任务书，再派 general-purpose，提示词单列“任务书：docs/workflow/tasks/名称.md”。文件不重叠的任务在同一条消息并行派发。
- 验收另派 Explore，单列“角色：review”和同一任务书。实现者不验收自己的改动。主会话核对证据，按失败项让原子代理返工。

角色配置或用户指定了其他平台时，才按下节用 `delegate --platform <平台名> --host claude`。规划和验收默认跟随该平台，原生子代理的进度不显示在 Swarm 面板。

### 主会话自动委派

各平台的主会话需要子代理时，优先自行执行 `agent-workflow delegate "完整目标、上下文、授权边界、验收要求" --host <主会话所在平台>`。只读保持默认，用户已授权开发则加 `--write`。按用户指定的模型和档位传 `--model ID --effort 档位`。禁止让用户写任务书、列路径或运行命令。目标中保留用户限制，不传凭据。

`--host` 标识发起协作的助手。例如 Codex 传 `--host codex`，Antigravity 传 `--host agy`。规划和只读调查用 research，开发用 build，复验用 review。工作成员按相应角色的 swarmPlatforms 列表轮换，未设置时沿用角色平台。保留用户指定的宿主、平台和授权边界，不因探测到某个 CLI 就把任务发给它。

用户临时指定多个平台合作时，在同一次委派中传 `--platform claude --platform codex`。若指定由 Gemini 验收，附加 `--platform verifier=gemini`。混合时 `--model` 和 `--effort` 只发给主执行平台，其他平台按对应角色配置或 CLI 默认值运行。需要跨平台关联审查的任务仍按项目要求收尾。

同一目标一次委派，不另开原生子代理或重复派发。Swarm 自行查项目、拆分、沟通、执行和复验。主会话等到进程结束，核对验证者证据与实际交付。已完成的回执不用重复 done。标记待复查时，由主会话继续按项目规则做关联审查，使用回执的 swarm: 引用。中断先查消息和现有改动。

### Swarm 不可用、角色配置不兼容或指定常规流程时

按 `agent-workflow template TASK` 写目标、背景、范围与禁区、验收、自测和证据。高耦合工作归同一人，共享文件指定唯一负责人。独立项先全部启动再收取，依赖公共协议先复验协议。

外部派发和 check-task 默认达到 8 个不同 A 编号或 10 个范围条目时提醒，含引用文档。只有达到显式配置的阈值才须在本任务书写明“拆分：本组负责转换，公共类型由接口组交付”或“不可拆分：定义与引用须同步改名”。

### 启动与收取

满足用户和角色的平台、模型、档位及只读要求。原生不符用合规外部 CLI，均不可用时说明限制。发现 CLI 不代表账户可用。

- **原生子代理**可写或权限未知时单列“任务书：docs/workflow/tasks/名称.md”，非默认角色另列“角色：角色名”。默认实现角色为 build。通用工具自称只读也需要任务书。Hook 只检查当前调用。宿主允许时可在同工作区独立并行，通过宿主等待、反馈和返工，无需外部编号。
- **外部 CLI** 直接 run，无需 assess。并行写入先查 `git worktree list`，每份任务书在各自工作树逐行声明 `负责路径：src/list/`。有完整基线并获准创建时可用 `agent-workflow worktree <独立分支> <可用目录> HEAD`，核对配置与文件。不为并行提交未跟踪文件。原生与外部写入分开工作树或串行。

```sh
agent-workflow run build docs/workflow/tasks/list.md ../export/docs/workflow/tasks/export.md --host <当前平台> --wait
agent-workflow run research a.md b.md --host <当前平台> --wait
```

同角色只读任务可共用工作树。不同角色可分别启动。支持后台运行时可省略 `--wait`，再按编号用 `agent-workflow wait 编号` 取报告。


run、retry、config 都传 `--host <当前平台>`。仅用户临时指定执行平台时加 `--platform`。外部任务用 `--wait` 时保留原进程，每 20 分钟看一次运行检查。
