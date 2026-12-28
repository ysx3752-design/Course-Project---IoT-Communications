package rules

import (
	"math"
	"strconv"
	"strings"
	"unicode"
)

const maxExprDepth = 12

const maxIDBytes = 48

// Compile parses a tgscript-v1 source file and returns the compiled rule set.
func Compile(source string) (*RuleSet, error) {
	if len(source) > MaxScriptBytes {
		return nil, compileErr(0, "rules script exceeds %d byte limit", MaxScriptBytes)
	}
	var (
		version    *uint32
		rules      []Rule
		seen       = map[string]bool{}
		current    *ruleBuilder
		lineNumber = 0
	)
	for _, rawLine := range strings.Split(source, "\n") {
		lineNumber++
		line := strings.TrimSpace(stripComment(rawLine))
		if line == "" {
			continue
		}
		if current != nil {
			if line == "}" {
				rule, err := finalizeRule(current)
				if err != nil {
					return nil, err
				}
				if seen[rule.ID] {
					return nil, compileErr(lineNumber, "duplicate rule id `%s`", rule.ID)
				}
				seen[rule.ID] = true
				rules = append(rules, rule)
				current = nil
				continue
			}
			kw, rest := splitKeyword(line)
			switch kw {
			case "when":
				if err := current.setWhen(rest, lineNumber); err != nil {
					return nil, err
				}
			case "then":
				if err := current.setThen(rest, lineNumber); err != nil {
					return nil, err
				}
			case "hysteresis":
				if err := current.setHysteresis(rest, lineNumber); err != nil {
					return nil, err
				}
			case "cooldown":
				if err := current.setCooldown(rest, lineNumber); err != nil {
					return nil, err
				}
			case "enabled":
				if err := current.setEnabled(rest, lineNumber); err != nil {
					return nil, err
				}
			case "rule":
				return nil, compileErr(lineNumber, "nested `rule` is not allowed; close the previous rule with `}`")
			case "version":
				return nil, compileErr(lineNumber, "`version` must appear at top level before rules")
			default:
				return nil, compileErr(lineNumber, "unknown rule clause `%s`", kw)
			}
			continue
		}

		kw, rest := splitKeyword(line)
		switch kw {
		case "version":
			if len(rules) > 0 {
				return nil, compileErr(lineNumber, "`version` must appear before rules")
			}
			if version != nil {
				return nil, compileErr(lineNumber, "duplicate `version`")
			}
			v, err := parseUint32(rest, lineNumber, "version")
			if err != nil {
				return nil, err
			}
			if v != SupportedVersion {
				return nil, compileErr(lineNumber, "unsupported rules version %d; expected %d", v, SupportedVersion)
			}
			version = &v
		case "rule":
			if !strings.HasSuffix(rest, "{") {
				return nil, compileErr(lineNumber, "expected `{` at end of rule header")
			}
			id := strings.TrimSpace(strings.TrimSuffix(rest, "{"))
			if err := validateRuleID(id, lineNumber); err != nil {
				return nil, err
			}
			if seen[id] {
				return nil, compileErr(lineNumber, "duplicate rule id `%s`", id)
			}
			if len(rules) >= MaxRules {
				return nil, compileErr(lineNumber, "too many rules (max %d)", MaxRules)
			}
			current = newRuleBuilder(lineNumber, id)
		case "}":
			return nil, compileErr(lineNumber, "unexpected `}` outside a rule")
		default:
			return nil, compileErr(lineNumber, "expected `version 1` or `rule <id> {`, found `%s`", kw)
		}
	}
	if current != nil {
		return nil, compileErr(current.line, "rule `%s` is missing closing `}`", current.id)
	}
	v := uint32(SupportedVersion)
	if version != nil {
		v = *version
	}
	return &RuleSet{Version: v, Rules: rules}, nil
}

func stripComment(line string) string {
	if idx := strings.IndexByte(line, '#'); idx >= 0 {
		return line[:idx]
	}
	return line
}

