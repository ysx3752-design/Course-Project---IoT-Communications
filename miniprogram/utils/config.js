/**
 * 全局配置
 *
 * 两种接入方式：
 *  1) 云托管内网调用（推荐，免备案、免域名配置）
 *     —— 填好 CLOUDRUN_ENV 后自动生效，走 wx.cloud.callContainer / connectContainer
 *  2) 直连 HTTP（只在开发者工具或真机调试里用）
 *     —— CLOUDRUN_ENV 为空时回退到 wx.request，需要勾「不校验合法域名」
 */
var CLOUDRUN_ENV = "prod-d7g85svgd8e99bd16";              // 云托管环境 ID，形如 prod-8gk2xxxx
var CLOUDRUN_SERVICE = "tinygate";  // 云托管服务名称
var API_PATH = "/api/v1";

var DEFAULT_API_BASE = "https://tinygate-362889-6-1555788442.sh.run.tcloudbase.com/api/v1";
var DEFAULT_TOKEN = "tinygate-demo-token";

function useCloudRun() {
  return !!CLOUDRUN_ENV;
}

function getCloudRunEnv() {
  return CLOUDRUN_ENV;
}

function getApiBase() {
  return wx.getStorageSync("tg.apiBase") || DEFAULT_API_BASE;
}

function getToken() {
  return wx.getStorageSync("tg.token") || DEFAULT_TOKEN;
}

function save(patch) {
  if (patch.apiBase) wx.setStorageSync("tg.apiBase", patch.apiBase);
  if (patch.token !== undefined) wx.setStorageSync("tg.token", patch.token);
}

/** http(s) -> ws(s)，拼上 /ws */
function wsUrl() {
  var base = getApiBase().replace(/\/$/, "");
  return base.replace(/^http/, "ws") + "/ws";
}

module.exports = {
  API_PATH: API_PATH,
  CLOUDRUN_SERVICE: CLOUDRUN_SERVICE,
  DEFAULT_API_BASE: DEFAULT_API_BASE,
  DEFAULT_TOKEN: DEFAULT_TOKEN,
  useCloudRun: useCloudRun,
  getCloudRunEnv: getCloudRunEnv,
  getApiBase: getApiBase,
  getToken: getToken,
  save: save,
  wsUrl: wsUrl
};
