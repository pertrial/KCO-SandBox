# kco-sandbox —— 零侵入外部 KCO 测试沙盒

`kco-sandbox` 是独立于上游 KCO（KanColle Offline）目录之外的外置自动化测试沙盒与控制平面，专为自动化脚本与 KCPS 生态的端到端测试、确定性异常演练、快照热回滚与多实例并行测试设计。

> **免责声明**：本仓库**不包含任何游戏本体、游戏客户端脚本或美术/音频资源**，仅提供零侵入的外部启动壳层、控制平面与测试 SDK，**仅用于本地离线开发与自动化测试**。使用前需自行准备兼容的上游 KCO 目录。

---

## 1. 兼容性与前置要求

- **已验证兼容上游版本**：**KCO 0.2.3**（通过 `/__sandbox/contract` 运行时自检验证模块导出与 SQLite Schema 契约）。
- **操作系统**：Windows 10 / 11（PowerShell 5.1 或 PowerShell 7+）。
- **Node.js / Electron 运行时**：无需单独安装，启动器直接只读复用上游 `KCO_ROOT` 自带的 `runtime\node\node.exe`、`game\node_modules\tsx` 与 `tools\browser\node_modules\electron\dist\electron.exe`。
- **Python SDK（可选）**：Python **3.11+**，依赖 `httpx>=0.27.0`；运行全量 E2E 验收脚本还需安装 `opencv-python` 与 `numpy`（可通过 `pip install -e ".[test]"` 安装）。

---

## 2. 架构概览（零侵入外置插件模式）

`kco-sandbox` 对上游 `KCO_ROOT`（通过 `-KcoRoot` 参数或环境变量 `KCO_ROOT` 显式指定）坚持 **零修改、零写入（Read-Only）** 原则：

```text
+-------------------------------------------------------------------+
| kco-sandbox/ (本仓库，所有运行时文件均写入 .runtime/ 或临时目录)    |
|                                                                   |
|  start-sandbox.ps1 / 启动独立沙盒.cmd / sdk/python/               |
|         |                                   |                     |
|         v                                   v                     |
|  backend/entry.ts                    shell/main.cjs               |
|  (挂载 KCO 后端 + 虚拟时钟 +          (纯独立 Electron 宿主 +      |
|   状态编辑 + Director + 快照)         KCPS 终端 + /__sandbox/*代理)|
|         |                                   |                     |
|         |  只读复用 runtime\node & tsx      | 只读复用 electron.exe|
+---------|-----------------------------------|---------------------+
          v                                   v
+-------------------------------------------------------------------+
| 上游 KCO_ROOT (例如 C:\path\to\KCO) —— 严格零写入                   |
|  - runtime\node\node.exe                                          |
|  - game\src\* + game\node_modules\tsx                             |
|  - tools\browser\node_modules\electron\dist\electron.exe          |
|  - saves\save.sqlite (仅只读复制为种子存档，绝不修改原文件)         |
+-------------------------------------------------------------------+
```

核心特性：
- **三隔离（Tri-Isolated）**：独立端口（`GamePort` / `KcpsPort`）、独立工作目录（存档副本 / 浏览器 Profile / Vanilla Mod 隔离配置 / 日志）、独立进程树 PID 管理，可同时运行多个沙盒互不冲突。
- **纯净原版视觉与逻辑隔离**：启动器自动在 `WorkDir` 生成关闭魔改的 `shutter-settings.json`、`gameplay-mods.json` 与空 `mod-packs/`，确保游戏像素与原版一致。
- **单端口统一入口**：所有后端 `/__sandbox/*` 控制接口均通过 `kcpsPort`（默认 `65511`）透明反向代理，外部测试仅需连接 `http://127.0.0.1:<KcpsPort>`。
- **纯回环网络隔离**：Electron 壳层严格拦截非 `127.0.0.1` / `localhost` 的外部网络请求，并支持静默（mute）、无头（`-Headless`）与离屏渲染（`-Offscreen`）。

---

## 3. 快速开始

