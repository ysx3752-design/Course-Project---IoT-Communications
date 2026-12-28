/* TinyGate Web 控制台
 * 与小程序同一套契约：202 受理 → 推送/轮询 → 设备反馈对齐
 */
(function () {
  "use strict";

  // 同源打开（后端托管）走相对路径；本地双击 file:// 打开时回落到线上后端
  var REMOTE = "http://39.107.159.76:8000";
  var TOKEN = "tinygate-demo-token";

  // 显式指定优先：?api=... 或 localStorage.tg.api
  var OVERRIDE = (function () {
    try {
      var q = new URLSearchParams(location.search).get("api");
      if (q) return q;
    } catch (e) {}
    try { return localStorage.getItem("tg.api"); } catch (e) { return null; }
  })();

  var API_BASE = OVERRIDE
    ? OVERRIDE.replace(/\/$/, "")
    : ((location.protocol === "http:" || location.protocol === "https:")
        ? location.origin + "/api/v1"
        : REMOTE + "/api/v1");

  // 同源探测：本地用静态服务器打开时同源没有后端，自动回落到线上
  function detect() {
    if (OVERRIDE) return Promise.resolve();
    if (location.protocol !== "http:" && location.protocol !== "https:") {
      API_BASE = REMOTE + "/api/v1";
      return Promise.resolve();
    }
    return fetch(location.origin + "/healthz", { cache: "no-store" })
      .then(function (r) { return r.ok ? r.json() : null; })
      .then(function (j) { if (!(j && j.status === "ok")) API_BASE = REMOTE + "/api/v1"; })
      .catch(function () { API_BASE = REMOTE + "/api/v1"; });
  }

  var TERMINAL = ["succeeded", "failed", "expired"];
  var RANK = { queued: 1, dispatched: 2, accepted: 3, succeeded: 4, failed: 5, expired: 5 };
  var STEPS = ["queued", "dispatched", "accepted", "succeeded"];
  var STATUS_TEXT = {
    queued: "已受理",
    dispatched: "已下发",
    accepted: "网关已接收",
    succeeded: "执行成功",
    failed: "执行失败",
    expired: "已过期"
  };
  var PROTO_LABEL = { ble: "BLE", zigbee: "Zigbee", wifi: "Wi-Fi", mqtt: "MQTT" };
  var PROP_LABEL = {
    power: "电源", temperature: "温度", humidity: "湿度", illuminance: "光照",
    voltage: "电压", battery: "电量", brightness: "亮度", color: "颜色"
  };
  var ACTION_LABEL = { set_power: "开关控制", set_brightness: "亮度调节", set_color: "颜色设置" };

  var WS_TEXT = {
    idle: "未连接", connecting: "连接中", authenticating: "鉴权中",
    subscribing: "订阅中", ready: "实时在线", closed: "已断开", error: "实时异常"
  };

  var state = {
    gateways: [],
    devices: [],
    commands: {},
    events: [],
    eventsMore: false,
    selected: null,
    rendered: null,
    seenCmds: {},
    pending: {},       // dev|ep|prop -> { value, commandId }
    ws: "idle",
    error: ""
  };

  var $ = function (s) { return document.querySelector(s); };
  var esc = function (v) {
    return String(v === null || v === undefined ? "" : v)
      .replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
  };

  function pad(n) { return n < 10 ? "0" + n : "" + n; }
  function fmtTime(ms) {
    if (!ms) return "—";
    var d = new Date(ms);
    return pad(d.getMonth() + 1) + "-" + pad(d.getDate()) + " " +
      pad(d.getHours()) + ":" + pad(d.getMinutes()) + ":" + pad(d.getSeconds());
  }
  function fmtAgo(ms) {
    if (!ms) return "—";
    var s = Math.floor((Date.now() - ms) / 1000);
    if (s < 5) return "刚刚";
    if (s < 60) return s + " 秒前";
    if (s < 3600) return Math.floor(s / 60) + " 分钟前";
    if (s < 86400) return Math.floor(s / 3600) + " 小时前";
    return Math.floor(s / 86400) + " 天前";
  }
  // 依据 capabilities 判定设备形态：有可写电源或亮度属性视为执行器
  function kindOf(dev) {
    var caps = dev.capabilities || {};
    var eps = Object.keys(caps);
    for (var i = 0; i < eps.length; i++) {
      var c = caps[eps[i]] || {};
      var actions = c.actions || [];
      var props = c.properties || {};
      for (var n in props) {
        if (props[n].writable && ((n === "power" && actions.indexOf("set_power") >= 0) ||
            (n === "brightness" && actions.indexOf("set_brightness") >= 0))) {
          return { key: "actuator", label: "执行器" };
        }
      }
    }
    return { key: "sensor", label: "传感器" };
  }

  var ICON_ACTUATOR = '<svg viewBox="0 0 24 24" width="17" height="17" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round"><path d="M9 18h6"/><path d="M10 21h4"/><path d="M12 3a6 6 0 0 0-3.6 10.8c.5.4.8 1 .8 1.6V16h5.6v-.6c0-.6.3-1.2.8-1.6A6 6 0 0 0 12 3z"/></svg>';
  var ICON_SENSOR = '<svg viewBox="0 0 24 24" width="17" height="17" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round"><path d="M14 14.8V5a2 2 0 1 0-4 0v9.8a4 4 0 1 0 4 0z"/><path d="M12 9v6"/></svg>';

  function iconOf(kind) { return kind.key === "actuator" ? ICON_ACTUATOR : ICON_SENSOR; }

  function propLabel(name) { return PROP_LABEL[name] || name; }
  function protoLabel(p) { return PROTO_LABEL[p] || p; }

  function capsText(dev) {
    var caps = dev.capabilities || {};
    var eps = Object.keys(caps);
    if (!eps.length) return "—";
    var readable = false, writable = false, actionMap = {}, actions = [];
    eps.forEach(function (ep) {
      var c = caps[ep] || {};
      var props = c.properties || {};
      Object.keys(props).forEach(function (n) {
        if (props[n].readable) readable = true;
        if (props[n].writable) writable = true;
      });
      (c.actions || []).forEach(function (a) {
        if (!actionMap[a]) { actionMap[a] = 1; actions.push(a); }
      });
    });
    var bits = [];
    if (readable) bits.push("可读");
    if (writable) bits.push("可写");
    if (actions.length) bits.push(actions.map(function (a) { return ACTION_LABEL[a] || a; }).join("、"));
    return bits.join(" · ") || "—";
  }

  function fmtValue(name, v) {
    if (v === null || v === undefined) return "—";
    if (typeof v === "boolean") return v ? "开启" : "关闭";
    if (typeof v === "number") {
      if (!isFinite(v)) return "—";
      if (name === "illuminance") {
        return v >= 100 ? String(Math.round(v)) : String(Number(v.toFixed(1)));
      }
      if (name === "brightness") return String(Math.round(v));
      return String(Number(v.toFixed(2)));
    }
    return String(v);
  }

  function unitLabel(u) {
    if (!u) return "";
    if (u === "degC") return "℃";
    if (u === "percent") return "%";
    return u;
  }
  function uuid() {
    if (window.crypto && crypto.randomUUID) return crypto.randomUUID();
    return "xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx".replace(/[xy]/g, function (c) {
      var r = (Math.random() * 16) | 0;
      return (c === "x" ? r : (r & 0x3) | 0x8).toString(16);
    });
  }

  /* ---------------- 接口 ---------------- */

  function request(path, opt) {
    opt = opt || {};
    var headers = { "Content-Type": "application/json" };
    if (TOKEN) headers.Authorization = "Bearer " + TOKEN;
    if (opt.idempotencyKey) headers["Idempotency-Key"] = opt.idempotencyKey;
    return fetch(API_BASE + path, {
      method: opt.method || "GET",
      headers: headers,
      body: opt.body ? JSON.stringify(opt.body) : undefined
    }).then(function (res) {
      return res.json().catch(function () { return {}; }).then(function (body) {
        if (res.ok) return body;
        var e = (body && body.error) || {};
        throw {
          code: e.code || "INTERNAL_ERROR",
          message: e.message || ("HTTP " + res.status),
          status: res.status
        };
      });
    }, function () {
      throw { code: "NETWORK_ERROR", message: "网络不可达", status: 0 };
    });
  }

  var api = {
    gateways: function () { return request("/gateways?limit=100"); },
    devices: function () { return request("/devices?limit=100"); },
    device: function (id) { return request("/devices/" + encodeURIComponent(id)); },
    events: function (id) { return request("/devices/" + encodeURIComponent(id) + "/events?limit=20"); },
    command: function (id) { return request("/commands/" + encodeURIComponent(id)); },
    send: function (id, body, key) {
      return request("/devices/" + encodeURIComponent(id) + "/commands", {
        method: "POST", body: body, idempotencyKey: key
      });
    },
    rulesCompile: function (body) {
      return request("/rules/compile", { method: "POST", body: body });
    },
    publishRules: function (gatewayId, body) {
      return request("/gateways/" + encodeURIComponent(gatewayId) + "/rules", {
        method: "POST", body: body
      });
    },
    rulesResult: function (gatewayId) {
      return request("/gateways/" + encodeURIComponent(gatewayId) + "/rules");
    }
  };

  /* ---------------- 状态合并 ---------------- */

  function isTerminal(s) { return TERMINAL.indexOf(s) >= 0; }
  function pkey(d, ep, p) { return d + "|" + ep + "|" + p; }

  function applyDevice(dev) {
    var i = -1;
    for (var k = 0; k < state.devices.length; k++) {
      if (state.devices[k].device_id === dev.device_id) { i = k; break; }
    }
    if (i >= 0 && state.devices[i].state_revision >= dev.state_revision) return false;
    if (i >= 0) state.devices[i] = dev; else state.devices.push(dev);
    reconcilePending(dev);
    return true;
  }

  function applyGateway(gw) {
    var i = -1;
    for (var k = 0; k < state.gateways.length; k++) {
      if (state.gateways[k].gateway_id === gw.gateway_id) { i = k; break; }
    }
    if (i >= 0 && state.gateways[i].state_revision >= gw.state_revision) return false;
    if (i >= 0) state.gateways[i] = gw; else state.gateways.push(gw);
    return true;
  }

  function applyCommand(cmd) {
    var cur = state.commands[cmd.command_id];
    if (cur) {
      if (isTerminal(cur.status)) return false;
      if (cmd.command_revision <= cur.command_revision) return false;
      if (RANK[cmd.status] < RANK[cur.status]) return false;
    }
    state.commands[cmd.command_id] = cmd;
    if (cmd.status === "failed" || cmd.status === "expired") {
      Object.keys(state.pending).forEach(function (k) {
        if (state.pending[k].commandId === cmd.command_id) delete state.pending[k];
      });
    }
    return true;
  }

  // 乐观值只有在设备真实反馈对齐、或设备在命令后上报过其它状态时才撤销
  function reconcilePending(dev) {
    Object.keys(state.pending).forEach(function (k) {
      var p = state.pending[k];
      if (p.deviceId !== dev.device_id) return;
      var actual = dev.reported_state && dev.reported_state[p.ep]
        ? dev.reported_state[p.ep][p.prop] : undefined;
      if (actual === p.value) { delete state.pending[k]; return; }

      var cmd = p.commandId ? state.commands[p.commandId] : null;
      if (cmd && isTerminal(cmd.status) && dev.last_seen_at_ms && dev.last_seen_at_ms > cmd.updated_at_ms) {
        delete state.pending[k];
      }
    });
  }

  function pendingOf(devId, ep, prop) { return state.pending[pkey(devId, ep, prop)]; }

  function findDevice(id) {
    for (var i = 0; i < state.devices.length; i++) {
      if (state.devices[i].device_id === id) return state.devices[i];
    }
    return null;
  }

  /* ---------------- 加载 ---------------- */

  function loadSnapshot() {
    return Promise.all([api.gateways(), api.devices()]).then(function (res) {
      state.gateways = (res[0].data && res[0].data.items) || [];
      state.devices = (res[1].data && res[1].data.items) || [];
      state.error = "";
      if (state.selected && !findDevice(state.selected)) state.selected = null;
      renderAll();
      ws.resubscribe();
    }).catch(function (e) {
      state.error = e.code || "加载失败";
      renderAll();
      throw e;
    });
  }

  function loadEvents(deviceId) {
    return api.events(deviceId).then(function (res) {
      if (state.selected !== deviceId) return;
      var items = (res.data && res.data.items) || [];
      var more = !!(res.data && res.data.next_cursor);
      // 内容没变就不重绘：避免每 10 秒把整个详情区重建一次造成闪烁
      if (more === state.eventsMore && sameEvents(state.events, items)) return;
      state.events = items;
      state.eventsMore = more;
      renderStats();
      renderDetail();
      // 弹窗开着时也同步刷新
      var modal = $("#eventModal");
      if (modal && !modal.classList.contains("hidden")) fillEventsModal();
    }).catch(function () {});
  }

  // 设备事件到达后尽快刷新事件列表（合并短时间内的多次通知）
  var refreshEvtTimer = null;
  function refreshEventsSoon() {
    if (!state.selected) return;
    clearTimeout(refreshEvtTimer);
    refreshEvtTimer = setTimeout(function () {
      if (state.selected) loadEvents(state.selected);
    }, 300);
  }

  function sameEvents(a, b) {
    if (a.length !== b.length) return false;
    for (var i = 0; i < a.length; i++) {
      if (a[i].event_id !== b[i].event_id || a[i].received_at_ms !== b[i].received_at_ms) return false;
    }
    return true;
  }

  function selectDevice(id) {
    state.selected = id;
    state.events = [];
    document.body.classList.add("viewing");
    renderAll();
    loadEvents(id);
    api.device(id).then(function (res) {
      if (applyDevice(res.data)) renderAll();
    }).catch(function () {});
  }

  /* ---------------- 命令 ---------------- */

  function sendCommand(devId, ep, prop, action, next) {
    var key = pkey(devId, ep, prop);
    if (state.pending[key]) { toast("上一条命令还在执行"); return; }

    state.pending[key] = { deviceId: devId, ep: ep, prop: prop, value: next, commandId: null };
    renderAll();

    api.send(devId, {
      endpoint: ep, action: action,
      params: action === "set_power" ? { power: next } : { brightness: next }, timeout_ms: 5000
    }, uuid()).then(function (res) {
      var cmd = res.data;
      var p = state.pending[key];
      if (p) p.commandId = cmd.command_id;
      applyCommand(cmd);
      renderAll();
      watch(cmd.command_id);

      setTimeout(function () {
        var q = state.pending[key];
        var cur = state.commands[cmd.command_id];
        if (q && q.commandId === cmd.command_id && (!cur || isTerminal(cur.status))) {
          delete state.pending[key];
          renderAll();
        }
      }, 8000);
    }).catch(function (e) {
      delete state.pending[key];
      renderAll();
      toast("下发失败：" + (e.code || "") + " " + (e.message || ""), true);
    });
  }

  function watch(id) {
    var timer = setInterval(function () {
      var cur = state.commands[id];
      if (cur && isTerminal(cur.status)) { clearInterval(timer); return; }
      api.command(id).then(function (res) {
        if (applyCommand(res.data)) renderAll();
        if (isTerminal(res.data.status)) clearInterval(timer);
      }).catch(function () {});
      var c = state.commands[id];
      if (c && Date.now() > c.expires_at_ms + 4000) clearInterval(timer);
    }, 1500);
  }

  /* ---------------- 实时通道 ---------------- */

  var ws = (function () {
    var sock = null, retry = 0, timers = {}, lastPong = 0, stopped = false;

    function setStatus(s) { state.ws = s; renderWs(); }

    function clearTimers() {
      if (timers.auth) clearTimeout(timers.auth);
      if (timers.ping) clearInterval(timers.ping);
      if (timers.re) clearTimeout(timers.re);
      timers = {};
    }

    function send(obj) {
      if (sock && sock.readyState === 1) sock.send(JSON.stringify(obj));
    }

    function connect() {
      clearTimers();
      setStatus("connecting");
      var url = API_BASE.replace(/^http/, "ws").replace(/\/$/, "") + "/ws";
      try { sock = new WebSocket(url); } catch (e) { schedule(); return; }

      sock.onopen = function () {
        setStatus("authenticating");
        send({ type: "authenticate", access_token: TOKEN });
        timers.auth = setTimeout(function () {
          if (state.ws === "authenticating" && sock) sock.close();
        }, 5000);
      };

      sock.onmessage = function (ev) {
        var msg; try { msg = JSON.parse(ev.data); } catch (e) { return; }

        if (msg.type === "authenticated") {
          clearTimeout(timers.auth);
          setStatus("subscribing");
          send({ type: "subscribe", gateway_ids: state.gateways.map(function (g) { return g.gateway_id; }) });
          return;
        }
        if (msg.type === "subscribed") {
          retry = 0;
          setStatus("ready");
          lastPong = Date.now();
          timers.ping = setInterval(function () {
            if (Date.now() - lastPong > 45000) { if (sock) sock.close(); return; }
            send({ type: "ping" });
          }, 20000);
          return;
        }
        if (msg.type === "pong") { lastPong = Date.now(); return; }
        if (msg.type === "error") { setStatus("error"); return; }

        onNotification(msg);
      };

      sock.onclose = function () { clearTimers(); if (!stopped) schedule(); };
      sock.onerror = function () {};
    }

    function schedule() {
      if (stopped) return;
      setStatus("closed");
      retry += 1;
      var table = [1000, 2000, 4000, 8000, 16000, 30000];
      timers.re = setTimeout(connect, table[Math.min(retry - 1, 5)] + Math.random() * 400);
    }

    return {
      start: function () { stopped = false; connect(); },
      resubscribe: function () {
        if (state.ws !== "ready") return;
        send({ type: "subscribe", gateway_ids: state.gateways.map(function (g) { return g.gateway_id; }) });
      }
    };
  })();

  function onNotification(n) {
    if (!n || n.schema_version !== 1) return;
    if (n.type === "device.state_changed") {
      if (applyDevice(n.data)) renderAll();
      if (state.selected === n.data.device_id) refreshEventsSoon();
      return;
    }
    if (n.type === "gateway.status_changed") { if (applyGateway(n.data)) renderAll(); return; }
    if (n.type === "command.updated") {
      if (applyCommand(n.data)) renderAll();
      if (state.selected === n.data.device_id) refreshEventsSoon();
    }
  }

  /* ---------------- 渲染 ---------------- */

  function renderAll() {
    renderStats();
    renderGateways();
    renderDevices();
    renderDetail();
    if (window.RulesEditor && window.RulesEditor.onData) {
      window.RulesEditor.onData(state);
    }
  }

  function renderWs() {
    var pill = $("#wsPill");
    var text = $("#wsText");
    text.textContent = WS_TEXT[state.ws] || state.ws;
    pill.className = "pill" + (state.ws === "ready" ? " on" : (state.ws === "closed" || state.ws === "error" ? " bad" : ""));
  }

  function renderStats() {
    var gwOn = state.gateways.filter(function (g) { return g.online; }).length;
    var devOn = state.devices.filter(function (d) { return d.online; }).length;
    var running = 0;
    Object.keys(state.commands).forEach(function (id) {
      if (!isTerminal(state.commands[id].status)) running += 1;
    });
    setStat($("#statGw"), gwOn + " / " + state.gateways.length);
    setStat($("#statDev"), devOn + " / " + state.devices.length);
    setStat($("#statCmd"), String(running));
    setStat($("#statEvt"), state.events.length ? state.events.length + (state.eventsMore ? "+" : "") : "0");
  }

  // 数值变化时轻微弹一下，避免"数据悄悄变了"没人注意
  function setStat(el, val) {
    if (el.textContent === val) return;
    el.dataset.v = val;
    el.textContent = val;
  }

  function renderGateways() {
    $("#gwCount").textContent = state.gateways.length;
    var el = $("#gwList");
    if (!state.gateways.length) { el.innerHTML = '<div class="empty">暂无网关</div>'; return; }
    var html = state.gateways.map(function (g) {
      return '<div class="item gw-item"><div class="item-main">' +
        '<div class="item-row"><span class="item-name"><i class="dot' + (g.online ? " on" : "") + '"></i>' + esc(g.name) + '</span></div>' +
        '<div class="item-sub"><span>' + esc(g.gateway_id) + '</span><span>固件 ' + esc(g.firmware_version || "—") + '</span></div>' +
        '<div class="item-sub"><span>心跳 ' + fmtAgo(g.last_seen_at_ms) + '</span><span>' + (g.online ? "在线" : "离线") + '</span></div>' +
        '</div></div>';
    }).join("");
    if (html !== state._gwHtml) { state._gwHtml = html; el.innerHTML = html; }
  }

  function allWritableProps(dev) {
    var caps = dev.capabilities || {};
    var eps = Object.keys(caps).sort();
    var out = [];
    for (var i = 0; i < eps.length; i++) {
      var ep = eps[i];
      var props = (caps[ep] && caps[ep].properties) || {};
      var actions = (caps[ep] && caps[ep].actions) || [];
      var names = Object.keys(props);
      for (var j = 0; j < names.length; j++) {
        var p = props[names[j]];
        if (p.writable && names[j] === "brightness" && actions.indexOf("set_brightness") >= 0) {
          out.push({ ep: ep, name: names[j], action: "set_brightness" });
        }
        if (p.writable && names[j] === "power" && p.type === "boolean" && actions.indexOf("set_power") >= 0) {
          out.push({ ep: ep, name: names[j], action: "set_power" });
        }
      }
    }
    return out;
  }

  function primaryProp(dev) {
    var all = allWritableProps(dev);
    return all.length ? all[0] : null;
  }

  function secondaryControls(dev) {
    var all = allWritableProps(dev);
    if (all.length <= 1) return [];
    return all.slice(1).map(function (target) {
      var actual = dev.reported_state && dev.reported_state[target.ep]
        ? dev.reported_state[target.ep][target.name] : false;
      var pending = pendingOf(dev.device_id, target.ep, target.name);
      var on = pending ? !!pending.value : !!actual;
      var disabled = !!pending || !dev.online;
      var label = target.name === "power" && dev.protocol === "ble" && target.ep === "2"
        ? "蜂鸣器 · 端点 2"
        : (propLabel(target.name) + " · 端点 " + target.ep);
      var stateText = !dev.online ? "设备离线" : (pending ? "下发中…" : (on ? "已开启" : "已关闭"));
      return { ep: target.ep, name: target.name, action: target.action, on: on, disabled: disabled, label: label, stateText: stateText };
    });
  }

  function summary(dev) {
    var eps = Object.keys(dev.reported_state || {});
    if (!eps.length) return "";
    var parts = [];
    var order = ["temperature", "humidity", "illuminance", "brightness", "power"];
    eps.forEach(function (ep) {
      var props = dev.reported_state[ep] || {};
      var keys = Object.keys(props).sort(function (a, b) {
        var ia = order.indexOf(a), ib = order.indexOf(b);
        return (ia < 0 ? 99 : ia) - (ib < 0 ? 99 : ib);
      });
      keys.forEach(function (name) {
        if (parts.length >= 2) return;
        var v = props[name];
        var cap = (dev.capabilities && dev.capabilities[ep] && dev.capabilities[ep].properties[name]) || {};
        var unit = cap.unit ? " " + unitLabel(cap.unit) : "";
        parts.push(propLabel(name) + " " + fmtValue(name, v) + unit);
      });
    });
    return parts.join(" · ");
  }

  function renderDevices() {
    if (state.brightnessListDragging) return;
    $("#devCount").textContent = state.devices.length;
    var el = $("#devList");
    if (!state.devices.length) { el.innerHTML = '<div class="empty">暂无设备</div>'; return; }
    var html = state.devices.map(function (d) {
      var kind = kindOf(d);
      var sum = summary(d);
      var ctrl = buildControl(d);
      var extras = secondaryControls(d);
      if (extras.length) {
        var rows = [];
        if (ctrl.kind === "brightness") {
          rows.push(
            '<div class="item-ctrl-row"><span class="item-ctrl-label">LED 亮度</span>' +
            '<label class="mini-brightness wide"><input type="range" min="0" max="100" step="1" value="' + esc(ctrl.value) + '" data-brightness="' + esc(d.device_id) + '"' + (ctrl.disabled ? " disabled" : "") + '><span>' + esc(ctrl.value) + '%</span></label></div>'
          );
        } else if (ctrl.kind === "switch") {
          rows.push(
            '<div class="item-ctrl-row"><span class="item-ctrl-label">' + esc(ctrl.label) + '</span>' +
            '<button class="mini-switch' + (ctrl.on ? " on" : "") + '" data-toggle="' + esc(d.device_id) + '"' + (ctrl.disabled ? " disabled" : "") + ' title="' + esc(ctrl.stateText) + '"></button></div>'
          );
        }
        extras.forEach(function (ex) {
          var shortLabel = ex.name === "power" && d.protocol === "ble" && ex.ep === "2" ? "蜂鸣器" : propLabel(ex.name);
          rows.push(
            '<div class="item-ctrl-row"><span class="item-ctrl-label">' + esc(shortLabel) + '</span>' +
            '<button class="mini-switch' + (ex.on ? " on" : "") + '" data-list-extra-toggle="' + esc(d.device_id) + '"' +
            ' data-ep="' + esc(ex.ep) + '" data-prop="' + esc(ex.name) + '" data-action="' + esc(ex.action) + '" data-on="' + (ex.on ? "1" : "0") + '"' +
            (ex.disabled ? " disabled" : "") + ' title="' + esc(ex.stateText) + '" aria-label="切换 ' + esc(shortLabel) + '"></button></div>'
          );
        });
        return '<div class="item dev-item has-multi' + (state.selected === d.device_id ? " active" : "") +
            (d.online ? "" : " offline") + '" data-dev="' + esc(d.device_id) + '">' +
          '<div class="item-head">' +
            '<span class="dev-icon ' + kind.key + '">' + iconOf(kind) + '</span>' +
            '<div class="item-main">' +
              '<div class="item-row"><span class="item-name"><i class="dot' + (d.online ? " on" : "") + '"></i>' + esc(d.name) + '</span>' +
              '<span class="tag ' + esc(d.protocol) + '">' + esc(protoLabel(d.protocol)) + '</span></div>' +
              '<div class="item-sub"><span>' + esc(kind.label + (sum ? " · " + sum : "")) + '</span>' +
              '<span>' + (d.online ? fmtAgo(d.last_seen_at_ms) : "离线") + '</span></div>' +
            '</div>' +
          '</div>' +
          '<div class="item-controls">' + rows.join("") + '</div>' +
          '</div>';
      }
      var sw = ctrl.kind === "switch"
        ? '<button class="mini-switch' + (ctrl.on ? " on" : "") + '" data-toggle="' + esc(d.device_id) + '"' +
          (ctrl.disabled ? " disabled" : "") + ' title="' + esc(ctrl.stateText) + '" aria-label="切换 ' + esc(d.name) + ' 开关"></button>'
        : (ctrl.kind === "brightness"
          ? '<label class="mini-brightness"><input type="range" min="0" max="100" step="1" value="' + esc(ctrl.value) + '" data-brightness="' + esc(d.device_id) + '"' + (ctrl.disabled ? " disabled" : "") + '><span>' + esc(ctrl.value) + '%</span></label>'
          : "");
      return '<div class="item dev-item' + (state.selected === d.device_id ? " active" : "") +
          (d.online ? "" : " offline") + '" data-dev="' + esc(d.device_id) + '">' +
        '<span class="dev-icon ' + kind.key + '">' + iconOf(kind) + '</span>' +
        '<div class="item-main">' +
          '<div class="item-row"><span class="item-name"><i class="dot' + (d.online ? " on" : "") + '"></i>' + esc(d.name) + '</span>' +
          '<span class="tag ' + esc(d.protocol) + '">' + esc(protoLabel(d.protocol)) + '</span></div>' +
          '<div class="item-sub"><span>' + esc(kind.label + (sum ? " · " + sum : "")) + '</span>' +
          '<span>' + (d.online ? fmtAgo(d.last_seen_at_ms) : "离线") + '</span></div>' +
        '</div>' + sw +
        '</div>';
    }).join("");
    if (html !== state._devHtml) { state._devHtml = html; el.innerHTML = html; }
  }

  function buildControl(dev) {
    var target = primaryProp(dev);
    if (!target) {
      var eps = Object.keys(dev.reported_state || {});
      var ep = eps[0];
      var props = ep ? dev.reported_state[ep] : {};
      var name = props ? Object.keys(props)[0] : "";
      var cap = ep && name && dev.capabilities && dev.capabilities[ep]
        ? (dev.capabilities[ep].properties[name] || {}) : {};
      return {
        kind: "readout",
        label: (name ? propLabel(name) : "状态") + (ep ? " · 端点 " + ep : ""),
        value: name ? fmtValue(name, props[name]) : "—",
        unit: unitLabel(cap.unit || "")
      };
    }

    var actual = dev.reported_state && dev.reported_state[target.ep]
      ? dev.reported_state[target.ep][target.name] : false;
    var pending = pendingOf(dev.device_id, target.ep, target.name);
    var on = pending ? !!pending.value : !!actual;
    var disabled = !!pending || !dev.online;

    var label = "下发中…";
    if (pending && pending.commandId) {
      var pc = state.commands[pending.commandId];
      if (pc && pc.status === "succeeded") label = "已下发，等待设备确认";
      else if (pc && (pc.status === "failed" || pc.status === "expired")) label = "执行失败，已回滚";
    } else if (!pending) {
      label = on ? "已开启" : "已关闭";
    }
    if (!dev.online) label = "设备离线";

    return {
        kind: target.action === "set_brightness" ? "brightness" : "switch",
      ep: target.ep,
      name: target.name,
        action: target.action,
      on: on,
      disabled: disabled,
        value: pending ? Number(pending.value) : Number(actual || 0),
      label: propLabel(target.name) + " · 端点 " + target.ep,
      stateText: target.action === "set_brightness"
        ? (pending && pending.commandId && state.commands[pending.commandId]
          ? (STATUS_TEXT[state.commands[pending.commandId].status] || "已受理")
          : (pending ? "已受理" : (dev.online ? "" : "设备离线")))
        : label
    };
  }

  function flowOf(cmd) {
    var dead = cmd.status === "failed" || cmd.status === "expired";
    var cur = RANK[cmd.status] || 1;
    var out = STEPS.map(function (step) {
      var cls = "";
      if (!dead && RANK[step] < cur) cls = "done";
      if (step === cmd.status) cls = "now";
      return { name: step, cls: cls };
    });
    if (dead) out.push({ name: cmd.status, cls: "now" });
    return out;
  }

  function controlHtml(ctrl) {
    if (ctrl.kind === "brightness") {
      return '<div class="brightness-control"><div class="control-text"><span class="control-label">' + esc(ctrl.label) + '</span>' +
        '<span class="control-state">' + esc(ctrl.stateText || (ctrl.value + "%")) + '</span></div>' +
        '<input id="brightnessRange" type="range" min="0" max="100" step="1" value="' + esc(ctrl.value) + '"' +
        (ctrl.disabled ? " disabled" : "") + '><strong id="brightnessValue">' + esc(ctrl.value) + '%</strong></div>';
    }
    if (ctrl.kind === "switch") {
      return '<div class="control-text"><span class="control-label">' + esc(ctrl.label) + '</span>' +
        '<span class="control-state' + (ctrl.on ? " on" : "") + '">' + esc(ctrl.stateText) + '</span></div>' +
        '<button class="switch' + (ctrl.on ? " on" : "") + '" id="btnSwitch"' +
        (ctrl.disabled ? " disabled" : "") + ' aria-label="切换电源"></button>';
    }
    return '<div class="control-text"><span class="control-label">' + esc(ctrl.label) + '</span></div>' +
      '<div class="readout">' + esc(ctrl.value) + '<small>' + esc(ctrl.unit) + '</small></div>';
  }

  // 英雄区常驻：只有切换设备才重建，开关元素保留才能跑 CSS 过渡
  function renderDetail() {
    var host = $("#detail");
    var dev = state.selected ? findDevice(state.selected) : null;

    if (!dev) {
      state.rendered = null;
      state._restHtml = "";
      clearTimeout(state._enterTimer);
      host.classList.remove("enter");
      host.innerHTML = '<div class="placeholder" id="placeholder">' +
        '<div class="placeholder-icon">⌁</div>' +
        '<p>从左侧选择一台设备</p>' +
        '<span>查看实时状态、下发控制指令、追踪命令流转</span></div>';
      return;
    }

    if (state.rendered !== dev.device_id) {
      host.innerHTML =
        '<section class="card hero">' +
          '<button class="back" id="btnBack" type="button">← 返回</button>' +
          '<div class="hero-main">' +
            '<div class="hero-title"><h2 id="heroName"></h2><span class="badge" id="heroBadge"></span></div>' +
            '<p class="hero-meta" id="heroMeta"></p>' +
            '<p class="hero-sub" id="heroSub"></p>' +
          '</div>' +
          '<div class="control" id="heroControl"></div>' +
        '</section>' +
        '<div id="detailRest"></div>';
      state.rendered = dev.device_id;
      state._restHtml = "";

      $("#btnBack").addEventListener("click", function () {
        document.body.classList.remove("viewing");
        state.selected = null;
        renderAll();
      });

      // 事件委托：开关重建后仍然有效
      $("#detailRest").addEventListener("click", function (e) {
        var btn = e.target.closest("[data-extra-toggle]");
        if (!btn || btn.disabled) return;
        var d = findDevice(state.selected);
        if (!d || !d.online) return;
        var ep = btn.getAttribute("data-extra-toggle");
        var prop = btn.getAttribute("data-extra-prop");
        var action = btn.getAttribute("data-extra-action");
        var curOn = btn.getAttribute("data-extra-on") === "1";
        sendCommand(d.device_id, ep, prop, action, !curOn);
      });

      $("#heroControl").addEventListener("click", function (e) {
        if (!e.target.closest("#btnSwitch")) return;
        var d = findDevice(state.selected);
        if (!d) return;
        var c = buildControl(d);
        if (c.kind !== "switch" || c.disabled) return;
        sendCommand(d.device_id, c.ep, c.name, c.action, !c.on);
      });
      $("#heroControl").addEventListener("pointerdown", function (e) {
        if (e.target.id !== "brightnessRange") return;
        clearTimeout(state._heroDragTimer);
        state.brightnessDragging = true;
      });
      $("#heroControl").addEventListener("input", function (e) {
        if (e.target.id !== "brightnessRange") return;
        clearTimeout(state._heroDragTimer);
        state.brightnessDragging = true;
        $("#brightnessValue").textContent = e.target.value + "%";
      });
      $("#heroControl").addEventListener("change", function (e) {
        if (e.target.id !== "brightnessRange") return;
        clearTimeout(state._heroDragTimer);
        var nextVal = Number(e.target.value);
        state.brightnessDragging = false;
        var d = findDevice(state.selected), c = d && buildControl(d);
        if (c && c.kind === "brightness" && !c.disabled) sendCommand(d.device_id, c.ep, c.name, c.action, nextVal);
        else renderDetail();
      });

      host.classList.remove("enter");
      void host.offsetWidth;
      host.classList.add("enter");
      // 入场动画只播一次：播完立刻摘掉 enter，否则每次内容更新都会重播动画造成频闪
      clearTimeout(state._enterTimer);
      state._enterTimer = setTimeout(function () { host.classList.remove("enter"); }, 400);
    }

    updateHero(dev);
    renderRest(dev);
  }

  function setText(el, text) { if (el && el.textContent !== text) el.textContent = text; }

  function updateHero(dev) {
    setText($("#heroName"), dev.name);
    var badge = $("#heroBadge");
    setText(badge, dev.online ? "在线" : "离线");
    var bcls = "badge " + (dev.online ? "on" : "off");
    if (badge.className !== bcls) badge.className = bcls;
    setText($("#heroMeta"), dev.device_id + " · " + dev.gateway_id + " · " + protoLabel(dev.protocol));
    setText($("#heroSub"), "最近活动 " + fmtAgo(dev.last_seen_at_ms));

    var ctrl = buildControl(dev);
    var box = $("#heroControl");
    var sameKind = box.dataset.kind === ctrl.kind;

    if (sameKind && ctrl.kind === "switch") {
      var sw = $("#btnSwitch");
      sw.classList.toggle("on", ctrl.on);
      sw.disabled = ctrl.disabled;
      box.querySelector(".control-label").textContent = ctrl.label;
      var st = box.querySelector(".control-state");
      st.textContent = ctrl.stateText;
      st.classList.toggle("on", ctrl.on);
    } else if (sameKind && ctrl.kind === "brightness") {
      var range = $("#brightnessRange");
      range.disabled = ctrl.disabled;
      if (!state.brightnessDragging) range.value = ctrl.value;
      $("#brightnessValue").textContent = (state.brightnessDragging ? range.value : ctrl.value) + "%";
      box.querySelector(".control-label").textContent = ctrl.label;
      box.querySelector(".control-state").textContent = ctrl.stateText || (ctrl.value + "%");
    } else if (sameKind && ctrl.kind === "readout") {
      box.querySelector(".control-label").textContent = ctrl.label;
      box.querySelector(".readout").innerHTML = esc(ctrl.value) + "<small>" + esc(ctrl.unit) + "</small>";
    } else {
      box.innerHTML = controlHtml(ctrl);
      box.dataset.kind = ctrl.kind;
    }
  }

  function eventText(e) {
    if (e.type === "property_reported") {
      return "端点 " + e.data.endpoint + " · " + propLabel(e.data.property) + " = " + fmtValue(e.data.property, e.data.value);
    }
    if (e.type === "device_presence") return e.data.online ? "设备上线" : "设备离线";
    if (e.type === "alarm") return (e.data.code || "") + " " + (e.data.message || "");
    return JSON.stringify(e.data);
  }

  function renderRest(dev) {
    var kind = kindOf(dev);
    var infoHtml = [
      ["设备类型", kind.label],
      ["设备 ID", dev.device_id],
      ["所属网关", dev.gateway_id],
      ["通信协议", protoLabel(dev.protocol)],
      ["端点", Object.keys(dev.capabilities || {}).join("、") || "—"],
      ["能力", capsText(dev)],
      ["状态修订", String(dev.state_revision)],
      ["最近活动", dev.online ? fmtAgo(dev.last_seen_at_ms) : (fmtAgo(dev.last_seen_at_ms) + "（离线）")]
    ].map(function (row) {
      return '<div class="info-row"><span>' + esc(row[0]) + '</span><b>' + esc(row[1]) + '</b></div>';
    }).join("");

    var states = [];
    Object.keys(dev.reported_state || {}).forEach(function (ep) {
      var props = dev.reported_state[ep];
      Object.keys(props).forEach(function (name) {
        var cap = (dev.capabilities && dev.capabilities[ep] && dev.capabilities[ep].properties[name]) || {};
        states.push(
          '<div class="state"><div class="state-k"><span>' + esc(propLabel(name)) + '</span><span>端点 ' + esc(ep) + '</span></div>' +
          '<div class="state-v">' + esc(fmtValue(name, props[name])) + (cap.unit ? " " + unitLabel(cap.unit) : "") + '</div></div>'
        );
      });
    });

    var list = Object.keys(state.commands).map(function (id) { return state.commands[id]; })
      .filter(function (c) { return c.device_id === dev.device_id; })
      .sort(function (a, b) { return b.updated_at_ms - a.updated_at_ms; })
      .slice(0, 6);

    if (!state.seenCmds) state.seenCmds = {};
    var freshId = list.length && !state.seenCmds[list[0].command_id] ? list[0].command_id : null;
    list.forEach(function (c) { state.seenCmds[c.command_id] = 1; });

    var cmds = list.map(function (c) {
      var dead = c.status === "failed" || c.status === "expired";
      var cls = c.status === "succeeded" ? "ok" : (dead ? "bad" : "run");
      return '<div class="cmd' + (c.command_id === freshId ? " fresh" : "") + '">' +
        '<div class="cmd-head"><span class="cmd-id">' + esc(c.command_id) + '</span>' +
        '<span class="st ' + cls + '">' + esc(STATUS_TEXT[c.status] || c.status) + '</span></div>' +
        '<div class="cmd-body">' + esc(ACTION_LABEL[c.action] || c.action) + ' · 端点 ' + esc(c.endpoint) +
        ' · ' + (c.action === "set_brightness" ? "亮度 → " + c.params.brightness + "%" : "电源=" + (c.params.power ? "开" : "关")) + '</div>' +
        '<div class="flow">' + flowOf(c).map(function (f) {
          return '<span class="step ' + f.cls + '">' + esc(f.name) + '</span>';
        }).join("") + '</div>' +
        (c.error && c.error.code ? '<div class="cmd-err">' + esc(c.error.code) + " " + esc(c.error.message || "") + '</div>' : "") +
        '</div>';
    }).join("");

    var events = state.events.map(function (e) {
      var text = eventText(e);
      return '<div class="ev">' +
        '<time>' + fmtTime(e.received_at_ms) + '</time>' +
        '<span class="type">' + esc(e.type) + '</span>' +
        '<span class="val">' + esc(text) + '</span>' +
        (e.replayed ? '<span class="replay">补传</span>' : '<span></span>') +
        '</div>';
    }).join("");

    var extras = secondaryControls(dev);
    var extraCard = extras.length
      ? '<section class="card"><h3>扩展控制 <span class="hint">多端点独立执行器</span></h3>' +
        extras.map(function (c) {
          return '<div class="extra-ctrl">' +
            '<div class="control-text"><span class="control-label">' + esc(c.label) + '</span>' +
            '<span class="control-state' + (c.on ? " on" : "") + '">' + esc(c.stateText) + '</span></div>' +
            '<button class="switch' + (c.on ? " on" : "") + '" data-extra-toggle="' + esc(c.ep) + '"' +
            ' data-extra-prop="' + esc(c.name) + '" data-extra-action="' + esc(c.action) + '"' +
            ' data-extra-on="' + (c.on ? "1" : "0") + '"' +
            (c.disabled ? " disabled" : "") + ' aria-label="切换 ' + esc(c.label) + '"></button>' +
          '</div>';
        }).join("") + '</section>'
      : "";

    var restHtml =
      extraCard +
      '<section class="card"><h3>设备信息 <span class="hint">来自 capabilities 声明</span></h3>' +
        '<div class="info">' + infoHtml + '</div></section>' +
      '<section class="card"><h3>实际状态 <span class="hint">设备反馈值</span></h3>' +
        '<div class="state-grid">' + (states.join("") || '<div class="empty">暂无状态</div>') + '</div></section>' +
      '<section class="card"><h3>命令记录 <span class="hint">受理 → 下发 → 接收 → 完成</span></h3>' +
        (cmds || (kind.key === "sensor"
          ? '<div class="empty">传感器仅上报数据，不支持下发控制</div>'
          : '<div class="empty">还没有命令，点上方开关下发一条</div>')) + '</section>' +
      '<section class="card"><h3>事件历史 <span class="hint">按接收时间倒序</span></h3>' +
        (events || '<div class="empty">暂无事件</div>') + '</section>';
    var restEl = $("#detailRest");
    if (restEl && restHtml !== state._restHtml) { state._restHtml = restHtml; restEl.innerHTML = restHtml; }
  }

  function fillEventsModal() {
    var dev = findDevice(state.selected);
    $("#evTitle").textContent = "事件详情" + (dev ? " · " + dev.name : "");
    $("#evSub").textContent = state.events.length
      ? "最近 " + state.events.length + " 条" + (state.eventsMore ? "（还有更早的记录）" : "") + " · 点击任意一条展开原始报文"
      : "";
    var host = $("#evModalList");
    // 刷新时保留已展开的条目
    var openIds = {};
    Array.prototype.forEach.call(host.querySelectorAll("details.ev-item[open]"), function (el) {
      openIds[el.dataset.id] = 1;
    });
    host.innerHTML = state.events.length
      ? state.events.map(function (e) {
          return '<details class="ev-item" data-id="' + esc(e.event_id) + '"' + (openIds[e.event_id] ? " open" : "") + '>' +
            '<summary>' +
              '<time>' + fmtTime(e.received_at_ms) + '</time>' +
              '<span class="type">' + esc(e.type) + '</span>' +
              '<span class="val">' + esc(eventText(e)) + '</span>' +
              (e.replayed ? '<span class="replay">补传</span>' : '<span class="chev">›</span>') +
            '</summary>' +
            '<div class="ev-meta">event_id ' + esc(e.event_id) + ' · gateway ' + esc(e.gateway_id) + ' · device ' + esc(e.device_id) + '</div>' +
            '<pre class="ev-json">' + esc(JSON.stringify(e, null, 2)) + '</pre>' +
          '</details>';
        }).join("")
      : '<div class="empty">暂无事件</div>';
  }

  function openEvents() {
    if (!state.selected) { toast("先在左侧选择一台设备"); return; }
    fillEventsModal();
    $("#eventModal").classList.remove("hidden");
  }

  function closeEvents() {
    $("#eventModal").classList.add("hidden");
  }

  function showFileHint() {
    var host = $("#detail");
    if (!host) return;
    host.innerHTML = '<div class="placeholder">' +
      '<div class="placeholder-icon">!</div>' +
      '<p>浏览器阻止了本地文件访问网络</p>' +
      '<span>双击 <b>start.bat</b> 用本地服务打开，或直接访问在线版</span>' +
      '<p style="margin-top:14px"><a class="btn primary" href="' + REMOTE + '/">打开在线版</a></p>' +
      '</div>';
  }

  /* ---------------- 提示 ---------------- */

  var toastTimer = null;
  function toast(msg, bad) {
    var el = $("#toast");
    el.textContent = msg;
    el.className = "toast show" + (bad ? " bad" : "");
    clearTimeout(toastTimer);
    toastTimer = setTimeout(function () { el.className = "toast"; }, 2600);
  }

  /* ---------------- 事件绑定 ---------------- */

  $("#devList").addEventListener("click", function (e) {
    if (e.target.closest("[data-brightness]") || e.target.closest(".mini-brightness")) { e.stopPropagation(); return; }
    var exBtn = e.target.closest("[data-list-extra-toggle]");
    if (exBtn) {
      e.stopPropagation();
      if (exBtn.disabled) return;
      var d = findDevice(exBtn.getAttribute("data-list-extra-toggle"));
      if (!d || !d.online) return;
      var ep = exBtn.getAttribute("data-ep");
      var prop = exBtn.getAttribute("data-prop");
      var action = exBtn.getAttribute("data-action");
      var curOn = exBtn.getAttribute("data-on") === "1";
      sendCommand(d.device_id, ep, prop, action, !curOn);
      return;
    }
    if (e.target.closest(".item-controls")) { e.stopPropagation(); return; }
    var sw = e.target.closest("[data-toggle]");
    if (sw) {
      e.stopPropagation();
      var d = findDevice(sw.getAttribute("data-toggle"));
      if (!d) return;
      var c = buildControl(d);
      if (c.kind !== "switch" || c.disabled) return;
      sendCommand(d.device_id, c.ep, c.name, c.action, !c.on);
      return;
    }
    var item = e.target.closest("[data-dev]");
    if (item) selectDevice(item.getAttribute("data-dev"));
  });
  $("#devList").addEventListener("pointerdown", function (e) {
    if (e.target.closest("[data-brightness]")) {
      clearTimeout(state._listDragTimer);
      state.brightnessListDragging = true;
    }
  });
  window.addEventListener("pointerup", function () {
    if (state.brightnessListDragging) {
      // pointerup 早于 change 触发：延迟释放，避免在 sendCommand 写入 state.pending 前把滑条弹回旧值
      clearTimeout(state._listDragTimer);
      state._listDragTimer = setTimeout(function () {
        if (!state.brightnessListDragging) return;
        state.brightnessListDragging = false;
        renderDevices();
      }, 80);
    }
    if (state.brightnessDragging) {
      clearTimeout(state._heroDragTimer);
      state._heroDragTimer = setTimeout(function () {
        if (!state.brightnessDragging) return;
        state.brightnessDragging = false;
        renderDetail();
      }, 80);
    }
  });
  window.addEventListener("pointercancel", function () {
    clearTimeout(state._listDragTimer);
    clearTimeout(state._heroDragTimer);
    if (state.brightnessListDragging) {
      state.brightnessListDragging = false;
      renderDevices();
    }
    if (state.brightnessDragging) {
      state.brightnessDragging = false;
      renderDetail();
    }
  });
  $("#devList").addEventListener("input", function (e) {
    var range = e.target.closest("[data-brightness]");
    if (!range) return;
    e.stopPropagation();
    clearTimeout(state._listDragTimer);
    state.brightnessListDragging = true;
    range.parentNode.querySelector("span").textContent = range.value + "%";
  });
  $("#devList").addEventListener("change", function (e) {
    var range = e.target.closest("[data-brightness]");
    if (!range) return;
    e.stopPropagation();
    clearTimeout(state._listDragTimer);
    var nextVal = Number(range.value);
    state.brightnessListDragging = false;
    var d = findDevice(range.getAttribute("data-brightness"));
    var c = d && buildControl(d);
    if (c && c.kind === "brightness" && !c.disabled) sendCommand(d.device_id, c.ep, c.name, c.action, nextVal);
    else renderDevices();
  });

  $("#statEvtCard").addEventListener("click", openEvents);
  $("#statEvtCard").addEventListener("keydown", function (e) {
    if (e.key === "Enter" || e.key === " ") { e.preventDefault(); openEvents(); }
  });
  $("#evClose").addEventListener("click", closeEvents);
  $("#eventModal").addEventListener("click", function (e) {
    if (e.target === this) closeEvents();
  });
  // 事件历史列表的每一行也可以点开
  $("#detail").addEventListener("click", function (e) {
    if (e.target.closest(".ev")) openEvents();
  });

  $("#btnRefresh").addEventListener("click", function () {
    loadSnapshot().then(function () {
      toast("已刷新");
      if (state.selected) loadEvents(state.selected);
    }).catch(function (e) { toast("刷新失败：" + (e.code || ""), true); });
  });

  document.addEventListener("keydown", function (e) {
    if (e.key !== "Escape") return;
    var modal = $("#eventModal");
    if (modal && !modal.classList.contains("hidden")) { closeEvents(); return; }
    if (document.body.classList.contains("viewing")) {
      document.body.classList.remove("viewing");
      state.selected = null;
      renderAll();
    }
  });

  /* ---------------- 启动 ---------------- */

  // 规则编排页面复用的最小接口面
  window.TG = {
    api: api,
    state: state,
    esc: esc,
    toast: toast,
    propLabel: propLabel
  };

  detect().then(function () {
    renderAll();
    renderWs();
    loadSnapshot().catch(function (e) {
      if (location.protocol === "file:") showFileHint();
      toast("连接失败：" + (e.code || "") + " " + (e.message || ""), true);
    });
    ws.start();
  });

  // 推送不可靠时的兜底同步
  setInterval(function () {
    if (document.hidden) return;
    api.devices().then(function (res) {
      var changed = false;
      ((res.data && res.data.items) || []).forEach(function (d) {
        if (applyDevice(d)) changed = true;
      });
      if (changed) renderAll();
    }).catch(function () {});
  }, 8000);

  setInterval(function () {
    if (document.hidden) return;
    api.gateways().then(function (res) {
      var changed = false;
      ((res.data && res.data.items) || []).forEach(function (g) {
        if (applyGateway(g)) changed = true;
      });
      if (changed) renderAll();
    }).catch(function () {});
  }, 30000);

  setInterval(function () {
    if (!document.hidden && state.selected) loadEvents(state.selected);
  }, 10000);
})();
