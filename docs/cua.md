# 官方 CUA 适配

本社区插件从 v0.8 起接入 `@deepseek-ai/dsh-cua`。v0.19.0 支持宿主按 Agent 预设选择官方工具，Linux 桌面仍由本插件提供。

## 工具选择

`legacyTools` 由 Linux 插件配置，默认 `true`。改为 `false` 并重启后，`niri_*` 与 `computer_session_*` 全部关闭，即使 `sessionWaitTool: true` 也不例外。该设置不会为 Agent 自动开启官方工具。需要实时会话、窗口布局或独立 AT-SPI 目标时，请保留专用工具。

带 `@deepseek-ai/dsh-tool-cua` 的宿主由 Agent 预设决定工具可见性。下面的 `exposedTool` 属于预设里的 `tool-cua` 条目。

| 预设选择 | 此 Agent 获得的官方工具 |
| --- | --- |
| `exposedTool: cua` | `cua`，每次提交一个方法及其参数 |
| `exposedTool: cua_run_code` 或使用该条目的默认值 | `cua_run_code`，使用 DSH 提供的独立程序运行时 |
| 预设不加载该条目 | 两个官方工具均不挂载。若同时关闭 `legacyTools`，该 Agent 没有桌面工具 |

DSH 管理应用授权、操作日志、程序环境与隔离。以下两段可在同一 Agent 的两次 `cua_run_code` 调用中执行。先确认列表里有名为 `DSH Niri Fixture` 的测试应用，只为这个应用授权。

```js
var matches = await cua.findApps('DSH Niri Fixture')
if (matches.length !== 1) throw Error('Expected one fixture app')
var app = await cua.getApp(matches[0].id)
var windows = (await app.getWindows()).filter(w => w.title === 'DSH Niri Fixture' && w.isOnScreen)
if (windows.length !== 1) throw Error('Expected one visible fixture window')
var win = await app.getWindow(windows[0].windowId)
inspect(win.windowId)
```

```js
inspect(await win.getAccessibilityTree({ maxElements: 64, maxDepth: 8 }))
```

换到另一个 Agent 或释放程序环境后需重新选择应用和窗口。程序保留变量不会延长控件快照的有效期。

```text
cua.listApps()
  -> Linux app identity
cua.getApp(appId)
  -> app.getWindows()
  -> window.getScreenshot()
  -> window.getAccessibilityTree()
  -> window.click() / typeText() / pressKey() / scroll() / drag()
```

## Linux 映射

- v0.12.0 起，官方 CUA 宿主已把模型图像上的坐标换算成窗口逻辑坐标。插件按窗口尺寸进行边界检查并加上窗口偏移，覆盖点击、移动、滚动和拖动的起终点。普通 `niri_input` 仍按存储图片尺寸换算。
- CUA 输入前仍采集并复查窗口身份、焦点和几何，内部快照只记录所需的尺寸和状态。该步骤不向附件库重复提交图像。
- niri、Sway、Hyprland 使用已有窗口层和原生 Wayland 输入。
- 通用 Wayland 使用 foreign-toplevel。缺少窗口矩形时，请用 `niri_capture` 显式指定 `area: output`。官方 CUA 窗口截图不会自动扩大到整个屏幕。
- X11 使用 EWMH/RandR、XTest 和 ImageMagick `import`。
- Portal 使用 ScreenCast/RemoteDesktop 和 PipeWire。第一次屏幕或输入请求由系统弹出授权。
- KDE Plasma Wayland 显式使用 `kdeWindows: true` 并完成门户选屏后，CUA 的 `listWindows` 能看到当前桌面中完整位于所选显示器的 KWin 窗口；窗口截图的 `pixelWidth`/`pixelHeight` 取实际 PNG 像素，`bounds` 仍使用逻辑窗口坐标。窗口级 CUA 输入要求目标聚焦且无遮挡；`sendKeyEvent` 和 `toggleMouse` 在该 KDE 窗口模式下会拒绝，以免绕过窗口绑定使用全局 AT-SPI 事件。AT-SPI 目标选择与动作仍沿用既有的 `accessibilityTargets` 路径。
- AT-SPI 元素操作仍复用 Linux helper。generic Wayland 没有 PID 时使用唯一的 PID/标题目标列表。