func splitKeyword(line string) (string, string) {
	idx := strings.IndexFunc(line, unicode.IsSpace)
	if idx < 0 {
		return line, ""
	}
	return line[:idx], strings.TrimSpace(line[idx:])
}

func validateRuleID(id string, line int) error {
	if id == "" || len(id) > maxIDBytes {
		return compileErr(line, "rule id must be 1..=%d ASCII characters", maxIDBytes)
	}
	for i := 0; i < len(id); i++ {
		c := id[i]
		if !(c >= 'a' && c <= 'z' || c >= 'A' && c <= 'Z' || c >= '0' && c <= '9' || c == '_' || c == '-') {
			return compileErr(line, "rule id may only contain ASCII letters, digits, `_` and `-`")
		}
	}
	return nil
}

func parseUint32(text string, line int, field string) (uint32, error) {
	text = strings.TrimSpace(text)
	if text == "" || !allDigits(text) {
		return 0, compileErr(line, "`%s` must be an unsigned integer", field)
	}
	v, err := strconv.ParseUint(text, 10, 32)
	if err != nil {
		return 0, compileErr(line, "`%s` must be an unsigned integer", field)
	}
	return uint32(v), nil
}

func allDigits(s string) bool {
	for i := 0; i < len(s); i++ {
		if s[i] < '0' || s[i] > '9' {
			return false
		}
	}
	return len(s) > 0
}

func parseCooldown(rest string, line int) (uint32, error) {
	text := strings.TrimSpace(rest)
	if text == "" {
		return 0, compileErr(line, "missing cooldown duration")
	}
	if strings.HasSuffix(text, "s") {
		text = strings.TrimSpace(strings.TrimSuffix(text, "s"))
	}
	return parseUint32(text, line, "cooldown")
}

func parseEndpoint(text string, line int, field string) (uint8, error) {
	v, err := parseUint32(text, line, field)
	if err != nil {
		return 0, err
	}
	if v == 0 || v > 255 {
		return 0, compileErr(line, "`%s` must be in 1..=255", field)
	}
	return uint8(v), nil
}

func parsePropertyName(name string, line int) (string, error) {
	switch name {
	case PropTemperature, PropHumidity, PropIlluminance, PropPower, PropBrightness:
		return name, nil
	default:
		return "", compileErr(line, "unsupported property `%s`", name)
	}
}

func propertyType(name string) exprType {
	if propertyIsBool(name) {
		return typeBool
	}
	return typeNumber
}

// ---------- tokenizer ----------

type tokKind int

const (
	tokIdent tokKind = iota
	tokNumber
	tokLParen
	tokRParen
	tokComma
	tokColon
	tokStar
	tokOp
)

type token struct {
	kind tokKind
	text string
	op   CompareOp
}

