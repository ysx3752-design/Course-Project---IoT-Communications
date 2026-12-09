/**
 * RESTful 访问层
 * 契约：contracts/openapi.yaml
 *  - 成功 { data, request_id }
 *  - 失败 { error: { code, message }, request_id }，code 是字符串枚举
 *  - POST 创建命令必须带 Idempotency-Key 请求头
 *
 * 两条通道：
 *  - 云托管内网：wx.cloud.callContainer，无需域名、无需备案（正式环境用这条）
 *  - 直连 HTTP：wx.request，仅开发者工具/真机调试用
 */
var config = require("./config");

function qs(params) {
  if (!params) return "";
  var parts = [];
  Object.keys(params).forEach(function (k) {
    var v = params[k];
    if (v === undefined || v === null || v === "") return;
    parts.push(encodeURIComponent(k) + "=" + encodeURIComponent(v));
  });
  return parts.length ? "?" + parts.join("&") : "";
}

function buildHeader(opt) {
  var header = { "content-type": "application/json" };
  var token = config.getToken();
  if (token) header.Authorization = "Bearer " + token;
  if (opt && opt.idempotencyKey) header["Idempotency-Key"] = opt.idempotencyKey;
  return header;
}

// 平台错误页是 HTML，抽出可读文字方便定位
function stripHtml(s) {
  if (typeof s !== "string") return "";
  return s
    .replace(/<script[\s\S]*?<\/script>/gi, " ")
    .replace(/<style[\s\S]*?<\/style>/gi, " ")
    .replace(/<[^>]+>/g, " ")
    .replace(/&nbsp;/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function settle(statusCode, body, resolve, reject) {
  body = body || {};
  if (statusCode >= 200 && statusCode < 300) {
    resolve(body);
    return;
  }
  var err = body.error || {};
  var preview = "";
  if (!err.code) {
    try {
      preview = typeof body === "string" ? body : JSON.stringify(body);
    } catch (e) { preview = String(body); }
    preview = stripHtml(preview).slice(0, 160);
  }
  var detail = {
    code: err.code || "INTERNAL_ERROR",
    message: err.message || ("HTTP " + statusCode + (preview ? " · " + preview : "")),
    status: statusCode,
    requestId: body.request_id || ""
  };
  console.error("[api]", statusCode, detail.message);
  reject(detail);
}

function netError(e) {
  console.error("[api] network", e && e.errMsg);
  return {
    code: "NETWORK_ERROR",
    message: (e && e.errMsg) || "网络异常",
    status: 0,
    requestId: ""
  };
}

function request(path, opt) {
  opt = opt || {};

  // 走云托管内网：不经过域名，也就不受「服务器域名」限制
  if (config.useCloudRun()) {
    return new Promise(function (resolve, reject) {
      var header = buildHeader(opt);
      header["X-WX-SERVICE"] = config.CLOUDRUN_SERVICE;
      wx.cloud.callContainer({
        config: { env: config.getCloudRunEnv() },
        path: config.API_PATH + path,
        method: opt.method || "GET",
        header: header,
        data: opt.body === undefined ? {} : opt.body,
        success: function (res) {
          settle(res.statusCode, res.data, resolve, reject);
        },
        fail: function (e) {
          reject(netError(e));
        }
      });
    });
  }

  // 直连（调试用）
  return new Promise(function (resolve, reject) {
    wx.request({
      url: config.getApiBase() + path,
      method: opt.method || "GET",
      header: buildHeader(opt),
      data: opt.body,
      timeout: 10000,
      success: function (res) {
        settle(res.statusCode, res.data, resolve, reject);
      },
      fail: function (e) {
        reject(netError(e));
      }
    });
  });
}

module.exports = {
  listGateways: function (params) {
    return request("/gateways" + qs(params));
  },
  getGateway: function (id) {
    return request("/gateways/" + encodeURIComponent(id));
  },
  listDevices: function (params) {
    return request("/devices" + qs(params));
  },
  getDevice: function (id) {
    return request("/devices/" + encodeURIComponent(id));
  },
  listEvents: function (deviceId, params) {
    return request("/devices/" + encodeURIComponent(deviceId) + "/events" + qs(params));
  },
  getCommand: function (id) {
    return request("/commands/" + encodeURIComponent(id));
  },
  /** 返回 202 只代表受理；结果看推送或轮询 */
  createCommand: function (deviceId, body, idempotencyKey) {
    return request("/devices/" + encodeURIComponent(deviceId) + "/commands", {
      method: "POST",
      body: body,
      idempotencyKey: idempotencyKey
    });
  }
};
