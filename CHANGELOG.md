# 变更日志

按版本倒序。每版都经过 `pnpm typecheck`、`pnpm lint`、`pnpm test`、`pnpm test:helper`。

## 0.19.0

- 支持由 Agent 预设选择官方 `cua` 或 `cua_run_code`，也可不挂载。`cua_run_code` 使用官方独立运行时，可跨调用保存应用和窗口对象。
- 新增 `legacyTools`，默认 `true`。关闭时不注册 `niri_*`、`computer_session_*` 及可选等待工具。默认只读保持不变。
- 修复左键双击、按住时间和水平滚动量丢失的问题。第二步前复核目标并检查取消与只读状态。对不支持的位移、指针修饰键、元素坐标、HTML 和扩展树选项返回明确错误。
- 窗口级 `getState` 返回选中窗口的真实边界，按单次请求和部署上限限制控件遍历。控件操作与后端共用归属、有效期、淘汰和写入失效检查。修正 `getActionSchema` 返回值和无障碍能力列表。
- 中英文 README 补充维护计划。如果 DeepSeek Harness 官方发布 Linux 版 Computer Use 插件，本插件将不再维护。
- 验收脚本分别校验 CUA 服务名和实际桌面类型，保留旧宿主的判定。`screencopy` 与 `grim` 共六轮 64 步通过，详见[隔离 niri 验收结果](docs/testing.md#0190-隔离-niri-验收结果)。

## 0.18.0

- KWin 明确排除采集的窗口及临时子窗不再列为目标，遮挡判定仍保留。首次窗口裁剪或检测到目标变化后等待时间戳有效的新帧，并在等待结束时重新核实目标。超时不返回窗口图像。
- 在 KDE Plasma Wayland 增加可选的 `kdeWindows: true`（默认 `false`）：用户在 portal 对话框选定显示器并授权后，才通过 KWin D-Bus 查询当前桌面、完整位于所选显示器的窗口、焦点和光标；支持窗口级截图、焦点切换和受限输入。
- KWin 窗口只属于当前门户授权 Agent；默认不枚举窗口，不启动时探测，不缓存窗口状态用于输入授权。快照与实时帧绑定门户会话、显示器/桌面/活动、几何、焦点和遮挡状态，撤销、重新选屏、遮挡或歧义时拒绝旧操作并保留整屏行为。
- 复用现有 GStreamer 区域裁剪与逻辑坐标换算；CUA 截图使用实际 PNG 像素尺寸，KWin 窗口模式下拒绝未绑定窗口的全局 AT-SPI `sendKeyEvent`/`toggleMouse`。保留既有 niri/Sway/Hyprland/generic/X11/Portal 路径。
- KDE/KWin 原始设计来自 [zhdzh-good 的 PR #5](https://github.com/mutucun/dsh-Linux-Computer-Use/pull/5)（原提交 `e7c429d`），保留原作者署名；本版适配 0.17.0 架构并补充自动化测试与手动验收说明。

## 0.17.0

- 新增可选 `waylandKeyboard: persistent`：在支持的 Wayland 会话中复用私有输入助手的虚拟键盘处理短可打印 ASCII 文本、按键和快捷键；默认仍为 `wtype`。非 ASCII、长文本、自定义 `wtypeCommand` 和不支持的按键在派发前回退，已派发的按键失败后不会重放。`includeStats` 增加 `keyboardDispatches` 和 `wtypeStarts`。
- 原生 screencopy 的共享内存映射只有在收到 `wl_buffer.release` 后才会复用，最多保留两块映射且合计不超过 128 MiB；失败、布局变化、超时和关闭会释放资源。
- 隔离验收流程增加显式 `--keyboard-check`；无界面回放扩展到 9 项，新增键盘输入、清空和计数检查。

## 0.16.0

- 增加窗口、AT-SPI 控件、画面变化和稳定等待，支持取消、时限和批次结果验证。
- 新增逻辑坐标 `region` 与存储图片坐标 `changedRegions`。按会话选用原生分块摘要，其他路径保守返回整幅变化范围。

## 0.15.0

- CUA 原生输入复用逐帧校验，显式截图仍返回完整图像。
- 前台强制复制后可在编码前比较原始摘要。输入完成后相同画面可复用当前会话的附件，帧号和一次性快照照常更新。
- 动作和读帧均支持 `includeStats`，增加整批耗时、排队、派发、刷新时间和批次状态。

## 0.14.1

- CUA 窗口列表和状态查询共同核对工作区与输出。未指定窗口时优先选唯一可见的焦点窗口，歧义时要求指定窗口 ID。
- 排队期间取消或超时会立即释放名额。运行中的操作在清理完成后才交给下一项。

## 0.14.0

- niri 按窗口过滤刷新提示，合并连续事件，为事件流握手设置超时。前台读取和输入仍会复查待更新的画面。
- Wayland 实时采集按会话复用附件。等待画面变化超时不再立刻重采，也不会延长旧快照的有效期。连续三次超时后在下一轮主动复制。
- 原生批量输入的中间帧等待采集成功并校验窗口，省去 PNG 编码。普通截图、最终观测和兼容路径仍返回完整图像。
- `includeStats` 增加各阶段耗时、缓冲区复用、跳过编码、空闲等待、事件唤醒、助手启动、请求与回退计数。

## 0.13.1

- 修正安装包内常驻输入助手的定位，避免每次检查都重新启动单次助手。
- 开始请求时取消空闲计时，结束后重新计时。旧进程的退出事件不再影响新进程。
- 正确识别助手的身份变化错误，核验每次回复并在回退前重查只读状态。

## 0.13.0

- 批量动作预检全部参数，失败时报告步骤、阶段和已确认的派发数；`computer_session_frame` 可在失败后用 `refresh: true` 重新观察。
- 主动刷新重新计时，中间帧不再保存为附件；`includeStats` 增加 `intermediateFrames` 和 `lastBatchFailure`。
- 原生采集在 PNG 编码前比较原始像素摘要，复用已释放的共享内存缓冲区；`copy_with_damage` 仅用于后台采集，超时回退完整采集。niri 支持事件流唤醒和 IPC 退避重连；常驻 Wayland 输入助手空闲回收且不重放输入。
- 修复 GNOME portal 输入 D-Bus 签名 `(oa{sv}iu)`；修复 DSH 0.4 官方 CUA 的 `agents` 注入。新增 `niriEvents` 配置。

## 0.12.0

- 官方 CUA 直接使用宿主换算好的窗口坐标。内部输入校验保留新截图和一次性快照，省去重复附件保存。
- 实时帧过期或错过刷新时先复查。画面变化会拒绝旧动作。静止时降低采集频率，`computer_session_frame` 可选 `includeStats`。
- niri 通过持久 Unix 套接字查询最新状态，断线时按整轮回退。Wayland 可通过常驻助手和共享内存采集，支持 `grim` 回退。
- 原生采集支持嵌套 niri 的 `Flipped180` 输出，保持窗口逻辑区域不变，并在编码时合并输出翻转与缓冲区的 `Y_INVERT` 标记。
- 新增 `niriIpc`、`waylandCapture`、`liveMaxFrameAgeMs`、`liveAdaptiveRefresh`。隔离 Sway 验收可通过 `--capture` 指定采集实现。

## 0.11.2

- 实时会话空闲 30 秒后自动回收，停止、到期和卸载都会取消采集并释放快照。
- 静止画面在后台刷新时可保留有效的 `frameId` 并复用图片附件，每次采集仍签发新快照。画面或窗口变化、执行输入、采集失败后，旧帧失效。
- 普通工具、实时刷新与官方 CUA 共用桌面队列。后台刷新只使用原 Portal 授权，支持取消待执行的 CUA 请求。
- 补齐四项 AT-SPI 写操作的只读检查，统一四种桌面验收的三次输入判定。

## 0.11.1

- 采纳 PR #1 的滚动修复：Portal `NotifyPointerAxisDiscrete` 离散滚轮、KWin 6.8.80 前后步数补偿、`Input.amount` 统一 scroll pixels（100 = 一行）、CUA `deltaLines` 方向/轴修正、X11 步数换算。

## 0.11.0

- 新增 `FrameStream` 单飞持续帧流：最新帧、`droppedFrames` 背压计数、`pause()/resume()` 避免自动刷新与动作批次争用 snapshot。
- 会话限流：总 session、每 Agent session、每分钟 start 与 action 批次。
- 可靠性回归：多显示器缩放/旋转坐标、窗口移动后旧快照失效、帧 token 过期拒绝。
- 共享验收脚本 `sway-acceptance.mjs` 增加 computer_session_* 全流程，覆盖 Sway / Hyprland / X11。
- 新增 `docs/skydive-host.md`：语音输入、连续 Agent loop、Web UI 标注的宿主集成边界。

## 0.10.2

- 切换到 npm Trusted Publishing（OIDC）发布，移除 `NPM_TOKEN` 认证；用于验证新的 Trusted Publisher 连接，无功能变化。

## 0.10.1

- 修复 ESM 循环依赖：`live-session.ts` 顶层读取 `Input` 导致 dsh 启动时出现 TDZ 错误。将 `Input` schema 移到 `src/input.ts`，`backend.ts` 重新导出；新增 `tests/module-load.spec.ts` 回归测试。

## 0.10.0

- npm 包名改为 `dsh-linux-computer-use`（原 `dsh-computer-use-archlinux`）。
- 更新 locale `meta.title` 显示名为 `Linux Computer Use`，描述补充官方 DSH cua provider 与实时桌面会话。

## 0.9.0

- 新增 Linux Skydive-style runtime：`computer_session_start`、`computer_session_frame`、`computer_session_action`、`computer_session_stop`。
- 每个会话按 Agent 隔离，只保留最新 frame，动作批次顺序执行，frame token 过期、会话超时和 stop 都会阻止旧坐标继续输入。
- 复用现有 Wayland、X11、Portal、snapshotId 和输入清理机制。

## 0.8.3

- 官方 CUA 适配器补全剩余四个方法：`setValue`（EditableText/Value）、`selectText`（Text, prefix/suffix, cursor_before/cursor_after）、`sendKeyEvent` 和 `toggleMouse`（AT-SPI 合成事件）。
- 能力声明加入 `setValue`、`selectText`、`sendKeyEvent`、`toggleMouse`。

## 0.8.2

- 官方 CUA 适配器补全元素级操作：`getState` 返回带元素 ID 的 AT-SPI 树，并支持 `listActions`、`invoke`、`performAction`。
- 支持 `relative: true` 窗口千分比坐标，以及官方 modifier 名称映射。
- 修复 `findApps` 返回 `displayName` 字段；`mouseMove` 返回官方 `HoverResult`。

## 0.8.1

- 文档补充 npm 安装方式：`dsh plugin --profile web add dsh-computer-use-archlinux`。
- 新增 GitHub Actions Trusted Publishing 工作流（`.github/workflows/publish.yml`），推送 `v*` 标签时通过 OIDC 自动测试并发布到 npm。
- 功能代码与 v0.8.0 相同。

## 0.8.0

- 接入 DSH 官方 `@deepseek-ai/dsh-cua` provider，提供 Linux App/Window 对象和 `cua` 工具，同时保留 `niri_*` 兼容工具。
- 复用现有 Wayland、X11、Portal 和 AT-SPI 适配器，加入 Agent 级 CUA channel 和官方生命周期。


## 0.7.2

- 修正 xdg-desktop-portal RemoteDesktop 的 `NotifyPointerButton` 参数签名，兼容 Ubuntu 等使用两个 `uint32` 参数的实现。
- Portal D-Bus 测试夹具改为优先使用仓库内接口定义，避免不同发行版接口 XML 版本差异影响 CI。

## 0.7.1

- 仓库重命名为 `mutucun/dsh-Linux-Computer-Use`，包名保持 `dsh-computer-use-archlinux` 以兼容现有 profile。
- 更新 package repository 元数据和市场 Release 链接，功能代码不变。

## 0.7.0

- 扩展到通用 Linux 桌面路径：X11 EWMH/RandR 多屏、通用 Wayland foreign-toplevel、xdg-desktop-portal ScreenCast/RemoteDesktop。
- 新增门户用户授权、PipeWire 截帧、输入会话撤销/EOF/EOS/超时回收。
- Xwayland 首次 XTest 输入增加零位移初始化，避免首字丢失。
- 通用 Wayland 在缺少窗口几何时降级为输出截图，并通过独立 AT-SPI PID/标题目标继续语义激活。

## 0.6.1

- `engines.dsh` 与 `peerDependencies` 改为显式预发布分支范围，避免 pnpm/npm 默认 semver 排除 `0.3.0-rc.1`。

## 0.6.0

- 兼容 DSH `0.3.0-rc.1`：放宽 `engines.dsh` 与 `peerDependencies` 范围；移除对内部子路径 `@deepseek-ai/dsh-computer-use/brand` 的依赖。

## 0.5.2

- 验收脚本改为路径自推导与解释器自动挑选，补「隔离验收的复现」文档。

## 0.5.1

- 修复 `desktop`/`compositor` 的 `auto` 探测忽略显式配置（`waylandDisplay`、`display`、`socketPath`）的问题。
- 新增 CI（GitHub Actions）与变更日志。

## 0.5.0

- 新增 X11 后端：`xdotool` 枚举与 XTest 输入、`import` 截图、`xprop` 读窗口属性、`xrandr` 取输出几何。
- 新增 `desktop`、`display` 与 X11 命令配置；`auto` 优先 Wayland，否则用 `DISPLAY`。
- X11 隔离会话（headless Sway + Xwayland）全流程验收通过。

## 0.4.0

- 抽出 `Desktop` 接缝：截图、指针、键盘、无障碍与窗口动作统一，`backend.ts` 只保留快照、校验、队列与附件。
- Wayland 成为接缝的一个实现，合成器差异下沉到 `WindowLayer`。
- 新增 `docs/architecture.md`。

## 0.3.4 / 0.3.3 / 0.3.2

- 0.3.2：支持 Hyprland 0.57 的 Lua dispatcher；修正 Hyprland 输出缩放（`monitors` 报物理尺寸）。
- 0.3.3：Hyprland 隔离链路验收通过，记录 AT-SPI 在隔离会话中的启动方式。
- 0.3.4：明确上游只支持 niri，本项目是多合成器扩展而非等价移植。

## 0.3.1

- 修复键盘首字丢失：`wtype` 建键位表后合成器异步应用，首个按键常被丢弃，加入 `keyboardSettleMs`（默认 150 ms）。
- 修复缺少 UTF-8 locale 时非 ASCII 输入静默失败：透传 `LANG`/`LC_ALL`/`LC_CTYPE`，都缺失时补 `LC_CTYPE=C.UTF-8`。
- 修复 Sway 工作区名与 `output` 字段解析、工作区激活判定。

## 0.3.0

- 抽出窗口层接缝，新增 Sway 与 Hyprland 后端。
- 新增 `compositor`、`swayCommand`、`hyprctlCommand`。

## 0.2.0

- `pythonCommand` 默认改为 `auto`：自动准备 `python-wayland` 虚拟环境，首次启动需联网。
- 新增 `autoProvision`、`dataDir`、`pipIndexUrl`、`provisionTimeoutMs`。

## 0.1.0

- 首个预览版：niri 后端，六个原生工具，默认只读。
