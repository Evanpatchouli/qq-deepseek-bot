import { reminderLocalTime } from "./reminders.js";

export class PreferenceInputError extends Error {}

const REPLY_FORMAT_PREFERENCE = "回复方式";
export const PERSONA_LABELS = { nickname: "称呼", style: "风格" };
export const REPLY_FORMAT_LABELS = { voice: "语音", text: "文本", auto: "自动" };
const preferenceHelp = "发送 /prefs 查看偏好，/prefs 名称 内容 保存或修改，/prefs 删除 名称 移除。例如 /prefs 城市 杭州、/prefs 时区 Asia/Shanghai、/prefs 穿衣 怕冷。私聊可用 /reply-format 设置回复方式、/persona 设置机器人称呼和风格。";
const weatherHelp = "发送 /weather 查看订阅，/weather on 08:00 杭州 每天在本人私聊检查一次天气，/weather off 取消。省略城市时使用已保存的城市或配置的默认地点。";
const weatherResults = {
  waiting: "等待下一次检查。", checking: "本次检查尚未取得结果。",
  no_match: "可用气象数据未触发提醒。", queued: "天气提醒已入队。",
  missed: "已错过本次检查时间。", lookup_failed: "天气查询失败，等待下次检查。",
  stale_report: "天气更新时间无法核对或数据已过期。", location_mismatch: "返回地点未能与订阅城市核对。",
};

export function checkPreferenceName(name) {
  if (typeof name !== "string" || !/^[\p{L}\p{N}_-]{1,24}$/u.test(name) || name === "删除") {
    throw new PreferenceInputError("偏好名称限 1 至 24 个文字、数字、横线或下划线。");
  }
  return name;
}

export function checkCity(city) {
  if (typeof city !== "string" || !city.trim() || city.length > 100 || /[\u0000-\u001f\u007f]/u.test(city)) {
    throw new PreferenceInputError("请提供 1 至 100 个字符的城市或地区名称。");
  }
  return city.trim();
}

export function checkPreference(name, value) {
  checkPreferenceName(name);
  if (typeof value !== "string" || !value.trim() || value.length > 200 || /[\u0000-\u001f\u007f]/u.test(value)) {
    throw new PreferenceInputError("每项偏好限一行，内容为 1 至 200 个字符。");
  }
  const text = value.trim();
  if (name === "城市") return checkCity(text);
  if (name === REPLY_FORMAT_PREFERENCE) {
    if (text === "文字") return "文本";
    if (!["语音", "文本", "自动"].includes(text)) throw new PreferenceInputError("回复方式可设为语音、文本或自动。");
  }
  if (name === "时区") {
    try {
      if (!/^[A-Za-z][A-Za-z0-9_+/\-]*$/u.test(text)) throw new RangeError();
      return new Intl.DateTimeFormat("en", { timeZone: text }).resolvedOptions().timeZone;
    } catch {
      throw new PreferenceInputError("请使用有效的 IANA 时区名称，例如 Asia/Shanghai 或 America/New_York。");
    }
  }
  return text;
}

export function defaultReplyFormat(store, userId) {
  const preference = store?.preferenceValue(userId, REPLY_FORMAT_PREFERENCE);
  if (preference === "语音") return "voice";
  if (preference === "文本" || preference === "文字") return "text";
}

export function checkPersonaSetting(field, value) {
  if (!Object.hasOwn(PERSONA_LABELS, field)) throw new PreferenceInputError("请选择设置称呼或风格。");
  if (value === null) return null;
  const limit = field === "nickname" ? 24 : 200;
  const clean = typeof value === "string" ? value.trim() : "";
  if (!clean || [...clean].length > limit || /[\p{Cc}\p{Zl}\p{Zp}\u202a-\u202e\u2066-\u2069]/u.test(value)) {
    throw new PreferenceInputError(`${PERSONA_LABELS[field]}限一行，长度为 1 至 ${limit} 个字符。`);
  }
  return clean;
}

export function personaCommand(text) {
  if (/^(?:\/persona|查看个性设置|个性设置)$/u.test(text)) return { action: "show" };
  if (/^\/persona(?:[\s+]|$)/u.test(text)) {
    const restore = /^\/persona[ \t+]+恢复(称呼|风格|人格)$/u.exec(text);
    if (restore) return { action: "change", field: restore[1] === "称呼" ? "nickname" : "style", value: null };
    const setting = /^\/persona[ \t+]+(称呼|风格|人格)[ \t+]+([\s\S]+)$/u.exec(text);
    if (setting) return { action: "change", field: setting[1] === "称呼" ? "nickname" : "style", value: setting[2] };
    return { action: "help" };
  }

  const nickname = /^(?:请)?(?:以后(?:就)?叫你|你以后就叫|把你的称呼(?:设为|改成))[：: \t]*([^，,。！？!?；;\r\n]+?)(?:吧)?[。！!]?$/u.exec(text);
  if (nickname && !/什么|啥|还是|或者|[吗么呢]$/u.test(nickname[1])) {
    const name = nickname[1].trim();
    const quoted = /^(?:「(.+)」|『(.+)』|“(.+)”|"(.+)")$/u.exec(name);
    return { action: "change", field: "nickname", value: quoted?.slice(1).find(Boolean) ?? name };
  }
  const style = /^(?:请)?把你的(?:说话)?(?:风格|人格)(?:设为|改成)[：: \t]*(.+?)[。！!]?$/u.exec(text);
  if (style && !/[？?]|[吗么呢]$/u.test(style[1])) return { action: "change", field: "style", value: style[1] };
}

