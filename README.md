# Swarm Studio Lab

在终端提出需求，让本机已登录的 Codex、Claude Code、Gemini CLI 等编程助手分工开发，再由另一名助手独立验收。

你可以在本地面板查看每个成员的进度、消息和代码改动，随时暂停任务或补充要求。

## 启动面板

准备 Git、Node.js（推荐 24，含 npm）和稳定版 Rust。Windows 使用 MSVC 时还需要 C++ 构建工具和 Windows SDK。

```sh
git clone https://github.com/yanmoon321/swarm-studio-lab.git
cd swarm-studio-lab
npm ci --ignore-scripts
npm --prefix web ci
npm run build:studio
npm run studio
```

打开终端输出的本机地址。没有任务时会显示演示，不消耗模型额度。下次启动只需运行 `npm run studio`。

## 试一次只读协作

以 Codex CLI 为例。登录后，进入 **你自己的 Git 项目**。下面假设它和 `swarm-studio-lab` 放在同一个父目录下。

```sh
# 首次接入，写入协作指引和配置
node ../swarm-studio-lab/scripts/standalone.mjs init --host codex

# 发起只读任务，回到面板查看结果
node ../swarm-studio-lab/scripts/standalone.mjs delegate "梳理项目的启动流程和测试命令，标出对应文件" --host codex
```

实际任务会使用已登录账号的额度。`delegate` 默认只读。需要修改代码时加 `--write`，验收通过后写回项目，不自动提交。

## 在 Claude Code 里使用

用 `init --host claude` 接入后，直接在会话里提需求。由 Claude 承担的分工使用原生子代理，不会再启动一个 `claude` CLI，进度显示在当前会话而不是本地面板。

需要其他平台协作时加 `--platform`，例如 `delegate "目标" --platform codex --host claude`，规划和验收也会交给该平台。

## 配合 Comet

已内置 [Comet](https://github.com/rpamis/comet)，用 `node ../swarm-studio-lab/scripts/standalone.mjs comet <命令>` 调用。需求在 Comet 中确认后，可把普通 Native Build 交给 Swarm：

```sh
node ../swarm-studio-lab/scripts/standalone.mjs delegate --write --comet <变更名> --session <会话标识> --host codex
```

Swarm 只交付候选改动，最终验收和归档仍按 Comet 官方流程进行。

## 测试

```sh
npm test             # 命令行与路由，不调用模型
npm run test:swarm   # Rust 调度器
```

[配置示例](templates/config.yaml) · [MIT 许可证](LICENSE)
