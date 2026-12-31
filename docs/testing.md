# 验证

## 无界面自检

```sh
pnpm typecheck && pnpm lint && pnpm test && pnpm test:helper
```

TypeScript 测试使用 DSH `0.2.2-rc.5` 的真实 Cordis 组合、原生工具执行器、子进程管理和附件存储，外部桌面命令由测试夹具提供。覆盖工具注册、截图附件、窗口动作、只读默认值、快照过期及复用、队列取消和坐标转换。Python 测试检查输出旋转与翻转、指针释放、AT-SPI 树遍历和状态变化。

v0.11.2 用模拟时钟检验空闲释放、静止画面续期、跨工具快照失效、采集失败恢复与繁忙跳帧。模拟 Portal 进程记录授权请求，撤销共享后应只有最初的一次 `open`。Python 的 `acceptance_test.py` 单独检查验收判定和嵌套 niri 环境的套接字选择，实际桌面流程需要另行运行。

### 0.19.0 官方 CUA 验证

在源码根目录运行常规无界面检查。另备已有的 Linux DSH `0.4.1-alpha.1` 安装目录，令 `DSH_HOST_ROOT` 指向能解析该宿主 `@deepseek-ai/dsh-cua` 与 `@deepseek-ai/dsh-tool-cua` 的目录。需要 Node.js 24 或以上、宿主本地文件系统和进程服务，以及可用的只读沙箱。

```bash
unset DISPLAY WAYLAND_DISPLAY NIRI_SOCKET SWAYSOCK DBUS_SESSION_BUS_ADDRESS AT_SPI_BUS_ADDRESS
export PYTHONDONTWRITEBYTECODE=1
pnpm build
node --test tests/fixtures/niri-acceptance.test.mjs
node tests/fixtures/cua-host.mjs "${DSH_HOST_ROOT:?Set DSH_HOST_ROOT to the installed DSH root}"
```

最后一条命令可再传入解包后的 `package` 目录来测试成品。测试只将插件声明的宿主依赖解析到指定发行库。它使用官方 Cordis、预设和 Node 程序运行时，模拟应用授权与外部桌面命令，检查不挂载、`cua`、`cua_run_code`、只读限制、跨调用窗口对象、跨 Agent 隔离、拒绝授权、重置与卸载。应看到 `persistent objects, consent, geometry, isolation, reset and unload passed`。旧版开发依赖用于 CUA 协议、对象 API 和注册测试，未覆盖完整旧宿主启动。

### 0.19.0 隔离 niri 验收结果

2026-12-31 在 Arch Linux、DSH `0.4.1-alpha.1` 上完成六轮手动图形验收。每轮使用独立的 niri 会话、临时 profile 和 GTK 测试窗口。每次安装的 84 个文件均与受测的 0.19.0 候选包逐字节一致。表中数字为各轮通过的步骤数，合计 64/64。随后仅更新发布文档，未改变运行代码。

| 验收内容 | screencopy | grim | 应用最终状态 |
| --- | ---: | ---: | --- |
| Linux 专用工具、键盘、批处理、区域观察 | 19/19 | 19/19 | `你好 sway`，计数 3 |
| 官方持久程序、控件操作、过期引用、连续两次左击 | 7/7 | 7/7 | `你好 CUA`，计数 3 |
| 官方图片附件、读树后按截图像素单击 | 6/6 | 6/6 | `你好 CUA`，计数 1 |

专用工具验收中两路均完成三步移动批次，未观察到丢帧或回退。官方程序验收使用 `legacyTools: false` 和 `sessionWaitTool: true`，桌面工具列表只有 `cua_run_code`。应用授权通过终端确认。每次写入控件后，旧树引用均被拒绝。

图片测试通过 `win.getScreenshot()` 获取图片并用 `inspect(shot)` 回传附件。离线测试适配器将长边上限设为逻辑窗口长边的 75%。两路均将 934×1019 的窗口映射到 700×764 的图片。本地 Tesseract OCR 从附件识别到 `Increment counter`，中心点为 (350, 65)。读树后调用 `win.click([350, 65])`，GTK 记录的最后一次指针移动位置约为 (467, 86.69)，按钮中心为 (467, 87)。两轮均只触发一次计数。有关尺寸及落点是这两次测试的观测值，其他窗口应使用本次返回的图片坐标。

本次未使用外部视觉模型。图形验收确认了两次左击生效，应用特有的双击手势仍需按应用验证。Web 原生授权弹窗与 KDE Plasma 6 实机验收仍为 ⏳。下方是补充的交互式 Web 验收方法。

### 0.19.0 手动验收

**前置条件**　在 Arch Linux 上使用可丢弃的 niri 或 Sway 图形会话和新的终端，保留桌面环境变量。准备 Node.js 24+、带官方 `tool-cua` 预设的 DSH、可用的测试模型、GTK 3、AT-SPI、`python-gobject`、`grim`、`wtype` 和能导入 `wayland`、`gi`、`cairo` 的助手解释器。下方示例假定 `python3` 已满足要求。将安装包放在解压后的源码根目录，或调整 `pkg` 路径。