func tokenize(input string, line int) ([]token, error) {
	b := []byte(input)
	var out []token
	for i := 0; i < len(b); {
		c := b[i]
		switch {
		case c == ' ' || c == '\t' || c == '\r':
			i++
		case c == '(':
			out = append(out, token{kind: tokLParen})
			i++
		case c == ')':
			out = append(out, token{kind: tokRParen})
			i++
		case c == ',':
			out = append(out, token{kind: tokComma})
			i++
		case c == ':':
			out = append(out, token{kind: tokColon})
			i++
		case c == '*':
			out = append(out, token{kind: tokStar})
			i++
		case c == '=':
			if i+1 < len(b) && b[i+1] == '=' {
				out = append(out, token{kind: tokOp, op: OpEq})
				i += 2
			} else {
				return nil, compileErr(line, "expected `==`")
			}
		case c == '!':
			if i+1 < len(b) && b[i+1] == '=' {
				out = append(out, token{kind: tokOp, op: OpNe})
				i += 2
			} else {
				return nil, compileErr(line, "expected `!=`")
			}
		case c == '<':
			if i+1 < len(b) && b[i+1] == '=' {
				out = append(out, token{kind: tokOp, op: OpLe})
				i += 2
			} else {
				out = append(out, token{kind: tokOp, op: OpLt})
				i++
			}
		case c == '>':
			if i+1 < len(b) && b[i+1] == '=' {
				out = append(out, token{kind: tokOp, op: OpGe})
				i += 2
			} else {
				out = append(out, token{kind: tokOp, op: OpGt})
				i++
			}
		case c == '-' || (c >= '0' && c <= '9'):
			start := i
			if c == '-' {
				i++
			}
			digitStart := i
			for i < len(b) && b[i] >= '0' && b[i] <= '9' {
				i++
			}
			if i == digitStart {
				return nil, compileErr(line, "expected digits after `-`")
			}
			if i < len(b) && b[i] == '.' {
				i++
				fracStart := i
				for i < len(b) && b[i] >= '0' && b[i] <= '9' {
					i++
				}
				if i == fracStart {
					return nil, compileErr(line, "expected digits after `.`")
				}
			}
			out = append(out, token{kind: tokNumber, text: string(b[start:i])})
		case isIdentStart(c):
			start := i
			for i < len(b) && (isIdentStart(b[i]) || b[i] >= '0' && b[i] <= '9') {
				i++
			}
			out = append(out, token{kind: tokIdent, text: string(b[start:i])})
		default:
			return nil, compileErr(line, "unexpected character `%c`", c)
		}
	}
	return out, nil
}

func isIdentStart(c byte) bool {
	return c >= 'a' && c <= 'z' || c >= 'A' && c <= 'Z' || c == '_'
}

type tokenStream struct {
	items []token
	pos   int
	line  int
}

func newTokenStream(items []token, line int) *tokenStream {
	return &tokenStream{items: items, line: line}
}

func (s *tokenStream) peek() *token {
	if s.pos >= len(s.items) {
		return nil
	}
	return &s.items[s.pos]
}

func (s *tokenStream) next() *token {
	if s.pos >= len(s.items) {
		return nil
	}
	t := &s.items[s.pos]
	s.pos++
	return t
}

func (s *tokenStream) expectKind(kind tokKind, msg string) error {
	t := s.next()
	if t == nil || t.kind != kind {
		return compileErr(s.line, "%s", msg)
	}
	return nil
}

func (s *tokenStream) expectEnd() error {
	if s.pos == len(s.items) {
		return nil
	}
	return compileErr(s.line, "unexpected trailing tokens")
}

func (s *tokenStream) parseSelector(allowAny bool) (Device, uint8, error) {
	deviceTok := s.next()
	var device Device
	switch {
	case deviceTok == nil:
		return Device{}, 0, compileErr(s.line, "expected device ID or `*`")
	case deviceTok.kind == tokStar && allowAny:
		device = Device{Kind: DeviceAny}
	case deviceTok.kind == tokStar:
		return Device{}, 0, compileErr(s.line, "`*` is only allowed in `when` property selectors")
	case deviceTok.kind == tokIdent:
		parsed, err := ParseDevice(deviceTok.text)
		if err != nil {
			return Device{}, 0, compileErr(s.line, "invalid device `%s`: %v", deviceTok.text, err)
		}
		device = parsed
	default:
		return Device{}, 0, compileErr(s.line, "expected device ID or `*`")
	}
	endpoint := uint8(1)
	if p := s.peek(); p != nil && p.kind == tokColon {
		s.next()
		t := s.next()
		if t == nil || t.kind != tokNumber {
			return Device{}, 0, compileErr(s.line, "expected endpoint number after `:`")
		}
		ep, err := parseEndpoint(t.text, s.line, "endpoint")
		if err != nil {
			return Device{}, 0, err
		}
		endpoint = ep
	}
	return device, endpoint, nil
}

func (s *tokenStream) parsePropertyCall(name string) (PropRef, error) {
	prop, err := parsePropertyName(name, s.line)
	if err != nil {
		return PropRef{}, err
	}
	if err := s.expectKind(tokLParen, "expected `(` after property name"); err != nil {
		return PropRef{}, err
	}
	device, endpoint, err := s.parseSelector(true)
	if err != nil {
		return PropRef{}, err
	}
	if err := s.expectKind(tokRParen, "expected `)` after property selector"); err != nil {
		return PropRef{}, err
	}
	return PropRef{Device: device, Endpoint: endpoint, Property: prop}, nil
}