启动前请先通过环境变量 `KCO_ROOT` 或命令行 `-KcoRoot` 指定上游 KCO 目录（未指定时会直接报错提示，不回退到任何硬编码路径）。

### 方式 A：双击一键启动
先在系统或当前终端配置环境变量 `KCO_ROOT`（例如 `C:\path\to\KCO`），再双击仓库根目录下的 [`启动独立沙盒.cmd`](启动独立沙盒.cmd)，默认以 `-WaitReady` 启动日文原版沙盒，工作目录位于 `.runtime\default`。

### 方式 B：PowerShell 命令行启动

```powershell
# 设置环境变量后启动（日文原版，等待舞台画布就绪）
$env:KCO_ROOT = "C:\path\to\KCO"
powershell -ExecutionPolicy Bypass -File .\start-sandbox.ps1 -WaitReady

# 显式传入 -KcoRoot、端口与鉴权 Token
powershell -ExecutionPolicy Bypass -File .\start-sandbox.ps1 `
  -KcoRoot "C:\path\to\KCO" `
  -GamePort 3022 -KcpsPort 65511 -Token "my-secret" -WaitReady

# 启用中文界面（默认日文原版）
powershell -ExecutionPolicy Bypass -File .\start-sandbox.ps1 -Chs -WaitReady

# CI / 后台无窗模式（Headless 隐藏窗口，或 Offscreen 离屏渲染）
powershell -ExecutionPolicy Bypass -File .\start-sandbox.ps1 -Headless -WaitReady
powershell -ExecutionPolicy Bypass -File .\start-sandbox.ps1 -Offscreen -WaitReady

# 使用指定种子存档与独立工作目录（绝不修改 SeedDb 原文件）
powershell -ExecutionPolicy Bypass -File .\start-sandbox.ps1 `
  -KcoRoot "C:\path\to\KCO" `
  -WorkDir ".\.runtime\exp-run" `
  -SeedDb "C:\path\to\backups\my-seed.sqlite" `
  -WaitReady

# 停止沙盒（自动清理完整进程树，停止时无需指定 KCO_ROOT）
powershell -ExecutionPolicy Bypass -File .\start-sandbox.ps1 -Stop
# 若启动时指定了自定义 -WorkDir，停止时需传入相同的 -WorkDir
powershell -ExecutionPolicy Bypass -File .\start-sandbox.ps1 -Stop -WorkDir ".\.runtime\exp-run"
```

#### `start-sandbox.ps1` 参数一览

| 参数 | 默认值 | 说明 |
| --- | --- | --- |
| `-KcoRoot` | `$env:KCO_ROOT`（必填） | 上游 KCO 目录（严格只读；未传入且环境变量未设置时报错退出） |
| `-GamePort` | `3022` | 后端游戏服务监听端口 |
| `-KcpsPort` | `65511` | Electron KCPS 终端与 `/__sandbox/*` 控制面端口 |
| `-Token` | `""` | KCPS 协议鉴权 Token（留空则免鉴权） |
| `-WorkDir` | `.\.runtime\default` | 沙盒独立工作目录（禁止位于 `KcoRoot` 内） |
| `-SeedDb` | `""` | 显式种子 SQLite 路径；未指定且目标存档不存在时自动从 `KcoRoot` 只读复制 |
| `-Chs` | 关闭（日文原版） | 开启简体中文模式（`SANDBOX_CHS=1` / `KC_CHS=1`） |
| `-Headless` | 关闭 | 隐藏 Electron 窗口（`KC_HEADLESS=1`） |
| `-Offscreen` | 关闭 | 启用 Electron 离屏渲染（`KC_OFFSCREEN=1`） |
| `-WaitReady` | 关闭 | 阻塞等待 `/__sandbox/status` 确认后端与画布就绪 |
| `-Stop` | 关闭 | 读取 `WorkDir\pids.json` 并终止后端与浏览器进程树 |

---

## 4. 上游 KCO 升级指南

当前已验证兼容 **KCO 0.2.3**。当上游 KCO 发布新版本（例如 `C:\path\to\KCO-0.3.0`）时，**无需复制或修改新版本目录内的任何文件**：

