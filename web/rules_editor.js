/* TinyGate 规则编排：类 Scratch 积木拖拽编辑器
 * .tgs 由浏览器拼装 → 服务端编译为 .tgc → MQTT 下发网关
 */
(function () {
  "use strict";

  var TG = window.TG;
  if (!TG) return;
  var esc = TG.esc;

  var PROPS = [
    { id: "temperature", label: "温度", unit: "℃", num: true, defOp: ">=", defVal: "28" },
    { id: "humidity", label: "湿度", unit: "%RH", num: true, defOp: ">=", defVal: "80" },
    { id: "illuminance", label: "光照", unit: "lx", num: true, defOp: "<", defVal: "500" },
    { id: "power", label: "电源", unit: "", num: false, defOp: "==", defVal: "true" },
    { id: "brightness", label: "亮度", unit: "%", num: true, defOp: ">=", defVal: "50" }
  ];
  var PROPS_BY_ID = {};
  PROPS.forEach(function (p) { PROPS_BY_ID[p.id] = p; });

  var OPS = ["<", "<=", ">", ">=", "==", "!="];
  var OP_LABEL = { "<": "<", "<=": "≤", ">": ">", ">=": "≥", "==": "=", "!=": "≠" };
  var STORE_KEY = "tg.rules.draft.v2";

  var EXAMPLE_RULES = [
    {
      id: "dark_auto_light",
      enabled: true,
      when: { type: "cmp", device: "zb_c8da29fffe0b5a64", endpoint: 1, property: "illuminance", op: "<", value: "500" },
      action: { kind: "set_brightness", device: "ble_3cdc75723ee6", endpoint: 1, value: "80" },
      hysteresis: { on: true, value: "80" },
      cooldown: "10"
    },
    {
      id: "bright_auto_off",
      enabled: true,
      when: { type: "cmp", device: "zb_c8da29fffe0b5a64", endpoint: 1, property: "illuminance", op: ">", value: "1200" },
      action: { kind: "set_brightness", device: "ble_3cdc75723ee6", endpoint: 1, value: "0" },
      hysteresis: { on: true, value: "100" },
      cooldown: "10"
    }
  ];

  var A = {
    active: false,
    gateways: [],
    devices: [],
    rules: [],
    selectedGateway: "",
    drag: null,
    justDragged: false,
    pollTimer: null,
    publishing: false,
    dataSig: "",
    needsDataRefresh: false
  };

  var view = document.getElementById("rulesView");
  if (!view) return;

  function clone(v) { return JSON.parse(JSON.stringify(v)); }

  function propDef(name) {
    return PROPS_BY_ID[name] || { id: name || "temperature", label: name || "条件", unit: "", num: true, defOp: ">=", defVal: "0" };
  }

  function deviceById(id) {
    for (var i = 0; i < A.devices.length; i++) {
      if (A.devices[i].device_id === id) return A.devices[i];
    }
    return null;
  }

  function isBle(id) { return typeof id === "string" && id.indexOf("ble_") === 0; }

  function endpointsOf(dev) {
    var set = {};
    if (dev) {
      Object.keys(dev.capabilities || {}).forEach(function (ep) { if (parseInt(ep, 10) > 0) set[ep] = 1; });
      Object.keys(dev.reported_state || {}).forEach(function (ep) { if (parseInt(ep, 10) > 0) set[ep] = 1; });
    }
    var list = Object.keys(set).map(function (k) { return parseInt(k, 10); }).sort(function (a, b) { return a - b; });
    return list.length ? list : [1];
  }

  function deviceHasAction(dev, action) {
    var caps = dev.capabilities || {};
    return Object.keys(caps).some(function (ep) {
      var acts = (caps[ep] && caps[ep].actions) || [];
      return acts.indexOf(action) >= 0;
    });
  }

  function eligibleDevices(kind) {
    var action = kind === "set_brightness" ? "set_brightness" : "set_power";
    var list = A.devices.filter(function (d) { return deviceHasAction(d, action); });
    if (kind === "set_brightness") {
      var ble = A.devices.filter(function (d) { return d.protocol === "ble"; });
      if (!list.length) list = ble;
      // 亮度只能控制 BLE 设备
      list = list.filter(function (d) { return d.protocol === "ble" || isBle(d.device_id); });
    }
    if (!list.length) list = A.devices.slice();
    return list;
  }

  function suggestEndpoint(deviceId, property, actionKind) {
    if (actionKind === "set_brightness") return 1;
    if (actionKind === "set_power" && isBle(deviceId)) return 2;
    if (!deviceId || deviceId === "*") return 1;
    var dev = deviceById(deviceId);
    if (dev) {
      var eps = endpointsOf(dev);
      if (property) {
        for (var i = 0; i < eps.length; i++) {
          var props = (dev.capabilities && dev.capabilities[String(eps[i])] && dev.capabilities[String(eps[i])].properties) || {};
          if (Object.prototype.hasOwnProperty.call(props, property)) return eps[i];
        }
      }
      if (actionKind === "set_power") {
        for (var j = 0; j < eps.length; j++) {
          var caps = dev.capabilities && dev.capabilities[String(eps[j])];
          if (caps && (caps.actions || []).indexOf("set_power") >= 0) return eps[j];
        }
      }
      if (property === "power" && isBle(deviceId)) return 2;
      if (property === "brightness" && isBle(deviceId)) return 1;
      return eps[0] || 1;
    }
    if (isBle(deviceId) && property === "power") return 2;
    if (isBle(deviceId) && property === "brightness") return 1;
    return 1;
  }

  function preferredDevice(kind) {
    var list = eligibleDevices(kind);
    return list.length ? list[0].device_id : "";
  }

  function uniqueRuleId() {
    var n = 1;
    var used = {};
    A.rules.forEach(function (r) { used[String(r.id)] = 1; });
    while (used["rule_" + n]) n += 1;
    return "rule_" + n;
  }

  function newRule() {
    var device = preferredDevice("set_power");
    return {
      id: uniqueRuleId(),
      enabled: true,
      when: null,
      action: {
        kind: "set_power",
        device: device,
        endpoint: suggestEndpoint(device, "power", "set_power"),
        value: "true"
      },
      hysteresis: { on: false, value: "0" },
      cooldown: "30"
    };
  }

  function normalizeNode(node) {
    if (!node || typeof node !== "object") return null;
    if (node.type === "cmp") {
      return {
        type: "cmp",
        device: typeof node.device === "string" && node.device ? node.device : "*",
        endpoint: parseInt(node.endpoint, 10) || 1,
        property: PROPS_BY_ID[node.property] ? node.property : "temperature",
        op: OPS.indexOf(node.op) >= 0 ? node.op : ">=",
        value: node.value === undefined || node.value === null ? "28" : String(node.value)
      };
    }
    if (node.type === "not") {
      return { type: "not", inner: normalizeNode(node.inner) };
    }
    if (node.type === "and" || node.type === "or") {
      return { type: node.type, left: normalizeNode(node.left), right: normalizeNode(node.right) };
    }
    return null;
  }

  function normalizeRules(list) {
    if (!Array.isArray(list)) return [];
    return list.slice(0, 16).map(function (r, i) {
      r = r || {};
      var action = r.action || {};
      var kind = action.kind === "set_brightness" ? "set_brightness" : "set_power";
      var dev = typeof action.device === "string" ? action.device : "";
      var ep = parseInt(action.endpoint, 10) || suggestEndpoint(dev, kind === "set_brightness" ? "brightness" : "power", kind);
      if (kind === "set_brightness") ep = 1;
      else if (isBle(dev)) ep = 2;
      return {
        id: typeof r.id === "string" && r.id ? r.id : "rule_" + (i + 1),
        enabled: r.enabled !== false,
        when: normalizeNode(r.when),
        action: {
          kind: kind,
          device: dev,
          endpoint: ep,
          value: kind === "set_brightness"
            ? String(action.value === undefined ? "80" : action.value)
            : (action.value === "false" || action.value === false ? "false" : "true")
        },
        hysteresis: {
          on: !!(r.hysteresis && r.hysteresis.on),
          value: r.hysteresis && r.hysteresis.value !== undefined ? String(r.hysteresis.value) : "0"
        },
        cooldown: r.cooldown === undefined || r.cooldown === null ? "30" : String(r.cooldown)
      };
    });
  }

  function loadDraft() {
    try {
      var raw = localStorage.getItem(STORE_KEY);
      if (!raw) return false;
      var obj = JSON.parse(raw);
      if (!obj || !Array.isArray(obj.rules)) return false;
      A.rules = normalizeRules(obj.rules);
      if (obj.gateway) A.selectedGateway = String(obj.gateway);
      return true;
    } catch (e) {
      return false;
    }
  }

  function saveDraft() {
    try {
      localStorage.setItem(STORE_KEY, JSON.stringify({
        gateway: A.selectedGateway,
        rules: A.rules
      }));
    } catch (e) {}
  }

  /* ---------------- 表达式树操作 ---------------- */

  function parsePath(text) {
    return text ? String(text).split(".").filter(Boolean) : [];
  }

  function pathKey(path) { return path.join("."); }

  function samePath(a, b) {
    if (a.length !== b.length) return false;
    for (var i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
    return true;
  }

  function isPrefix(prefix, path) {
    if (prefix.length > path.length) return false;
    for (var i = 0; i < prefix.length; i++) if (prefix[i] !== path[i]) return false;
    return true;
  }

  function childKey(node, segment) {
    if (node.type === "not") return "inner";
    return segment;
  }

  function getExprAt(rule, path) {
    var node = rule.when;
    if (!node) return null;
    for (var i = 0; i < path.length; i++) {
      if (!node) return null;
      if ((node.type === "and" || node.type === "or") && (path[i] === "left" || path[i] === "right")) {
        node = node[path[i]];
      } else if (node.type === "not" && path[i] === "inner") {
        node = node.inner;
      } else {
        return null;
      }
    }
    return node || null;
  }

  function setExprAt(rule, path, value) {
    if (!path.length) {
      rule.when = value;
      return true;
    }
    var parent = getExprAt(rule, path.slice(0, -1).map(function (seg) {
      if (seg === "inner") return "inner";
      return seg;
    }));
    if (!parent) return false;
    var last = path[path.length - 1];
    if ((parent.type === "and" || parent.type === "or") && (last === "left" || last === "right")) {
      parent[last] = value;
      return true;
    }
    if (parent.type === "not" && last === "inner") {
      parent.inner = value;
      return true;
    }
    return false;
  }

  function makePaletteNode(kind) {
    if (kind === "cmp") {
      return { type: "cmp", device: "*", endpoint: 1, property: "temperature", op: ">=", value: "28" };
    }
    if (kind === "and" || kind === "or") {
      return { type: kind, left: null, right: null };
    }
    if (kind === "not") {
      return { type: "not", inner: null };
    }
    return null;
  }

  function findEmptySlotInNode(node, path) {
    if (!node) return path;
    if (node.type === "and" || node.type === "or") {
      if (!node.left) return path.concat("left");
      var l = findEmptySlotInNode(node.left, path.concat("left"));
      if (l) return l;
      if (!node.right) return path.concat("right");
      return findEmptySlotInNode(node.right, path.concat("right"));
    }
    if (node.type === "not") {
      if (!node.inner) return path.concat("inner");
      return findEmptySlotInNode(node.inner, path.concat("inner"));
    }
    return null;
  }

  function addPaletteToFirstEmpty(kind) {
    var node = makePaletteNode(kind);
    if (!node) return;
    for (var i = 0; i < A.rules.length; i++) {
      var path = findEmptySlotInNode(A.rules[i].when, []);
      if (path) {
        setExprAt(A.rules[i], path, node);
        saveDraft();
        renderRules();
        return;
      }
    }
    TG.toast("没有空闲槽位，请先新增规则或删除已有积木", true);
  }

  /* ---------------- 生成 tgscript-v1 ---------------- */

  function exprToScript(node) {
    if (!node) return null;
    if (node.type === "cmp") {
      var p = propDef(node.property);
      var value = String(node.value === undefined ? "" : node.value).trim();
      if (!node.device || !value) return null;
      if (node.property === "power") {
        if (value !== "true" && value !== "false") return null;
      } else if (isNaN(Number(value))) {
        return null;
      }
      return node.property + "(" + node.device + ":" + node.endpoint + ") " + node.op + " " + value;
    }
    if (node.type === "not") {
      var inner = exprToScript(node.inner);
      return inner ? "not (" + inner + ")" : null;
    }
    if (node.type === "and" || node.type === "or") {
      var left = exprToScript(node.left);
      var right = exprToScript(node.right);
      if (!left || !right) return null;
      var wrap = function (text, child) {
        return child.type === "cmp" ? text : "(" + text + ")";
      };
      return wrap(left, node.left) + " " + node.type + " " + wrap(right, node.right);
    }
    return null;
  }

  function isSimpleNumericCmp(node) {
    return !!(node && node.type === "cmp" && node.property !== "power" && ["<", "<=", ">", ">="].indexOf(node.op) >= 0);
  }

  function checkExpr(node, label, errs) {
    if (!node) {
      errs.push(label + "：缺少条件积木");
      return;
    }
    if (node.type === "cmp") {
      if (!node.device) errs.push(label + "：请选择条件设备");
      var ep = parseInt(node.endpoint, 10);
      if (!(ep >= 1 && ep <= 255) || String(ep) !== String(node.endpoint).trim()) errs.push(label + "：条件端点需为 1~255 的整数");
      var p = propDef(node.property);
      var value = String(node.value === undefined ? "" : node.value).trim();
      if (p.num) {
        if (value === "" || isNaN(Number(value))) errs.push(label + "：条件比较值必须是数字");
      } else if (value !== "true" && value !== "false") {
        errs.push(label + "：电源条件值需为 true/false");
      }
      return;
    }
    if (node.type === "not") {
      if (!node.inner) errs.push(label + "：「不是」积木内还需要拖入条件积木");
      else checkExpr(node.inner, label, errs);
      return;
    }
    if (node.type === "and" || node.type === "or") {
      var name = node.type === "and" ? "且" : "或";
      if (!node.left) errs.push(label + "：「" + name + "」左侧还需要条件积木");
      else checkExpr(node.left, label, errs);
      if (!node.right) errs.push(label + "：「" + name + "」右侧还需要条件积木");
      else checkExpr(node.right, label, errs);
      return;
    }
    errs.push(label + "：未知条件积木");
  }

  function ruleToScript(rule) {
    var when = exprToScript(rule.when);
    if (!when) return "# 规则 " + rule.id + "：条件尚未完成";
    if (!rule.action.device) return "# 规则 " + rule.id + "：尚未选择执行设备";
    var actionValue = rule.action.kind === "set_brightness"
      ? String(rule.action.value).trim()
      : (rule.action.value === "false" ? "false" : "true");
    var lines = [
      "rule " + String(rule.id).trim() + " {",
      "  when " + when,
      "  then " + rule.action.kind + "(" + rule.action.device + ":" + rule.action.endpoint + ", " + actionValue + ")"
    ];
    if (rule.hysteresis && rule.hysteresis.on) {
      lines.push("  hysteresis " + String(rule.hysteresis.value).trim());
    }
    if (String(rule.cooldown).trim() !== "") {
      lines.push("  cooldown " + String(rule.cooldown).trim() + "s");
    }
    lines.push("  enabled " + (rule.enabled ? "true" : "false"));
    lines.push("}");
    return lines.join("\n");
  }

  function buildScript() {
    var errs = [];
    var ids = {};
    if (!A.rules.length) errs.push("请至少添加一条规则");
    if (A.rules.length > 16) errs.push("最多支持 16 条规则");
    A.rules.forEach(function (rule, idx) {
      var id = String(rule.id || "").trim();
      var label = "规则 " + (id || "#" + (idx + 1));
      if (!/^[A-Za-z0-9_-]{1,48}$/.test(id)) {
        errs.push(label + "：规则 ID 只能包含字母、数字、_、-（1~48 位）");
      } else if (ids[id]) {
        errs.push(label + "：规则 ID 重复");
      } else {
        ids[id] = 1;
      }
      checkExpr(rule.when, label, errs);
      if (rule.action.kind === "set_brightness") {
        if (!rule.action.device || !isBle(rule.action.device)) errs.push(label + "：亮度动作需要选择 BLE 控制器");
        var bv = String(rule.action.value).trim();
        if (!/^\d+$/.test(bv) || parseInt(bv, 10) > 100) errs.push(label + "：亮度必须是 0~100 的整数");
      } else if (!rule.action.device) {
        errs.push(label + "：请选择执行设备");
      }
      var aep = parseInt(rule.action.endpoint, 10);
      if (!(aep >= 1 && aep <= 255) || String(aep) !== String(rule.action.endpoint).trim()) errs.push(label + "：执行端点需为 1~255 的整数");
      var cd = String(rule.cooldown === undefined || rule.cooldown === null ? "" : rule.cooldown).trim();
      if (!/^\d+$/.test(cd)) errs.push(label + "：冷却时间必须是非负整数（秒）");
      if (rule.hysteresis && rule.hysteresis.on) {
        var hv = String(rule.hysteresis.value).trim();
        if (hv === "" || isNaN(Number(hv)) || Number(hv) < 0) errs.push(label + "：迟滞必须是非负数字");
        else if (!isSimpleNumericCmp(rule.when)) errs.push(label + "：迟滞仅支持单个数值比较（<、<=、>、>=）");
      }
    });
    var parts = ["version 1"];
    A.rules.forEach(function (rule) { parts.push(ruleToScript(rule)); });
    return { source: parts.join("\n\n") + "\n", errors: errs };
  }

  /* ---------------- 渲染 ---------------- */

  function gatewayOptionsHtml() {
    if (!A.gateways.length) return '<option value="">暂无网关</option>';
    return A.gateways.map(function (g) {
      return '<option value="' + esc(g.gateway_id) + '"' + (g.gateway_id === A.selectedGateway ? " selected" : "") + ">" +
        esc((g.name || g.gateway_id) + " · " + g.gateway_id + (g.online ? " · 在线" : " · 离线")) + "</option>";
    }).join("");
  }

  function deviceOptionsHtml(selected, mode) {
    var opts = [];
    if (!mode) opts.push('<option value="*"' + (selected === "*" ? " selected" : "") + ">* 任意设备</option>");
    var list = mode ? eligibleDevices(mode) : A.devices;
    var found = false;
    list.forEach(function (d) {
      if (d.device_id === selected) found = true;
      opts.push('<option value="' + esc(d.device_id) + '"' + (d.device_id === selected ? " selected" : "") + ">" +
        esc((d.name || d.device_id) + " (" + d.device_id + ")") + "</option>");
    });
    if (selected && selected !== "*" && !found) {
      opts.push('<option value="' + esc(selected) + '" selected>' + esc(selected) + "</option>");
    }
    if (mode && !opts.length) opts.push('<option value="">暂无可用设备</option>');
    return opts.join("");
  }

  function endpointControl(bind, ruleIdx, pathStr, value, deviceId, actionKind) {
    var forced = "";
    if (actionKind === "set_brightness") forced = "1";
    else if (actionKind === "set_power" && isBle(deviceId)) forced = "2";
    if (forced) {
      return '<input class="scratch-input num" type="number" value="' + forced + '" disabled title="固定端点">';
    }
    var ep = parseInt(value, 10) || 1;
    var dev = deviceId && deviceId !== "*" ? deviceById(deviceId) : null;
    if (dev) {
      var eps = endpointsOf(dev);
      if (eps.indexOf(ep) < 0) eps.push(ep);
      eps.sort(function (a, b) { return a - b; });
      return '<select class="scratch-input num" data-bind="' + bind + '" data-rule="' + ruleIdx + '"' +
        (pathStr !== null && pathStr !== undefined ? ' data-path="' + pathStr + '"' : "") + ">" +
        eps.map(function (n) { return '<option value="' + n + '"' + (n === ep ? " selected" : "") + ">端点 " + n + "</option>"; }).join("") +
        "</select>";
    }
    return '<input class="scratch-input num" type="number" min="1" max="255" step="1" data-bind="' + bind +
      '" data-rule="' + ruleIdx + '"' + (pathStr !== null && pathStr !== undefined ? ' data-path="' + pathStr + '"' : "") +
      ' value="' + ep + '" title="端点">';
  }

  function slotHtml(ruleIdx, path, label) {
    return '<div class="scratch-slot" data-slot-rule="' + ruleIdx + '" data-slot-path="' + pathKey(path) + '"><span>＋ ' + esc(label) + "</span></div>";
  }

  function renderCmp(node, ruleIdx, path) {
    var pathStr = pathKey(path);
    var propOpts = PROPS.map(function (p) {
      return '<option value="' + p.id + '"' + (node.property === p.id ? " selected" : "") + ">" + esc(p.label + " " + p.id) + "</option>";
    }).join("");
    var ops = node.property === "power" ? ["==", "!="] : OPS;
    var opOpts = ops.map(function (o) {
      return '<option value="' + o + '"' + (node.op === o ? " selected" : "") + ">" + esc(OP_LABEL[o] || o) + "</option>";
    }).join("");
    var valueHtml;
    if (node.property === "power") {
      valueHtml = '<select class="scratch-input" data-bind="expr-value" data-rule="' + ruleIdx + '" data-path="' + pathStr + '">' +
        '<option value="true"' + (node.value === "true" ? " selected" : "") + ">true（开）</option>" +
        '<option value="false"' + (node.value === "false" ? " selected" : "") + ">false（关）</option></select>";
    } else {
      valueHtml = '<input class="scratch-input num" type="number" step="any" data-bind="expr-value" data-rule="' + ruleIdx +
        '" data-path="' + pathStr + '" value="' + esc(node.value) + '">';
    }
    return '<div class="block block-cmp">' +
      '<span class="grip" draggable="true" data-expr-rule="' + ruleIdx + '" data-expr-path="' + pathStr + '" title="拖动积木">⠿</span>' +
      '<select class="scratch-input device" data-bind="expr-device" data-rule="' + ruleIdx + '" data-path="' + pathStr + '">' +
        deviceOptionsHtml(node.device, null) + "</select>" +
      '<select class="scratch-input prop" data-bind="expr-prop" data-rule="' + ruleIdx + '" data-path="' + pathStr + '">' + propOpts + "</select>" +
      '<span class="block-at">@</span>' +
      endpointControl("expr-endpoint", ruleIdx, pathStr, node.endpoint, node.device, null) +
      '<select class="scratch-input op" data-bind="expr-op" data-rule="' + ruleIdx + '" data-path="' + pathStr + '">' + opOpts + "</select>" +
      valueHtml +
      '<button type="button" class="block-x" data-bind="expr-delete" data-rule="' + ruleIdx + '" data-path="' + pathStr + '" title="删除条件">×</button>' +
      "</div>";
  }

  function renderExpr(node, ruleIdx, path) {
    if (!node) return slotHtml(ruleIdx, path, "拖入条件积木");
    var pathStr = pathKey(path);
    if (node.type === "cmp") return renderCmp(node, ruleIdx, path);
    if (node.type === "not") {
      return '<div class="block block-logic block-not">' +
        '<div class="block-head"><span class="grip" draggable="true" data-expr-rule="' + ruleIdx + '" data-expr-path="' + pathStr + '" title="拖动积木">⠿</span>' +
        '<span class="block-label">不是 NOT</span>' +
        '<button type="button" class="block-x" data-bind="expr-delete" data-rule="' + ruleIdx + '" data-path="' + pathStr + '" title="删除积木">×</button></div>' +
        '<div class="block-children">' + renderExpr(node.inner, ruleIdx, path.concat("inner")) + "</div></div>";
    }
    if (node.type === "and" || node.type === "or") {
      var title = node.type === "and" ? "并且 AND" : "或者 OR";
      return '<div class="block block-logic block-' + node.type + '">' +
        '<div class="block-head"><span class="grip" draggable="true" data-expr-rule="' + ruleIdx + '" data-expr-path="' + pathStr + '" title="拖动积木">⠿</span>' +
        '<span class="block-label">' + title + '</span>' +
        '<button type="button" class="block-x" data-bind="expr-delete" data-rule="' + ruleIdx + '" data-path="' + pathStr + '" title="删除积木">×</button></div>' +
        '<div class="block-children">' +
          '<div class="child-row"><span class="child-tag">左</span><div class="child-slot">' + renderExpr(node.left, ruleIdx, path.concat("left")) + "</div></div>" +
          '<div class="child-row"><span class="child-tag">右</span><div class="child-slot">' + renderExpr(node.right, ruleIdx, path.concat("right")) + "</div></div>" +
        "</div></div>";
    }
    return slotHtml(ruleIdx, path, "拖入条件积木");
  }

  function renderRule(rule, idx) {
    var kindOpts = [["set_power", "开关 set_power"], ["set_brightness", "亮度 set_brightness"]].map(function (kv) {
      return '<option value="' + kv[0] + '"' + (rule.action.kind === kv[0] ? " selected" : "") + ">" + kv[1] + "</option>";
    }).join("");
    var valueCtl;
    if (rule.action.kind === "set_brightness") {
      valueCtl = '<input class="scratch-input num" type="number" min="0" max="100" step="1" data-bind="action-value" data-rule="' + idx + '" value="' + esc(rule.action.value) + '" title="亮度 0~100">';
    } else {
      valueCtl = '<select class="scratch-input" data-bind="action-value" data-rule="' + idx + '">' +
        '<option value="true"' + (rule.action.value !== "false" ? " selected" : "") + ">true（开）</option>" +
        '<option value="false"' + (rule.action.value === "false" ? " selected" : "") + ">false（关）</option></select>";
    }
    var actionDevices = deviceOptionsHtml(rule.action.device, rule.action.kind);
    return '<div class="scratch-rule" data-rule-index="' + idx + '">' +
      '<div class="scratch-hat">' +
        '<span class="hat-dot"></span><span class="hat-title">规则</span>' +
        '<input class="rule-id-input" data-bind="rule-id" data-rule="' + idx + '" value="' + esc(rule.id) + '" maxlength="48" spellcheck="false" title="规则 ID">' +
        '<label class="mini-check"><input type="checkbox" data-bind="rule-enabled" data-rule="' + idx + '"' + (rule.enabled ? " checked" : "") + "> 启用</label>" +
        '<button type="button" class="btn small danger" data-bind="rule-delete" data-rule="' + idx + '">删除规则</button>' +
      "</div>" +
      '<div class="scratch-stack">' +
        '<div class="block block-when">' +
          '<div class="block-title">当 WHEN</div>' +
          '<div class="block-body">' + renderExpr(rule.when, idx, []) + "</div>" +
        "</div>" +
        '<div class="block block-action">' +
          '<div class="block-title">执行 THEN</div>' +
          '<div class="block-body action-row">' +
            '<select class="scratch-input" data-bind="action-kind" data-rule="' + idx + '">' + kindOpts + "</select>" +
            '<select class="scratch-input device" data-bind="action-device" data-rule="' + idx + '">' + actionDevices + "</select>" +
            '<span class="block-at">@</span>' +
            endpointControl("action-endpoint", idx, null, rule.action.endpoint, rule.action.device, rule.action.kind) +
            valueCtl +
          "</div>" +
        "</div>" +
        '<div class="block block-mod">' +
          '<div class="block-title">调节 OPTIONS</div>' +
          '<div class="block-body action-row">' +
            '<label class="mini-check"><input type="checkbox" data-bind="hyst-enabled" data-rule="' + idx + '"' + (rule.hysteresis.on ? " checked" : "") + "> 迟滞</label>" +
            '<input class="scratch-input num" type="number" step="any" min="0" data-bind="hyst-value" data-rule="' + idx + '" value="' + esc(rule.hysteresis.value) + '"' + (rule.hysteresis.on ? "" : " disabled") + ' title="迟滞量（仅单阈值比较）">' +
            '<span class="block-hint">单阈值比较有效</span>' +
            '<label class="inline-field">冷却 <input class="scratch-input num" type="number" min="0" step="1" data-bind="cooldown" data-rule="' + idx + '" value="' + esc(rule.cooldown) + '"> 秒</label>' +
          "</div>" +
        "</div>" +
      "</div>" +
    "</div>";
  }

  function statusHtml(status) {
    if (!status) return "";
    return '<div class="rule-status-main">' + esc(status.title) + "</div>" +
      (status.detail ? '<div class="rule-status-detail">' + esc(status.detail) + "</div>" : "");
  }

  function setStatus(kind, title, detail) {
    var box = document.getElementById("ruleStatus");
    if (!box) return;
    box.className = "rule-status " + kind;
    box.innerHTML = statusHtml({ title: title, detail: detail || "" });
  }

  function renderRules() {
    if (!A.active) return;
    if (A.gateways.length && !A.gateways.some(function (g) { return g.gateway_id === A.selectedGateway; })) {
      var online = A.gateways.filter(function (g) { return g.online; })[0];
      A.selectedGateway = (online || A.gateways[0]).gateway_id;
    }
    var built = buildScript();
    var rulesHtml = A.rules.length
      ? A.rules.map(renderRule).join("")
      : '<div class="scratch-empty card"><div class="scratch-empty-icon">＋</div><p>还没有规则，点击「新增规则」或从左侧拖入条件积木开始搭建</p></div>';
    view.innerHTML =
      '<div class="rules-toolbar card">' +
        '<div class="rules-toolbar-left"><h2>规则编排 <span class="hint">拖拽积木拼出本地自动化规则，服务端编译成 .tgc 后下发网关</span></h2></div>' +
        '<div class="rules-toolbar-right">' +
          '<label class="inline-field">目标网关 <select id="ruleGateway" data-bind="gateway">' + gatewayOptionsHtml() + "</select></label>" +
          '<button type="button" class="btn" data-action="example">载入示例</button>' +
          '<button type="button" class="btn" data-action="add-rule">＋ 新增规则</button>' +
          '<button type="button" class="btn" data-action="compile">校验编译</button>' +
          '<button type="button" class="btn primary" data-action="publish"' + (A.publishing ? " disabled" : "") + ">下发到网关</button>" +
        "</div>" +
      "</div>" +
      '<div class="scratch-layout">' +
        '<aside class="scratch-palette card">' +
          '<h3>积木箱 <span class="hint">拖到右侧槽位，或点击快速添加</span></h3>' +
          paletteHtml() +
          '<div class="palette-note">' +
            "<b>玩法</b>：把「条件比较」拖进「当 WHEN」槽位；「并且 / 或者 / 不是」可以互相嵌套；调整好点击「校验编译」，通过后点「下发到网关」。<br>" +
            "规则上限 16 条，脚本上限 7 KiB；迟滞仅支持单个数值比较（&lt; ≤ &gt; ≥）。" +
          "</div>" +
        "</aside>" +
        '<div class="scratch-main">' +
          '<div id="scratchRules" class="scratch-rules">' + rulesHtml + "</div>" +
          '<section class="card rules-result">' +
            '<div class="rules-result-head"><h3>生成的 tgscript-v1 脚本 <span class="hint">下发时由服务端编译为 .tgc（tg compiled file）</span></h3>' +
            '<button type="button" class="btn small" data-action="copy-source">复制脚本</button></div>' +
            '<pre id="ruleSource" class="rule-source"></pre>' +
            '<div id="ruleStatus" class="rule-status pending">' + statusHtml({ title: "提示", detail: "编辑积木后，脚本会实时生成；点击「校验编译」或「下发到网关」。" }) + "</div>" +
          "</section>" +
        "</div>" +
      "</div>";
    var pre = document.getElementById("ruleSource");
    if (pre) pre.textContent = built.source;
  }

  function paletteHtml() {
    var items = [
      { kind: "cmp", cls: "palette-cmp", title: "条件比较", sub: "例：温度 >= 28 / 电源 == true" },
      { kind: "and", cls: "palette-logic", title: "并且 AND", sub: "左右两侧条件都满足" },
      { kind: "or", cls: "palette-logic", title: "或者 OR", sub: "左右两侧任意一个满足" },
      { kind: "not", cls: "palette-logic palette-not", title: "不是 NOT", sub: "条件取反" }
    ];
    return items.map(function (it) {
      return '<div class="palette-item ' + it.cls + '" draggable="true" data-palette="' + it.kind + '">' +
        '<strong>' + esc(it.title) + "</strong><span>" + esc(it.sub) + "</span></div>";
    }).join("");
  }

  function updatePreview() {
    var built = buildScript();
    var pre = document.getElementById("ruleSource");
    if (pre) pre.textContent = built.source;
  }

  function findRuleIndex(el) {
    var v = parseInt(el.getAttribute("data-rule"), 10);
    return isNaN(v) ? -1 : v;
  }

  function getPathNode(ruleIdx, el) {
    var rule = A.rules[ruleIdx];
    if (!rule) return null;
    var path = parsePath(el.getAttribute("data-path"));
    return { rule: rule, path: path, node: getExprAt(rule, path) };
  }

  function updateTextBinding(el, bind) {
    var idx = findRuleIndex(el);
    var rule = A.rules[idx];
    if (!rule) return;
    if (bind === "rule-id") {
      rule.id = el.value;
    } else if (bind === "expr-value") {
      var ref = getPathNode(idx, el);
      if (ref && ref.node) ref.node.value = el.value;
    } else if (bind === "action-value") {
      rule.action.value = el.value;
    } else if (bind === "hyst-value") {
      rule.hysteresis.value = el.value;
    } else if (bind === "cooldown") {
      rule.cooldown = el.value;
    } else {
      return;
    }
    saveDraft();
    updatePreview();
  }

  /* ---------------- 交互事件 ---------------- */

  function handleAction(action) {
    if (action === "add-rule") {
      if (A.rules.length >= 16) { TG.toast("最多 16 条规则", true); return; }
      A.rules.push(newRule());
      saveDraft();
      renderRules();
    } else if (action === "example") {
      if (A.rules.length && !window.confirm("载入示例会替换当前规则，继续吗？")) return;
      A.rules = clone(EXAMPLE_RULES);
      saveDraft();
      renderRules();
      TG.toast("已载入示例规则");
    } else if (action === "compile") {
      compileRules();
    } else if (action === "publish") {
      publishRules();
    } else if (action === "copy-source") {
      copySource();
    }
  }

  function compileRules() {
    var built = buildScript();
    updatePreview();
    if (built.errors.length) {
      setStatus("bad", "脚本还不完整，请先修正：", built.errors.join("\n"));
      return;
    }
    setStatus("pending", "正在校验编译…", "");
    TG.api.rulesCompile({ source: built.source }).then(function (res) {
      var d = res.data || {};
      setStatus("ok", "编译通过", "共 " + (d.rule_count || 0) + " 条规则，.tgc 大小 " + (d.tgc_size || 0) + " 字节。");
    }).catch(function (e) {
      setStatus("bad", "编译失败：" + (e.code || "ERROR"), e.message || "");
    });
  }

  function stopPoll() {
    if (A.pollTimer) { clearInterval(A.pollTimer); A.pollTimer = null; }
  }

  function pollGatewayResult(gatewayId, rulesetId, revision) {
    stopPoll();
    var tries = 0;
    function check() {
      TG.api.rulesResult(gatewayId).then(function (res) {
        var r = res.data && res.data.result;
        if (r && r.ruleset_id === rulesetId && String(r.revision) === String(revision)) {
          stopPoll();
          if (r.status === "applied") {
            setStatus("ok", "网关已应用规则", "已持久化到 TF 卡（persisted=" + (r.persisted ? "true" : "false") + "），共 " + r.rule_count + " 条规则。");
          } else {
            var err = r.error || {};
            setStatus("bad", "网关拒绝了规则", (err.code || "") + " " + (err.message || ""));
          }
        }
      }).catch(function () {});
      tries += 1;
      if (tries > 15) {
        stopPoll();
        setStatus("pending", "等待网关回执超时", "请确认网关在线并已订阅 /rules；稍后可在刷新后查看结果。");
      }
    }
    check();
    A.pollTimer = setInterval(check, 1000);
  }

  function publishRules() {
    if (A.publishing) return;
    var gatewayId = A.selectedGateway;
    if (!gatewayId) {
      setStatus("bad", "请先选择目标网关", "当前没有可用网关，请确认后端已连接 MQTT 并存在网关记录。");
      return;
    }
    var built = buildScript();
    updatePreview();
    if (built.errors.length) {
      setStatus("bad", "脚本还不完整，请先修正：", built.errors.join("\n"));
      return;
    }
    A.publishing = true;
    var btn = view.querySelector('[data-action="publish"]');
    if (btn) btn.disabled = true;
    setStatus("pending", "正在编译并下发到 " + gatewayId + "…", "");
    TG.api.publishRules(gatewayId, { source: built.source }).then(function (res) {
      var d = res.data || {};
      A.publishing = false;
      if (btn) btn.disabled = false;
      setStatus("pending", "已下发，等待网关回执…",
        "规则集 " + (d.ruleset_id || "") + " · 修订 " + (d.revision || "") +
        " · " + (d.rule_count || 0) + " 条规则 · .tgc " + (d.tgc_size || 0) + " 字节");
      pollGatewayResult(gatewayId, d.ruleset_id, d.revision);
    }).catch(function (e) {
      A.publishing = false;
      if (btn) btn.disabled = false;
      setStatus("bad", "下发失败：" + (e.code || "ERROR"), e.message || "");
    });
  }

  function copySource() {
    var built = buildScript();
    var text = built.source;
    function fallback() {
      try {
        var ta = document.createElement("textarea");
        ta.value = text;
        document.body.appendChild(ta);
        ta.select();
        document.execCommand("copy");
        document.body.removeChild(ta);
        TG.toast("脚本已复制");
      } catch (e) {
        TG.toast("复制失败，请手动选择复制", true);
      }
    }
    if (navigator.clipboard && navigator.clipboard.writeText) {
      navigator.clipboard.writeText(text).then(function () { TG.toast("脚本已复制"); }, fallback);
    } else {
      fallback();
    }
  }

  function handleDrop(slot) {
    var drag = A.drag;
    A.drag = null;
    if (!drag) return;
    var ruleIdx = parseInt(slot.getAttribute("data-slot-rule"), 10);
    var rule = A.rules[ruleIdx];
    if (!rule) return;
    var targetPath = parsePath(slot.getAttribute("data-slot-path"));
    if (drag.from === "palette") {
      var node = makePaletteNode(drag.kind);
      if (!node) return;
      setExprAt(rule, targetPath, node);
    } else if (drag.from === "move") {
      if (drag.rule !== ruleIdx) {
        TG.toast("暂只支持在同一规则内移动积木", true);
        return;
      }
      if (samePath(drag.path, targetPath)) return;
      if (isPrefix(drag.path, targetPath)) {
        TG.toast("不能把积木拖进它自己内部", true);
        return;
      }
      var moving = getExprAt(rule, drag.path);
      if (!moving) return;
      setExprAt(rule, drag.path, null);
      setExprAt(rule, targetPath, moving);
    }
    saveDraft();
    renderRules();
  }

  view.addEventListener("click", function (e) {
    var actionEl = e.target.closest("[data-action]");
    if (actionEl) {
      handleAction(actionEl.getAttribute("data-action"));
      return;
    }
    var palette = e.target.closest("[data-palette]");
    if (palette) {
      if (A.justDragged) return;
      addPaletteToFirstEmpty(palette.getAttribute("data-palette"));
      return;
    }
    var delRule = e.target.closest('[data-bind="rule-delete"]');
    if (delRule) {
      var ri = findRuleIndex(delRule);
      if (ri >= 0 && A.rules[ri]) {
        A.rules.splice(ri, 1);
        saveDraft();
        renderRules();
        TG.toast("已删除规则");
      }
      return;
    }
    var delExpr = e.target.closest('[data-bind="expr-delete"]');
    if (delExpr) {
      var idx = findRuleIndex(delExpr);
      var rule = A.rules[idx];
      if (rule) {
        setExprAt(rule, parsePath(delExpr.getAttribute("data-path")), null);
        saveDraft();
        renderRules();
      }
    }
  });

  view.addEventListener("change", function (e) {
    var el = e.target;
    var bind = el.getAttribute && el.getAttribute("data-bind");
    if (!bind) return;
    if (bind === "gateway") {
      A.selectedGateway = el.value;
      saveDraft();
      return;
    }
    if (bind === "rule-id" || bind === "expr-value" || bind === "action-value" ||
        bind === "hyst-value" || bind === "cooldown") {
      updateTextBinding(el, bind);
      return;
    }
    var idx = findRuleIndex(el);
    var rule = A.rules[idx];
    if (!rule) return;
    if (bind === "rule-enabled") {
      rule.enabled = el.checked;
    } else if (bind === "expr-device") {
      var ref = getPathNode(idx, el);
      if (!ref || !ref.node) return;
      ref.node.device = el.value;
      if (el.value === "*") {
        ref.node.endpoint = 1;
      } else {
        ref.node.endpoint = suggestEndpoint(el.value, ref.node.property, null);
      }
      saveDraft();
      renderRules();
      return;
    } else if (bind === "expr-prop") {
      var refp = getPathNode(idx, el);
      if (!refp || !refp.node) return;
      refp.node.property = el.value;
      var pd = propDef(el.value);
      refp.node.op = pd.defOp;
      refp.node.value = pd.defVal;
      refp.node.endpoint = suggestEndpoint(refp.node.device, refp.node.property, null);
      saveDraft();
      renderRules();
      return;
    } else if (bind === "expr-op") {
      var refo = getPathNode(idx, el);
      if (refo && refo.node) refo.node.op = el.value;
    } else if (bind === "expr-endpoint") {
      var refe = getPathNode(idx, el);
      if (refe && refe.node) refe.node.endpoint = parseInt(el.value, 10) || 1;
    } else if (bind === "action-kind") {
      rule.action.kind = el.value === "set_brightness" ? "set_brightness" : "set_power";
      var eligible = eligibleDevices(rule.action.kind);
      var currentOk = eligible.some(function (d) { return d.device_id === rule.action.device; });
      if (!currentOk || (rule.action.kind === "set_brightness" && !isBle(rule.action.device))) {
        rule.action.device = eligible.length ? eligible[0].device_id : "";
      }
      rule.action.endpoint = suggestEndpoint(rule.action.device, rule.action.kind === "set_brightness" ? "brightness" : "power", rule.action.kind);
      rule.action.value = rule.action.kind === "set_brightness" ? "80" : "true";
      saveDraft();
      renderRules();
      return;
    } else if (bind === "action-device") {
      rule.action.device = el.value;
      rule.action.endpoint = suggestEndpoint(el.value, rule.action.kind === "set_brightness" ? "brightness" : "power", rule.action.kind);
      saveDraft();
      renderRules();
      return;
    } else if (bind === "action-endpoint") {
      rule.action.endpoint = parseInt(el.value, 10) || 1;
    } else if (bind === "hyst-enabled") {
      rule.hysteresis.on = el.checked;
      saveDraft();
      renderRules();
      return;
    } else {
      return;
    }
    saveDraft();
    updatePreview();
  });

  view.addEventListener("input", function (e) {
    var el = e.target;
    if (!el || el.tagName !== "INPUT" || el.type === "checkbox") return;
    var bind = el.getAttribute("data-bind");
    if (!bind) return;
    updateTextBinding(el, bind);
  });

  view.addEventListener("dragstart", function (e) {
    var handle = e.target.closest ? e.target.closest("[data-expr-rule]") : null;
    if (handle) {
      A.drag = {
        from: "move",
        rule: parseInt(handle.getAttribute("data-expr-rule"), 10),
        path: parsePath(handle.getAttribute("data-expr-path"))
      };
      var block = handle.closest(".block");
      if (block) block.classList.add("dragging");
      if (e.dataTransfer) {
        e.dataTransfer.effectAllowed = "move";
        try { e.dataTransfer.setData("text/plain", "tg-block-move"); } catch (err) {}
      }
      return;
    }
    var pal = e.target.closest ? e.target.closest("[data-palette]") : null;
    if (pal) {
      A.drag = { from: "palette", kind: pal.getAttribute("data-palette") };
      pal.classList.add("dragging");
      if (e.dataTransfer) {
        e.dataTransfer.effectAllowed = "copy";
        try { e.dataTransfer.setData("text/plain", "tg-block-" + A.drag.kind); } catch (err) {}
      }
    }
  });

  view.addEventListener("dragend", function () {
    A.drag = null;
    A.justDragged = true;
    setTimeout(function () { A.justDragged = false; }, 100);
    var arr = view.querySelectorAll(".dragging, .scratch-slot.over");
    for (var i = 0; i < arr.length; i++) arr[i].classList.remove("dragging", "over");
  });

  view.addEventListener("dragover", function (e) {
    var slot = e.target.closest ? e.target.closest("[data-slot-rule]") : null;
    if (!slot) return;
    e.preventDefault();
    if (e.dataTransfer) e.dataTransfer.dropEffect = A.drag && A.drag.from === "move" ? "move" : "copy";
    slot.classList.add("over");
  });

  view.addEventListener("dragleave", function (e) {
    var slot = e.target.closest ? e.target.closest("[data-slot-rule]") : null;
    if (!slot) return;
    if (!e.relatedTarget || !slot.contains(e.relatedTarget)) slot.classList.remove("over");
  });

  view.addEventListener("drop", function (e) {
    var slot = e.target.closest ? e.target.closest("[data-slot-rule]") : null;
    if (!slot) return;
    e.preventDefault();
    slot.classList.remove("over");
    handleDrop(slot);
  });

  view.addEventListener("focusout", function () {
    if (!A.needsDataRefresh) return;
    setTimeout(function () {
      if (A.needsDataRefresh && !view.contains(document.activeElement)) {
        A.needsDataRefresh = false;
        renderRules();
      }
    }, 0);
  });

  /* ---------------- 标签切换 & 数据同步 ---------------- */

  function setTab(tab) {
    A.active = tab === "rules";
    document.body.classList.toggle("rules-mode", A.active);
    view.hidden = !A.active;
    var tabDevices = document.getElementById("tabDevices");
    var tabRules = document.getElementById("tabRules");
    if (tabDevices) tabDevices.classList.toggle("active", !A.active);
    if (tabRules) tabRules.classList.toggle("active", A.active);
    if (A.active) {
      A.dataSig = "";
      onData(TG.state);
    }
  }

  function onData(state) {
    if (!state) return;
    var gateways = state.gateways || [];
    var devices = state.devices || [];
    var sig = JSON.stringify([
      gateways.map(function (g) { return [g.gateway_id, g.name, g.online]; }),
      devices.map(function (d) {
        return [d.device_id, d.name, d.protocol, d.online,
          Object.keys(d.capabilities || {}),
          Object.keys(d.reported_state || {})];
      })
    ]);
    var changed = sig !== A.dataSig;
    A.gateways = gateways;
    A.devices = devices;
    A.dataSig = sig;
    if (A.gateways.length && !A.gateways.some(function (g) { return g.gateway_id === A.selectedGateway; })) {
      var online = A.gateways.filter(function (g) { return g.online; })[0];
      A.selectedGateway = (online || A.gateways[0]).gateway_id;
    }
    if (!A.active || !changed) return;
    var activeEl = document.activeElement;
    if (activeEl && view.contains(activeEl) && /^(INPUT|SELECT|TEXTAREA)$/.test(activeEl.tagName)) {
      A.needsDataRefresh = true;
      return;
    }
    renderRules();
  }

  function init() {
    if (!loadDraft()) A.rules = clone(EXAMPLE_RULES);
    var tabDevices = document.getElementById("tabDevices");
    var tabRules = document.getElementById("tabRules");
    if (tabDevices) tabDevices.addEventListener("click", function () { setTab("devices"); });
    if (tabRules) tabRules.addEventListener("click", function () { setTab("rules"); });
    window.RulesEditor = { onData: onData };
    onData(TG.state);
  }

  init();
})();