**启动**　在源码根目录运行以下命令，使用新的临时 DSH 目录。测试模型只在该目录配置。下方命令不会打开浏览器，请自行访问启动日志里的本机地址。

```bash
pkg="$PWD/dsh-linux-computer-use-0.19.0.tgz"
test -f "$pkg" && command -v dsh grim wtype
python3 -c 'import gi, wayland, cairo'
test_root=$(mktemp -d)
export DSH_HOME="$test_root/dsh"
dsh plugin --profile web add --ignore-scripts "$pkg"
python3 -B tests/fixtures/desktop.py "$test_root" &
run_cua_check() {
  printf '%s\n' '- id: computer-use-archlinux' '  config:' '    autoProvision: false' \
    '    pythonCommand: python3' "    readOnly: $1" "    legacyTools: $2" \
    '    sessionWaitTool: true' > "$test_root/cua.yml"
  dsh --profile web --patch "$test_root/cua.yml" --no-open --host 127.0.0.1 --port 0
}
run_cua_check true false
```

**操作与期望结果**　每次切换启动参数前，先在同一终端按 Ctrl+C 结束测试宿主。测试时只给 `DSH Niri Fixture` 和第 4 步的临时编辑器授权。

1. 保持只读。分别用预设配置 `exposedTool: cua`、`exposedTool: cua_run_code` 和不加载 `tool-cua` 的 Agent 新建会话。三者应分别只看到对应的官方桌面工具或看不到桌面工具。`niri_*` 与 `computer_session_*` 均应消失，包括可选的等待工具。执行 `run_cua_check true true` 重启后，专用工具应恢复，等待工具也应出现。
2. 在程序预设中分两次运行 [CUA 示例](cua.md#工具选择)。第二次应读到 `Fixture text` 和 `Increment counter`。另一新 Agent 执行 `inspect(typeof win)` 应为 `undefined`。拒绝新会话的测试应用授权，确认选择应用失败。原会话执行 `await win.click([500, 500], { normalized: true })` 应提示只读，计数不变。
3. 运行 `run_cua_check false false`，重新选择测试窗口并聚焦。让 Agent 执行 `inspect(await win.getScreenshot())` 并记录按钮中心的图像像素坐标。读一次控件树后，按原坐标单击，计数应增加一次。手动调整窗口大小并重读控件树，旧像素坐标应触发 `SCREENSHOT_REQUIRED`。重新截图后才继续。
4. 在新图上对按钮中心分别执行 `await win.click([x, y], { clickCount: 2 })` 和 `await win.click([x, y], { holdMs: 450 })`，将 `x, y` 换成新读数。记录两次点击的实际响应，长按应延迟释放且没有残留按下状态。桌面识别双击受时间阈值影响。`moveBy: true`、带 `modifiers` 的点击和 HTML 粘贴都应报错且界面不变。另用临时编辑器测试双轴滚动，关闭自动换行，放入足够多的宽行并滚动到中间。先将 `win` 更新为已授权的编辑器窗口并读取窗口状态，再执行 `await win.scroll({ x: 500, y: 500, normalized: true, deltaLinesX: 1, deltaLinesY: -2 })`，视口应同时向左和向下移动。
5. 回到测试应用，重新获取窗口与控件树，按 `Fixture text` 本次返回的元素 ID 调用 `setValue`。沿用旧树执行 `selectText` 应报快照失效，重读后用新 ID 选择唯一文本应成功。若出现第一步已确认的错误，先观察当前状态，避免重复点击。

**排查与反馈**　缺工具时核对宿主版本、预设的 `tool-cua` 条目及两个开关。没有控件时检查总线与助手解释器。落点异常时核对焦点、窗口尺寸、显示器缩放和最新图像尺寸。请回传失败步骤、版本、预设选择、两个开关、错误码和脱敏后的日志末段。只需记录测试窗口的计数、尺寸或控件名，勿发送完整环境变量、授权内容或其他应用数据。

```bash
node --version
dsh --version
command -v niri sway grim wtype python3
python3 -c 'import gi, wayland, cairo'
gdbus call --session --dest org.a11y.Bus --object-path /org/a11y/bus --method org.freedesktop.DBus.Peer.Ping
```

**恢复**　按 Ctrl+C 停止测试宿主，关闭测试窗口与本次终端。另开终端启动原 profile 即可。保留当前版本时，`readOnly: true` 关闭输入，`legacyTools: true` 恢复专用工具。

### 0.18.0 KDE/KWin 窗口适配

无界面回归：

```bash
pnpm exec vitest run tests/windows.spec.ts tests/cua-linux.spec.ts tests/live-session.spec.ts tests/plugin.spec.ts
pnpm test:helper
```

新增用例覆盖 `kdeWindows` 默认关闭、授权前不查询 KWin、显式选屏与所有者隔离、重新选屏、授权撤销、焦点/几何/遮挡/桌面变化、负坐标和 1600×1067 逻辑 / 2160×1440 实际像素的缩放裁剪、CUA 双通道与真实 PNG 尺寸、全局 AT-SPI 拒绝，以及私有总线上 KWin 脚本的加载、单独运行和卸载。`node --test tests/fixtures/niri-acceptance.test.mjs` 的 9 项既有回放保持不变。

可从仓库顶层运行 `python3 -B -m unittest discover -s tests -p 'portal_test.py'`。私有总线测试用可控的 GStreamer 视频源验证停止出帧、过期或缺失时间戳、未来时间戳、恢复出帧、静态复用、遮挡解除和等待期间的焦点或授权变化。排除采集的窗口及嵌套临时子窗不得成为目标，但应继续遮挡后方窗口。所有失败裁剪均检查没有输出文件。

真实 KDE Plasma 6 Wayland 的手动验收仍为 ⏳，需要 KWin scripting、`xdg-desktop-portal-kde`、`python-gobject`、GStreamer/PipeWire 和一个可丢弃的 KDE 会话。安装待测版本后，在独立的 DSH profile 中使用以下配置。

```yaml
- id: computer-use-archlinux
  config:
    readOnly: false
    kdeWindows: true
```

1. 先保持 `kdeWindows: false`（或未配置）启动，确认 `niri_observe` 只显示 `Shared monitor` 目标，不出现 KWin 窗口；再改为 `true` 并重启或重新加载。
2. 用 `niri_capture` 的 `windowId: 0, area: output` 打开 portal 对话框并选择一个显示器。确认 `niri_observe` 的 notice 包含 KWin 清单/光标；只应看到当前桌面、完整位于该显示器内的窗口。其他显示器、其他桌面和部分移出显示器的窗口不应作为可操作窗口出现。
3. 聚焦一个未遮挡的 KWin 窗口并截图；`niri_capture` 的窗口图片应匹配该窗口区域，`niri_input` 的点击、文字和快捷键应落在该窗口。覆盖该窗口、切换焦点或切换桌面后，旧的 `snapshotId`/实时帧必须被拒绝；`niri_capture` 不得返回被遮挡窗口的可见屏幕内容。
4. 在有 1600×1067 逻辑 / 2160×1440 物理缩放的 KDE 显示器上重复截图与点击，确认物理图片尺寸、逻辑 `bounds` 和实际落点一致。选中非主显示器时也应使用正确局部坐标。
5. 在 `readOnly: false` 下撤销 portal 共享或关闭 DSH；旧快照应拒绝，后台刷新不得再次弹出授权对话框。CUA 中 `listWindows`/`screenshot` 应使用逻辑 `bounds` 和实际 PNG 像素；`sendKeyEvent`/`toggleMouse` 应明确拒绝，`click`/`typeText`/`drag` 仅在聚焦且无遮挡的目标上工作。
6. 使用两扇标记不同、内容可公开的窗口，交替聚焦并立即请求新目标窗口的第一帧。在静止、持续变化和刚解除遮挡时重复。只应返回当前目标或明确的重新观察提示。若提示缺少新帧，让窗口重绘后重新观察，必要时显式重新选屏。不要重放已发出的输入。
7. 在能设置 `excludeFromCapture` 的 KWin 版本上验证排除标记及临时子窗。二者均应从窗口目标清单消失，遮挡其他窗口时，后者也不得被裁剪。旧版缺少该属性时记录版本及缺失情况。

失败时请回传 Plasma/KWin 版本、KScreen 输出几何与缩放、所选显示器、失败工具、错误文字、相关 `acceptance`/DSH 日志脱敏末段，以及窗口是否最小化、被遮挡或位于其他虚拟桌面/活动。不要发送无关窗口标题、令牌或私人路径。

### 0.17.0 键盘复用和缓冲区

运行 `pnpm exec vitest run tests/input-worker.spec.ts tests/screencopy-live.spec.ts` 和 `pnpm exec vitest run tests/python.spec.ts`，再执行 `pnpm test:helper`。`node --test tests/fixtures/niri-acceptance.test.mjs` 在无显示器环境回放 9 项流程，其中新增键盘用例核对 `Ab3` 输入、退格清空和虚拟键盘派发计数；这些回放使用模拟桌面，不替代真实图形验收。

手动的隔离 niri/Sway 验收可在原有命令追加显式 `--keyboard-check`，默认命令不启用该选项：

```bash
export DSH_ACCEPTANCE_PACKAGE="$PWD/release/v0.17.0/dsh-linux-computer-use-0.17.0.tgz"
export DSH_ACCEPTANCE_PYTHON="$PWD/.venv-host/bin/python"
python3 -B tests/fixtures/sway-acceptance.py "$(mktemp -d)" --compositor niri --capture screencopy \
  --batch-check --observe-check --keyboard-check
```

预期新增 `keyboard-type`、`keyboard-clear` 和 `keyboard-stop` 步骤；前两步的 `stats.wtypeStarts` 为 0，`keyboardDispatches` 至少分别为 1 和 4。随后原有流程仍应完成 `你好 sway`、计数为 3、`live-observe` 和 `live-batch`。默认不传 `--keyboard-check` 时继续走原有的默认 `wtype` 路径。

2026-12-29 在 DSH `0.4.0-alpha.3` 的隔离 niri 会话完成手动图形验收：默认验收的 `screencopy` 与 `grim` 各 16 步，`--keyboard-check` 的 `screencopy` 与 `grim` 各 19 步，四轮均为 `ok: true`，最终状态均为 `{"text":"你好 sway","count":3}`，每次安装的 81 个文件与候选包逐字节一致。键盘两轮的 `keyboard-type` 为 `keyboardDispatches: 1`、`wtypeStarts: 0`，`keyboard-clear` 为 `keyboardDispatches: 4`、`wtypeStarts: 0`；`live-batch` 均为 4 动作、2 个中间帧、0 跳帧、`batchStatus: completed`，`live-observe` 均为 `matched: true`、`verified: true`、区域 32×16。`screencopy` 的 `skippedEncodes` 从 1 增至 4，`grim` 为 0；两路 `transport.inventory` 均为 `ipc`。若后续复测失败，请回传模式、失败步骤、统计字段和临时目录中已脱敏的日志末段。

### 0.16.0 等待、验证和局部观察

`node --test tests/fixtures/niri-acceptance.test.mjs` 在无显示器环境回放窗口等待、按钮验证、稳定等待和区域参数。图形验收时使用下方隔离 niri 流程，将 `DSH_ACCEPTANCE_PACKAGE` 指向实际候选包，添加 `--batch-check --observe-check`。两条路径应有 `live-observe`，`matched` 和 `verified` 为真，图片为 32×16，最终计数仍为 3。若失败，检查本轮 `acceptance.json` 末步和 `dsh.log` 中 AT-SPI 及坐标错误。

### 0.15.0 原生输入和批次计时

运行 `pnpm exec vitest run tests/screencopy-live.spec.ts tests/live-session.spec.ts` 和 `pnpm test:helper`。原生 CUA 的点击、文字和按键应各有一次就绪确认，显式截图仍应返回 PNG。主动刷新不接受空闲回包。输入后即使附件相同，旧快照和旧帧也必须失效。双路径验收的 `--batch-check` 还检查累计 4 个动作和本批 3 个已确认动作，`batchStatus` 应为 `completed`。

### 0.14.1 多窗口和取消

运行 `pnpm exec vitest run tests/cua-linux.spec.ts tests/unit.spec.ts`。同一应用有隐藏、未聚焦和已聚焦窗口时，调整顺序不应改变目标。窗口所属工作区未知时 `onCurrentSpace` 为 `null`。取消或超时的排队请求应立即让出位置，不派发输入。正在执行的请求须先清理完成。

### 0.14.0 性能与回归

常规检查覆盖 170 项 TypeScript 和 56 项 Python 测试。另可运行以下无界面检查。最后一项使用带 `wayland` 和 `cairo` 的解释器连接私有合成套接字。

```sh
pnpm exec vitest run --no-cache tests/linux.spec.ts
node --test tests/fixtures/niri-acceptance.test.mjs
node tests/fixtures/input-package.mjs release/v0.14.0/dsh-linux-computer-use-0.14.0.tgz
.venv-host/bin/python -B tests/fixtures/screencopy-wire.py
```

下表为无界面测试的调用次数。后台刷新使用虚拟时钟，不含首次采集。真实桌面的延迟和 CPU 占用需单独测量。

| 场景 | 0.13.1 | 0.14.0 |
| --- | ---: | ---: |
| 连续 6 条窗口焦点时间戳变化，每条相隔 50 毫秒 | 每个会话收到 6 次提示 | 0 次提示 |
| 单窗口静止 14.51 秒，变化探测均超时，11 次刷新 | 22 次助手请求 | 11 次助手请求，其中 9 次超时、2 次主动复制 |
| 双窗口交替，两个摘要均未变化，共 22 次刷新 | 44 次助手请求 | 22 次助手请求 |
| 原生点击、输入、回车三步批次 | 3 次 PNG 编码 | 1 次 PNG 编码 |

三步批次仍要读取 9 次完整窗口状态，每次包含 3 条 niri IPC 请求。动作前及采集前后的校验均保留。

#### 手动验收

在 Arch Linux 的项目根目录准备下方列出的 Sway、niri、DSH CLI、`grim`、`wtype`、GTK 3、AT-SPI 和项目 Python 依赖。下面的命令会启动私有嵌套桌面，每轮使用独立的临时 DSH 配置和日志目录。

```bash
export DSH_ACCEPTANCE_PACKAGE="$PWD/release/v0.14.0/dsh-linux-computer-use-0.14.0.tgz"
export DSH_ACCEPTANCE_PYTHON="$PWD/.venv-host/bin/python"
for mode in screencopy grim; do
  logs=$(mktemp -d) || break
  printf '%s  %s\n' "$mode" "$logs"
  python3 -B tests/fixtures/sway-acceptance.py "$logs" --compositor niri --capture "$mode" --batch-check || break
done
```

两轮均应得到 `ok: true`，最终文本为 `你好 sway`，计数为 3。`live-frame` 的 `transport.inventory` 应为 `ipc`，采集路径应与命令一致。`--batch-check` 在原有流程中追加三次指针移动。`live-batch` 应有 `actions: 4` 和 `intermediateFrames: 2`。原生路径的 `skippedEncodes` 至少增加 2，`grim` 路径为 0，且 `encodeMs` 为 `null`。若失败，检查 `command -v dsh niri sway grim wtype` 和 `"$DSH_ACCEPTANCE_PYTHON" -c 'import gi, cairo, wayland'`。回传模式、失败步骤、`live-frame` 或 `live-batch` 的统计及临时目录里已脱敏的相关日志末段。

### 0.13.1 安装包回归

从项目根目录运行以下命令。测试从本地包提取运行入口，使用两个私有套接字，只检查连接身份。20 次请求应由一个 Python 进程处理，回退 0 次，两个套接字各接受 20 次核对。它不连接用户桌面。

```sh
node tests/fixtures/input-package.mjs release/dsh-linux-computer-use-0.13.1.tgz
```

图形复测时在下方双路径验收命令中将 `DSH_ACCEPTANCE_PACKAGE` 指向本次候选包。确认输入、激活和实时点击均成功，最终计数为 3。

### 0.13.0 无界面复查

`pnpm test` 包含新增的批量输入预检、失败进度、刷新定时、常驻输入助手、niri 事件和 live 摘要/缓冲复用用例；`pnpm test:helper` 包含 portal 参数签名、输入助手及 screencopy 回归。当前为 135 个 TypeScript 测试和 52 个 Python 测试。`tests/fixtures/screencopy-wire.py` 继续用私有合成套接字验证 Python 绑定，不连接桌面。真实桌面性能仍须按隔离验收另行测量。

2026-12-28 在隔离 niri 26.04 会话中，`0.13.0` 候选包分别强制 `screencopy` 和 `grim` 均通过 14 个步骤，最终状态为 `{"text":"你好 sway","count":3}`，两轮 `transport.inventory` 均为 `ipc`。`screencopy` 的 `live-frame` 为 2 帧、0 跳帧、1 个动作、末次采集 60 ms、帧龄 62 ms；`grim` 分别为 146 ms、148 ms。两轮安装目录各有 56 个运行文件，与包逐字节一致；这些是单次短会话观测，不是稳定性能结论。

### 0.12.0 无界面复查

使用项目现有 Node 依赖。最后一条命令需要能导入 `wayland` 和 `cairo` 的项目 Python 解释器。它使用临时套接字模拟正常输出和 `Flipped180` 输出，分别验证窗口与整屏请求、共享内存文件描述符和 PNG 尺寸。翻转输出的窗口测试使用 934×1019 逻辑尺寸。此测试不连接实际桌面。

```sh
pnpm exec vitest run tests/linux.spec.ts
pnpm exec vitest run tests/windows.spec.ts -t 'counts niri command'
node --test tests/fixtures/niri-acceptance.test.mjs
.venv-host/bin/python -B tests/fixtures/screencopy-wire.py
```

同一组无界面操作使用真实桌面队列、niri 客户端、CUA 通道和实时会话。测试在外部命令与采集助手的启动处计数，用私有套接字提供合成窗口数据。下表排除插件初始化，不代表实机的耗时或 CPU 降幅。

| 操作 | 0.12.0 命令行模式 | 0.12.0 原生模式 |
| --- | ---: | ---: |
| 第一张窗口图 | 8 | 1 |
| 复用连接后的窗口图 | 8 | 0 |
| 已有快照的普通点击 | 4 | 1 |
| CUA 截图 | 8 | 0 |
| CUA 点击 | 12 | 1 |
| CUA 输入文字 | 13 | 2 |
| 已有会话中点击、输入、回车 | 38 | 5 |

`tests/desktop.spec.ts` 保留可选的隔离 GTK 验证。根据需要在准备好 `Xvfb`、`dbus-run-session`、`niri`、`grim`、`wtype`、GTK 3 GI 和 AT-SPI 后手动执行：

```sh
DSH_NIRI_DESKTOP_TEST=1 DSH_NIRI_PYTHON="$PWD/.venv/bin/python" pnpm test:desktop
```

这个测试启动独立合成器和测试应用。物理显示器的组合、渲染缩放和桌面会话通过下方步骤另行验收。

## 隔离验收的复现

隔离验收脚本支持 Sway、嵌套 niri、通用 Wayland、Hyprland、X11。它们以自身位置推导项目根目录，结束时回收进程与运行时目录，保留用户指定的日志目录。

```sh
sudo pacman -S --needed sway grim wtype python-gobject at-spi2-core xdotool imagemagick xorg-xwayland
# Hyprland 另需：sudo pacman -S --needed hyprland
pnpm install --frozen-lockfile
python3 -m venv --system-site-packages .venv-host
.venv-host/bin/python -m pip install 'python-wayland==1.0.0'
```

脚本按 `DSH_ACCEPTANCE_PYTHON` → `.venv/bin/python` → `.venv-host/bin/python` 的顺序，挑第一个能 `import wayland, gi` 的解释器；都不行就报错退出，不会静默失败。

| 验收 | 命令 |
| --- | --- |
| Sway | `python3 tests/fixtures/sway-acceptance.py "$(mktemp -d)"` |
| niri（在私有 Sway 内，无需 Xvfb） | `python3 tests/fixtures/sway-acceptance.py "$(mktemp -d)" --compositor niri` |
| 通用 Wayland | `python3 tests/fixtures/sway-acceptance.py "$(mktemp -d)" --compositor generic` |
| Hyprland | `python3 tests/fixtures/hyprland-acceptance.py "$(mktemp -d)"` |
| X11 | `python3 tests/fixtures/x11-acceptance.py "$(mktemp -d)"` |

### 0.12.0 双路径验收

2026-12-27 在 Arch Linux 的无头 Sway 内运行 niri 26.04。首个候选包通过了 `grim` 验收，强制原生采集时在首帧前拒绝了 `winit` 的输出几何。修订包支持 [niri 的垂直翻转](https://github.com/niri-wm/niri/blob/v26.04/src/niri.rs#L2830-L2833) 后，强制 `screencopy` 复测通过。`observe` 记录的实际输出为 1916×1051，缩放为 1，变换为 `Flipped180`。

两次成功的验收均通过 14 个步骤，浮动窗口和实时帧均为 934×1019。输入文本为 `你好 sway`，指针点击、AT-SPI 激活、实时会话点击依次将计数加到 1、2、3。

| 候选包 | 实际采集与窗口查询 | 实时帧数 | 跳帧数 | 末次采集耗时 | 读帧时帧龄 |
| --- | --- | ---: | ---: | ---: | ---: |
| 首包 | `grim` + `ipc` | 2 | 0 | 128 ms | 131 ms |
| 修订包 | `screencopy` + `ipc` | 2 | 0 | 57 ms | 60 ms |

每行来自一次短会话，`lastCaptureMs` 只记录末次采集。评估稳定延迟和 CPU 占用需要另做多轮测量。

脚本从 GTK 获取按钮坐标，画面方向需单独核对。已目视确认修订包通过 `screencopy` 保存的窗口截图方向正确，文字正向，自上而下依次为显示 `你好 sway` 的输入框、`Increment counter` 按钮和计数 `3`。

在 Arch Linux 的项目根目录，确认 DSH CLI 在 `PATH` 中，`niri`、`sway`、`grim`、`wtype` 和上述 Python 环境可用，且 Python 可导入 `cairo`。分别强制两条路径，避免自动回退掩盖原生采集失败。以下命令通过无头 Sway 运行嵌套 niri，无需 Xvfb。移除 `--compositor niri` 可以单独验收 Sway。

```bash
export DSH_ACCEPTANCE_PACKAGE="$PWD/release/dsh-linux-computer-use-0.12.0.tgz"
export DSH_ACCEPTANCE_PYTHON="$PWD/.venv-host/bin/python"
for mode in screencopy grim; do
  logs=$(mktemp -d) || break
  printf '%s %s\n' "$mode" "$logs"
  python3 tests/fixtures/sway-acceptance.py "$logs" --compositor niri --capture "$mode" || printf 'Failed: %s\n' "$mode"
done
```

`observe` 步骤会记录 niri 输出的 `geometry`，包括变换和缩放。若平铺窗口没有可用原点，脚本只将已核对身份的临时 GTK 窗口设为浮动，等待布局稳定后采集窗口。两轮都应出现 `live-frame`，其 `detail.transport.capture` 应分别为 `screencopy` 和 `grim`，`detail.transport.inventory` 应为 `ipc`。若失败，先运行 `command -v dsh niri sway grim wtype` 和 `"$DSH_ACCEPTANCE_PYTHON" -c 'import wayland, gi, cairo'`。检查本轮临时目录中的 `plugin.log`、`dsh.log`、`sway.log` 和 `niri.log`，回传模式、输出几何、失败步骤和已脱敏错误即可。

每个脚本在临时目录里写入 `acceptance.json` 记录逐项结果，并打印 `final app state`。五种桌面均要求 `"ok": true`、提供方与所选桌面一致、文本为 `你好 sway`、`count` 为 3。普通点击、AT-SPI 激活和实时会话点击各增加一次计数。通用 Wayland 没有可靠窗口 PID 时会从独立的 `accessibilityTargets` 选择唯一的 PID/标题组合。失败时请回传失败步骤、最终状态和相关错误，隐去个人信息。

## Sway

Sway 的窗口层此前只有夹具测试。2026-12-09 用 `tests/fixtures/sway-acceptance.py` 在隔离的无头 Sway 1.12 会话（独立 `XDG_RUNTIME_DIR`、私有 D-Bus、headless 1920×1080 输出）中实测，结果为全部通过：

| 能力 | Sway 实测 |
| --- | --- |
| 合成器识别、`niri_observe` | 通过（识别为 `sway`，列出 `HEADLESS-1`） |
| 窗口定位与 `con_id` 聚焦 | 通过 |
| 窗口截图 | 通过（1920×1053） |
| 键盘中文输入 | 通过（`你好 sway` 完整到达） |
| 指针点击 | 通过（计数器 +1） |
| AT-SPI 树与 `niri_activate` | 通过（计数器再 +1） |

该验收同时暴露并修复了两个缺陷：Sway 工作区名与输出字段的解析错误；以及缺少 UTF-8 locale 时 `wtype` 无法解码非 ASCII 文本（现在插件会在缺失时补 `LC_CTYPE=C.UTF-8`）。验收脚本刻意不设置任何 locale，以此证明兜底生效。

### Hyprland

`tests/fixtures/hyprland-acceptance.py` 搭建的隔离链路是 headless Sway → niri → Hyprland：Hyprland 0.57 要求 `xdg_wm_base` v6，而 sway 1.12 只提供 v5，因此由中间的 niri 提供，Hyprland 再在其中创建 `HEADLESS-1` 输出并移除宿主输出。

2026-12-09 实测（Hyprland 0.57.2）全部通过：

| 能力 | 结果 |
| --- | --- |
| 合成器识别、`niri_observe` | 通过（`hyprland`，`HEADLESS-1`） |
| 窗口聚焦 | 通过（`hl.dsp.focus({ window = ... })`） |
| 窗口截图 | 通过（918×498） |
| 键盘中文输入 | 通过（`你好 sway`） |
| 指针点击 | 通过（计数器 +1） |
| AT-SPI 树与 `niri_activate` | 通过（5 个节点，计数器再 +1） |

两处环境要点，供复现参考：

- `hyprctl monitors` 报的是模式分辨率（物理像素），而窗口布局与客户端几何是逻辑坐标，输出矩形必须除以 `scale`。早期版本在 `scale = 2` 上点击偏移一半。
- 隔离会话里 `at-spi2-registryd` 无法经 D-Bus 激活（其服务文件用 systemd 单元，而这里没有用户管理器），需要在私有无障碍总线上手动启动，`AT_SPI_BUS_ADDRESS` 指向 `org.a11y.Bus.GetAddress` 的返回值。

仍未覆盖：物理多显示器与混合缩放组合。Hyprland 在 README 中仍标为实验性。

真实会话请按下列步骤各做一次，未通过前不要对外声明支持：

1. 在对应会话中启动 DSH，确认 `niri_observe` 能列出窗口与显示器，且 `compositor` 自动识别正确（也可显式设 `compositor: sway` 或 `hyprland`）。
2. 对临时编辑器执行 `niri_capture`（`area: output`），确认图像与该显示器一致。
3. 设 `readOnly: false`，聚焦、点击、输入中文，再截图确认。
4. 回传失败时的工具错误文字、`swaymsg -t get_version -r` 或 `hyprctl -j version` 输出。

已知差异：Sway 的平铺容器带边框与间隙，窗口矩形取自实际几何；Hyprland 的窗口 id 由十六进制地址换算，浮动态用 `togglefloating` 按当前状态判定。

## DSH 0.3.0-rc.1 兼容性

2026-12-15 在 DSH `0.3.0-rc.1` 的隔离 profile 中加载 `0.6.0`：六个工具注册成功，`niri_observe` 列出 `eDP-1`、`DP-1` 与 10 个窗口，`niri_capture`（`area: output`）返回 2048×1280 的 PNG。输入动作未在 0.3.0 上重新实测。

## X11

`tests/fixtures/x11-acceptance.py` 在私有 headless Sway 里启动 `Xwayland :97`，不触碰操作者桌面。2026-12-09 实测全部通过：

| 能力 | 结果 |
| --- | --- |
| 桌面识别、`niri_observe` | 通过（provider `x11`） |
| 窗口聚焦 | 通过（`xdotool windowfocus`） |
| 窗口截图 | 通过（640×420，`import -window`） |
| 键盘中文输入 | 通过（`你好 sway`） |
| 指针点击 | 通过（计数器 +1） |
| AT-SPI 树与激活 | 通过（5 个节点，计数器再 +1） |

环境要点：

- 无窗口管理器时 `xdotool getwindowfocus` 会因 `XGetInputFocus` 返回根窗口而报错，实现按「当前无焦点」处理。
- 截图分两路：窗口用 `import -window <id>`，整屏用 `import -window root -crop`。
- `float` 与 `tile` 在 X11 没有可移植语义，会明确报错；`focus` 与 `move` 可用（后者依赖 `_NET_WM_DESKTOP`，需要 EWMH 窗口管理器）。
- 无障碍走同一条 AT-SPI 路径，helper 在 `platform: x11` 时跳过 Wayland socket 校验。

托管 Xwayland 模式可用 `python3 tests/fixtures/x11-acceptance.py "$(mktemp -d)" --managed` 验收独立 Sway 的 EWMH 窗口列表。首次 XTest 输入由 helper 先发一次零位移事件，避免 Xwayland 输入后端把首个字符吃掉。

仍未覆盖：真实 X11 桌面窗口管理器下的多桌面、装饰边框与混合 DPI。无窗口管理器回退只能发现可见、有标题的窗口。

## 通用 Wayland

通用路径使用 `wlr-foreign-toplevel-management` 列表和聚焦窗口，使用 `ext-foreign-toplevel-list` 时仅提供只读列表。`wlr-screencopy` 负责输出截图，缺少窗口几何时只接受 `area: output`。窗口 ID 由协议身份和标题、应用标识、输出集合生成，重名窗口会被拒绝聚焦。2026-12-19 在私有 headless Sway 1.12 上实测：识别、聚焦、1920×1080 输出截图、中文输入、点击和独立 AT-SPI 目标激活全部通过，最终 count 2。

## 桌面门户

`compositor: portal` 使用 xdg-desktop-portal ScreenCast/RemoteDesktop、PipeWire 和 GStreamer。`niri_capture` 对 `windowId: 0, area: output` 首次请求时显示系统授权，选择一个显示器后建立带 owner 的会话；只读配置只建立 ScreenCast，输入需要显式 `readOnly: false` 和系统授权。Portal 的私有 D-Bus 测试覆盖 probe、拒绝、授权、PipeWire 帧、PNG 大小限制、撤销、EOF、SIGTERM、空闲 EOS、组合键释放、缺少 GI 的 JSON 错误、离散滚轮步数换算，以及 KWin 6.8/6.9 的缩放分支。GNOME 50.1（Mutter 50.1、xdg-desktop-portal-gnome 50.0）已实机验收系统授权窗口、指针、键盘和滚轮：单次光滑 `NotifyPointerAxis` 不产生滚动，`NotifyPointerAxisDiscrete` 的离散步数正常。KDE 的真实系统授权窗口尚未实机验收（⏳）；helper 按 KWin 版本对 6.8 及更早的 fake-input 后端每行补偿 10 步。

## 物理桌面手动验收

2026-12-09，操作者在 Arch Linux + niri `26.04 (8ed0da4)` 和 DSH `0.2.2-rc.5` 上，用插件 `0.1.0` 测试了 `eDP-1`、`DP-1` 两块 **125% 缩放**的屏幕。两块屏上的 VS Code 临时文档均完成了截图、聚焦、点击、键盘输入和再次观察，最终显示 `你好 niri`，文档未保存。

其中一次会话出现焦点回到浏览器、首字漏输。操作者确认这是自己当时手动操作桌面造成的，不是插件行为；另一次会话直接完成，没有出现该现象。拖拽、滚动和 AT-SPI 控件激活未包含在这次实机验收中。

复测时先按[安装说明](../README.zh.md#安装)装好系统包和插件（首次启动会自动准备 Python 环境），再用支持图像的模型打开一个可丢弃的图形编辑器文档。

1. 以 `readOnly: true` 启动 DSH。在对话中发「用 `niri_observe` 列出窗口 ID、显示器和 `readOnly`。只观察」。预期列出 `eDP-1`、`DP-1` 和对应的 `logical.scale: 1.25`，并显示 `readOnly: true`。
2. 把测试编辑器放在第一块屏上，请 DSH 对它调用 `niri_capture`，指定 `area: output`。预期结果卡片显示该屏图像并给出 `snapshotId`、宽、高和输出名。第二块屏重复，输出名和图片应对应。请在没有敏感窗口的桌面上操作。
3. 设 `readOnly: false`。在每块屏上分别请 DSH「仅操作这个临时编辑器。先聚焦并截图，点击空白输入区，用新截图确认焦点，输入 `你好 niri`，再截图确认，勿保存」。预期两块屏都点在正确窗口，文本完整出现。点击和输入分别使用新截图。验收后将 `readOnly` 改回 `true`。
4. 若窗口动作失败，请回传对应工具的错误文字及 `niri msg --json version` 输出。若启动时报 Python 或 socket 问题，可在项目根目录执行下方探针。若点偏，请回传工具名、`output`、图片宽高、点击像素坐标和预期落点，并附一张你愿意分享的测试窗口截图。

```sh
niri msg --json version
niri msg --json outputs | jq 'map_values(.logical)'
printf '%s\n' '{"operation":"probe","accessibility":true}' |
  ${XDG_DATA_HOME:-$HOME/.local/share}/dsh-linux-computer-use/venv/bin/python helper/desktop.py
```