## 兼容和生命周期

插件检查 `agents`、`userQuestions` 和官方 CUA 包。支持预设的宿主无需预先提供共享 `ptcRuntime`。旧版宿主具备共享 PTC 服务时沿用原始工具注册方式。缺少官方服务时默认仅启用专用工具，若 `legacyTools: false` 则启动报错。每条 CUA 通道有独立的快照所有者，关闭通道时清理该所有者的快照和门户会话。

从 v0.11.2 起，CUA 请求与原生工具、实时帧刷新共用桌面队列。取消信号覆盖排队和执行阶段。`readOnly` 开启时可以读取无障碍树，`setValue`、`selectText`、`sendKeyEvent` 和 `toggleMouse` 等写操作会被拒绝。关闭 `accessibility` 也会停用这些辅助操作。

### 窗口、坐标与控件

- `listWindows` 返回应用的窗口清单。窗口级 `getState` 只报告目标窗口及其逻辑边界。宿主在窗口尺寸未变时保留最新截图的像素映射。检测到尺寸变化后需重新截图，旧像素坐标会触发 `SCREENSHOT_REQUIRED`。使用 `normalized: true` 时，每轴取 0–999 的整数千分比，先读取窗口状态。
- `getState` 的 `maxElements` 和 `maxDepth` 是本次遍历上限，受 `maxTreeNodes` 与 `maxTreeDepth` 限制。当前只提供标准树，请省略 `showDiff`、`details` 和 `includeMenus`，设为 `true` 会收到错误。
- 控件 ID 如 `e1` 仅在对应的快照中有意义。`listActions` 可重复读取。新一轮读取同一应用的状态会替换原树，即使读取失败也要重新获取。过期、缓存淘汰、窗口身份变化、输入或控件写入都会使旧引用失效。写入结果不明时先观察，避免重复执行。
- 通用 Wayland 和 Portal 使用独立的 AT-SPI 目标 ID。请保留 `legacyTools: true`，从 `niri_observe.accessibilityTargets` 选取唯一目标，再调用 `niri_accessibility`。关闭 `accessibility` 后，CUA 不再列出依赖 AT-SPI 的方法。

## 当前限制

桌面输入默认关闭。开启后，键鼠操作会影响真实前台桌面。`systemInput: false` 表示没有单独可选的系统输入通道，调用时省略 `useSystemInput`。宿主的应用授权与 Linux 插件的 `readOnly` 独立生效。

- `clickCount` 支持 1 或 2，双击限左键。`holdMs` 是每次按下到释放的等待时间，范围为 0–5000 毫秒。两次点击之间会核对目标，应用是否识别为双击还取决于桌面的时间阈值。
- `scroll` 的 `deltaLinesX` 和 `deltaLinesY` 各为 −10 到 10 的整数，至少一轴非零。两轴同时输入时先纵后横。双击和双轴滚动在第二步前复核焦点、身份、几何、有效期、只读状态和取消信号。第一步已确认后若停止，先检查应用状态，不重放整条请求。
- `pressKey` 可带键盘修饰键。指针动作不接受修饰键、`moveBy` 位移或 `elementId` 目标。需要操作控件时用 `listActions` 查找可用动作，再用 `invoke` 或 `performAction`，后者省略 `argument`。`paste` 只按纯文本输入，不支持 HTML。
- `setValue` 优先使用 EditableText.set_text_contents，其次使用 Value.set_current_value。
- `selectText` 需要在节点文本中唯一匹配；可传 prefix/suffix 上下文，支持 selectionType=text、cursor_before、cursor_after。
- `sendKeyEvent` 与 `toggleMouse` 通过 AT-SPI 合成事件，按下时要求窗口可见且聚焦。`toggleMouse` 使用窗口中心点。优先使用具有完整按下和释放过程的 `pressKey`、`click`、`drag`。
