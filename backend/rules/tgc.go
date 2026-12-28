package rules

import (
	"encoding/base64"
	"encoding/binary"
	"encoding/hex"
	"fmt"
	"hash/crc32"
	"math"
	"unicode/utf8"
)

var Magic = [4]byte{'T', 'G', 'C', '1'}

const (
	FormatVersion        = 1
	ruleFlagEnabled      = 0x01
	constKindBool        = 0
	constKindNumber      = 1
	maxStringIDLen       = 255
	ruleExpressionMaxLen = 0xffff
)

func tgcError(format string, args ...any) error {
	return fmt.Errorf(format, args...)
}

func appendDevice(out []byte, d Device) ([]byte, error) {
	switch d.Kind {
	case DeviceAny:
		return append(out, byte(DeviceAny)), nil
	case DeviceZigbee:
		if len(d.Bytes) != 8 {
			return nil, tgcError("invalid Zigbee device byte length")
		}
		out = append(out, byte(DeviceZigbee))
		return append(out, d.Bytes...), nil
	case DeviceBle:
		if len(d.Bytes) != 6 {
			return nil, tgcError("invalid BLE device byte length")
		}
		out = append(out, byte(DeviceBle))
		return append(out, d.Bytes...), nil
	default:
		return nil, tgcError("unknown device kind")
	}
}

func appendProgram(out []byte, p Program) ([]byte, error) {
	if err := p.Validate(); err != nil {
		return nil, err
	}
	if len(p.Code) > 255 || len(p.Consts) > 255 || len(p.Props) > 255 {
		return nil, tgcError("program exceeds binary field width")
	}
	out = append(out, byte(len(p.Code)), byte(len(p.Consts)), byte(len(p.Props)))
	for _, c := range p.Consts {
		switch c.Kind {
		case ConstBool:
			b := byte(0)
			if c.Bool {
				b = 1
			}
			out = append(out, constKindBool, b)
		case ConstNumber:
			if math.IsNaN(float64(c.Number)) || math.IsInf(float64(c.Number), 0) {
				return nil, tgcError("non-finite numeric constant")
			}
			out = append(out, constKindNumber)
			var buf [4]byte
			binary.LittleEndian.PutUint32(buf[:], math.Float32bits(c.Number))
			out = append(out, buf[:]...)
		default:
			return nil, tgcError("unknown constant kind")
		}
	}
	for _, prop := range p.Props {
		var err error
		out, err = appendDevice(out, prop.Device)
		if err != nil {
			return nil, err
		}
		id, ok := propertyID(prop.Property)
		if !ok {
			return nil, tgcError("unknown property %q", prop.Property)
		}
		out = append(out, prop.Endpoint, id)
	}
	for _, ins := range p.Code {
		switch ins.Op {
		case InstrLoadConst:
			out = append(out, 1, ins.Arg)
		case InstrLoadProp:
			out = append(out, 2, ins.Arg)
		case InstrCompare:
			if ins.Arg > uint8(OpGe) {
				return nil, tgcError("invalid compare op")
			}
			out = append(out, 3, ins.Arg)
		case InstrNot:
			out = append(out, 4, 0)
		case InstrAnd:
			out = append(out, 5, 0)
		case InstrOr:
			out = append(out, 6, 0)
		default:
			return nil, tgcError("unknown opcode")
		}
	}
	return out, nil
}

