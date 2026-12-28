package rules

import (
	"bytes"
	"os"
	"reflect"
	"strings"
	"testing"
)

const lightingScript = `
# TinyGate local automation rules (tgscript-v1)
version 1

rule dark_auto_light {
  when illuminance(zb_c8da29fffe0b5a64:1) < 500
  then set_brightness(ble_3cdc75723ee6:1, 80)
  hysteresis 80
  cooldown 10s
  enabled true
}

rule bright_auto_off {
  when illuminance(zb_c8da29fffe0b5a64:1) > 1200
  then set_brightness(ble_3cdc75723ee6:1, 0)
  hysteresis 100
  cooldown 10s
  enabled true
}
`

func TestCompileLightingSampleAndRoundTripTGC(t *testing.T) {
	rs, err := Compile(lightingScript)
	if err != nil {
		t.Fatalf("compile: %v", err)
	}
	if rs.Version != 1 || len(rs.Rules) != 2 {
		t.Fatalf("unexpected ruleset: %+v", rs)
	}
	first := rs.Rules[0]
	if first.ID != "dark_auto_light" || first.CooldownS != 10 || !first.Enabled {
		t.Fatalf("rule0 metadata mismatch: %+v", first)
	}
	if first.Expression != "illuminance(zb_c8da29fffe0b5a64:1) < 500" {
		t.Fatalf("expression=%q", first.Expression)
	}
	if first.Action.Kind != ActionSetBrightness || first.Action.Value != 80 || first.Action.Endpoint != 1 {
		t.Fatalf("action=%+v", first.Action)
	}
	if first.Action.Device.String() != "ble_3cdc75723ee6" {
		t.Fatalf("action device=%s", first.Action.Device.String())
	}
	if first.Trigger.Code[2].Op != InstrCompare || first.Trigger.Code[2].Arg != uint8(OpLt) {
		t.Fatalf("trigger code=%+v", first.Trigger.Code)
	}
	if first.Trigger.Consts[0].Number != 500 {
		t.Fatalf("trigger const=%+v", first.Trigger.Consts)
	}
	if first.Rearm.Consts[0].Number != 580 || first.Rearm.Code[2].Arg != uint8(OpGe) {
		t.Fatalf("rearm=%+v", first.Rearm)
	}
	if first.Trigger.Props[0].Device.String() != "zb_c8da29fffe0b5a64" {
		t.Fatalf("trigger device=%s", first.Trigger.Props[0].Device.String())
	}
	second := rs.Rules[1]
	if second.ID != "bright_auto_off" || second.Action.Value != 0 {
		t.Fatalf("rule1=%+v", second)
	}
	if second.Rearm.Consts[0].Number != 1100 || second.Rearm.Code[2].Arg != uint8(OpLe) {
		t.Fatalf("rule1 rearm=%+v", second.Rearm)
	}

	tgc, err := EncodeTGC(rs)
	if err != nil {
		t.Fatalf("encode: %v", err)
	}
	if string(tgc[:4]) != "TGC1" {
		t.Fatalf("magic=%q", tgc[:4])
	}
	decoded, err := DecodeTGC(tgc)
	if err != nil {
		t.Fatalf("decode: %v", err)
	}
	if !reflect.DeepEqual(decoded, rs) {
		t.Fatalf("roundtrip mismatch:\n got=%+v\nwant=%+v", decoded, rs)
	}
	if Base64Encode(tgc) == "" {
		t.Fatal("empty base64")
	}
}

func TestGoCompilerMatchesRustFixture(t *testing.T) {
	fixture, err := os.ReadFile("testdata/lighting_rules.tgc")
	if err != nil {
		t.Fatalf("read fixture: %v", err)
	}
	rs, err := Compile(lightingScript)
	if err != nil {
		t.Fatalf("compile: %v", err)
	}
	tgc, err := EncodeTGC(rs)
	if err != nil {
		t.Fatalf("encode: %v", err)
	}
	if !bytes.Equal(tgc, fixture) {
		t.Fatalf("Go encoder diverged from Rust fixture: got %d bytes, fixture %d bytes", len(tgc), len(fixture))
	}
	decoded, err := DecodeTGC(fixture)
	if err != nil {
		t.Fatalf("decode fixture: %v", err)
	}
	if !reflect.DeepEqual(decoded, rs) {
		t.Fatalf("decoded fixture mismatch")
	}
}