// ---------- expression AST ----------

type exprType int

const (
	typeBool exprType = iota
	typeNumber
)

type expr interface{ isExpr() }

type boolLit struct{ v bool }
type numLit struct{ v float32 }
type propExpr struct{ p PropRef }
type notExpr struct{ inner expr }
type andExpr struct{ l, r expr }
type orExpr struct{ l, r expr }
type cmpExpr struct {
	op   CompareOp
	l, r expr
}

func (boolLit) isExpr()  {}
func (numLit) isExpr()   {}
func (propExpr) isExpr() {}
func (notExpr) isExpr()  {}
func (andExpr) isExpr()  {}
func (orExpr) isExpr()   {}
func (cmpExpr) isExpr()  {}

type exprParser struct {
	t     *tokenStream
	depth int
}

func parseExpression(tokens []token, line int) (expr, error) {
	p := &exprParser{t: newTokenStream(tokens, line)}
	e, err := p.parseOr()
	if err != nil {
		return nil, err
	}
	if err := p.t.expectEnd(); err != nil {
		return nil, err
	}
	return e, nil
}

func (p *exprParser) parseOr() (expr, error) {
	e, err := p.parseAnd()
	if err != nil {
		return nil, err
	}
	for {
		t := p.t.peek()
		if t == nil || t.kind != tokIdent || t.text != "or" {
			return e, nil
		}
		p.t.next()
		r, err := p.parseAnd()
		if err != nil {
			return nil, err
		}
		e = orExpr{l: e, r: r}
	}
}

func (p *exprParser) parseAnd() (expr, error) {
	e, err := p.parseNot()
	if err != nil {
		return nil, err
	}
	for {
		t := p.t.peek()
		if t == nil || t.kind != tokIdent || t.text != "and" {
			return e, nil
		}
		p.t.next()
		r, err := p.parseNot()
		if err != nil {
			return nil, err
		}
		e = andExpr{l: e, r: r}
	}
}

func (p *exprParser) enter() error {
	if p.depth >= maxExprDepth {
		return compileErr(p.t.line, "expression nesting is too deep")
	}
	p.depth++
	return nil
}

func (p *exprParser) parseNot() (expr, error) {
	t := p.t.peek()
	if t != nil && t.kind == tokIdent && t.text == "not" {
		p.t.next()
		if err := p.enter(); err != nil {
			return nil, err
		}
		inner, err := p.parseNot()
		p.depth--
		if err != nil {
			return nil, err
		}
		return notExpr{inner: inner}, nil
	}
	if t != nil && t.kind == tokLParen {
		p.t.next()
		if err := p.enter(); err != nil {
			return nil, err
		}
		inner, err := p.parseOr()
		p.depth--
		if err != nil {
			return nil, err
		}
		if err := p.t.expectKind(tokRParen, "expected `)` to close expression"); err != nil {
			return nil, err
		}
		return inner, nil
	}
	return p.parseComparison()
}

func (p *exprParser) parseComparison() (expr, error) {
	left, err := p.parseOperand()
	if err != nil {
		return nil, err
	}
	opTok := p.t.next()
	if opTok == nil || opTok.kind != tokOp {
		return nil, compileErr(p.t.line, "expected comparison operator (`==`, `!=`, `<`, `<=`, `>`, `>=`)")
	}
	right, err := p.parseOperand()
	if err != nil {
		return nil, err
	}
	return cmpExpr{op: opTok.op, l: left, r: right}, nil
}

