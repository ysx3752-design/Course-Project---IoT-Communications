package main

// api.go —— HTTP 接口层：路由、中间件、各接口处理函数、分页游标与后台清扫器。

import (
	"bytes"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log"
	"net/http"
	"os"
	"strconv"
	"strings"
	"time"

	"tinygate/rules"
)

type API struct {
	store *Store
	hub   *Hub
	mq    *MQTT
	cfg   Config
}

// NewAPI 组装 API 处理器，注入数据层、实时推送、MQTT 与配置。
func NewAPI(st *Store, hub *Hub, mq *MQTT, cfg Config) *API {
	return &API{store: st, hub: hub, mq: mq, cfg: cfg}
}

// ---------- 响应包裹 ----------

// writeData 输出统一成功响应 {data, request_id}。
func writeData(w http.ResponseWriter, status int, data any) {
	jsonHeader(w)
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(map[string]any{
		"data":       data,
		"request_id": newRequestID(),
	})
}

// writeErr 输出统一错误响应 {error:{code,message}, request_id}。
func writeErr(w http.ResponseWriter, status int, code, msg string) {
	jsonHeader(w)
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(map[string]any{
		"error":      ErrorBody{Code: code, Message: msg},
		"request_id": newRequestID(),
	})
}

// writeAccepted 用于 202：按 REST 惯例给出新资源的 Location
func writeAccepted(w http.ResponseWriter, location string, data any) {
	w.Header().Set("Location", location)
	writeData(w, 202, data)
}

// writeList 输出列表响应 {items, next_cursor}，next_cursor 为 nil 表示没有下一页。
func writeList(w http.ResponseWriter, status int, items any, nextCursor *string) {
	writeData(w, status, map[string]any{"items": items, "next_cursor": nextCursor})
}

// ---------- 游标 ----------

// encCursor 把 offset 编码成 base64 不透明游标（网关/设备列表分页用）。
func encCursor(offset int) string {
	return base64.RawURLEncoding.EncodeToString([]byte("o:" + strconv.Itoa(offset)))
}

// decCursor 解码 offset 游标，非法输入返回 false。
func decCursor(s string) (int, bool) {
	raw, err := base64.RawURLEncoding.DecodeString(s)
	if err != nil || !strings.HasPrefix(string(raw), "o:") {
		return 0, false
	}
	n, err := strconv.Atoi(strings.TrimPrefix(string(raw), "o:"))
	if err != nil || n < 0 {
		return 0, false
	}
	return n, true
}

// encEventCursor 把 (received_at_ms, event_id) 编码成事件分页游标。
func encEventCursor(ms int64, id string) string {
	return base64.RawURLEncoding.EncodeToString([]byte("k:" + strconv.FormatInt(ms, 10) + ":" + id))
}

// decEventCursor 解码事件游标，格式不对返回 false。
func decEventCursor(s string) (int64, string, bool) {
	raw, err := base64.RawURLEncoding.DecodeString(s)
	if err != nil {
		return 0, "", false
	}
	parts := strings.SplitN(string(raw), ":", 3)
	if len(parts) != 3 || parts[0] != "k" {
		return 0, "", false
	}
	ms, err := strconv.ParseInt(parts[1], 10, 64)
	if err != nil {
		return 0, "", false
	}
	return ms, parts[2], true
}

// pageParams 从 query 解析 limit（1..100，默认 20）与 cursor 偏移。
func pageParams(r *http.Request) (int, int) {
	limit := 20
	if v := r.URL.Query().Get("limit"); v != "" {
		if n, err := strconv.Atoi(v); err == nil {
			limit = n
		}
	}
	if limit < 1 {
		limit = 1
	}
	if limit > 100 {
		limit = 100
	}
	offset := 0
	if c := r.URL.Query().Get("cursor"); c != "" {
		if n, ok := decCursor(c); ok {
			offset = n
		}
	}
	return limit, offset
}

// ---------- 中间件 ----------

