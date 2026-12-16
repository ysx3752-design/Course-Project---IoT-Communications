package main

// store_test.go —— 单元测试：自动登记设备的协议/命名推断与属性能力推断。

import "testing"

// TestEdgeProtocolAndName 表驱动测试 edgeProtocol 与 edgeDeviceName 的前缀/协议字段/后 4 位命名规则。
func TestEdgeProtocolAndName(t *testing.T) {
	cases := []struct {
		id       string
		data     map[string]any
		protocol string
		name     string
	}{
		{"zb_c8da29fffe0b5a64", nil, "zigbee", "Zigbee 设备 5a64"},
		{"ble_lamp_01", nil, "ble", "BLE 设备 p_01"},
		{"actuator_01", nil, "ble", "BLE 设备 r_01"},
		{"custom_1", map[string]any{"protocol": "ble"}, "ble", "BLE 设备 om_1"},
	}
	for _, tc := range cases {
		if got := edgeProtocol(tc.id, tc.data); got != tc.protocol {
			t.Fatalf("edgeProtocol(%q) = %q, want %q", tc.id, got, tc.protocol)
		}
		if got := edgeDeviceName(tc.id, tc.protocol); got != tc.name {
			t.Fatalf("edgeDeviceName(%q) = %q, want %q", tc.id, got, tc.name)
		}
	}
}

// TestInferPropertyCapability 表驱动测试 inferPropertyCapability 对各属性类型的推断与动作授权。
func TestInferPropertyCapability(t *testing.T) {
	cases := []struct {
		name     string
		value    any
		typ      string
		unit     string
		action   string
		writable bool
	}{
		{"temperature", 21.0, "number", "degC", "", false},
		{"humidity", 39.0, "number", "%RH", "", false},
		{"illuminance", 120.23, "number", "lux", "", false},
		{"power", true, "boolean", "", "set_power", true},
		{"contact", false, "boolean", "", "", false},
		{"mode", "auto", "string", "", "", false},
		{"voltage", 3.3, "number", "", "", false},
	}
	for _, tc := range cases {
		cap, action := inferPropertyCapability(tc.name, tc.value)
		if cap.Type != tc.typ || cap.Unit != tc.unit || cap.Writable != tc.writable || action != tc.action {
			t.Fatalf("inferPropertyCapability(%q) = %+v action=%q", tc.name, cap, action)
		}
	}
}