func TestCompileCompositeExpressionsAndWildcard(t *testing.T) {
	script := `
version 1
rule climate_buzzer {
  when (temperature(zb_c8da29fffe0b5a64:1) >= 28 and humidity(zb_c8da29fffe0b5a64:1) < 80) or not power(ble_3cdc75723ee6:2) == true
  then set_power(ble_3cdc75723ee6:2, true)
  cooldown 5s
}
rule wildcard {
  when temperature(*:1) > 30
  then set_power(zb_0102030405060708:1, true)
}
`
	rs, err := Compile(script)
	if err != nil {
		t.Fatalf("compile: %v", err)
	}
	if len(rs.Rules) != 2 {
		t.Fatalf("rules=%d", len(rs.Rules))
	}
	if len(rs.Rules[0].Trigger.Props) != 3 || len(rs.Rules[0].Trigger.Code) != 12 {
		t.Fatalf("composite trigger=%+v", rs.Rules[0].Trigger)
	}
	if rs.Rules[1].Trigger.Props[0].Device.Kind != DeviceAny {
		t.Fatalf("wildcard kind=%v", rs.Rules[1].Trigger.Props[0].Device.Kind)
	}
	if rs.Rules[1].Action.Kind != ActionSetPower || rs.Rules[1].Action.Value != 1 || rs.Rules[1].Action.Endpoint != 1 {
		t.Fatalf("wildcard action=%+v", rs.Rules[1].Action)
	}
	tgc, err := EncodeTGC(rs)
	if err != nil {
		t.Fatalf("encode: %v", err)
	}
	decoded, err := DecodeTGC(tgc)
	if err != nil {
		t.Fatalf("decode: %v", err)
	}
	if !reflect.DeepEqual(decoded, rs) {
		t.Fatal("composite roundtrip mismatch")
	}
}

func TestCompileRejectsInvalidScripts(t *testing.T) {
	cases := []struct {
		name       string
		script     string
		wantLine   int
		wantSubstr string
	}{
		{
			name:       "protocol mismatch",
			script:     "version 1\nrule bad {\n  when illuminance(*:1) < 100\n  then set_brightness(zb_0102030405060708:1, 50)\n}\n",
			wantLine:   4,
			wantSubstr: "requires a `ble_*`",
		},
		{
			name:       "brightness out of range",
			script:     "version 1\nrule bad {\n  when illuminance(*:1) < 100\n  then set_brightness(ble_3cdc75723ee6:1, 101)\n}\n",
			wantLine:   4,
			wantSubstr: "0 to 100",
		},
		{
			name: "duplicate id",
			script: "version 1\nrule same {\n  when illuminance(*:1) < 100\n  then set_brightness(ble_3cdc75723ee6:1, 50)\n}\n" +
				"rule same {\n  when illuminance(*:1) > 200\n  then set_brightness(ble_3cdc75723ee6:1, 0)\n}\n",
			wantLine:   6,
			wantSubstr: "duplicate rule id",
		},
		{
			name:       "type error boolean less than",
			script:     "version 1\nrule a {\n  when power(*:2) < true\n  then set_power(zb_0102030405060708:1, true)\n}\n",
			wantLine:   3,
			wantSubstr: "boolean values only support",
		},
		{
			name:       "non-boolean when",
			script:     "version 1\nrule a {\n  when temperature(*:1)\n  then set_power(zb_0102030405060708:1, true)\n}\n",
			wantLine:   3,
			wantSubstr: "expected comparison operator",
		},
		{
			name:       "unknown property",
			script:     "version 1\nrule a {\n  when unknown(*:1) > 1\n  then set_power(zb_0102030405060708:1, true)\n}\n",
			wantLine:   3,
			wantSubstr: "unknown identifier",
		},
		{
			name:       "hysteresis on composite",
			script:     "version 1\nrule a {\n  when temperature(*:1) > 20 and temperature(*:1) < 30\n  then set_power(zb_0102030405060708:1, true)\n  hysteresis 1\n}\n",
			wantLine:   5,
			wantSubstr: "single numeric comparison",
		},
		{
			name:       "missing then",
			script:     "version 1\nrule a {\n  when temperature(*:1) > 20\n}\n",
			wantLine:   2,
			wantSubstr: "missing `then`",
		},
		{
			name:       "missing close",
			script:     "version 1\nrule a {\n  when temperature(*:1) > 20\n",
			wantLine:   2,
			wantSubstr: "missing closing",
		},
		{
			name:       "zero endpoint",
			script:     "version 1\nrule a {\n  when temperature(*:0) > 20\n  then set_power(zb_0102030405060708:1, true)\n}\n",
			wantLine:   3,
			wantSubstr: "endpoint",
		},
		{
			name:       "ble set_power ep1",
			script:     "version 1\nrule a {\n  when temperature(*:1) > 20\n  then set_power(ble_3cdc75723ee6:1, true)\n}\n",
			wantLine:   4,
			wantSubstr: "endpoint 2",
		},
		{
			name:       "old toml rejected",
			script:     "version = 1\n[[rule]]\nid = \"x\"\n",
			wantLine:   1,
			wantSubstr: "version",
		},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			_, err := Compile(tc.script)
			if err == nil {
				t.Fatal("expected error")
			}
			ce, ok := err.(*CompileError)
			if !ok {
				t.Fatalf("not CompileError: %T %v", err, err)
			}
			if tc.wantLine != 0 && ce.Line != tc.wantLine {
				t.Fatalf("line=%d want %d: %v", ce.Line, tc.wantLine, err)
			}
			if tc.wantSubstr != "" && !strings.Contains(err.Error(), tc.wantSubstr) {
				t.Fatalf("error=%q missing %q", err.Error(), tc.wantSubstr)
			}
		})
	}
}