// withMiddleware 包装 CORS、OPTIONS 预检、panic 兜底和 Bearer 鉴权（/api/v1 下除 /ws 外都要求令牌）。
func (a *API) withMiddleware(h http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if origin := r.Header.Get("Origin"); origin != "" {
			if allow := allowOrigin(a.cfg.CORSOrigins, origin); allow != "" {
				w.Header().Set("Access-Control-Allow-Origin", allow)
				w.Header().Set("Vary", "Origin")
			}
		}
		w.Header().Set("Access-Control-Allow-Methods", "GET,POST,PUT,DELETE,OPTIONS")
		w.Header().Set("Access-Control-Allow-Headers", "Authorization,Content-Type,Idempotency-Key")
		w.Header().Set("Access-Control-Max-Age", "600")

		if r.Method == http.MethodOptions {
			w.WriteHeader(http.StatusNoContent)
			return
		}

		defer func() {
			if rec := recover(); rec != nil {
				log.Printf("panic: %v %s %s", rec, r.Method, r.URL.Path)
				writeErr(w, 500, "INTERNAL_ERROR", "服务内部异常")
			}
		}()

		// WebSocket 用首帧 authenticate 鉴权（浏览器无法自定义握手头），其余 API 走 Bearer
		needAuth := strings.HasPrefix(r.URL.Path, "/api/v1") && r.URL.Path != "/api/v1/ws"
		if needAuth && a.cfg.Token != "" {
			auth := r.Header.Get("Authorization")
			if !strings.HasPrefix(auth, "Bearer ") || strings.TrimPrefix(auth, "Bearer ") != a.cfg.Token {
				writeErr(w, 401, "UNAUTHENTICATED", "缺少或无效的访问令牌")
				return
			}
		}

		h.ServeHTTP(w, r)
	})
}

// Routes 注册全部 HTTP 路由，并在同一端口挂载 web/ 静态前端。
func (a *API) Routes() http.Handler {
	mux := http.NewServeMux()

	mux.HandleFunc("GET /healthz", a.health)
	mux.HandleFunc("GET /api/v1/gateways", a.listGateways)
	mux.HandleFunc("GET /api/v1/gateways/{gateway_id}", a.getGateway)
	mux.HandleFunc("GET /api/v1/devices", a.listDevices)
	mux.HandleFunc("GET /api/v1/devices/{device_id}", a.getDevice)
	mux.HandleFunc("POST /api/v1/devices/{device_id}/commands", a.createCommand)
	mux.HandleFunc("GET /api/v1/devices/{device_id}/events", a.listEvents)
	mux.HandleFunc("GET /api/v1/commands/{command_id}", a.getCommand)
	mux.HandleFunc("POST /api/v1/rules/compile", a.compileRules)
	mux.HandleFunc("POST /api/v1/gateways/{gateway_id}/rules", a.publishRules)
	mux.HandleFunc("GET /api/v1/gateways/{gateway_id}/rules", a.getRulesResult)
	mux.HandleFunc("GET /api/v1/ws", a.hub.Handle)

	// 同一个端口顺带托管前端静态文件，省掉一次反向代理
	if a.cfg.WebDir != "" {
		if st, err := os.Stat(a.cfg.WebDir); err == nil && st.IsDir() {
			mux.Handle("/", http.FileServer(http.Dir(a.cfg.WebDir)))
			log.Printf("静态前端已挂载: %s", a.cfg.WebDir)
		}
	}

	return a.withMiddleware(mux)
}

// health GET /healthz：返回服务状态、MQTT 连接状态、WS 连接数与服务器时间。
func (a *API) health(w http.ResponseWriter, r *http.Request) {
	jsonHeader(w)
	_ = json.NewEncoder(w).Encode(map[string]any{
		"status":     "ok",
		"mqtt":       a.mq.Connected(),
		"ws_clients": a.hub.Count(),
		"time_ms":    nowMs(),
	})
}

// ---------- 网关 ----------

// listGateways GET /api/v1/gateways：分页返回网关列表。
func (a *API) listGateways(w http.ResponseWriter, r *http.Request) {
	limit, offset := pageParams(r)
	items, err := a.store.ListGateways(limit, offset)
	if err != nil {
		writeErr(w, 500, "INTERNAL_ERROR", err.Error())
		return
	}
	total, err := a.store.CountGateways()
	if err != nil {
		writeErr(w, 500, "INTERNAL_ERROR", err.Error())
		return
	}
	var next *string
	if offset+len(items) < total {
		c := encCursor(offset + len(items))
		next = &c
	}
	writeList(w, 200, items, next)
}