// EncodeTGC serializes a compiled rule set to deterministic .tgc bytes with a
// trailing IEEE CRC32 (little-endian).
func EncodeTGC(rs *RuleSet) ([]byte, error) {
	if rs == nil {
		return nil, tgcError("nil rule set")
	}
	if len(rs.Rules) > MaxRules {
		return nil, tgcError("too many rules (max %d)", MaxRules)
	}
	out := make([]byte, 0, 256)
	out = append(out, Magic[:]...)
	out = append(out, FormatVersion)
	var buf [4]byte
	binary.LittleEndian.PutUint32(buf[:], rs.Version)
	out = append(out, buf[:]...)
	out = append(out, byte(len(rs.Rules)))
	for _, rule := range rs.Rules {
		if len(rule.ID) == 0 || len(rule.ID) > maxStringIDLen {
			return nil, tgcError("rule id length out of range")
		}
		if len(rule.Expression) > ruleExpressionMaxLen {
			return nil, tgcError("rule expression too long")
		}
		out = append(out, byte(len(rule.ID)))
		out = append(out, rule.ID...)
		flags := byte(0)
		if rule.Enabled {
			flags |= ruleFlagEnabled
		}
		out = append(out, flags)
		binary.LittleEndian.PutUint16(buf[:2], uint16(len(rule.Expression)))
		out = append(out, buf[:2]...)
		out = append(out, rule.Expression...)
		binary.LittleEndian.PutUint32(buf[:], rule.CooldownS)
		out = append(out, buf[:]...)
		// Encode the action tail in the same order as the Rust encoder:
		// kind, device tag+bytes, endpoint, value.
		var err error
		out = append(out, rule.Action.Kind)
		out, err = appendDevice(out, rule.Action.Device)
		if err != nil {
			return nil, err
		}
		out = append(out, rule.Action.Endpoint, rule.Action.Value)
		out, err = appendProgram(out, rule.Trigger)
		if err != nil {
			return nil, err
		}
		out, err = appendProgram(out, rule.Rearm)
		if err != nil {
			return nil, err
		}
	}
	checksum := crc32.ChecksumIEEE(out)
	binary.LittleEndian.PutUint32(buf[:], checksum)
	out = append(out, buf[:]...)
	if len(out) > MaxTGCBytes {
		return nil, tgcError("compiled rules %d bytes exceed %d byte limit", len(out), MaxTGCBytes)
	}
	return out, nil
}

type reader struct {
	data []byte
	pos  int
}

func (r *reader) remaining() int { return len(r.data) - r.pos }

func (r *reader) readU8() (byte, error) {
	if r.pos >= len(r.data) {
		return 0, tgcError("unexpected end of tgc file")
	}
	b := r.data[r.pos]
	r.pos++
	return b, nil
}

func (r *reader) readBytes(n int) ([]byte, error) {
	if n < 0 || r.pos+n > len(r.data) {
		return nil, tgcError("unexpected end of tgc file")
	}
	b := r.data[r.pos : r.pos+n]
	r.pos += n
	return b, nil
}

func (r *reader) readU16() (uint16, error) {
	b, err := r.readBytes(2)
	if err != nil {
		return 0, err
	}
	return binary.LittleEndian.Uint16(b), nil
}

func (r *reader) readU32() (uint32, error) {
	b, err := r.readBytes(4)
	if err != nil {
		return 0, err
	}
	return binary.LittleEndian.Uint32(b), nil
}

func (r *reader) readF32() (float32, error) {
	v, err := r.readU32()
	if err != nil {
		return 0, err
	}
	return math.Float32frombits(v), nil
}

func (r *reader) readString(n int) (string, error) {
	b, err := r.readBytes(n)
	if err != nil {
		return "", err
	}
	if !utf8.Valid(b) {
		return "", tgcError("tgc string is not valid UTF-8")
	}
	return string(b), nil
}

func readDevice(r *reader, allowAny bool) (Device, error) {
	tag, err := r.readU8()
	if err != nil {
		return Device{}, err
	}
	switch DeviceKind(tag) {
	case DeviceAny:
		if !allowAny {
			return Device{}, tgcError("action device cannot be wildcard")
		}
		return Device{Kind: DeviceAny}, nil
	case DeviceZigbee:
		b, err := r.readBytes(8)
		if err != nil {
			return Device{}, err
		}
		if allZero(b) || allFF(b) {
			return Device{}, tgcError("invalid Zigbee device ID in tgc")
		}
		return Device{Kind: DeviceZigbee, Bytes: append([]byte(nil), b...)}, nil
	case DeviceBle:
		b, err := r.readBytes(6)
		if err != nil {
			return Device{}, err
		}
		if allZero(b) || allFF(b) {
			return Device{}, tgcError("invalid BLE device ID in tgc")
		}
		return Device{Kind: DeviceBle, Bytes: append([]byte(nil), b...)}, nil
	default:
		return Device{}, tgcError("unknown device type in tgc")
	}
}

