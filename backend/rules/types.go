// Package rules implements the TinyGate rule-script compiler (tgs -> tgc,
// tg compiled file) and the compiled .tgc container shared with the gateway VM.
package rules

import (
	"encoding/hex"
	"fmt"
	"strings"
)

const (
	MaxRules          = 16
	MaxScriptBytes    = 7 * 1024
	MaxTGCBytes       = 7 * 1024
	MaxRemoteTGCBytes = 4 * 1024
	SupportedVersion  = 1
	DefaultCooldownS  = 30
	MaxInstructions   = 64
	MaxStackDepth     = 8
	MaxConsts         = 32
	MaxProps          = 16
)

// CompileError reports a script error with a 1-based source line (0 = file).
type CompileError struct {
	Line    int
	Message string
}

func (e *CompileError) Error() string {
	if e.Line == 0 {
		return e.Message
	}
	return fmt.Sprintf("line %d: %s", e.Line, e.Message)
}

func compileErr(line int, format string, args ...any) error {
	return &CompileError{Line: line, Message: fmt.Sprintf(format, args...)}
}

// DeviceKind matches the .tgc device type tags.
type DeviceKind uint8

const (
	DeviceAny    DeviceKind = 0
	DeviceZigbee DeviceKind = 1
	DeviceBle    DeviceKind = 2
)

// Device stores Zigbee EUI-64 bytes in SDK order (same as Rust DeviceId) or
// BLE MAC bytes in display order.
type Device struct {
	Kind  DeviceKind
	Bytes []byte
}

func (d Device) IsZero() bool {
	return len(d.Bytes) == 0
}

func (d Device) IsBLE() bool { return d.Kind == DeviceBle }

func (d Device) String() string {
	switch d.Kind {
	case DeviceZigbee:
		if len(d.Bytes) != 8 {
			return ""
		}
		var b [8]byte
		for i := 0; i < 8; i++ {
			b[i] = d.Bytes[7-i]
		}
		return "zb_" + hex.EncodeToString(b[:])
	case DeviceBle:
		if len(d.Bytes) != 6 {
			return ""
		}
		return "ble_" + hex.EncodeToString(d.Bytes)
	default:
		return "*"
	}
}

func devicesEqual(a, b Device) bool {
	if a.Kind != b.Kind || len(a.Bytes) != len(b.Bytes) {
		return false
	}
	for i := range a.Bytes {
		if a.Bytes[i] != b.Bytes[i] {
			return false
		}
	}
	return true
}

func ParseDevice(text string) (Device, error) {
	if strings.HasPrefix(text, "zb_") && len(text) == 19 {
		raw, err := hex.DecodeString(text[3:])
		if err != nil {
			return Device{}, fmt.Errorf("invalid Zigbee device ID")
		}
		// Rust parses into ieee.iter_mut().rev(), i.e. text bytes reversed.
		ieee := make([]byte, 8)
		for i := 0; i < 8; i++ {
			ieee[i] = raw[7-i]
		}
		if allZero(ieee) || allFF(ieee) {
			return Device{}, fmt.Errorf("invalid Zigbee device ID")
		}
		return Device{Kind: DeviceZigbee, Bytes: ieee}, nil
	}
	if strings.HasPrefix(text, "ble_") && len(text) == 16 {
		mac, err := hex.DecodeString(text[4:])
		if err != nil {
			return Device{}, fmt.Errorf("invalid BLE device ID")
		}
		if allZero(mac) || allFF(mac) {
			return Device{}, fmt.Errorf("invalid BLE device ID")
		}
		return Device{Kind: DeviceBle, Bytes: mac}, nil
	}
	return Device{}, fmt.Errorf("invalid device ID")
}

func allZero(b []byte) bool {
	for _, v := range b {
		if v != 0 {
			return false
		}
	}
	return true
}

func allFF(b []byte) bool {
	for _, v := range b {
		if v != 0xff {
			return false
		}
	}
	return true
}

// Property names and ids (stable .tgc encoding).
const (
	PropTemperature = "temperature"
	PropHumidity    = "humidity"
	PropIlluminance = "illuminance"
	PropPower       = "power"
	PropBrightness  = "brightness"
)