// getGateway GET /api/v1/gateways/{gateway_id}：返回单个网关。
func (a *API) getGateway(w http.ResponseWriter, r *http.Request) {
	g, err := a.store.GetGateway(r.PathValue("gateway_id"))
	if errors.Is(err, errNotFound) {
		writeErr(w, 404, "NOT_FOUND", "网关不存在")
		return
	}
	if err != nil {
		writeErr(w, 500, "INTERNAL_ERROR", err.Error())
		return
	}
	writeData(w, 200, g)
}

// ---------- 设备 ----------

// listDevices GET /api/v1/devices：分页返回设备，可用 gateway_id 过滤。
func (a *API) listDevices(w http.ResponseWriter, r *http.Request) {
	limit, offset := pageParams(r)
	items, err := a.store.ListDevices(r.URL.Query().Get("gateway_id"), limit, offset)
	if err != nil {
		writeErr(w, 500, "INTERNAL_ERROR", err.Error())
		return
	}
	var next *string
	if len(items) == limit {
		c := encCursor(offset + len(items))
		next = &c
	}
	writeList(w, 200, items, next)
}

// getDevice GET /api/v1/devices/{device_id}：返回单个设备快照。
func (a *API) getDevice(w http.ResponseWriter, r *http.Request) {
	d, err := a.store.GetDevice(r.PathValue("device_id"))
	if errors.Is(err, errNotFound) {
		writeErr(w, 404, "NOT_FOUND", "设备不存在")
		return
	}
	if err != nil {
		writeErr(w, 500, "INTERNAL_ERROR", err.Error())
		return
	}
	writeData(w, 200, d)
}

// ---------- 命令 ----------

type createCommandReq struct {
	Endpoint  string          `json:"endpoint"`
	Action    string          `json:"action"`
	Params    json.RawMessage `json:"params"`
	TimeoutMs *int            `json:"timeout_ms"`
}

type parsedCommandReq struct {
	Endpoint  string
	Action    string
	Params    CommandParams
	TimeoutMs int
}

func commandFingerprint(req parsedCommandReq) string {
	target := ""
	if req.Params.Power != nil {
		target = fmt.Sprintf("%t", *req.Params.Power)
	} else if req.Params.Brightness != nil {
		target = fmt.Sprintf("%d", *req.Params.Brightness)
	}
	return fmt.Sprintf("%s|%s|%s|%d", req.Endpoint, req.Action, target, req.TimeoutMs)
}

// parseCreateCommandRequest validates command parameters without coercing JSON numbers.
func parseCreateCommandRequest(body []byte) (parsedCommandReq, string) {
	var raw createCommandReq
	dec := json.NewDecoder(strings.NewReader(string(body)))
	dec.DisallowUnknownFields()
	if err := dec.Decode(&raw); err != nil {
		return parsedCommandReq{}, "请求体不是合法 JSON"
	}
	if err := dec.Decode(&struct{}{}); err != io.EOF {
		return parsedCommandReq{}, "请求体不是合法 JSON"
	}
	if raw.Endpoint == "" {
		return parsedCommandReq{}, "endpoint 不能为空"
	}
	parsed := parsedCommandReq{Endpoint: raw.Endpoint, Action: raw.Action, TimeoutMs: 5000}
	if raw.TimeoutMs != nil {
		parsed.TimeoutMs = *raw.TimeoutMs
		if parsed.TimeoutMs < 100 || parsed.TimeoutMs > 30000 {
			return parsedCommandReq{}, "timeout_ms 取值范围 100..30000"
		}
	}
	var params map[string]json.RawMessage
	if len(raw.Params) == 0 || json.Unmarshal(raw.Params, &params) != nil || params == nil {
		return parsedCommandReq{}, "params 必须是对象"
	}
	switch raw.Action {
	case "set_power":
		var power bool
		v, ok := params["power"]
		if !ok || (string(bytes.TrimSpace(v)) != "true" && string(bytes.TrimSpace(v)) != "false") || json.Unmarshal(v, &power) != nil {
			return parsedCommandReq{}, "params.power 必填且为 boolean"
		}
		parsed.Params.Power = &power
	case "set_brightness":
		var brightness int
		v, ok := params["brightness"]
		if !ok || len(bytes.TrimSpace(v)) == 0 || bytes.TrimSpace(v)[0] < '0' || bytes.TrimSpace(v)[0] > '9' || json.Unmarshal(v, &brightness) != nil || brightness < 0 || brightness > 100 {
			return parsedCommandReq{}, "params.brightness 必填且为 0..100 的整数"
		}
		parsed.Params.Brightness = &brightness
	default:
		return parsedCommandReq{}, "不支持的 action"
	}
	return parsed, ""
}

