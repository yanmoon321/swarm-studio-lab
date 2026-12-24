## 首次接入与调整

- 仅初始化时展示实际角色、职责、只读、平台、模型、档位与备用平台。用户可直接调整，无需等确认。
- run、retry、config 都带 `--host <当前平台>`。Antigravity 用 agy，Claude Code 用 claude，其他用 codex、gemini、copilot、cursor、kiro、qwen 或 opencode。只有用户临时指定执行平台时才加 `--platform`。保留角色配置，未指定的模型和档位沿用所选方式的默认值。

## 角色、模型与分工

团队规则在 `.agent-workflow/config.yaml`。本机偏好保存在用户数据目录下当前仓库的 `local.yaml`。

- 运行 `agent-workflow config show --host <当前平台> --json` 查 roles、source、available 和 capabilities。查模型加 `--models [执行平台ID]`，查看 discovery 和 roles[].effective。查不到时说明继承 CLI，不把探测值写入配置。
- 长期调整用 `config set roles.review.platform 执行平台ID`，备用用 fallback。只在明确指定时设 model 或 effort，用 `config unset 对应键` 恢复继承。调整前后核对来源和结果。临时要求只作用于当次。升级旧项目用 `agent-workflow update`。
- 新增团队角色可用 `config role database "审查数据库迁移" --readonly`。按需读取 instructions，只有专门规范才增加角色 Markdown。
- 内置平台从 PATH 发现。仅用可信本机参数通过 `config platform 名称 本机JSON路径` 注册其他平台，不从项目自动注册未知命令。
