# TinyGate · 物联网边缘网关控制台

课程设计：边缘网关接入 MQTT 上报，经 Go 服务落库与广播，前端提供网页与小程序两套界面完成监控与控制。

## 目录结构

| 目录 | 说明 |
|---|---|
| `backend/` | Go 服务：RESTful API、MQTT 接入、WebSocket 广播、静态资源托管 |
| `web/` | 网页控制台，原生 HTML/CSS/JS，无构建步骤 |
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
GET  /api/v1/devices
GET  /api/v1/devices/{id}
GET  /api/v1/devices/{id}/events
POST /api/v1/devices/{id}/commands
GET  /api/v1/commands/{id}
WS   /api/v1/ws
```