// createCommand POST /api/v1/devices/{device_id}/commands：校验幂等键、能力与在线状态后落库并发布 MQTT，返回 202。
func (a *API) createCommand(w http.ResponseWriter, r *http.Request) {
	deviceID := r.PathValue("device_id")

	// 契约：鉴权后先检查幂等重放，再检查在线状态
	key := r.Header.Get("Idempotency-Key")
	if key == "" || len(key) > 128 {
		writeErr(w, 400, "INVALID_ARGUMENT", "缺少 Idempotency-Key")
		return
	}

	body, err := io.ReadAll(http.MaxBytesReader(w, r.Body, 1<<16))
	if err != nil {
		writeErr(w, 400, "INVALID_ARGUMENT", "请求体不是合法 JSON")
		return
	}
	req, parseErr := parseCreateCommandRequest(body)
	if parseErr != "" {
		writeErr(w, 400, "INVALID_ARGUMENT", parseErr)
		return
	}

	scope := "dev:" + deviceID + "|key:" + key
	fingerprint := commandFingerprint(req)

	if fp, cmdID, ok, err := a.store.GetIdempotent(scope); err != nil {
		writeErr(w, 500, "INTERNAL_ERROR", err.Error())
		return
	} else if ok {
		if fp != fingerprint {
			writeErr(w, 409, "IDEMPOTENCY_CONFLICT", "同一 Idempotency-Key 对应了不同请求")
			return
		}
		cmd, err := a.store.GetCommand(cmdID)
		if err == nil {
			writeAccepted(w, "/api/v1/commands/"+cmd.CommandID, cmd)
			return
		}
	}

	dev, err := a.store.GetDevice(deviceID)
	if errors.Is(err, errNotFound) {
		writeErr(w, 404, "NOT_FOUND", "设备不存在")
		return
	}
	if err != nil {
		writeErr(w, 500, "INTERNAL_ERROR", err.Error())
		return
	}

	// 契约：能力校验
	ep, okCap := dev.Capabilities[req.Endpoint]
	if !okCap || !contains(ep.Actions, req.Action) {
		writeErr(w, 422, "UNSUPPORTED_ACTION", "设备不支持该动作")
		return
	}

	// 契约：即时控制要求网关与设备同时在线
	gw, err := a.store.GetGateway(dev.GatewayID)
	if err != nil || gw == nil || !gw.Online {
		writeErr(w, 409, "GATEWAY_OFFLINE", "网关当前离线")
		return
	}
	if !dev.Online {
		writeErr(w, 409, "DEVICE_OFFLINE", "设备当前离线")
		return
	}

	t := nowMs()
	cmd := &Command{
		CommandID:       randID("cmd_"),
		GatewayID:       dev.GatewayID,
		DeviceID:        dev.DeviceID,
		Endpoint:        req.Endpoint,
		Action:          req.Action,
		Params:          req.Params,
		Status:          "queued",
		IssuedAtMs:      t,
		ExpiresAtMs:     t + int64(req.TimeoutMs),
		UpdatedAtMs:     t,
		CommandRevision: 1,
	}
	if err := a.store.InsertCommand(cmd); err != nil {
		writeErr(w, 500, "INTERNAL_ERROR", err.Error())
		return
	}
	if err := a.store.PutIdempotent(scope, fingerprint, cmd.CommandID); err != nil {
		log.Printf("幂等键写入失败: %v", err)
	}

	gc := GatewayCommand{
		SchemaVersion: 1,
		CommandID:     cmd.CommandID,
		GatewayID:     cmd.GatewayID,
		DeviceID:      cmd.DeviceID,
		Endpoint:      cmd.Endpoint,
		Action:        cmd.Action,
		Params:        cmd.Params,
		IssuedAtMs:    cmd.IssuedAtMs,
		ExpiresAtMs:   cmd.ExpiresAtMs,
	}
	if err := a.mq.PublishCommand(gc); err != nil {
		log.Printf("命令 %s 下发失败: %v（保持 queued，等待过期）", cmd.CommandID, err)
	} else if next, changed, err := a.store.UpdateCommandStatus(cmd.CommandID, "dispatched", nil, nil, -1); err == nil && changed {
		cmd = next
		a.hub.Broadcast(cmd.GatewayID, Notification{SchemaVersion: 1, Type: "command.updated", Data: cmd})
	}

	writeAccepted(w, "/api/v1/commands/"+cmd.CommandID, cmd)
}