function preferenceCommand(text) {
  if (text === "/prefs" || text === "查看我的偏好") return { action: "list" };
  if (text.startsWith("/reply-format-")) {
    const format = text.slice("/reply-format-".length);
    if (!Object.hasOwn(REPLY_FORMAT_LABELS, format)) return { action: "help" };
    return { action: "set", name: REPLY_FORMAT_PREFERENCE, value: REPLY_FORMAT_LABELS[format] };
  }
  const replyShortcut = /^默认使用(语音|文本)回复$/u.exec(text);
  if (replyShortcut) return { action: "set", name: REPLY_FORMAT_PREFERENCE, value: replyShortcut[1] };
  if (/^\/prefs(?:\s|$)/u.test(text)) {
    const remove = /^\/prefs\s+删除\s+(\S+)$/u.exec(text);
    if (remove) return { action: "delete", name: remove[1] };
    const set = /^\/prefs\s+(\S+)\s+(.+)$/u.exec(text);
    if (set) return { action: "set", name: set[1], value: set[2] };
    return { action: "help" };
  }
  // Only unambiguous, single-setting requests bypass the model.
  const set = /^(?:请)?(?:记住我的(城市|时区|[\p{L}\p{N}]{1,20}偏好)(?:是|为)|把我的(城市|时区|[\p{L}\p{N}]{1,20}偏好)改[成为])([^，,。！？!?；;\n]+)[。]?$/u.exec(text);
  if (set && !/还是|或者|[吗么呢]$/u.test(set[3])) {
    return { action: "set", name: (set[1] ?? set[2]).replace(/偏好$/u, ""), value: set[3] };
  }
  const remove = /^(?:请)?(?:忘记|删除)我的(城市|时区|[\p{L}\p{N}]{1,20}偏好)[。]?$/u.exec(text);
  if (remove) return { action: "delete", name: remove[1].replace(/偏好$/u, "") };
}

export function handlePersonalCommand({ text, userId, requestId, store, isC2C, weatherAvailable, defaultLocation }) {
  const command = preferenceCommand(text);
  const weatherCommand = /^\/weather(?:\s|$)/u.test(text);
  if (!command && !weatherCommand) return null;
  if (command?.name === REPLY_FORMAT_PREFERENCE && !isC2C) return "请在 QQ 私聊中设置默认回复方式。";
  let operation = weatherCommand ? "weather_subscription" : "get_preferences";
  function write(name, args, execute) {
    operation = name;
    return store.executeWriteOnce(userId, requestId, name, args, execute);
  }
  try {
    let answer;
    if (command?.action === "list") {
      const { preferences } = store.listPreferences(userId);
      answer = preferences.length ? "长期偏好\n" + preferences.map((p) => p.name + "　" + p.value).join("\n")
        : "还没有保存长期偏好。";
      answer += "\n" + preferenceHelp;
    } else if (command?.action === "set") {
      const { name, value } = command;
      write("set_preference", { name, value }, () => store.setPreference(userId, name, value));
      if (name === REPLY_FORMAT_PREFERENCE) {
        const mode = store.preferenceValue(userId, name);
        answer = mode === "自动" ? "已恢复自动选择回复方式。" : `默认使用${mode}回复。对某一条消息仍可临时指定。`;
      } else {
        answer = "已保存长期偏好「" + name + "」。";
      }
    } else if (command?.action === "delete") {
      const { name } = command;
      write("delete_preference", { name }, () => store.deletePreference(userId, name));
      answer = "已删除长期偏好「" + name + "」。";
    } else if (command) {
      return preferenceHelp;
    } else if (!isC2C) {
      return "天气订阅发到本人 QQ 私聊，请在私聊中操作。";
    } else if (text === "/weather") {
      const sub = store.getWeatherSubscription(userId);
      answer = sub?.next_check_at ? `已订阅 ${sub.city}，每天 ${sub.check_time}（${sub.timezone}）检查。\n下次检查 ${reminderLocalTime(sub.next_check_at, sub.timezone)}。\n${weatherResults[sub.last_result]}`
        : "当前没有天气订阅。";
      if (sub?.next_check_at && sub.delivery) {
        answer += `\n最近的天气提醒 #${sub.reminder_id} 状态为 ${sub.delivery}。${sub.delivery_detail ?? ""}`;
      }
      answer += "\n" + weatherHelp;
    } else if (text === "/weather off") {
      write("cancel_weather_subscription", {}, () => store.cancelWeatherSubscription(userId));
      answer = "已取消天气订阅。";
    } else {
      const match = /^\/weather\s+on\s+(\d{2}:\d{2})(?:\s+(.+))?$/u.exec(text);
      if (!match) return weatherHelp;
      if (!weatherAvailable) throw new PreferenceInputError("天气服务尚未配置，无法开启订阅。");
      const city = checkCity(match[2] ?? store.preferenceValue(userId, "城市") ?? defaultLocation);
      const result = write("subscribe_weather", { check_time: match[1], city },
        () => store.subscribeWeather(userId, { check_time: match[1], city }));
      answer = `已订阅 ${city} 的天气提醒，每天 ${match[1]}（${result.timezone}）检查一次。遇到降水、低温、高温或明显温差时发到本私聊。发送 /weather off 可取消。`;
    }
    console.log(`[tool] user=${userId} name=${operation} success=true`);
    return answer;
  } catch (error) {
    console.error(`[tool] user=${userId} name=${operation} success=false`, { name: error?.name });
    if (error instanceof PreferenceInputError) return error.message;
    throw error;
  }
}