func (p *exprParser) parseOperand() (expr, error) {
	t := p.t.next()
	if t == nil {
		return nil, compileErr(p.t.line, "expected a property, number, or boolean operand")
	}
	switch t.kind {
	case tokNumber:
		v, err := strconv.ParseFloat(t.text, 32)
		if err != nil {
			return nil, compileErr(p.t.line, "invalid number `%s`", t.text)
		}
		f := float32(v)
		if math.IsNaN(float64(f)) || math.IsInf(float64(f), 0) {
			return nil, compileErr(p.t.line, "numbers must be finite")
		}
		return numLit{v: f}, nil
	case tokIdent:
		switch t.text {
		case "true":
			return boolLit{v: true}, nil
		case "false":
			return boolLit{v: false}, nil
		}
		if _, err := parsePropertyName(t.text, p.t.line); err == nil {
			prop, err := p.t.parsePropertyCall(t.text)
			if err != nil {
				return nil, err
			}
			return propExpr{p: prop}, nil
		}
		return nil, compileErr(p.t.line, "unknown identifier `%s` in expression", t.text)
	default:
		return nil, compileErr(p.t.line, "expected a property, number, or boolean operand")
	}
}

func checkExpr(e expr, line int) (exprType, error) {
	switch node := e.(type) {
	case boolLit:
		return typeBool, nil
	case numLit:
		return typeNumber, nil
	case propExpr:
		return propertyType(node.p.Property), nil
	case notExpr:
		t, err := checkExpr(node.inner, line)
		if err != nil {
			return 0, err
		}
		if t != typeBool {
			return 0, compileErr(line, "`not` requires a boolean expression")
		}
		return typeBool, nil
	case andExpr:
		lt, err := checkExpr(node.l, line)
		if err != nil {
			return 0, err
		}
		rt, err := checkExpr(node.r, line)
		if err != nil {
			return 0, err
		}
		if lt != typeBool || rt != typeBool {
			return 0, compileErr(line, "`and`/`or` require boolean operands")
		}
		return typeBool, nil
	case orExpr:
		lt, err := checkExpr(node.l, line)
		if err != nil {
			return 0, err
		}
		rt, err := checkExpr(node.r, line)
		if err != nil {
			return 0, err
		}
		if lt != typeBool || rt != typeBool {
			return 0, compileErr(line, "`and`/`or` require boolean operands")
		}
		return typeBool, nil
	case cmpExpr:
		lt, err := checkExpr(node.l, line)
		if err != nil {
			return 0, err
		}
		rt, err := checkExpr(node.r, line)
		if err != nil {
			return 0, err
		}
		if lt == typeNumber && rt == typeNumber {
			return typeBool, nil
		}
		if lt == typeBool && rt == typeBool {
			if node.op == OpEq || node.op == OpNe {
				return typeBool, nil
			}
			return 0, compileErr(line, "boolean values only support `==` or `!=`")
		}
		return 0, compileErr(line, "cannot compare boolean and numeric values")
	default:
		return 0, compileErr(line, "invalid expression")
	}
}

// ---------- bytecode compiler ----------

type compiler struct {
	code   []Instr
	consts []Const
	props  []PropRef
}

func (c *compiler) push(ins Instr, line int) error {
	if len(c.code) >= MaxInstructions {
		return compileErr(line, "expression is too long")
	}
	c.code = append(c.code, ins)
	return nil
}

func (c *compiler) constant(v Const, line int) (uint8, error) {
	for i, existing := range c.consts {
		if existing.equal(v) {
			return uint8(i), nil
		}
	}
	if len(c.consts) >= MaxConsts {
		return 0, compileErr(line, "too many constants in expression")
	}
	idx := len(c.consts)
	c.consts = append(c.consts, v)
	return uint8(idx), nil
}

func (c *compiler) property(p PropRef, line int) (uint8, error) {
	for i, existing := range c.props {
		if propEqual(existing, p) {
			return uint8(i), nil
		}
	}
	if len(c.props) >= MaxProps {
		return 0, compileErr(line, "too many property reads in expression")
	}
	idx := len(c.props)
	c.props = append(c.props, p)
	return uint8(idx), nil
}