func readProgram(r *reader) (Program, error) {
	codeLen, err := r.readU8()
	if err != nil {
		return Program{}, err
	}
	constLen, err := r.readU8()
	if err != nil {
		return Program{}, err
	}
	propLen, err := r.readU8()
	if err != nil {
		return Program{}, err
	}
	if codeLen == 0 || int(codeLen) > MaxInstructions {
		return Program{}, tgcError("invalid instruction count in tgc")
	}
	if int(constLen) > MaxConsts {
		return Program{}, tgcError("invalid constant count in tgc")
	}
	if int(propLen) > MaxProps {
		return Program{}, tgcError("invalid property count in tgc")
	}
	consts := make([]Const, 0, constLen)
	for i := 0; i < int(constLen); i++ {
		kind, err := r.readU8()
		if err != nil {
			return Program{}, err
		}
		switch kind {
		case constKindBool:
			v, err := r.readU8()
			if err != nil {
				return Program{}, err
			}
			if v > 1 {
				return Program{}, tgcError("invalid boolean constant in tgc")
			}
			consts = append(consts, Const{Kind: ConstBool, Bool: v == 1})
		case constKindNumber:
			v, err := r.readF32()
			if err != nil {
				return Program{}, err
			}
			if math.IsNaN(float64(v)) || math.IsInf(float64(v), 0) {
				return Program{}, tgcError("non-finite numeric constant in tgc")
			}
			consts = append(consts, Const{Kind: ConstNumber, Number: v})
		default:
			return Program{}, tgcError("unknown constant type in tgc")
		}
	}
	props := make([]PropRef, 0, propLen)
	for i := 0; i < int(propLen); i++ {
		device, err := readDevice(r, true)
		if err != nil {
			return Program{}, err
		}
		endpoint, err := r.readU8()
		if err != nil {
			return Program{}, err
		}
		if endpoint == 0 {
			return Program{}, tgcError("invalid endpoint in tgc")
		}
		propID, err := r.readU8()
		if err != nil {
			return Program{}, err
		}
		propName, ok := propertyFromID(propID)
		if !ok {
			return Program{}, tgcError("unknown property id in tgc")
		}
		props = append(props, PropRef{Device: device, Endpoint: endpoint, Property: propName})
	}
	code := make([]Instr, 0, codeLen)
	for i := 0; i < int(codeLen); i++ {
		op, err := r.readU8()
		if err != nil {
			return Program{}, err
		}
		arg, err := r.readU8()
		if err != nil {
			return Program{}, err
		}
		switch op {
		case 1, 2, 3:
			code = append(code, Instr{Op: op, Arg: arg})
		case 4, 5, 6:
			if arg != 0 {
				return Program{}, tgcError("invalid operand for opcode in tgc")
			}
			code = append(code, Instr{Op: op})
		default:
			return Program{}, tgcError("unknown opcode in tgc")
		}
	}
	p := Program{Code: code, Consts: consts, Props: props}
	if err := p.Validate(); err != nil {
		return Program{}, err
	}
	return p, nil
}

