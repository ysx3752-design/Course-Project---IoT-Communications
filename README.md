# TinyGate · 物联网边缘网关控制台

课程设计：边缘网关接入 MQTT 上报，经 Go 服务落库与广播，前端提供网页与小程序两套界面完成监控与控制。

## 目录结构

| 目录 | 说明 |
|---|---|
| `backend/` | Go 服务：RESTful API、MQTT 接入、WebSocket 广播、静态资源托管 |
| `web/` | 网页控制台，原生 HTML/CSS/JS，无构建步骤；顶部「规则编排」提供类 Scratch 积木拖拽规则编辑器 |
| `miniprogram/` | 微信小程序，原生架构，开发者工具直接打开 |
| `deploy/cloudrun/` | 云托管反向代理容器（Dockerfile + nginx 配置） |
| `design/` | 小程序图标，SVG 源文件与多尺寸导出 |

## 组员怎么跑

### 方式一：直接看效果（零配置）

浏览器打开 <http://39.107.159.76:8000/>，这就是线上运行的网页版，数据来自真实后端。

### 方式二：本地运行网页（改代码用）

**最省事：双击 `web/start.bat`**，它会起一个本地静态服务并自动打开浏览器。

手动方式：

```bash
git clone https://github.com/ysx3752-design/Course-Project---IoT-Communications.git
cd Course-Project---IoT-Communications/web
python -m http.server 8080
```

打开 <http://127.0.0.1:8080/>。本地同源没有后端，页面会自动回落到线上后端，改完刷新即可看到效果。

> 不建议直接双击 `index.html`。Chrome/Edge 对 `file://` 页面发起网络请求有额外限制，可能白屏；用上面的方式或在线地址最稳。

想连别的后端，地址后加参数：`http://127.0.0.1:8080/?api=http://192.168.1.10:8000/api/v1`

### 方式三：小程序

前提：**被管理员加为开发者**（微信公众平台 → 成员管理 → 添加成员，需要你的微信号）。否则开发者工具打开项目会提示无权限。

- 用微信开发者工具导入 `miniprogram/` 目录（或仓库根目录，配置里已指定 `miniprogramRoot`）
- 调试基础库需 **≥ 2.17.0**（用到 `wx.cloud.connectContainer`）
- 网络走云托管内网通道，环境 ID 在 `miniprogram/utils/config.js` 的 `CLOUDRUN_ENV`
- 若想用自己的 AppID 调试：把 `CLOUDRUN_ENV` 置空，会改为直连 HTTP，需在开发者工具勾选「不校验合法域名」

### 方式四：本地跑后端（可选）

需要 Go 1.22+、MySQL 8、Mosquitto。环境变量与默认值见 `backend/config.go`，把 `TG_MYSQL_DSN`、`TG_MQTT_BROKER` 指向本地实例后：

```bash
go run ./backend
```

## 接口约定

- 成功：`{ "data": ..., "request_id": "..." }`
- 失败：`{ "error": { "code": "...", "message": "..." }, "request_id": "..." }`，`code` 为字符串枚举
- 下发命令必须带 `Idempotency-Key` 请求头，重试复用同一个键
- `POST /devices/{id}/commands` 返回 `202` 仅代表受理，结果通过 WebSocket 推送或轮询 `GET /commands/{id}` 获取
- `state_revision` / `command_revision` 单调递增，命令进入终态后不可变

## 主要接口

```
GET  /api/v1/gateways
GET  /api/v1/gateways/{gateway_id}
GET  /api/v1/gateways/{gateway_id}/rules
POST /api/v1/gateways/{gateway_id}/rules
POST /api/v1/rules/compile
GET  /api/v1/devices
GET  /api/v1/devices/{id}
GET  /api/v1/devices/{id}/events
POST /api/v1/devices/{id}/commands
GET  /api/v1/commands/{id}
WS   /api/v1/ws
```

## 2026-12-27 更新说明

- **BLE 调光与 Zigbee 开关统一控制**：
  - 后端 `backend/store.go` / `api.go` / `models.go` 与网页端 `web/app.js` 支持 `brightness` 属性推断与 `set_brightness`（0–100）动作，兼容复合 Zigbee 设备（传感器 + `power`/`set_power` 同端点）。
- **真实设备展示与稳定性修复**：
  - `TG_SEED_DEMO=1` 改为显式开启演示种子数据（默认关闭并清理遗留演示设备，仅展示真实上报的网关与子设备）。
  - 实时 `property_reported`（`replayed=false`）事件自动置设备为 `online=1`，避免重连补传后设备长时间显示离线。
  - `UpdateCommandStatus` 对未知 `command_id`（如网关局域网或本地规则命令）优雅忽略而非报错。
- **Web 控制台体验优化**：
  - 修复亮度滑块松手后 `100% -> 目标值` 视觉回弹问题。
  - 统一 `fmtValue()` 格式化浮点读数与开关状态（`开启/关闭`），多端点 `capsText()` 聚合能力展示。
- **验证**：`go vet ./...` 与 `go test ./...`（6/6）通过，`node --check web/app.js` 通过，已在局域网暂存环境与 TinyGate 网关 / BLE S3 / Zigbee C6 实机联调通过。
- 修复桌面端左侧栏与右侧详情区重叠遮盖（`.side` / `.panel` / `.list` / `.item` / `.detail` 补齐 `min-width: 0` 与 `overflow: hidden` 约束）。
- Web 控制台支持多端点执行器（如 ESP32-S3 端点 1 亮度滑块 + 端点 2 蜂鸣器独立开关同页控制）。

## 云控规则（`.tgs` → `.tgc` 下发）

规则源码是 `tgscript-v1` 文本（`.tgs`），由 `backend/rules` 编译器编译为 `.tgc` 二进制产物后，
通过 MQTT `tinygate/v1/gateways/{gateway_id}/rules`（`format: "tgc-v1"`，`content` 为 base64）
下发给网关；网关回 `/rules_result`，服务端订阅并记录最近回执。

- 命令行编译：`cd backend && go run ./cmd/rulec ../../rules.tgs ../../rules.tgc`
  （`-b64` 同时打印便于调试的 base64 payload）
- `POST /api/v1/rules/compile`：请求 `{"source":"<tgs>"}`，返回 `tgc_base64`、`tgc_size` 与规则摘要
- `POST /api/v1/gateways/{gateway_id}/rules`：请求 `{"source":"<tgs>","ruleset_id":"..."}`（`ruleset_id` 可省略），编译并下发
- `GET /api/v1/gateways/{gateway_id}/rules`：查看最近一次网关 `rules_result`
- 网页控制台顶部切到「规则编排」：左侧积木箱拖拽（或点击）“条件比较 / 并且 / 或者 / 不是”拼装规则，支持多规则、设备/端点/属性/操作符/阈值下拉、执行动作、迟滞、冷却；右下实时预览 `tgscript-v1`，点击「校验编译」查看服务端编译结果，「下发到网关」后轮询 `/rules_result` 显示 `applied/rejected`
- 编辑器会把草稿保存在浏览器 `localStorage`，并提供「载入示例」
- 语法、`.tgc` 格式与限制见 `../TinyGate/docs/rules-script.md`
- 测试：`go test ./...`（含编译器、`.tgc` 编解码/损坏拒绝、与网关 Rust fixture 的字节一致性、编译 API）