1. 通过 `-KcoRoot` 参数或环境变量 `KCO_ROOT` 指向新目录：
   ```powershell
   powershell -ExecutionPolicy Bypass -File .\start-sandbox.ps1 `
     -KcoRoot "C:\path\to\KCO-0.3.0" `
     -WorkDir ".\.runtime\kco-upgrade-check" `
     -WaitReady
   ```
2. 启动器会在启动摘要中自动打印 `Contract` 检查结果，也可直接请求契约接口核验导出模块与 SQLite Schema 兼容性：
   ```powershell
   Invoke-RestMethod http://127.0.0.1:65511/__sandbox/contract | ConvertTo-Json -Depth 5
   ```
3. 确认返回 `ok: true` 且 `missingExports` / `missingTables` / `missingColumns` 均为空数组，即可安全切换；若出现缺失字段，仅需在 `kco-sandbox/backend/` 中做兼容适配，上游 KCO 目录保持零侵入。

---

## 5. `/__sandbox/*` 与 KCPS 终端 HTTP API 速查表

所有接口均可通过 `http://127.0.0.1:<KcpsPort>` 访问。`/__sandbox/*` 仅监听回环地址、无需 Token 且不受终端故障注入影响；标准 KCPS 接口在设置 `-Token` 时需附带 `?token=<Token>`。

### 5.1 沙盒控制平面（`/__sandbox/*`）

| 分类 | 方法 | 路径 | 请求体 / 查询参数 | 用途说明 |
| --- | --- | --- | --- | --- |
| 状态与契约 | `GET` | `/__sandbox/status` | — | 获取壳层状态、`stageRect`、后端健康与时钟状态、外网拦截列表与活跃故障 |
| 状态与契约 | `GET` | `/__sandbox/contract` | — | 校验上游 KCO 模块导出与 SQLite 表结构契约（`ok` / `schemaVersion` / `missing*`） |
| 页面重载 | `POST` | `/__sandbox/reload` | `{ wait?: true, timeoutMs?: 15000 }` | 清缓存重载游戏视图，可选等待画布重新就绪 |
| 终端故障注入 | `GET` | `/__sandbox/fault` | — | 列出当前 KCPS 终端层故障规则 |
| 终端故障注入 | `POST` | `/__sandbox/fault` | `{ pathPrefix, status, delayMs, remaining }` | 对 KCPS 终端路径注入 HTTP 状态码或延迟（`remaining: null` 表示持久生效） |
| 终端故障注入 | `DELETE` | `/__sandbox/fault` | — | 清空所有 KCPS 终端层故障规则 |
| 虚拟时钟 | `GET` | `/__sandbox/clock` | — | 查询虚拟时钟状态（`frozen` / `offsetMs` / `nowMs` / `iso`） |
| 虚拟时钟 | `POST` | `/__sandbox/clock/advance` | `{ deltaMs }` | 快进虚拟时钟（用于立即完成远征、入渠、疲劳恢复） |
| 虚拟时钟 | `POST` | `/__sandbox/clock/set` | `{ offsetMs?, nowMs? }` | 直接设定时钟偏移或绝对时间戳 |
| 虚拟时钟 | `POST` | `/__sandbox/clock/freeze` | `{ epochMs? }` | 冻结虚拟时钟（可指定冻结时刻） |
| 虚拟时钟 | `POST` | `/__sandbox/clock/unfreeze` | `{}` | 解除虚拟时钟冻结 |
| 虚拟时钟 | `POST` | `/__sandbox/clock/reset` | `{}` | 重置虚拟时钟为系统真实时间 |
| 状态编辑器 | `GET` | `/__sandbox/state/summary` | — | 获取当前提督、资源、舰队、舰船、入渠、远征、任务与陆航摘要 |
| 状态编辑器 | `POST` | `/__sandbox/state/ship` | `{ shipId, hp?, maxHp?, damageState?, condition?, fuel?, ammo?, level?, locked?, sallyArea? }` | 修改单舰血量/损伤态（`healthy\|shoha\|chuha\|taiha`）、疲劳、油弹、等级或锁船 |
| 状态编辑器 | `POST` | `/__sandbox/state/fleet` | `{ deckId, shipIds?, condition?, fillSupply?, damageState? }` | 调整舰队编成、一键补给或批量设置疲劳/损伤态 |
| 状态编辑器 | `POST` | `/__sandbox/state/dock` | `{ kind: "repair"\|"build", dockId, state?, shipId?, resultMasterId?, completeTime?, remainingSeconds? }` | 控制入渠/建造渠状态或剩余时间 |
| 状态编辑器 | `POST` | `/__sandbox/state/expedition` | `{ deckId, status?, completeTime?, remainingSeconds? }` | 修改远征状态（`running\|returning\|claimed\|idle`）或立即归港 |
| 状态编辑器 | `POST` | `/__sandbox/state/quest` | `{ questId, active?, progress?, completed?, periodKey?, progressJson? }` | 修改任务接取、进度与完成状态 |
| 状态编辑器 | `POST` | `/__sandbox/state/materials` | `{ fuel?, ammo?, steel?, bauxite?, buildKit?, repairKit?, devmat?, screw? }` | 设定四项资源及高速建造/修复材/开发资材/螺丝 |
| 状态编辑器 | `POST` | `/__sandbox/state/airbase` | `{ areaId, baseId, squadronId?, actionKind?, condition?, count? }` | 修改基地航空队行动状态、中队疲劳与机数 |
| KCSAPI Director | `GET` | `/__sandbox/director/rules` | — | 列出当前 KCSAPI 拦截与确定性篡改规则 |
| KCSAPI Director | `POST` | `/__sandbox/director/rules` | `{ type: "kcsapi_fault"\|"force_battle_damage"\|"override_response", ... }` | 注册 KCSAPI 故障/延迟、指定舰位大破（`slotIndex: 1..7`）或响应补丁规则 |
| KCSAPI Director | `DELETE` | `/__sandbox/director/rules` | `?id=...`（可选） | 删除单条或清空全部 Director 规则 |
| 快照热回滚 | `GET` | `/__sandbox/snapshots` | — | 列出工作目录内已保存的命名快照 |
| 快照热回滚 | `POST` | `/__sandbox/snapshots/save` | `{ name }` | 保存当前 SQLite 存档与虚拟时钟状态为命名快照 |
| 快照热回滚 | `POST` | `/__sandbox/snapshots/restore` | `{ name, restoreClock?: true }` | 热回滚存档与虚拟时钟（回滚后建议调用 `/__sandbox/reload` 刷新前端） |
| 请求追踪 | `GET` | `/__sandbox/trace` | `?limit=&since=&prefix=`（可选） | 读取最近的 KCSAPI 请求/响应追踪记录 |
| 请求追踪 | `DELETE` | `/__sandbox/trace` | — | 清空追踪缓冲区 |

### 5.2 标准 KCPS 终端接口

| 方法 | 路径 | 说明 |
| --- | --- | --- |
| `GET` | `/hello`, `/version` | 终端存活探测与版本信息 |
| `GET` | `/capture?format=jpeg\|png&width=&height=` | 截取游戏画布（默认 900x540 JPEG；PNG 默认 1200x720） |
| `GET` | `/mouse?type=enter\|move\|down\|up\|leave&x=&y=` | 发送归一化 `[0, 1]` 舞台鼠标事件 |
| `GET` | `/data?type=<slice>` | 读取 poi 兼容状态切片（如 `basic` / `ships` / `fleets` / `repairs`） |
| `GET` | `/response?type=<kcsapi_path>` | 读取最近一次指定 KCSAPI 响应体 |
| `GET` | `/request?type=<kcsapi_path>` | 读取最近一次指定 KCSAPI 请求参数 |
| `GET` | `/reload`（别名 `/refresh`, `/game/reload`） | 触发浏览器重载游戏页面 |

---

## 6. Python SDK 安装与示例

### 6.1 安装方式

SDK 位于 [`sdk/python/kco_sandbox_client.py`](sdk/python/kco_sandbox_client.py)（依赖 Python 3.11+ 与 `httpx`），支持标准包安装与直接源码导入：

```powershell
# 推荐：以可编辑模式安装（支持直接定位仓库内 backend/ 与 shell/）
pip install -e .

# 如需同时安装 E2E 测试依赖（opencv-python / numpy）
pip install -e ".[test]"

# 或在其他 uv 项目中作为本地可编辑依赖添加
uv add --editable C:\path\to\kco-sandbox
```

> 若使用非可编辑安装（wheel 复制到 `site-packages`），请通过 `sandbox_root=...` 或环境变量 `KCO_SANDBOX_ROOT` 指向本仓库根目录；若不安装，也可继续将 `sdk/python` 加入 `sys.path` 后直接 `import kco_sandbox_client`。

### 6.2 使用示例

```python
from kco_sandbox_client import KcoSandboxInstance

# 也可不传 kco_root，改为提前设置环境变量 KCO_ROOT
with KcoSandboxInstance(
    kco_root=r"C:\path\to\KCO",
    chs_enabled=False,
    headless=True,
) as sb:
    ctl = sb.controller

    # 1. 契约与状态自检
    contract = ctl.check_contract()
    assert contract["ok"], f"KCO contract mismatch: {contract}"

    # 2. 保存初始快照，方便每条用例秒级热回滚
    ctl.save_snapshot("baseline")

    # 3. 虚拟时钟快进（例如直接推进 20 分钟使远征/入渠完成）
    ctl.advance_clock(minutes=20)
    print("Virtual clock:", ctl.clock()["iso"])

    # 4. 确定性大破（Taiha）测试 + KCSAPI / 终端故障演练
    ctl.inject_battle_damage(slot_index=1, damage_state="taiha", remaining=1)
    ctl.inject_kcsapi_fault("/kcsapi/api_req_map/next", http_status=503, delay_ms=200, remaining=1)
    ctl.inject_terminal_fault(path_prefix="/capture", status=500, remaining=1)

    # ... 运行被测自动化流程，并用 trace / data 断言行为 ...
    trace = ctl.get_trace(limit=20)
    print("Recent KCSAPI calls:", len(trace.get("entries", [])))

    # 5. 清理故障并热回滚快照 + 刷新游戏页面
    ctl.clear_director_rules()
    ctl.clear_terminal_faults()
    ctl.restore_snapshot("baseline", reload_game=True, restore_clock=True)

    # 6. 标准 KCPS 截图与数据读取
    png_bytes = ctl.capture(fmt="png")
    basic = ctl.get_data("basic")
    print(f"Captured {len(png_bytes)} bytes, admiral={basic}")
```

如果沙盒已通过 `start-sandbox.ps1` 手动启动，也可以直接使用 `KcoSandboxController` 附着到运行中的端口：

```python
from kco_sandbox_client import KcoSandboxController

with KcoSandboxController("http://127.0.0.1:65511", token="") as ctl:
    print(ctl.status()["stageRect"])
    ctl.set_materials(fuel=50000, ammo=50000, steel=50000, bauxite=50000, instant_repair=200)
```

---

## 7. 端到端自检测试

仓库自带全栈端到端验收脚本 [`tests/verify_sandbox.py`](tests/verify_sandbox.py)（共 9 个套件，覆盖零污染快照、双渲染模式启动、截图与鼠标交互、14 个 `/data` 切片与 trace、状态编辑、虚拟时钟、快照热回滚、双层故障注入及 PowerShell 启动器生命周期）：

```powershell
$env:KCO_ROOT = "C:\path\to\KCO"
# 可选：提供 KCPS 模板数据目录（含 patterns.json、points.json 与 images/）以开启 OpenCV 模板匹配校验
$env:KCPS_DATA_DIR = "C:\path\to\kcps-data"

python tests/verify_sandbox.py
```

---

## 8. 开源协议

本项目基于 [MIT License](LICENSE) 开源。