// contains 判断字符串 v 是否在切片 list 中。
func contains(list []string, v string) bool {
	for _, x := range list {
		if x == v {
			return true
		}
	}
	return false
}

// getCommand GET /api/v1/commands/{command_id}：查询命令当前状态（供前端轮询兜底）。
func (a *API) getCommand(w http.ResponseWriter, r *http.Request) {
	cmd, err := a.store.GetCommand(r.PathValue("command_id"))
	if errors.Is(err, errNotFound) {
		writeErr(w, 404, "NOT_FOUND", "命令不存在")
		return
	}
	if err != nil {
		writeErr(w, 500, "INTERNAL_ERROR", err.Error())
		return
	}
	writeData(w, 200, cmd)
}

// ---------- 云控规则（tgs -> tgc，MQTT /rules 下发） ----------

type compileRulesReq struct {
	Source string `json:"source"`
}

type publishRulesReq struct {
	Source    string `json:"source"`
	RulesetID string `json:"ruleset_id,omitempty"`
}

func ruleSummary(rs *rules.RuleSet) []map[string]any {
	out := make([]map[string]any, 0, len(rs.Rules))
	for _, rule := range rs.Rules {
		action := "unknown"
		switch rule.Action.Kind {
		case rules.ActionSetPower:
			action = "set_power"
		case rules.ActionSetBrightness:
			action = "set_brightness"
		}
		out = append(out, map[string]any{
			"id":              rule.ID,
			"enabled":         rule.Enabled,
			"expression":      rule.Expression,
			"cooldown_s":      rule.CooldownS,
			"action":          action,
			"action_device":   rule.Action.Device.String(),
			"action_endpoint": rule.Action.Endpoint,
		})
	}
	return out
}

func (a *API) compileRules(w http.ResponseWriter, r *http.Request) {
	var req compileRulesReq
	if err := json.NewDecoder(http.MaxBytesReader(w, r.Body, 64<<10)).Decode(&req); err != nil {
		writeErr(w, 400, "INVALID_ARGUMENT", "请求体不是合法 JSON（需要 source 字段）")
		return
	}
	if strings.TrimSpace(req.Source) == "" {
		writeErr(w, 400, "INVALID_ARGUMENT", "source 不能为空")
		return
	}
	rs, err := rules.Compile(req.Source)
	if err != nil {
		writeErr(w, 400, "INVALID_RULES", err.Error())
		return
	}
	tgc, err := rules.EncodeTGC(rs)
	if err != nil {
		writeErr(w, 400, "INVALID_RULES", err.Error())
		return
	}
	writeData(w, 200, map[string]any{
		"format":     "tgc-v1",
		"rule_count": len(rs.Rules),
		"tgc_size":   len(tgc),
		"tgc_base64": rules.Base64Encode(tgc),
		"rules":      ruleSummary(rs),
	})
}

