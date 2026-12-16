package main

// config.go —— 配置加载（TG_* 环境变量）与通用小工具（时间戳、随机 ID、CORS 判定）。

import (
	"crypto/rand"
	"encoding/hex"
	"net/http"
	"os"
	"strings"
	"time"
)

type Config struct {
	Addr        string
	MySQLDSN    string
	MQTTBroker  string
	MQTTUser    string
	MQTTPass    string
	Token       string
	CORSOrigins string
	WebDir      string
}

// env 读取环境变量，未设置时返回默认值 def。
func env(k, def string) string {
	if v := os.Getenv(k); v != "" {
		return v
	}
	return def
}

// loadConfig 汇总所有 TG_* 环境变量生成 Config，缺省值用于本地开发。
func loadConfig() Config {
	return Config{
		Addr: env("TG_ADDR", ":8080"),
		MySQLDSN: env("TG_MYSQL_DSN",
			"tinygate:CHANGE_ME@tcp(127.0.0.1:3306)/tinygate?charset=utf8mb4&loc=UTC&timeout=5s"),
		MQTTBroker:  env("TG_MQTT_BROKER", "tcp://127.0.0.1:1883"),
		MQTTUser:    env("TG_MQTT_USER", "backend"),
		MQTTPass:    env("TG_MQTT_PASS", "CHANGE_ME"),
		Token:       env("TG_TOKEN", "tinygate-demo-token"),
		CORSOrigins: env("TG_CORS", "*"),
		WebDir:      env("TG_WEB_DIR", "web"),
	}
}

// nowMs 返回当前 Unix 毫秒时间戳（全项目统一时间单位）。
func nowMs() int64 { return time.Now().UnixMilli() }

// msPtr 取 int64 地址，用于可空的毫秒时间戳字段。
func msPtr(v int64) *int64 { return &v }

// msVal 解引用可空时间戳，nil 时返回 0。
func msVal(p *int64) int64 {
	if p == nil {
		return 0
	}
	return *p
}

// randID 用 crypto/rand 生成「前缀 + 12 位十六进制」的随机 ID（命令 ID、请求 ID 等）。
func randID(prefix string) string {
	b := make([]byte, 6)
	if _, err := rand.Read(b); err != nil {
		return prefix + hex.EncodeToString([]byte(time.Now().Format("150405.000")))
	}
	return prefix + hex.EncodeToString(b)
}

// 契约：request_id 必填，1..128 字符
func newRequestID() string { return randID("req_") }

// allowOrigin 判定 CORS 来源：配置为 * 时放行全部，否则与逗号分隔的白名单比对。
func allowOrigin(conf string, origin string) string {
	if conf == "*" {
		return "*"
	}
	for _, o := range strings.Split(conf, ",") {
		if strings.TrimSpace(o) == origin {
			return origin
		}
	}
	return ""
}

// jsonHeader 统一设置 JSON 响应头。
func jsonHeader(w http.ResponseWriter) {
	w.Header().Set("Content-Type", "application/json; charset=utf-8")
}