func propertyID(name string) (uint8, bool) {
	switch name {
	case PropTemperature:
		return 0, true
	case PropHumidity:
		return 1, true
	case PropIlluminance:
		return 2, true
	case PropPower:
		return 3, true
	case PropBrightness:
		return 4, true
	default:
		return 0, false
	}
}

func propertyFromID(id uint8) (string, bool) {
	switch id {
	case 0:
		return PropTemperature, true
	case 1:
		return PropHumidity, true
	case 2:
		return PropIlluminance, true
	case 3:
		return PropPower, true
	case 4:
		return PropBrightness, true
	default:
		return "", false
	}
}

func propertyIsBool(name string) bool { return name == PropPower }

// CompareOp matches the Rust CompareOp / VM compare operand codes.
type CompareOp uint8

const (
	OpEq CompareOp = 0
	OpNe CompareOp = 1
	OpLt CompareOp = 2
	OpLe CompareOp = 3
	OpGt CompareOp = 4
	OpGe CompareOp = 5
)

// Instr is a two-byte VM instruction (opcode + operand).
type Instr struct {
	Op  uint8
	Arg uint8
}

const (
	InstrLoadConst uint8 = 1
	InstrLoadProp  uint8 = 2
	InstrCompare   uint8 = 3
	InstrNot       uint8 = 4
	InstrAnd       uint8 = 5
	InstrOr        uint8 = 6
)

type ConstKind uint8

const (
	ConstBool   ConstKind = 0
	ConstNumber ConstKind = 1
)

type Const struct {
	Kind   ConstKind
	Bool   bool
	Number float32
}

func (c Const) equal(other Const) bool {
	if c.Kind != other.Kind {
		return false
	}
	if c.Kind == ConstBool {
		return c.Bool == other.Bool
	}
	return c.Number == other.Number
}

type PropRef struct {
	Device   Device
	Endpoint uint8
	Property string
}

func propEqual(a, b PropRef) bool {
	return devicesEqual(a.Device, b.Device) && a.Endpoint == b.Endpoint && a.Property == b.Property
}

type Program struct {
	Code   []Instr
	Consts []Const
	Props  []PropRef
}

// Validate mirrors the gateway VM's Program::validate.
func (p Program) Validate() error {
	if len(p.Code) == 0 {
		return fmt.Errorf("empty expression")
	}
	if len(p.Code) > MaxInstructions {
		return fmt.Errorf("expression too long")
	}
	if len(p.Consts) > MaxConsts {
		return fmt.Errorf("too many constants")
	}
	if len(p.Props) > MaxProps {
		return fmt.Errorf("too many property reads")
	}
	depth := 0
	for _, ins := range p.Code {
		switch ins.Op {
		case InstrLoadConst:
			if int(ins.Arg) >= len(p.Consts) {
				return fmt.Errorf("constant index out of range")
			}
			depth++
			if depth > MaxStackDepth {
				return fmt.Errorf("expression nesting too deep")
			}
		case InstrLoadProp:
			if int(ins.Arg) >= len(p.Props) {
				return fmt.Errorf("property index out of range")
			}
			depth++
			if depth > MaxStackDepth {
				return fmt.Errorf("expression nesting too deep")
			}
		case InstrCompare, InstrAnd, InstrOr:
			if depth < 2 {
				return fmt.Errorf("expression stack underflow")
			}
			depth--
		case InstrNot:
			if depth == 0 {
				return fmt.Errorf("expression stack underflow")
			}
		default:
			return fmt.Errorf("unknown opcode in program")
		}
	}
	if depth != 1 {
		return fmt.Errorf("expression does not produce one value")
	}
	return nil
}

const (
	ActionSetPower      uint8 = 1
	ActionSetBrightness uint8 = 2
)

type Action struct {
	Kind     uint8
	Device   Device
	Endpoint uint8
	Value    uint8 // 0/1 for set_power, 0..100 for set_brightness
}

func (a Action) PowerOn() bool { return a.Value == 1 }

type Rule struct {
	ID         string
	Enabled    bool
	Expression string
	Trigger    Program
	Rearm      Program
	CooldownS  uint32
	Action     Action
}

type RuleSet struct {
	Version uint32
	Rules   []Rule
}
