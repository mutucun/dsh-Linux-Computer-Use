# Configuration reference

These settings belong to the `computer-use-archlinux` Cordis entry. `readOnly` can update live when the profile loader supports it. Reload the entry after changing desktop paths or other deployment settings.

| Field | Default | Meaning |
| --- | --- | --- |
| `readOnly` | `true` | Reject focus/layout changes and all input; observations remain available |
| `desktop` | `auto` | `auto`, `wayland` or `x11`; explicit `x11` avoids Wayland detection |
| `display` | `$DISPLAY` | X11 display name |
| `compositor` | `auto` | `auto` detects niri, Sway, Hyprland, a desktop portal or generic Wayland; also accepts `generic` and `portal` |
| `niriCommand` / `swayCommand` / `hyprctlCommand` | `niri` / `swaymsg` / `hyprctl` | Compositor IPC clients; PATH names or absolute paths, never shell fragments |
| `niriIpc` | `true` | Reuse a read-only niri socket. A custom `niriCommand` or `false` selects CLI reads. |
| `niriEvents` | `true` | Subscribe to the niri event stream for live-refresh hints. Hints never authorize input; set `false` to disable. |
| `waylandCapture` | `auto` | `auto` tries a persistent Wayland worker. `grim` forces the CLI. `screencopy` requires native capture. |
| `grimCommand` / `wtypeCommand` | `grim` / `wtype` | Native Wayland capture and keyboard tools |
| `xdotoolCommand` / `xpropCommand` / `xrandrCommand` / `importCommand` | `xdotool` / `xprop` / `xrandr` / `import` | X11 inventory, input and capture commands |
| `pythonCommand` | `auto` | `auto` tries the managed environment, then `python3`, then provisions once. Any other value is used as written and must already import the helper dependencies |
| `autoProvision` | `true` | Allow `auto` to create the managed virtual environment and install `python-wayland==1.0.0` |
| `dataDir` | `$XDG_DATA_HOME/dsh-linux-computer-use` | Directory holding `venv/`; falls back to `~/.local/share` |
| `pipIndexUrl` | unset | `--index-url` for the provisioning `pip install`, for a mirror |
| `provisionTimeoutMs` | `180000` | Budget for creating the environment and installing the dependency |
| `socketPath` | `NIRI_SOCKET` | Absolute niri IPC socket path |
| `waylandDisplay` | `WAYLAND_DISPLAY` | Wayland socket name or absolute path |
| `runtimeDir` | `XDG_RUNTIME_DIR` | Absolute directory for the chosen Wayland session |
| `dbusAddress` | `DBUS_SESSION_BUS_ADDRESS` | Matching session bus for AT-SPI; not the accessibility bus itself |
| `portalTimeoutMs` / `portalIdleMs` | `90000` / `120000` | Consent and idle session budgets |
| `allowOutputInput` | `false` | Allow generic Wayland output targets to receive input; portal input always requires consent |
| `accessibility` | `true` | Enable AT-SPI tools; `false` avoids the GI dependency but still exposes explicit unavailable-tool errors |
| `allowedAppIds` | `[]` | Exact app IDs allowed for window selection; empty means all, not a pixel/input sandbox |
| `commandTimeoutMs` | `15000` | Startup and complete queued-call deadline, including queue wait |
| `terminationGraceMs` | `1000` | Grace before the managed subprocess runtime escalates termination |
| `maxOutputBytes` | `1048576` | Per-command stdout/stderr retention; truncated stdout rejects |
| `maxImageBytes` | `16777216` | PNG file size limit before attachment normalization |
| `maxSnapshots` | `16` | In-memory observation capabilities; oldest evicted first |
| `snapshotTtlMs` | `300000` | Capability lifetime from observation completion |
| `liveSessionIdleMs` | `180000` | Idle time before a live desktop session is released |
| `kdeWindows` | `true` | On KDE Plasma Wayland portal sessions, add KWin window inventory, focus and window-cropped screenshots |
| `liveMaxFrameAgeMs` | `1500` | Maximum live observation age before a fresh check, 50–30000 ms. A missed refresh also triggers a check. |
| `liveAdaptiveRefresh` | `true` | Slow down on unchanged frames and speed up after changes. Set `false` to keep the 500 ms interval. Active reads and actions reset the timer; intermediate batch frames are not saved as attachments. |
| `maxPendingCalls` | `32` | Running plus queued calls; overflow rejects |
| `maxTreeNodes` | `256` | Bounded accessibility traversal; result reports truncation |
| `maxTreeDepth` | `12` | Maximum accessibility path depth |
| `maxTextLength` | `16384` | Typed text length and per-node accessible-name limit |

The plugin reserves the shared `computerUse` slot and creates an isolated **local** subprocess provider. A profile's SSH subprocess provider never receives desktop commands. Commands receive scrubbed environment variables through Harness; text and helper requests travel over stdin, not a shell command line. Startup verifies compositor socket ownership, protocol versions and niri IPC version output. Missing external executables fail when first invoked.

Window inventory and semantic actions come from the selected layer: niri IPC, `swaymsg`, `hyprctl`, the generic foreign-toplevel protocols, EWMH/X11, or the desktop portal. Generic Wayland can list and focus through `wlr-foreign-toplevel-management`, or list read-only windows through `ext-foreign-toplevel-list`; it uses output capture when window geometry is unavailable. Portal capture and input are user-mediated and persist only for the selected monitor session.

Before any desktop command, startup resolves an interpreter that can import `wayland` (and GI when accessibility is enabled). With `pythonCommand: auto`, a failure creates `venv/` with `--system-site-packages` so distribution GI stays visible, installs the pinned dependency, and probes again; later starts reuse it. Provisioning is the only step that writes to the machine or uses the network, and it reports the failing command rather than continuing with a partially prepared environment.

The native Wayland worker uses `python-wayland` and `pycairo` in the selected Python environment. It accepts `Normal` and `Flipped180` outputs with integer logical extents. The latter is a vertical flip, used by nested niri. Region requests keep their logical coordinates. The encoder combines the output flip with the frame's `Y_INVERT` flag.

`auto` uses `grim -s 1` for custom `grimCommand` settings, other transforms or fractional logical extents. If the worker is unavailable, it falls back to `grim` for 30 seconds before retrying. Cancellation, identity changes, invalid payloads and size violations fail the current request. The native worker limits the shared buffer and encoded reply to 128 MiB each, with `maxImageBytes` also applied to the PNG. X11 uses ImageMagick `import`. Portal screenshots use PipeWire and GStreamer.

On KDE Plasma Wayland the portal adapter can additionally query KWin through its session D-Bus: `WindowsRunner` enumerates real windows, `getWindowInfo` supplies client geometry, and a short KWin script reports the active window and cursor position. Real windows appear after the first portal capture grants monitor access. `niri_capture` crops window screenshots from the portal monitor frame, and `niri_window` supports `focus` for these windows. Set `kdeWindows: false` to disable this KDE layer.

The plugin rechecks window geometry and focus for input. Ordinary tools use stored-image pixels. The official CUA host converts to window units before native dispatch. Output-local logical coordinates are inverse-transformed before virtual-pointer input.

For a live session, the native worker compares a SHA-256 of the raw frame before PNG encoding and reuses the last attachment when it is unchanged. Shared-memory buffers are reused only after the compositor releases them; a background `copy_with_damage` probe may return idle and falls back to a full live capture. Portal pointer and keyboard notifications use the D-Bus `(oa{sv}iu)` argument signature. On DSH 0.4 hosts the official CUA is installed through an `agents`-injected child context while older hosts without `agents` keep the legacy tools.
