# v0.19.0 · Linux 接入官方 CUA 持久程序

在支持 CUA 预设的 DeepSeek Harness 上，每个 Agent 可以选择逐次调用 `cua`、使用 `cua_run_code` 跨调用复用应用和窗口对象，或不挂载官方桌面工具。

- `legacyTools` 默认开启。确认预设可用后，可设为 `false` 并重启，一次关闭所有 `niri_*` 和 `computer_session_*` 工具。若要恢复专用工具，设回 `true` 并重启。`readOnly` 默认仍为 `true`。
- 支持左键双击、0–5000 毫秒的单次按住时间，以及先纵后横的双轴滚动。第二步执行前检查身份、焦点、几何和只读状态。若第一步已确认而后续失败，请先观察，避免重复操作。
- 窗口级 `getState` 现在返回当前窗口边界。同尺寸读树保留宿主的坐标映射，尺寸改变后应重新截图。控件写入、重读、过期或淘汰后应获取新树。详见 [CUA 使用说明](docs/cua.md)。
- 从 0.17.0 升级还会获得可选的 KDE Plasma Wayland 窗口支持。`kdeWindows` 默认关闭。启用后须先通过门户选屏授权，窗口清单排除标记为禁止采集的目标及其临时子窗。首次裁剪或目标变化后需等待新帧。感谢 [zhdzh-good 在 PR #5 中的贡献](https://github.com/mutucun/dsh-Linux-Computer-Use/pull/5)。

## 验证范围

在 Arch Linux、DSH `0.4.1-alpha.1` 的隔离 niri 会话中，`screencopy` 和 `grim` 各通过 19 步专用工具、7 步官方程序、6 步图片回传与像素点击验收，合计 64/64 步。关闭专用工具后，两条路径均能通过 `cua_run_code` 操作 GTK 测试窗口。详见[验收记录](docs/testing.md#0190-隔离-niri-验收结果)。

图片测试使用终端授权和本地 Tesseract OCR。Web 原生授权弹窗、外部视觉模型识别、应用特有的双击手势和 KDE Plasma 6 实机仍待验证。旧版宿主仅覆盖协议、对象 API 和注册路径。

## 维护计划

如果 DeepSeek Harness 官方发布 Linux 版 Computer Use 插件，本插件将不再维护。

---

# v0.18.0

本版为 KDE Plasma Wayland 增加可选的 KWin 窗口支持，默认保持现有 portal 整屏行为。

- 显式配置 `kdeWindows: true` 后，用户通过 portal 选定显示器并授权后，KWin 只提供当前桌面、完整位于该显示器内的窗口清单、焦点与光标位置。
- 清单排除 KWin 标记为禁止采集的窗口与临时子窗，但仍把它们计入遮挡。首次窗口采集或观察到目标变化后，插件会等待新帧，等待时限为 1 秒。无法验证时间戳时停止裁剪，提示重新观察，不自动返回整屏。
- 窗口级截图复用现有 PipeWire/GStreamer 流和区域裁剪；焦点切换与输入在派发前重新核对门户会话、所属 Agent、窗口几何、焦点、遮挡及所在桌面/显示器。遮挡、其他显示器/工作区、授权撤销或几何歧义时只保留共享显示器，不猜测窗口。
- CUA 在获得授权后可列出并截图 KWin 窗口，截图 `pixelWidth`/`pixelHeight` 为实际 PNG 像素；`sendKeyEvent`/`toggleMouse` 因使用全局 AT-SPI 事件而在该模式拒绝。
- 原始 KDE/KWin 实现与窗口枚举设计来自 [zhdzh-good 的 PR #5](https://github.com/mutucun/dsh-Linux-Computer-Use/pull/5)（原提交 `e7c429d`）。本版保留其贡献与署名，适配当前架构并补充测试与验收说明。

无界面回归通过本仓库现有测试与新增的私有 D-Bus/合成 KWin 用例。**真实 KDE Plasma 6 Wayland 窗口、授权、遮挡、多显示器和缩放验收仍需在 KDE 会话手动执行（⏳）**；步骤见[测试说明](docs/testing.md#0180-kdekwin-窗口适配)。

---

# v0.17.0

减少 Wayland 原生采集和键盘输入中的重复工作，同时保留逐次窗口、焦点、权限与尺寸校验。

- 共享内存缓冲区只有在合成器发出 `wl_buffer.release` 后才复用，最多保留当前映射和一个备用映射，合计不超过 128 MiB。布局变化、失败、超时和关闭会释放其余映射。
- 新增可选 `waylandKeyboard: persistent`。在支持的 Wayland 会话中，短可打印 ASCII 文本、按键和快捷键通过私有输入助手的虚拟键盘准备并派发；默认仍使用 `wtype`。中文、长文本、自定义 `wtypeCommand` 和无法准备的按键会在派发前保留 `wtype` 路径；已派发的按键失败后不会重放。
- `computer_session_frame` 和 `computer_session_action` 的 `includeStats` 新增 `keyboardDispatches` 与 `wtypeStarts`，便于区分常驻虚拟键盘和命令行键盘路径。
- 隔离验收流程增加显式 `--keyboard-check`，默认流程不变；无界面回放增加到 9 项。

无界面回归通过 201 项 TypeScript、63 项 Python、5 项额外 Linux、9 项流程回放和两组私有协议检查。2026-12-29 在 DSH `0.4.0-alpha.3` 的隔离 niri 会话完成手动图形验收：默认 `screencopy`/`grim` 各 16 步，`--keyboard-check` 的 `screencopy`/`grim` 各 19 步，四轮均通过，最终状态均为 `{"text":"你好 sway","count":3}`，81 个安装文件与候选包逐字节一致。键盘两轮的 `keyboard-type` 和 `keyboard-clear` 分别为 `keyboardDispatches: 1/4`、`wtypeStarts: 0`；`live-batch` 均为 4 动作、2 个中间帧、0 跳帧，`live-observe` 均为 32×16 且 `verified: true`。详见[测试说明](docs/testing.md#0170-键盘复用和缓冲区)。

---

# v0.16.0

新增局部截图和实时会话选区，支持可选的变化区域提示。观察、读帧及动作可等待窗口、可见控件、画面变化或稳定。批次可通过 `expect` 验证操作结果，超时不会重放输入。默认工具数量保持不变，可通过 `sessionWaitTool` 开启独立等待工具。

---

# v0.15.0

原生 Wayland 上，CUA 输入的内部校验等待真实帧就绪并省去 PNG 编码。实时会话的前台刷新仍完整复制画面，若摘要与同一会话的前一幅图相同，可直接复用附件。每次成功输入都会生成新的帧号和快照。

在 `computer_session_action` 或 `computer_session_frame` 传入 `includeStats: true` 可查看 `batchMs`、`batchQueueMs`、`batchDispatchMs`、`batchRefreshMs` 和已确认派发的动作数。失败后先重新观察，不要重放已发出的动作。

---

# v0.14.1

修复同一应用有多个窗口时的目标选择。CUA 会排除非活动工作区，优先选择已聚焦的可见窗口。若还有多个候选，需要明确指定 `windowId`。输入仍要求目标已聚焦。

取消和超时会立即移除尚在等待的请求。已开始的操作仍由桌面队列串行完成清理。

---

# v0.14.0

本版减少实时桌面会话的重复采集和编码工作，保留逐步输入校验。现有配置可直接沿用。

- niri 的焦点时间戳、截图完成等通知不再触发采集。窗口布局变化只唤醒涉及的窗口及整屏会话。焦点切换和工作区切换仍会通知所有会话。
- 原生 Wayland 后台等待超时会保留原图和原时间。读帧或执行动作时，过期画面仍需同步复查。多个会话交替刷新时，各自复用自己的附件。
- 三步原生输入批次会完成三次采集，只对最终帧编码 PNG。每步都重新检查窗口和焦点。`grim`、X11 和 Portal 继续使用完整采集。
- `computer_session_frame` 的 `includeStats: true` 可查看采集、编码、附件保存和窗口查询耗时，以及当前会话的请求和回退次数。未提供的原生耗时显示为 `null`。

---

# v0.13.1

修复 Wayland 输入助手在安装后找不到脚本的问题。连续的指针请求和连接检查现在可以共用同一个助手，键盘输入仍通过 `wtype` 派发。

- 空闲 30 秒从请求结束时开始计算，回收不会中断正在执行的操作。
- 助手退出后，迟到的消息不会干扰新进程。身份变化或输入结果不明确时，当前操作失败，已发送的输入不会自动重试。
- 新增直接从发行包运行的无界面检查，验证助手路径、进程复用和逐次身份核对。

### 验证范围

常规回归通过 147 项 TypeScript 和 52 项 Python 测试。包内入口在私有套接字上连续完成 20 次身份检查，共启动 1 个助手，回退 0 次。

2026-12-28，在 Arch Linux、DSH `0.4.0-alpha.3` 和隔离的 niri `26.04` 会话中，强制 `screencopy` 和 `grim` 分别通过全部 14 步。两轮都使用 niri IPC，验证了中文输入、指针点击、AT-SPI 激活和实时会话点击。最终文本为 `你好 sway`，计数为 3。本轮未复测物理多屏与混合缩放。

---

# v0.13.0

提高批量操作的可靠性，减少原生采集的重复工作，并修复两个兼容性问题。

- 批量动作开始前校验整批坐标、拖拽终点、滚动量和文本限制；失败会报告步骤、阶段和已确认派发的动作数。`computer_session_frame` 的 `refresh: true` 可在失败后重新观察。
- 实时刷新在主动读帧或动作后重新计时，避免相邻重复采集。批量动作的中间帧只做一次性校验，不再保存为附件；`includeStats` 新增 `intermediateFrames` 和 `lastBatchFailure`。
- 原生截图助手在 PNG 编码前比较上一帧的原始像素摘要，未变化时跳过编码；同一个共享内存缓冲区在已释放后复用。`copy_with_damage` 仅用于后台安静刷新，超时退回完整采集。
- niri IPC 连续失败后按 250 ms 到 30 s 退避，成功完整读取后清零；事件流只用于唤醒刷新，不能绕过逐次身份、焦点和几何校验。可设 `niriEvents: false` 关闭事件流。
- 常驻 Wayland 输入助手复用连接，空闲 30 秒回收；启动失败可回退到一次型助手，已发送的输入不会重放。
- 修复 GNOME portal 的 `NotifyPointerButton` 和 `NotifyKeyboardKeysym` 参数签名：使用 `(oa{sv}iu)`，按钮与 keysym 为 int32，state 为 uint32。
- 修复 DSH 0.4 系列中官方 CUA 运行时访问 `agents` 的注入错误：在子注入中安装官方 CUA，未提供 `agents` 的旧宿主仍走传统工具路径。

无界面回归通过 135 个 TypeScript 测试和 52 个 Python 测试；原生协议和性能测量需在隔离桌面会话中另行验收。

---

# v0.12.0

修复高分辨率窗口在附件缩小后的 CUA 输入偏移。实时会话遇到跳帧或画面过旧时会先复查，发现变化就拒绝旧动作。请读取新帧后再决定下一步。

- niri 复用只读 IPC 连接。原生 Wayland 通过常驻 Python 助手按需采集，每帧通过内存管道传输。
- `waylandCapture` 默认为 `auto`。原生采集使用 `python-wayland` 和 `pycairo`，支持正常输出与嵌套 niri 使用的 `Flipped180` 垂直翻转。其他变换、部分分数缩放布局或缺少编码器时可回退到 `grim`。
- `computer_session_frame` 设置 `includeStats: true` 后返回帧龄、耗时、跳帧、附件计数以及实际采集路径。
- 可将 `niriIpc` 和 `liveAdaptiveRefresh` 设为 `false`，并设 `waylandCapture: grim`，恢复命令行采集和固定刷新间隔。过期画面保护仍生效。

在隔离的 niri 26.04 会话中，`grim` 和 `screencopy` 两条路径分别通过了窗口采集、中文输入、点击、AT-SPI 激活和实时会话测试。已目视确认 `Flipped180` 输出上的原生窗口截图方向正确。各候选包的测试范围和单次采集耗时见[验收说明](https://github.com/mutucun/dsh-Linux-Computer-Use/blob/v0.12.0/docs/testing.md)。长期性能仍需单独测量。

---

# v0.11.2

实时桌面会话现在会在空闲 30 秒后停止采集并释放名额。静止画面后台刷新时，Agent 可继续使用有效的 `frameId`。相同 PNG 可复用上一张附件，操作后仍须使用返回的新帧。

- 刷新失败时返回错误并撤销旧快照。动作批次出错后，请先确认哪些操作已生效。
- 官方 CUA、普通工具与后台采集共用队列。Portal 共享被撤销后，后台不会再次打开授权窗口。
- 只读模式下保留控件树读取，拒绝 `setValue`、`selectText`、`sendKeyEvent` 和 `toggleMouse`。
- 修正 Sway、通用 Wayland、Hyprland 和 X11 验收脚本对最后一次点击的判定。

工具名和配置项保持不变。无界面测试覆盖会话、CUA 和模拟 Portal 授权。新版图形会话的验收步骤见 [测试说明](https://github.com/mutucun/dsh-Linux-Computer-Use/blob/v0.11.2/docs/testing.md)。

---

# v0.11.1

采纳 PR #1 的滚动修复并重新打包。

- portal 使用 NotifyPointerAxisDiscrete
- KWin 6.8.80 前后步数补偿
- Input.amount 统一为 scroll pixels
- CUA 方向/轴修正与 X11 换算

---

# v0.11.0

持续帧流、会话限流和更多桌面验收。

## 新增

- `FrameStream` 单飞 latest-frame 流：丢到期 tick 计数，不堆积背压。
- `computer_session_*` 会话限流与暂停式动作批次。
- 共享验收脚本覆盖 Sway / Hyprland / X11 的 live session 流程。

---

# v0.10.2

切换到 npm Trusted Publishing（OIDC）发布，验证新的 Trusted Publisher 连接；无功能变化。

---

# v0.10.1

修复 v0.10.0 更新后 `dsh web` 启动失败的 ESM 循环依赖。

## 修复

- 将 `Input` 输入 schema 抽到 `src/input.ts`，解除 `backend.ts` ↔ `live-session.ts` 的循环导入和顶层 TDZ 求值。
- 新增 `tests/module-load.spec.ts`，用 Node 直接加载构建产物验证。

---

# v0.10.0

npm 包名改为 `dsh-linux-computer-use`，并更新插件显示名为 `Linux Computer Use`。

## 变化

- `.npm` 包名：`dsh-computer-use-archlinux` → `dsh-linux-computer-use`（旧包停止更新，留在 0.9.0）。
- `cordis.patch.yml` bundle 名、默认数据目录、文档和 release 文件名同步改名。
- locale 显示名：`Linux 桌面操控` → `Linux Computer Use`；描述补充官方 DSH cua provider 与实时桌面会话。

---

# v0.9.0

新增 Linux Skydive-style 实时桌面会话。

## 新增

- `computer_session_start`：绑定一个窗口/输出并启动 Agent-owned latest-frame session。
- `computer_session_frame`：获取该会话的最新截图。
- `computer_session_action`：在当前 frame token 上顺序执行最多 16 个动作，并返回下一帧。
- `computer_session_stop`：停止会话并释放刷新定时器。
- Frame token、Agent owner、过期时间和动作取消校验。

## 设计

- 当前实现是插件侧的实时桌面 runtime。它提供最新帧缓存和动作批处理，复用 Linux 的 Wayland、X11 与 Portal 适配器。
- DSH 宿主的 Agent loop、语音识别、实时 UI 标注仍是独立后续工作。

## 验证

- 58 个 TypeScript 测试、30 个 Python 测试、typecheck 和 lint 通过。

---

# v0.8.3

官方 CUA 适配器补全剩余四个方法。

## 变化

- `setValue`：优先 EditableText.set_text_contents，其次 Value.set_current_value。
- `selectText`：Text 接口唯一性匹配，支持 prefix/suffix 与 cursor_before/cursor_after。
- `sendKeyEvent`：AT-SPI 合成 key down/key up。
- `toggleMouse`：AT-SPI 合成鼠标按钮按下/释放（使用窗口中心点）。
- 能力声明加入这四个方法；新增 helper 与 cua-linux 单元测试。

## 验证

- 56 个 TypeScript 测试、30 个 Python 测试、typecheck、lint 通过。

---

# v0.8.2

官方 CUA 适配器补全元素级无障碍操作。

## 变化

- `getState` 返回带元素 ID 的 AT-SPI 树，支持 `listActions`、`invoke`、`performAction`。
- 支持 `relative: true` 窗口千分比坐标。
- 修复 `findApps` 的 `displayName` 字段和 `mouseMove` 的 `HoverResult` 返回结构。
- 官方 modifier 名称正确映射到 Linux 输入。

## 验证

- 55 个 TypeScript 测试、27 个 Python 测试、类型检查与 lint 通过。
- 新增官方 CuaApi facade 端到端测试和元素操作测试。

---

# v0.8.1

文档与发布流程更新，功能代码与 v0.8.0 相同。

## 变化

- 文档补充 npm 安装方式：`dsh plugin --profile web add dsh-computer-use-archlinux`。
- 新增 `.github/workflows/publish.yml`：推送 `v*` 标签时通过 npm Trusted Publishing (OIDC) 自动测试并发布，无需长期 token。
- 更新 README 与市场条目中的 Release 附件链接到 v0.8.1。

## 验证

- 沿用 v0.8.0：52 个 TypeScript 测试、27 个 Python 测试、类型检查与 lint 通过。

---

# v0.8.0

接入 DSH 官方 `@deepseek-ai/dsh-cua` provider。

## 新增

- DSH `0.3.0-rc.4` 及更高版本注册官方 `cua` provider，支持应用发现、应用选择、窗口列表、截图、激活、文本、按键、点击、移动、拖拽和滚动的统一接口。
- 保留全部 `niri_*` 工具，旧提示词继续可用。
- 官方 CUA channel 复用 Linux 的 niri、Sway、Hyprland、generic Wayland、X11 和 Portal 后端，并按 Agent 独立隔离。
- 新增 `docs/cua.md` 记录官方对象模型与 Linux 适配映射。

## 验证

- 52 个 TypeScript 测试（含 2 个官方 CUA 协议映射测试）、27 个 helper/foreign/portal Python 测试、类型检查与 lint 通过。
- 官方 CUA 包改为仅在宿主提供 0.3 服务时按需加载，旧 DSH 组合和单元测试不依赖其 peer 依赖图。

## 限制

- Linux 细粒度 `performAction`、`invoke`、`setValue` 和 `selectText` 仍优先通过 `niri_accessibility` / `niri_activate` 使用，官方 CUA 元素对象将在后续版本继续对齐。
- v0.8 目标是 DSH `0.3.0-rc.4` 版本线。旧 DSH 使用 v0.7.x。

---

# v0.7.2

修正不同 Linux 发行版的 xdg-desktop-portal RemoteDesktop 接口签名差异。

## 修复

- `NotifyPointerButton` 改用两个 `uint32` 参数，兼容 Ubuntu 及其他当前 Portal 接口实现。
- Portal 测试优先使用仓库内 introspection 夹具，避免系统 XML 版本差异导致 CI 假失败。

## 验证

- 50 个 TypeScript 测试、27 个 helper/foreign/portal Python 测试、类型检查与 lint 通过。
- v0.7.1 的功能代码不变，只有 Portal 输入协议兼容性修复和测试夹具修正。

---

# v0.7.1

仓库已迁移到 `mutucun/dsh-Linux-Computer-Use`。包名保持 `dsh-computer-use-archlinux`，用于兼容已经安装的 DSH profile。

## 变化

- 更新 `package.json` 的 repository URL、Linux 桌面描述和市场 Release 链接。
- 功能代码与 v0.7.0 相同。

## 验证

- 50 个 TypeScript 测试、27 个 helper/foreign/portal Python 测试、类型检查与 lint 已通过。
- 新包仅包含仓库元数据变化，适合直接替换现有 v0.7.0 安装。

---

# v0.7.0

扩展 Linux 桌面支持，兼容现有 DSH 0.2.2-rc.5 至 0.3.0-rc.4 版本线。

## 新增

- 通用 Wayland foreign-toplevel 适配器，支持 `wlr-foreign-toplevel-management` 的列表/聚焦与 `ext-foreign-toplevel-list` 的只读列表。缺少窗口几何时明确降级为输出截图。
- xdg-desktop-portal 适配器，支持 ScreenCast 和 RemoteDesktop 的用户授权、PipeWire 单帧 PNG、键盘/指针输入、撤销、EOF、SIGTERM、EOS 和空闲回收。
- X11 EWMH/RandR 多屏窗口归属、活动桌面与无窗口管理器回退，Xwayland 首次输入的 XTest 初始化。
- `accessibilityTargets` 独立语义目标列表，generic Wayland 没有窗口 PID 时仍可用唯一 PID/标题组合进行 AT-SPI 操作。

## 验证

- 50 个 TypeScript 测试、27 个 helper/foreign/portal Python 测试、类型检查与 lint 通过。
- 通用 Wayland 私有 Sway 验收通过：识别、聚焦、1920×1080 输出截图、中文输入、点击、AT-SPI 目标和激活，最终 count 2。
- X11 私有 Xwayland + EWMH 验收通过：识别、聚焦、1916×1051 窗口截图、中文输入、点击和 AT-SPI 激活，最终 count 2。
- GNOME/KDE 的真实系统授权窗口仍需在对应桌面手动确认，当前标记为待实测。

## 已知限制

- 通用 Wayland 协议没有可靠窗口几何，默认只能使用 `area: output`。ext foreign-toplevel 只读，不能聚焦。
- Portal 只分享用户在系统对话框选择的一个显示器，不管理应用窗口；输入需要 `readOnly: false` 和 RemoteDesktop 授权。
- X11 无窗口管理器时只能发现可见且有标题的窗口；浮动/平铺没有可移植语义。

## 升级

```sh
dsh plugin --profile web add ./dsh-computer-use-archlinux-0.7.0.tgz
```