func (c *compiler) compile(e expr, line int) error {
	switch node := e.(type) {
	case boolLit:
		idx, err := c.constant(Const{Kind: ConstBool, Bool: node.v}, line)
		if err != nil {
			return err
		}
		return c.push(Instr{Op: InstrLoadConst, Arg: idx}, line)
	case numLit:
		f := node.v
		if math.IsNaN(float64(f)) || math.IsInf(float64(f), 0) {
			return compileErr(line, "numbers must be finite")
		}
		idx, err := c.constant(Const{Kind: ConstNumber, Number: f}, line)
		if err != nil {
			return err
		}
		return c.push(Instr{Op: InstrLoadConst, Arg: idx}, line)
	case propExpr:
		idx, err := c.property(node.p, line)
		if err != nil {
			return err
		}
		return c.push(Instr{Op: InstrLoadProp, Arg: idx}, line)
	case notExpr:
		if err := c.compile(node.inner, line); err != nil {
			return err
		}
		return c.push(Instr{Op: InstrNot}, line)
	case andExpr:
		if err := c.compile(node.l, line); err != nil {
			return err
		}
		if err := c.compile(node.r, line); err != nil {
			return err
		}
		return c.push(Instr{Op: InstrAnd}, line)
	case orExpr:
		if err := c.compile(node.l, line); err != nil {
			return err
		}
		if err := c.compile(node.r, line); err != nil {
			return err
		}
		return c.push(Instr{Op: InstrOr}, line)
	case cmpExpr:
		if err := c.compile(node.l, line); err != nil {
			return err
		}
		if err := c.compile(node.r, line); err != nil {
			return err
		}
		return c.push(Instr{Op: InstrCompare, Arg: uint8(node.op)}, line)
	default:
		return compileErr(line, "invalid expression")
	}
}

func (c *compiler) finish(line int) (Program, error) {
	p := Program{Code: c.code, Consts: c.consts, Props: c.props}
	if err := p.Validate(); err != nil {
		return Program{}, compileErr(line, "%s", err.Error())
	}
	return p, nil
}

// ---------- rule builder ----------

type ruleBuilder struct {
	line           int
	id             string
	expression     string
	hasCondition   bool
	condition      expr
	hasAction      bool
	action         Action
	hysteresis     float32
	hysteresisLine int
	cooldownS      uint32
	enabled        bool
}

func newRuleBuilder(line int, id string) *ruleBuilder {
	return &ruleBuilder{
		line:           line,
		id:             id,
		hysteresisLine: line,
		cooldownS:      DefaultCooldownS,
		enabled:        true,
	}
}

func (b *ruleBuilder) setWhen(rest string, line int) error {
	if b.hasCondition {
		return compileErr(line, "duplicate `when` clause")
	}
	if strings.TrimSpace(rest) == "" {
		return compileErr(line, "missing expression after `when`")
	}
	tokens, err := tokenize(rest, line)
	if err != nil {
		return err
	}
	condition, err := parseExpression(tokens, line)
	if err != nil {
		return err
	}
	t, err := checkExpr(condition, line)
	if err != nil {
		return err
	}
	if t != typeBool {
		return compileErr(line, "`when` expression must evaluate to a boolean")
	}
	b.expression = strings.TrimSpace(rest)
	b.condition = condition
	b.hasCondition = true
	return nil
}

func (b *ruleBuilder) setThen(rest string, line int) error {
	if b.hasAction {
		return compileErr(line, "duplicate `then` clause")
	}
	action, err := parseAction(rest, line)
	if err != nil {
		return err
	}
	b.action = action
	b.hasAction = true
	return nil
}

func (b *ruleBuilder) setHysteresis(rest string, line int) error {
	text := strings.TrimSpace(rest)
	v, err := strconv.ParseFloat(text, 32)
	if err != nil {
		return compileErr(line, "`hysteresis` must be a number")
	}
	f := float32(v)
	if math.IsNaN(float64(f)) || math.IsInf(float64(f), 0) || f < 0 {
		return compileErr(line, "`hysteresis` must be a finite number >= 0")
	}
	b.hysteresis = f
	b.hysteresisLine = line
	return nil
}