func TestCompileLimits(t *testing.T) {
	var b strings.Builder
	b.WriteString("version 1\n")
	for i := 0; i <= MaxRules; i++ {
		b.WriteString("rule r")
		b.WriteByte(byte('a' + i))
		b.WriteString(" {\n  when illuminance(*:1) < 100\n  then set_brightness(ble_3cdc75723ee6:1, 50)\n}\n")
	}
	if _, err := Compile(b.String()); err == nil || !strings.Contains(err.Error(), "too many rules") {
		t.Fatalf("expected too many rules, got %v", err)
	}
	oversized := "version 1\n# " + strings.Repeat("x", MaxScriptBytes) + "\n"
	if _, err := Compile(oversized); err == nil || !strings.Contains(err.Error(), "byte limit") {
		t.Fatalf("expected byte limit, got %v", err)
	}
	tooMany := &RuleSet{Version: 1, Rules: make([]Rule, 0, MaxRules+1)}
	for i := 0; i <= MaxRules; i++ {
		rule := Rule{ID: "r"}
		tooMany.Rules = append(tooMany.Rules, rule)
	}
	if _, err := EncodeTGC(tooMany); err == nil {
		t.Fatal("expected encode rule count error")
	}
}

func TestDecodeRejectsCorruptedArtifacts(t *testing.T) {
	rs, err := Compile(lightingScript)
	if err != nil {
		t.Fatal(err)
	}
	tgc, err := EncodeTGC(rs)
	if err != nil {
		t.Fatal(err)
	}
	badCRC := append([]byte(nil), tgc...)
	badCRC[len(badCRC)-1] ^= 0x5a
	if _, err := DecodeTGC(badCRC); err == nil {
		t.Fatal("expected checksum error")
	}
	if _, err := DecodeTGC(tgc[:len(tgc)-1]); err == nil {
		t.Fatal("expected truncated error")
	}
	badMagic := append([]byte(nil), tgc...)
	badMagic[0] = 'X'
	if _, err := DecodeTGC(badMagic); err == nil {
		t.Fatal("expected magic error")
	}
	if _, err := DecodeTGC([]byte("short")); err == nil {
		t.Fatal("expected short error")
	}
}