func (a *API) publishRules(w http.ResponseWriter, r *http.Request) {
	gatewayID := r.PathValue("gateway_id")
	if _, err := a.store.GetGateway(gatewayID); errors.Is(err, errNotFound) {
		writeErr(w, 404, "NOT_FOUND", "网关不存在")
		return
	} else if err != nil {
		writeErr(w, 500, "INTERNAL_ERROR", err.Error())
		return
	}
	var req publishRulesReq
	if err := json.NewDecoder(http.MaxBytesReader(w, r.Body, 64<<10)).Decode(&req); err != nil {
		writeErr(w, 400, "INVALID_ARGUMENT", "请求体不是合法 JSON（需要 source 字段）")
		return
	}
	if strings.TrimSpace(req.Source) == "" {
		writeErr(w, 400, "INVALID_ARGUMENT", "source 不能为空")
		return
	}
	rs, err := rules.Compile(req.Source)
	if err != nil {
		writeErr(w, 400, "INVALID_RULES", err.Error())
		return
	}
	tgc, err := rules.EncodeTGC(rs)
	if err != nil {
		writeErr(w, 400, "INVALID_RULES", err.Error())
		return
	}
	if len(tgc) > rules.MaxRemoteTGCBytes {
		writeErr(w, 413, "PAYLOAD_TOO_LARGE", fmt.Sprintf("编译后的 tgc 为 %d 字节，超过远程下发上限 %d 字节", len(tgc), rules.MaxRemoteTGCBytes))
		return
	}
	rulesetID := strings.TrimSpace(req.RulesetID)
	if rulesetID == "" {
		rulesetID = randID("rules_")
	}
	if len(rulesetID) > 128 {
		writeErr(w, 400, "INVALID_ARGUMENT", "ruleset_id 最长 128 字符")
		return
	}
	revision := nowMs()
	if err := a.mq.PublishRules(gatewayID, rulesetID, revision, tgc); err != nil {
		writeErr(w, 503, "UNAVAILABLE", "规则下发失败: "+err.Error())
		return
	}
	writeData(w, 202, map[string]any{
		"status":     "published",
		"gateway_id": gatewayID,
		"ruleset_id": rulesetID,
		"revision":   revision,
		"format":     "tgc-v1",
		"rule_count": len(rs.Rules),
		"tgc_size":   len(tgc),
	})
}

func (a *API) getRulesResult(w http.ResponseWriter, r *http.Request) {
	gatewayID := r.PathValue("gateway_id")
	if res, ok := a.mq.RulesResult(gatewayID); ok {
		writeData(w, 200, map[string]any{"gateway_id": gatewayID, "result": res})
		return
	}
	writeData(w, 200, map[string]any{"gateway_id": gatewayID, "result": nil})
}

// ---------- 事件 ----------

// listEvents GET /api/v1/devices/{device_id}/events：按接收时间倒序返回事件，支持时间范围与游标翻页。
func (a *API) listEvents(w http.ResponseWriter, r *http.Request) {
	deviceID := r.PathValue("device_id")
	q := r.URL.Query()

	limit, _ := pageParams(r)

	var from, to *int64
	if v := q.Get("from_at_ms"); v != "" {
		if n, err := strconv.ParseInt(v, 10, 64); err == nil {
			from = &n
		}
	}
	if v := q.Get("to_at_ms"); v != "" {
		if n, err := strconv.ParseInt(v, 10, 64); err == nil {
			to = &n
		}
	}

	var beforeMs *int64
	beforeID := ""
	if c := q.Get("cursor"); c != "" {
		if ms, id, ok := decEventCursor(c); ok {
			beforeMs = &ms
			beforeID = id
		}
	}

	items, hasMore, err := a.store.ListEvents(deviceID, from, to, limit, beforeMs, beforeID)
	if err != nil {
		writeErr(w, 500, "INTERNAL_ERROR", err.Error())
		return
	}

	var next *string
	if hasMore && len(items) > 0 {
		last := items[len(items)-1]
		c := encEventCursor(last.ReceivedAtMs, last.EventID)
		next = &c
	}
	writeList(w, 200, items, next)
}

// ---------- 后台任务 ----------

// StartSweeper 负责命令过期与幂等键清理。
func StartSweeper(store *Store, hub *Hub) {
	go func() {
		tick := time.NewTicker(1 * time.Second)
		defer tick.Stop()
		lastPurge := time.Now()
		for range tick.C {
			ids, err := store.ExpiredCommands(nowMs())
			if err == nil {
				for _, id := range ids {
					cmd, changed, err := store.UpdateCommandStatus(id, "expired", nil,
						&ErrorBody{Code: "COMMAND_EXPIRED", Message: "命令到期仍未收到设备确认"}, -1)
					if err == nil && changed && cmd != nil {
						hub.Broadcast(cmd.GatewayID, Notification{SchemaVersion: 1, Type: "command.updated", Data: cmd})
					}
				}
			}
			if time.Since(lastPurge) > time.Hour {
				lastPurge = time.Now()
				// 契约：幂等键至少保存 24 小时
				_ = store.PurgeIdempotency(nowMs() - 24*3600*1000)
			}
		}
	}()
}