func (b *ruleBuilder) setCooldown(rest string, line int) error {
	v, err := parseCooldown(rest, line)
	if err != nil {
		return err
	}
	b.cooldownS = v
	return nil
}

func (b *ruleBuilder) setEnabled(rest string, line int) error {
	switch strings.TrimSpace(rest) {
	case "true":
		b.enabled = true
	case "false":
		b.enabled = false
	default:
		return compileErr(line, "`enabled` expects `true` or `false`")
	}
	return nil
}

func parseAction(rest string, line int) (Action, error) {
	tokens, err := tokenize(rest, line)
	if err != nil {
		return Action{}, err
	}
	s := newTokenStream(tokens, line)
	nameTok := s.next()
	if nameTok == nil || nameTok.kind != tokIdent {
		return Action{}, compileErr(line, "expected action name after `then`")
	}
	if err := s.expectKind(tokLParen, "expected `(` after action name"); err != nil {
		return Action{}, err
	}
	device, endpoint, err := s.parseSelector(false)
	if err != nil {
		return Action{}, err
	}
	if err := s.expectKind(tokComma, "expected `,` between selector and value"); err != nil {
		return Action{}, err
	}
	var action Action
	switch nameTok.text {
	case "set_power":
		valTok := s.next()
		var on bool
		if valTok != nil && valTok.kind == tokIdent && (valTok.text == "true" || valTok.text == "false") {
			on = valTok.text == "true"
		} else {
			return Action{}, compileErr(line, "`set_power` expects a boolean value")
		}
		if err := s.expectKind(tokRParen, "expected `)` after action value"); err != nil {
			return Action{}, err
		}
		if err := s.expectEnd(); err != nil {
			return Action{}, err
		}
		if device.IsBLE() {
			if endpoint != 2 {
				return Action{}, compileErr(line, "BLE `set_power` requires endpoint 2")
			}
		} else if endpoint < 1 || endpoint > 240 {
			return Action{}, compileErr(line, "Zigbee action endpoint must be in 1..=240")
		}
		value := uint8(0)
		if on {
			value = 1
		}
		action = Action{Kind: ActionSetPower, Device: device, Endpoint: endpoint, Value: value}
	case "set_brightness":
		if !device.IsBLE() {
			return Action{}, compileErr(line, "`set_brightness` requires a `ble_*` action device")
		}
		if endpoint != 1 {
			return Action{}, compileErr(line, "BLE `set_brightness` requires endpoint 1")
		}
		valTok := s.next()
		if valTok == nil || valTok.kind != tokNumber {
			return Action{}, compileErr(line, "`set_brightness` expects an integer from 0 to 100")
		}
		parsed, err := strconv.ParseFloat(valTok.text, 32)
		if err != nil {
			return Action{}, compileErr(line, "brightness must be an integer from 0 to 100")
		}
		f := float32(parsed)
		if math.IsNaN(float64(f)) || math.IsInf(float64(f), 0) || f < 0 || f > 100 || float32(math.Trunc(float64(f))) != f {
			return Action{}, compileErr(line, "brightness must be an integer from 0 to 100")
		}
		if err := s.expectKind(tokRParen, "expected `)` after action value"); err != nil {
			return Action{}, err
		}
		if err := s.expectEnd(); err != nil {
			return Action{}, err
		}
		action = Action{Kind: ActionSetBrightness, Device: device, Endpoint: endpoint, Value: uint8(f)}
	default:
		return Action{}, compileErr(line, "unsupported action `%s`", nameTok.text)
	}
	return action, nil
}