// DecodeTGC parses and validates .tgc bytes (magic, version, CRC32, bounds).
func DecodeTGC(data []byte) (*RuleSet, error) {
	if len(data) < 8 {
		return nil, tgcError("tgc file is too short")
	}
	if len(data) > MaxTGCBytes {
		return nil, tgcError("tgc file %d bytes exceeds %d byte limit", len(data), MaxTGCBytes)
	}
	body := data[:len(data)-4]
	stored := binary.LittleEndian.Uint32(data[len(data)-4:])
	if crc32.ChecksumIEEE(body) != stored {
		return nil, tgcError("tgc checksum mismatch")
	}
	r := &reader{data: body}
	magic, err := r.readBytes(4)
	if err != nil {
		return nil, err
	}
	if string(magic) != string(Magic[:]) {
		return nil, tgcError("bad tgc magic")
	}
	formatVersion, err := r.readU8()
	if err != nil {
		return nil, err
	}
	if formatVersion != FormatVersion {
		return nil, tgcError("unsupported tgc format version")
	}
	rulesVersion, err := r.readU32()
	if err != nil {
		return nil, err
	}
	if rulesVersion != SupportedVersion {
		return nil, tgcError("unsupported rules version in tgc")
	}
	ruleCount, err := r.readU8()
	if err != nil {
		return nil, err
	}
	if int(ruleCount) > MaxRules {
		return nil, tgcError("too many rules in tgc (max %d)", MaxRules)
	}
	rules := make([]Rule, 0, ruleCount)
	for i := 0; i < int(ruleCount); i++ {
		idLen, err := r.readU8()
		if err != nil {
			return nil, err
		}
		if idLen == 0 {
			return nil, tgcError("empty rule id in tgc")
		}
		id, err := r.readString(int(idLen))
		if err != nil {
			return nil, err
		}
		flags, err := r.readU8()
		if err != nil {
			return nil, err
		}
		if flags&^ruleFlagEnabled != 0 {
			return nil, tgcError("unknown rule flags in tgc")
		}
		enabled := flags&ruleFlagEnabled != 0
		exprLen, err := r.readU16()
		if err != nil {
			return nil, err
		}
		expression, err := r.readString(int(exprLen))
		if err != nil {
			return nil, err
		}
		cooldown, err := r.readU32()
		if err != nil {
			return nil, err
		}
		actionKind, err := r.readU8()
		if err != nil {
			return nil, err
		}
		actionDevice, err := readDevice(r, false)
		if err != nil {
			return nil, err
		}
		actionEndpoint, err := r.readU8()
		if err != nil {
			return nil, err
		}
		actionValue, err := r.readU8()
		if err != nil {
			return nil, err
		}
		switch actionKind {
		case ActionSetPower:
			if actionValue > 1 {
				return nil, tgcError("invalid boolean action value in tgc")
			}
			if actionDevice.IsBLE() {
				if actionEndpoint != 2 {
					return nil, tgcError("BLE set_power endpoint must be 2")
				}
			} else if actionEndpoint < 1 || actionEndpoint > 240 {
				return nil, tgcError("Zigbee action endpoint must be in 1..=240")
			}
		case ActionSetBrightness:
			if !actionDevice.IsBLE() {
				return nil, tgcError("set_brightness requires a BLE device")
			}
			if actionEndpoint != 1 || actionValue > 100 {
				return nil, tgcError("invalid BLE set_brightness action in tgc")
			}
		default:
			return nil, tgcError("unknown action kind in tgc")
		}
		trigger, err := readProgram(r)
		if err != nil {
			return nil, err
		}
		if len(trigger.Props) == 0 {
			return nil, tgcError("trigger expression has no property reads in tgc")
		}
		rearm, err := readProgram(r)
		if err != nil {
			return nil, err
		}
		rules = append(rules, Rule{
			ID:         id,
			Enabled:    enabled,
			Expression: expression,
			Trigger:    trigger,
			Rearm:      rearm,
			CooldownS:  cooldown,
			Action: Action{
				Kind:     actionKind,
				Device:   actionDevice,
				Endpoint: actionEndpoint,
				Value:    actionValue,
			},
		})
	}
	if r.remaining() != 0 {
		return nil, tgcError("trailing bytes in tgc")
	}
	return &RuleSet{Version: rulesVersion, Rules: rules}, nil
}

// Base64Encode exposes standard padded base64 for MQTT `tgc-v1` delivery and
// API responses.
func Base64Encode(data []byte) string {
	return base64.StdEncoding.EncodeToString(data)
}

func deviceText(d Device) string {
	if d.Kind == DeviceBle && len(d.Bytes) == 6 {
		return "ble_" + hex.EncodeToString(d.Bytes)
	}
	return d.String()
}
