# Oh-My-BBFF
DSH 原生的 subagent 和 team 回答的是“agent 能不能管理团队”。Oh-My-BBFF 则回答的是“agent 应该怎样管理团队”。

[English](https://github.com/BB-84C/Oh-My-BBFF/blob/main/README.md) | [简体中文](https://github.com/BB-84C/Oh-My-BBFF/blob/main/README.zh-CN.md)

![Oh-My-BBFF 字标](https://raw.githubusercontent.com/BB-84C/Oh-My-BBFF/main/docs/media/wordmark.png)

构建团队门槛很低，但将其运行得井井有条是一门手艺。Oh-My-BBFF 将一套成熟的团队管理模式转化为可复制的规范，确保每一个新的会话都能以同样成熟的方法起步。任何人都能开一家公司招人干活，但不是每个人都能建立起一套运行良好的组织架构。

[![观看 2 分钟 Oh-My-BBFF 介绍视频](https://raw.githubusercontent.com/BB-84C/Oh-My-BBFF/main/docs/media/video-poster.png)](https://www.bilibili.com/video/BV1DKsJ6TE49/)

▶ 在 B 站观看 2 分钟介绍视频：[bilibili.com/video/BV1DKsJ6TE49](https://www.bilibili.com/video/BV1DKsJ6TE49/)

## Lead 如何管理团队

### Lead 负责指挥与规划，而不执行具体工作
Lead 负责拆解任务、分配角色、下达简报、审查成果并向你汇报，它本身不执行具体操作。

![Lead 规划任务并向团队下达简报](https://raw.githubusercontent.com/BB-84C/Oh-My-BBFF/main/docs/media/lead-planning.gif)

### Lead 知人善任
内置角色受 [oh-my-opencode](https://github.com/code-yeongyu/oh-my-opencode) 与 [oh-my-opencode-slim](https://github.com/alvinunreal/oh-my-opencode-slim) 启发。其中 explorer、librarian、oracle、designer、fixer 沿用了这套角色分工，Oh-My-BBFF 另外加入了 writer 与 laborer。Lead 清楚每种角色适合做什么。每种角色都配备了明确的简报，规定了何时使用、交付物是什么以及工作边界，权限在工具级别强制执行（如 explorer 和 oracle 无法写入文件）。每种角色的模型档位取自你在 DSH 中已配置的模型，并附有使用说明（例如 `deepseek-v4.1-flash`, `gpt-6.1-sol`, `claude-opus-5-5`, `gemini-4-argon-high`）。Lead 明确选择模型，从不自动切换。你可以在 BBFF 设置面板中编辑角色、提示词与档位，无需重启，且修改会被记录。

例如，当 oracle 角色由一个倾向过度防御的模型担任时，Lead 会识别其行为，并在将结果传递给 fixer 之前对其发现进行甄别，剔除那些低收益的过度防御性意见，而不是不加过滤地直接转发。

![BBFF 设置中的角色与模型配置](https://raw.githubusercontent.com/BB-84C/Oh-My-BBFF/main/docs/media/role-model.gif)

### Lead 看得见每个成员在做什么
Lead 通过花名册查看每位成员的角色、模型、运行状态、上下文占用及最后一份汇报。它还会查看成员最近的工具调用与输出记录，及时发现陷入死循环或因命令卡死而无法回复的成员。Lead 清楚每个成员知道什么，因此能下达更好的简报。

![活动监控：Lead 及时发现卡住的成员](https://raw.githubusercontent.com/BB-84C/Oh-My-BBFF/main/docs/media/activity.gif)

### 团队随项目演进
Lead 维护核心岗位（负责长期职责，如游戏团队中的架构、引擎、关卡）并调度外包 agent 处理特定任务，这些外包 agent 可重复用于后续跟进工作。Lead 还会压缩成员的上下文、更换成员的模型（从下一次运行生效）或重新绑定角色，让团队随项目进度保持精简与高效。

![Lead 压缩上下文并重新绑定角色](https://raw.githubusercontent.com/BB-84C/Oh-My-BBFF/main/docs/media/context-rebinding.gif)

## 高效团队必备的其他能力

### 记忆系统（Memory）
两种模式（全量注入 vs 路由检索）：全量注入将所有记忆保持在上下文，路由检索则在每一轮注入与近期对话匹配的文件（以索引和工具作为兜底）。Dreaming Resident 是一个专属会话，它会审阅对话并重写、合并或归档记忆条目，而不是单纯追加。每一次变更都会存档并可还原，不产生变更的审阅是常态，且仅主会话写入。记忆预算是上下文窗口的共享份额（默认 10%），由真实 Tokenizer 计算。

![记忆卡片](https://raw.githubusercontent.com/BB-84C/Oh-My-BBFF/main/docs/media/memory-card.png)

![Dreaming Resident 卡片](https://raw.githubusercontent.com/BB-84C/Oh-My-BBFF/main/docs/media/dreaming-card.png)

### Superpowers
基于方法论的技能库：brainstorming, writing-plans, test-driven-development, systematic-debugging, verification-before-completion, independent-review, bbff-team-leading, bbff-team-member。

![方法论技能与完成前的证据检查](https://raw.githubusercontent.com/BB-84C/Oh-My-BBFF/main/docs/media/superpowers.gif)

## 一切最终都回到人身上
BBFF 面板可从对话标签栏的 **BBFF** 标签页（窄窗口下收在 **···** 更多视图菜单中）或右侧边栏点击 **+** 新建标签页后的起始页 **BBFF** 卡片打开，提供清晰的团队状态与进度视图。卡片包括已暴露的技能、工具与 MCP 服务，目标与目标历史，以及团队、团队任务、待决策收件箱、模型待办、记忆、BBFF Dreaming 和团队汇报。左侧边栏的 **BBFF 设置** 先显示最重要的几项。笔记不会被注入给模型。UI 遵循 DSH 的语言设置，新增一种语言只需复制一个文件。

![BBFF 状态面板中的团队卡片](https://raw.githubusercontent.com/BB-84C/Oh-My-BBFF/main/docs/media/team-card.png)

![BBFF 面板中的团队卡片与团队任务](https://raw.githubusercontent.com/BB-84C/Oh-My-BBFF/main/docs/media/panel-team-tasks.png)

## 家族系列插件

| 包名 | 功能说明 |
|---|---|
| `oh-my-bbff` | 家族总包（`1.1.0`），一步安装 Widgets、Team、Memory 和 Superpowers。 |
| `oh-my-bbff-widgets` | 家族根插件，提供 BBFF 状态面板及可停靠卡片、BBFF 设置与笔记功能。 |
| `oh-my-bbff-team` | 团队管理、角色体系、Lead 工具、团队任务板与待决策收件箱。 |
| `oh-my-bbff-memory` | 记忆路由与 Dreaming Resident。 |
| `oh-my-bbff-superpowers` | 面向团队的八项方法论技能。 |
| `oh-my-bbff-sdk` | 供第三方扩展接入家族的公开契约库。 |
| `oh-my-bbff-hub` | 可选的 Windows、Linux 与 macOS 多实例托管服务，负责多 profile 进程管理、工作区归属与设备配对。 |
| `oh-my-bbff-hub-admin` | 可选且可移除的本地管理 MCP 插件，仅用于 Hub 的纯净逃生舱 profile。 |

`oh-my-bbff`（`1.1.0`）是整套插件的总包，安装它会一次装好 `oh-my-bbff-widgets`、`oh-my-bbff-team`、`oh-my-bbff-memory` 和 `oh-my-bbff-superpowers`。`oh-my-bbff-sdk` 仅供第三方插件开发者使用，普通用户无需安装。`oh-my-bbff-hub` 与 `oh-my-bbff-hub-admin` 是总包之外的独立可选包。`oh-my-bbff-scope` 已在 `1.1.0` 退役，从 `1.0.4` 升级 `oh-my-bbff` 时会自动从当前 profile 移除。

![Oh-My-BBFF 家族：Widgets 是家族根插件，Team、Memory 与 Superpowers 通过 SDK 契约接入](https://raw.githubusercontent.com/BB-84C/Oh-My-BBFF/main/docs/media/family-diagram.svg)

## Oh-My-BBFF Hub

DeepSeek Harness 按 **profile**（而非按工作区）加载插件、工具与 MCP 服务。
**Oh-My-BBFF Hub**（`oh-my-bbff-hub`，可选，支持 Windows、Linux 与 macOS）在同一个 DSH 主目录下把多个 profile 作为独立进程并行托管，并将每个工作区分配给指定的 profile，让每个工作区只加载它需要的工具。
其余所有 Oh-My-BBFF 插件都可以**不装 Hub**，直接在单个 profile 里运行，给不想折腾多实例的用户保留省心路线。

### 一张图看懂 Hub

可以把 Hub 理解成 `profiles × workspaces`：

```text
Hub 控制台 (默认 http://127.0.0.1:3079)
 ├── 工作 profile A (独立 DSH 进程) ──► 归属它的工作区 (只加载 Profile A 的插件、工具与 MCP)
 ├── 工作 profile B (独立 DSH 进程) ──► 归属它的工作区 (只加载 Profile B 的插件、工具与 MCP)
 ├── 逃生舱 Escape hatch (独立进程) ──► 纯净原版 DSH + 1 个可移除的 Hub 管理工具 (随时用于排障修复)
 └── Dreaming (只在唯一一个 profile 运行) ──► 在 Hub 页面查看状态并管理设置
```

- **一个控制台页面（`http://127.0.0.1:3079`）管全局。** 在网页里创建 profile（从已有 profile、纯净 DSH 或纯净 DSH + BBFF 起步），并在创建时直接绑定目录（**Add a folder** 添加新目录，或 **Bring an existing workspace** 从原 profile 迁入已有工作区）。可从 **Locally available plugins** 本地已有插件列表或通过 npm 包名、`file:` 地址安装插件，每次变更前都会先展示审查预览（运行中的实例支持时热生效，已停止的 profile 则在下次启动时生效）。支持审查模板同步更新（列出 **Add**、**Update**、**Removed from base**，同时保留该 profile 自己额外安装的插件）、修改显示名称（内部 profile ID 保持不变）、将不再使用的 profile 移入可恢复区域、启停实例、查看并配置 Dreaming、配对或吊销设备，以及声明访问地址。多个工作 profile 通过文件锁安全共享同一个 DSH 主目录下的会话记录、Markdown 记忆、笔记和团队配置。
- **常备纯净逃生舱，Dreaming 只在一个 profile 中运行。** 逃生舱是一个保持原版 DSH 的独立实例（仅附带可随时移除的 `oh-my-bbff-hub-admin` 本地管理 MCP），即使某个工作 profile 的插件配置出问题，也随时能打开逃生舱修复。Dreaming 始终只在唯一一个 profile 中运行（选 **Keep my current Web** 时留在原有的 `web` profile，选 **Copy my Web, then reset it** 或 **Start with clean DSH + BBFF** 时运行在模板 profile，不会在复制出的各个 profile 里重复跑），你可以在 Hub 页面查看状态并管理设置。
- **不接管你的网络。** Hub 默认只监听本机 `127.0.0.1`，绝不改动你的网络路由、防火墙或反向代理。你可以按自己的习惯通过 Tailscale、局域网、自有反向代理暴露访问，或者完全只在本机使用，只需在 **Connections** 卡片里声明你实际使用的访问地址即可。完全不装 Tailscale 也能正常使用。
- **命令行只有四个子命令。** 日常终端操作只有 `dsh bbff-hub setup`、`dsh bbff-hub status`、`dsh bbff-hub pair` 和 `dsh bbff-hub uninstall`。设备配对码只能在本机命令行签发，手机或远程浏览器配对成功后长期有效，直到你在 Hub 页面手动点击 **Revoke** 吊销。

### 用 Hub 还是不用 Hub

| | 不用 Hub（省心路线） | 使用 Hub（`oh-my-bbff-hub`） |
|---|---|---|
| **你能获得什么** | Widgets、Team、Memory、Dreaming 和 Superpowers 全部功能，在单个 DSH profile 与单个进程内开箱即用。 | `oh-my-bbff` 全部功能，外加 `profiles × workspaces` 按工作区隔离工具与 MCP、插件变更影响预览与热生效、在 Hub 页面查看并管理只在唯一一个 profile 中运行的 Dreaming、纯净逃生舱，以及手机与多设备配对。 |
| **代价** | 没有按工作区隔离作用域。所有工作区的所有会话都会加载该 profile 里安装的每一个插件、工具和 MCP 服务，部分工作区的上下文会被毫不相干的工具与 MCP 占用。 | 每个运行中的 profile 都是独立 DSH 进程（同时跑多个 profile 时占用更多内存），且需要 **Windows、Linux 或 macOS**。系统要求见下文。 |
| **折腾程度** | 直接把 `oh-my-bbff` 装进现有 profile 即可，无需重启 DSH，无需额外后台服务，支持 DSH 运行的所有操作系统。 | 初次接入需先停一次 DSH，运行 `dsh bbff-hub setup`，在 Hub 页面完成 profile 初始化与工作区分配。 |

## 安装

需要 DeepSeek Harness `0.2.2-rc.2` 或更新版本，以及 `pnpm`。已在 `0.2.2-rc.2` 和当前发行版 `0.2.2-rc.5` 上测试。DSH 使用 `pnpm` 安装插件，因此 DSH 运行时的 `PATH` 中必须能找到 `pnpm`。如果终端里执行 `pnpm -v` 报错，请先运行 `npm install -g pnpm`，再重启 DSH。

### 快速上手：不用 Hub（单 profile 省心路线，全平台）

下面四种方式任选其一，都会把整套家族总包（`oh-my-bbff`）装进单个 profile。包含 Dreaming Resident 在内的所有功能都在这一个 DSH 进程中运行，安装后无需重启 DSH。

**1. 包名安装（推荐）**
- 在 DSH Web 界面中，进入 **插件（Plugins） → 添加插件（Add plugin）**，输入 `oh-my-bbff`，点击 **安装（Install）** 后再点击 **立即启用（Enable now）**。
- 在终端中：
  ```bash
  dsh plugin --profile web add oh-my-bbff
  ```

**2. GitHub 仓库**
- 在 **添加插件（Add plugin）** 中输入 `https://github.com/BB-84C/Oh-My-BBFF`，点击 **安装（Install）** 后再点击 **立即启用（Enable now）**。或在终端中：
  ```bash
  dsh plugin --profile web add https://github.com/BB-84C/Oh-My-BBFF
  ```

**3. 发现页（Discover 插件市场索引）**
1. 在 **插件（Plugins） → 实验性插件（Experimental plugins）** 中开启 **自定义插件索引（Custom plugin indexes）**，插件页会出现 **发现（Discover）** 标签页。
2. 在 **发现 → 添加索引源（Add index source）** 中粘贴 `https://raw.githubusercontent.com/BB-84C/Oh-My-BBFF/main/plugin-index.json`。
3. 安装 **oh-my-bbff**，再到 **已安装（Installed） → 已安装插件（Installed plugins）** 中开启它。

**4. 本地克隆**
```bash
git clone https://github.com/BB-84C/Oh-My-BBFF.git
dsh plugin --profile web add "file:/克隆目录的绝对路径/Oh-My-BBFF"
```
请保留 `file:` 前缀。Windows 上写成 `file:D:\path\to\Oh-My-BBFF` 这样的形式。直接填写目录路径会以开发链接模式安装，需要先在克隆目录里运行 `pnpm install`。

**单独安装某个模块。** 每个模块也可以单独安装：用包名（`oh-my-bbff-widgets`、`oh-my-bbff-team`、`oh-my-bbff-memory`、`oh-my-bbff-superpowers`），用带路径的 GitHub 地址（`https://github.com/BB-84C/Oh-My-BBFF#path:packages/oh-my-bbff-widgets`），或用本地克隆（`file:<克隆目录>/packages/oh-my-bbff-widgets`）。请先装 `oh-my-bbff-widgets`，它是家族根插件。总包和单独安装二选一，不要混用。

**首次使用：**
1. 选择一个工作区目录（全新安装的 DSH 默认未选择工作区）。
2. 在对话中开启 **Agent Teams**，然后再招募核心岗位成员。
3. 从对话标签栏的 **BBFF** 标签页（窄窗口下位于 **···** 更多视图菜单）或右侧边栏 **+** 起始页中的 **BBFF** 卡片打开 BBFF 面板，并在左侧边栏打开 **BBFF 设置**。

### 快速上手：使用 Hub（Windows、Linux 与 macOS）

需要 **Windows**、**Linux** 或 **macOS**，以及 DeepSeek Harness `0.2.2-rc.2` 或更新版本。请按所用 DSH 版本的要求安装 Node.js（`oh-my-bbff-hub` 自身需要 Node.js 22+）。Hub 已搭配 DeepSeek Harness `0.2.2-rc.2` 和 `0.2.2-rc.5` 测试，包含 Ubuntu 24.04（systemd 255）环境。

在 **Linux** 上，需要通过 npm 安装的 DSH、已启用 lingering（`loginctl enable-linger $USER`）的 **systemd 254 或更新版本**用户级管理器，且 `DSH_HOME` 位于本地 ext4、XFS、Btrfs、ZFS 或 F2FS 文件系统上。`setup` 会在安装任何内容前先检查这些条件。对于旧版 systemd（例如 Ubuntu 22.04 或 Debian 12 的默认版本），请改用上方的不用 Hub 省心路线。在 Linux 上停止某个 profile 时，从该 profile 的 DSH 会话中启动的进程会一并停止。

在 **macOS** 上，需要搭载 Apple 芯片的 Mac、macOS 15 或更新版本以及 Node.js 24.9 或更新版本。已在 macOS 15.8 和 26.5 上使用 Node 24 和 25 与 DeepSeek Harness `0.2.2-rc.5` 测试。Intel Mac 未测试。登录桌面后，在终端中运行 `setup`。

Hub 0.8.13 在启动或重启 profile 前会检查合并后的模型配置，拒绝会让默认模型或 Dreaming 模型缺少提供方的变更。

这段两分钟的无声演示带你完成 Hub 设置。

https://github.com/user-attachments/assets/48cf5702-d9c0-4074-8b23-ef69053bed26

[English](https://github.com/user-attachments/assets/04a0ce0b-c820-4afd-8464-616a04a168eb) · [下载 MP4](https://github.com/BB-84C/Oh-My-BBFF/releases/download/v1.1.0/hub-bootstrap-zh.mp4)

1. 将 Hub 命令包安装到专用的 `bbff-hub` 命令 profile 中（`bbff-hub` 仅用于分发命令行指令，请勿往里面安装业务插件）：
   ```bash
   dsh plugin --profile bbff-hub add oh-my-bbff-hub
   ```
2. 停止当前正在运行的 DSH 进程（以及任何会自动拉起它的启动器），然后运行：
   ```bash
   dsh bbff-hub setup
   ```
   `setup` 会注册当前 Windows 用户的计划任务。在 Linux 上会安装 systemd 用户服务。在 macOS 上则为当前用户安装后台服务。如果检测到仍有其他 DSH 进程存活或目标端口被占用，它会拒绝启动。
3. 在 **60 秒内**打开终端打印出的一次性完整登录链接（默认本机地址为 `http://127.0.0.1:3079`）。后续在本机访问时，直接打开 `http://127.0.0.1:3079` 点击 **Continue** 即可。切勿把登录链接或配对码粘贴到日志或聊天记录中。
4. 在 Hub 页面的首次引导中选择三种初始化方案之一：
   - **Keep my current Web**（默认）：原封不动保留现有 `web` profile 并将其设为模板，同时新增一个独立的纯净逃生舱。
   - **Copy my Web, then reset it**：把现有 `web` 配置复制为模板，再将 `web` 重置为纯净逃生舱（支持一键 **Undo** 还原）。
   - **Start with clean DSH + BBFF**：新建预装好 `oh-my-bbff` 的模板与独立纯净逃生舱，原有 `web` 保持不动。
   执行完整切换后，Hub 页面会自动重连（小型配置约 20 秒）。
5. 在 **Profiles → Create a profile** 中填写名称并选择起步模板，可在同一步直接配置工作区（**Add a folder** 为该 profile 绑定新目录，或 **Bring an existing workspace** 从当前所属 profile 迁入已有工作区）。需要补充插件时可从 **Locally available plugins** 或输入 npm 包名、`file:` 地址添加（每次都会先展示审查预览，处于停止状态的 profile 会在下次启动时应用），随后直接点击 **Start** 与 **Open** 即可使用——选择 **Keep my current Web** 后无需额外的切换步骤。
6. 日常管理命令：
   ```bash
   dsh bbff-hub status
   dsh bbff-hub pair "My phone"
   dsh bbff-hub uninstall
   ```
   `uninstall` 会停止受管进程并移除计划任务或用户服务，同时完整保留所有 DSH 会话、工作区与配置数据。`$DSH_HOME/hub.config.json` 可选配置、平滑升级与故障恢复说明详见 [Hub 文档](https://github.com/BB-84C/Oh-My-BBFF/blob/main/packages/oh-my-bbff-hub/README.md) 与 [Hub 恢复指南](https://github.com/BB-84C/Oh-My-BBFF/blob/main/packages/oh-my-bbff-hub/docs/RECOVERY.md)。

## 兼容性与已知限制
最低支持 DSH `0.2.2-rc.2`。已在 `0.2.2-rc.2` 和 `0.2.2-rc.5` 上测试。详见 [docs/KNOWN-LIMITATIONS.md](https://github.com/BB-84C/Oh-My-BBFF/blob/main/docs/KNOWN-LIMITATIONS.md)。

## 致谢
感谢以下项目、作者及所有贡献者。Oh-My-BBFF 在许多地方沿用并学习了它们的精神——从角色分工与权限边界，到有纪律的规划、调试与基于证据的验证。内置角色受 [oh-my-opencode](https://github.com/code-yeongyu/oh-my-opencode) 与 [oh-my-opencode-slim](https://github.com/alvinunreal/oh-my-opencode-slim) 启发：

- [oh-my-opencode-slim](https://github.com/alvinunreal/oh-my-opencode-slim) — 作者 Alvin（[@alvinunreal](https://github.com/alvinunreal)）
- [Superpowers](https://github.com/obra/superpowers) — 作者 Jesse Vincent（[@obra](https://github.com/obra)）
- **[GaugeForge PTE LTD](https://gauge-forge.com/)** — 提供技术资源支持

改编自 Superpowers 的技能文本及其 MIT 许可声明见 [THIRD_PARTY_NOTICES.md](https://github.com/BB-84C/Oh-My-BBFF/blob/main/THIRD_PARTY_NOTICES.md)。

## 许可证
MIT, Copyright (c) 2026 Siyu Cheng.