func finalizeRule(b *ruleBuilder) (Rule, error) {
	if !b.hasCondition {
		return Rule{}, compileErr(b.line, "rule `%s` missing `when` clause", b.id)
	}
	if !b.hasAction {
		return Rule{}, compileErr(b.line, "rule `%s` missing `then` clause", b.id)
	}
	var triggerCompiler compiler
	if err := triggerCompiler.compile(b.condition, b.line); err != nil {
		return Rule{}, err
	}
	trigger, err := triggerCompiler.finish(b.line)
	if err != nil {
		return Rule{}, err
	}
	if len(trigger.Props) == 0 {
		return Rule{}, compileErr(b.line, "`when` expression must read at least one property")
	}
	var rearm Program
	if b.hysteresis > 0 {
		prop, op, threshold, ok := singleNumericCompare(b.condition)
		if !ok {
			return Rule{}, compileErr(b.hysteresisLine, "`hysteresis` requires a single numeric comparison (`<`, `<=`, `>`, or `>=`)")
		}
		var rearmOp CompareOp
		var rearmThreshold float32
		switch op {
		case OpLt:
			rearmOp, rearmThreshold = OpGe, threshold+b.hysteresis
		case OpLe:
			rearmOp, rearmThreshold = OpGt, threshold+b.hysteresis
		case OpGt:
			rearmOp, rearmThreshold = OpLe, threshold-b.hysteresis
		case OpGe:
			rearmOp, rearmThreshold = OpLt, threshold-b.hysteresis
		default:
			return Rule{}, compileErr(b.hysteresisLine, "`hysteresis` requires a single numeric comparison (`<`, `<=`, `>`, or `>=`)")
		}
		if math.IsNaN(float64(rearmThreshold)) || math.IsInf(float64(rearmThreshold), 0) {
			return Rule{}, compileErr(b.hysteresisLine, "`hysteresis` produces a non-finite threshold")
		}
		rearm = Program{
			Code: []Instr{
				{Op: InstrLoadProp, Arg: 0},
				{Op: InstrLoadConst, Arg: 0},
				{Op: InstrCompare, Arg: uint8(rearmOp)},
			},
			Consts: []Const{{Kind: ConstNumber, Number: rearmThreshold}},
			Props:  []PropRef{prop},
		}
		if err := rearm.Validate(); err != nil {
			return Rule{}, compileErr(b.hysteresisLine, "%s", err.Error())
		}
	} else {
		rearm = Program{
			Code:   append(append([]Instr(nil), trigger.Code...), Instr{Op: InstrNot}),
			Consts: append([]Const(nil), trigger.Consts...),
			Props:  append([]PropRef(nil), trigger.Props...),
		}
		if err := rearm.Validate(); err != nil {
			return Rule{}, compileErr(b.line, "%s", err.Error())
		}
	}
	return Rule{
		ID:         b.id,
		Enabled:    b.enabled,
		Expression: b.expression,
		Trigger:    trigger,
		Rearm:      rearm,
		CooldownS:  b.cooldownS,
		Action:     b.action,
	}, nil
}

func flipOp(op CompareOp) CompareOp {
	switch op {
	case OpLt:
		return OpGt
	case OpLe:
		return OpGe
	case OpGt:
		return OpLt
	case OpGe:
		return OpLe
	default:
		return op
	}
}

func singleNumericCompare(e expr) (PropRef, CompareOp, float32, bool) {
	cmp, ok := e.(cmpExpr)
	if !ok {
		return PropRef{}, 0, 0, false
	}
	var (
		prop      PropRef
		threshold float32
		op        = cmp.op
	)
	switch l := cmp.l.(type) {
	case propExpr:
		r, ok := cmp.r.(numLit)
		if !ok {
			return PropRef{}, 0, 0, false
		}
		prop, threshold = l.p, r.v
	case numLit:
		r, ok := cmp.r.(propExpr)
		if !ok {
			return PropRef{}, 0, 0, false
		}
		prop, threshold, op = r.p, l.v, flipOp(cmp.op)
	default:
		return PropRef{}, 0, 0, false
	}
	if prop.Property == PropPower {
		return PropRef{}, 0, 0, false
	}
	switch op {
	case OpLt, OpLe, OpGt, OpGe:
		return prop, op, threshold, true
	default:
		return PropRef{}, 0, 0, false
	}
}
