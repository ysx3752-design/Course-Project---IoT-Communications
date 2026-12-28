package main

import (
	"encoding/base64"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
)

func TestCompileRulesAPI(t *testing.T) {
	api := NewAPI(nil, nil, nil, Config{Token: ""})
	body := `{"source":"version 1\nrule r {\n  when illuminance(*:1) < 100\n  then set_brightness(ble_3cdc75723ee6:1, 50)\n  cooldown 10s\n}\n"}`
	req := httptest.NewRequest(http.MethodPost, "/api/v1/rules/compile", strings.NewReader(body))
	rec := httptest.NewRecorder()
	api.compileRules(rec, req)
	if rec.Code != http.StatusOK {
		t.Fatalf("status=%d body=%s", rec.Code, rec.Body.String())
	}
	var out struct {
		Data struct {
			Format    string `json:"format"`
			RuleCount int    `json:"rule_count"`
			TGCSize   int    `json:"tgc_size"`
			TGCBase64 string `json:"tgc_base64"`
			Rules     []any  `json:"rules"`
		} `json:"data"`
	}
	if err := json.Unmarshal(rec.Body.Bytes(), &out); err != nil {
		t.Fatalf("decode response: %v", err)
	}
	if out.Data.Format != "tgc-v1" || out.Data.RuleCount != 1 || len(out.Data.Rules) != 1 {
		t.Fatalf("unexpected response: %+v", out.Data)
	}
	tgc, err := base64.StdEncoding.DecodeString(out.Data.TGCBase64)
	if err != nil {
		t.Fatalf("base64: %v", err)
	}
	if len(tgc) != out.Data.TGCSize || string(tgc[:4]) != "TGC1" {
		t.Fatalf("bad tgc payload len=%d size=%d", len(tgc), out.Data.TGCSize)
	}

	badReq := httptest.NewRequest(http.MethodPost, "/api/v1/rules/compile", strings.NewReader(`{"source":"version 1\nrule r {\n  when power(*:2) < true\n  then set_power(zb_0102030405060708:1, true)\n}\n"}`))
	badRec := httptest.NewRecorder()
	api.compileRules(badRec, badReq)
	if badRec.Code != http.StatusBadRequest {
		t.Fatalf("bad status=%d body=%s", badRec.Code, badRec.Body.String())
	}
	if !strings.Contains(badRec.Body.String(), "INVALID_RULES") {
		t.Fatalf("missing INVALID_RULES: %s", badRec.Body.String())
	}
}
