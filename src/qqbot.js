import {
  QQBot,
  MsgType,
  MediaFileType,
  contentSanitizer,
  mentionGate,
  messageFilter,
} from "@tencent-connect/qqbot-nodejs";
import { createMessageQueue } from "./message-queue.js";
import { formatDeepSeekBalance } from "./balance.js";
import { RecordInputError, recordLabel, RecordTurn, savedStatus } from "./records.js";
import {
  defaultReplyFormat, handlePersonalCommand, personaCommand,
  PERSONA_LABELS, PreferenceInputError, REPLY_FORMAT_LABELS,
} from "./preferences.js";
import { encodeQQVoice, MediaInputError, readQQMedia } from "./media.js";

const GROUP_AND_C2C_INTENT = 1 << 25;
const MARKDOWN_FORMAT_ERRORS = new Set([40034011, 40034124]);
const KEYBOARD_FORMAT_ERRORS = new Set([40034029, 40034106, 40034108, 40034109]);

function supportsMarkdown(content) {
  if (/`|^ {0,3}~{3,}|<!--|<\/?[a-z][a-z\d-]*(?=[\s/>])/im.test(content)) return false;
  return !content.split("\n").some((line) => line.includes("|") &&
    /^\|?\s*:?-{3,}:?(?:\s*\|\s*:?-{3,}:?)*\s*\|?$/.test(line.trim()));
}

function conversationKey(msg) {
  if (msg.kind === "c2c") return `c2c:${msg.senderId}`;
  const groupId = msg.groupOpenid || msg.replyTarget.targetId;
  return `group:${groupId}:user:${msg.senderId}`;
}

export function sendPlainText(bot, target, content) {
  return bot.send({ target, msgType: MsgType.TEXT, content });
}

async function sendReply(bot, msg, content) {
  const target = { ...msg.replyTarget, msgId: msg.messageId };
  // QQ can interpret mentions in both Markdown and plain text.
  const reply = content.replace(/<(?=@|\/?qqbot-)/gi, "＜");
  if (supportsMarkdown(reply)) {
    try {
      // With markdownSupport enabled, the SDK sends markdown.content and msg_type 2.
      return await bot.sendText(target, reply);
    } catch (error) {
      if (!MARKDOWN_FORMAT_ERRORS.has(error?.bizCode)) throw error;
      console.warn("[qq] markdown rejected; retrying as plain text", { code: error.bizCode });
    }
  }
  return sendPlainText(bot, target, reply);
}

async function sendSettingsCard(bot, msg, content, rows, fallback) {
  const target = { ...msg.replyTarget, msgId: msg.messageId };
  try {
    return await bot.sendMarkdown(target, content, { keyboard: { content: { rows } } });
  } catch (error) {
    if (!MARKDOWN_FORMAT_ERRORS.has(error?.bizCode) && !KEYBOARD_FORMAT_ERRORS.has(error?.bizCode)) throw error;
    console.warn("[qq] settings keyboard rejected", { code: error.bizCode });
    return sendPlainText(bot, target, fallback);
  }
}

function sendReplyFormatCard(bot, msg, current = "auto") {
  const label = REPLY_FORMAT_LABELS[current];
  const buttons = Object.entries(REPLY_FORMAT_LABELS).map(([format, name]) => ({
    id: `reply-format-${format}`,
    render_data: { label: name, style: format === current ? 1 : 0 },
    action: {
      type: 2,
      data: `/reply-format-${format}`,
      enter: true,
      // The card is private and settings are bound to the incoming sender.
      permission: { type: 2 },
    },
  }));
  const content = `## 默认回复方式\n\n当前：**${label}**\n\n按钮只填入指令时，点发送即可。`;
  const commands = buttons.map(({ action, render_data }) => `${render_data.label}：${action.data}`);
  return sendSettingsCard(bot, msg, content, [{ buttons }], `当前默认回复方式：${label}\n请选择一条指令发送：\n${commands.join("\n")}`);
}

const personaStyles = ["简洁直接", "温和耐心", "轻松俏皮"];
const personaExamples = [
  "称呼示例：/persona 称呼 小橘",
  "风格示例：/persona 风格 温柔简洁，少用表情",
  "恢复默认：/persona 恢复称呼 或 /persona 恢复风格",
];

function personaButton(id, label, data, { enter = true, selected = false } = {}) {
  return {
    id, render_data: { label, visited_label: label, style: selected ? 1 : 0 },
    action: { type: 2, data, enter, permission: { type: 2 }, unsupport_tips: "请发送 /persona 查看设置指令。" },
  };
}

function sendPersonaCard(bot, msg, { nickname, style }) {
  const safeText = (value) => value.replace(/</gu, "＜");
  const markdownText = (value) => safeText(value).replace(/[\\`*_\[\]()#~|]/gu, "\\$&");
  const summary = (format) => [`称呼：${format(nickname ?? "默认称呼")}`, `风格：${format(style ?? "默认风格")}`];
  const list = (lines) => lines.map((line) => "- " + line).join("\n");
  const rows = [
    { buttons: personaStyles.map((value, index) => personaButton(`persona-style-${index}`, value,
      `/persona 风格 ${value}`, { selected: style === value })) },
    { buttons: [
      personaButton("persona-custom-name", "改称呼", "/persona 称呼 ", { enter: false }),
      personaButton("persona-custom-style", "自定义风格", "/persona 风格 ", { enter: false }),
    ] },
  ];
  const restore = [];
  if (nickname) restore.push(personaButton("persona-reset-name", "恢复默认称呼", "/persona 恢复称呼"));
  if (style) restore.push(personaButton("persona-reset-style", "恢复默认风格", "/persona 恢复风格"));
  if (restore.length) rows.push({ buttons: restore });
  const content = `## 私聊个性设置\n\n${list(summary(markdownText))}\n\n点选常用风格，或在自定义指令后补上空格和内容再发送。\n\n${list(personaExamples)}`;
  const fallback = `私聊个性设置\n${summary(safeText).join("\n")}\n\n${personaExamples.join("\n")}\n常用风格：${personaStyles.join("、")}。`;
  return sendSettingsCard(bot, msg, content, rows, fallback);
}

async function sendVoiceReply(bot, ai, msg, answer) {
  try {
    const buffer = await encodeQQVoice(await ai.speak(answer));
    const result = await bot.sendMedia({ target: { ...msg.replyTarget, msgId: msg.messageId },
      fileType: MediaFileType.VOICE, fileName: "reply.silk", buffer });
    if (result.message?.id) return;
    throw new Error("QQ did not confirm voice delivery");
  } catch (error) {
    console.warn("[media] voice reply fallback", { name: error?.name, code: error?.bizCode });
  }
  return sendReply(bot, msg, `语音暂时发不出去，先给你文字版。\n\n${answer}`);
}

function requestedReplyFormat(text) {
  const clauses = text.normalize("NFKC")
    .replace(/“[^”]*”|‘[^’]*’|「[^」]*」|『[^』]*』|"[^"]*"|'[^']*'|`[^`]*`/gu, "")
    .replace(/[^\S\n]+/gu, "")
    .split(/[，,。.!！?？；;：:\n]/u);

  // The latest explicit direction wins when the user changes their mind.
  for (const clause of clauses.reverse()) {
    if (/(?:如何|怎样|怎么|为什么|是否|支持|具备|比如|例如)(?:才能|可以|能)?(?:用|以|发|回)?(?:QQ)?(?:语音|音频|朗读|文字)|是什么意思|什么意思/iu.test(clause)) continue;
    if (/^(?:我|他|她)(?:刚才|已经|之前|想|会|要|可以|能)?(?:用|以|发|回)/u.test(clause)) continue;

    const negated = /(?:别|不要|不用|不需要|无需|不必|请勿)(?:再|给我|用|以|发|回)*(?:QQ|纯)?(语音|音频|朗读|文字|文本)/iu.exec(clause);
    if (negated && ["语音", "音频", "朗读"].includes(negated[1])) return "text";
    if (negated) continue;
    if (/(?:用|改用|换成|改成|只发|发|回)(?:纯)?(?:文字|文本)(?:回(?:复|答|我)|答复|就[好行]|即可|[吧好吗]|$)/u.test(clause)) return "text";

    const spokenFormat = /(?:用|以|换成|改成)(?:QQ)?(?:语音|音频|你的声音)(?:来|的?(?:方式|形式))?(?:回(?:复|答|我)|答复|说|讲|给我|告诉我|读|念|播报|朗读|[吗吧好行呢么]|$|(?:跟|和|向|给).{1,48}(?:打(?:个|声)?招呼|问好))/iu;
    const voiceMessage = /(?:发|回|给我)(?:给我)?(?:一[条段个]|[条段个])?(?:QQ)?(?:语音|音频)(?:消息)?(?=给我|回(?:复|答)|过来|[吗吧好行呢么]|$)/iu;
    const readAloud = /^(?:请|麻烦|能否|可以|能不能|帮我|给我)*(?:语音(?:来)?(?:回答|回复|答复|回我|讲)|朗读|读一遍|念一遍)|(?:读|念)[^，。！？]{0,20}给我听/u;
    if (spokenFormat.test(clause) || voiceMessage.test(clause) || readAloud.test(clause)) return "voice";
  }
}

function balanceAuthorized(qqConfig, msg) {
  if (msg.kind !== "c2c") return false;
  const allowed = qqConfig.balanceAllowedOpenIds || [];
  return allowed.length === 0 || allowed.includes(msg.senderId);
}

export function createQQBot({ qqConfig, ai, balance, memory, state, store = ai.store, botFactory = (options) => new QQBot(options) }) {
  const bot = botFactory({
    appId: qqConfig.appId,
    appSecret: qqConfig.appSecret,
    // SDK debug logs include the full HTTP request and response bodies.
    logger: { info: console.info, warn: console.warn, error: console.error },
    intents: GROUP_AND_C2C_INTENT,
    markdownSupport: true,
  });

  if ((qqConfig.balanceAllowedOpenIds || []).length === 0) {
    console.warn(
      "[security] QGENT_BALANCE_ALLOWED_OPENIDS is empty; /balance is available to any C2C user",
    );
  }

  // Persistent message results handle redelivery, including failed sends.
  bot.use(messageFilter({ skipSelfEcho: true, dedup: false }));
  bot.use(mentionGate({ requireMentionInGroup: qqConfig.groupRequireMention }));
  bot.use(contentSanitizer({ stripBotMention: true, parseFaceTags: true, transform(content, ctx) {
    const readable = content.replace(/<faceType=\d+,faceId="[^"]*",ext="[^"]*">/g, "［QQ 表情］");
    return readable || (/\[<face,id=\d+\/?>]/.test(ctx.message.content ?? "") ? "［QQ 表情］" : "");
  } }));

  bot.on("ready", () => {
    state.ready = true;
    state.lastReadyAt = new Date().toISOString();
    console.log("[qq] connected");
  });

  bot.on("resumed", () => {
    state.ready = true;
    console.log("[qq] resumed");
  });

  bot.on("error", (error) => {
    state.lastError = error?.name || "Error";
    console.error("[qq] failed", { name: error?.name, status: error?.status });
  });

  const enqueue = createMessageQueue();
  async function processMessage(msg, receivedText, attachments) {
    const key = conversationKey(msg);
    const requestId = `${key}:message:${msg.messageId}`;
    // QQ can replace spaces in old reply-format menu commands with plus signs.
    const text = receivedText.replace(/^\/prefs[+\s]+回复方式(?:[+\s]+|$)/u, "/prefs 回复方式 ").trimEnd();
    const replyWithoutNewReferences = (content) => {
      // An older replay or a command can show different IDs from the last AI turn.
      memory.clearRecordReferences(key, requestId);
      return sendReply(bot, msg, content);
    };
    const replyCommand = async (content) => {
      store?.saveMessageResult(msg.senderId, requestId, content);
      return replyWithoutNewReferences(content);
    };
    const persona = personaCommand(text);
    if (persona && msg.kind !== "c2c") {
      await replyWithoutNewReferences("请在 QQ 私聊中发送 /persona 设置我的称呼和风格。");
      return;
    }
    if (persona?.action === "show") {
      memory.clearRecordReferences(key, requestId);
      await sendPersonaCard(bot, msg, store?.getPersona(msg.senderId) ?? {});
      return;
    }
    // The settings card always reflects the current preference on redelivery.
    if (text === "/reply-format" || text === "/prefs 回复方式") {
      if (msg.kind !== "c2c") {
        await replyWithoutNewReferences("请在 QQ 私聊中设置默认回复方式。");
      } else {
        memory.clearRecordReferences(key, requestId);
        await sendReplyFormatCard(bot, msg, defaultReplyFormat(store, msg.senderId));
      }
      return;
    }
    if (text === "/help") {
      await replyWithoutNewReferences(
        "我可以陪你聊天、查天气、记笔记、记账和保存小确幸。可以说“回顾我这周的生活”“把账目 #3 改为 18 元”或“删除小确幸 #1”，删除记录前会请你确认。私聊或群聊里可以说“明天下午三点在这里提醒我取快递”“查看我的提醒”或“取消提醒 #3”。群里创建的提醒会发到原群。\n/prefs 查看和管理长期偏好，例如 /prefs 城市 杭州。私聊 /persona 设置我的称呼和说话风格，/weather 管理天气订阅，/balance 查余额。/status 查看最近操作，/reset 清空临时聊天上下文。\n也可以直接发图片、表情包或语音。私聊「更多 → 回复方式」可选择默认语音、文本或自动。只想让这次回复用语音，可以说“请用语音讲个笑话”，也可以发 /voice 加上你的问题。",
      );
      return;
    }

    const cached = store?.getMessageResult(msg.senderId, requestId);
    if (cached) {
      await replyWithoutNewReferences(cached);
      return;
    }
    const receipts = store?.getWriteReceipts(msg.senderId, requestId) ?? [];
    if (receipts.length) {
      await replyWithoutNewReferences(`${savedStatus(receipts)} 上次处理未完整结束。`);
      return;
    }
    if (text === "/status") {
      await replyCommand(savedStatus(store?.getWriteReceipts(msg.senderId, null, key) ?? []));
      return;
    }

    if (text === "/reset") {
      memory.clear(key);
      await replyCommand("这段聊天上下文清空啦。长期偏好、账本、笔记、小确幸、提醒和天气订阅都还在。");
      return;
    }

    if (text === "/balance" || text === "余额查询") {
      if (msg.kind !== "c2c") {
        await replyCommand("余额属于账户信息，这个功能只在私聊里开放喔。");
        return;
      }

      if (!balanceAuthorized(qqConfig, msg)) {
        console.warn(`[balance] unauthorized sender=${msg.senderId}`);
        await replyCommand("哼，这个可是主人的小金库信息，只给主人看～");
        return;
      }

      try {
        const data = await balance.getBalance();
        const content = formatDeepSeekBalance(data);
        await replyCommand(content);
        console.log(`[balance] sender=${msg.senderId} success=true`);
      } catch (error) {
        console.error("[balance] failed", { name: error?.name });
        await sendReply(
          bot,
          msg,
          "余额暂时没查到，请稍后再试。",
        );
      }
      return;
    }

    const startedAt = Date.now();
    try {
      if (persona) {
        if (persona.action === "help") {
          await replyWithoutNewReferences(`发送 /persona 查看当前设置。\n\n${personaExamples.map((line) => "- " + line).join("\n")}`);
          return;
        }
        const label = PERSONA_LABELS[persona.field];
        try {
          store.setPersonaSetting(msg.senderId, requestId, persona.field, persona.value);
          console.log(`[tool] user=${msg.senderId} name=set_persona success=true`);
        } catch (error) {
          console.error(`[tool] user=${msg.senderId} name=set_persona success=false`, { name: error?.name });
          if (!(error instanceof PreferenceInputError)) throw error;
          await replyWithoutNewReferences(error.message + "\n发送 /persona 查看设置用法。");
          return;
        }
        await replyCommand(persona.value === null
          ? `已恢复默认${label}。`
          : `已更新${label}，下条私聊起生效。发送 /persona 可查看。`);
        return;
      }
      const personalReply = handlePersonalCommand({ text, userId: msg.senderId, requestId, store,
        isC2C: msg.kind === "c2c", weatherAvailable: Boolean(ai.weather?.apiKey), defaultLocation: ai.defaultLocation });
      if (personalReply !== null) {
        await replyCommand(personalReply);
        return;
      }
      const lastRecords = memory.getRecordState(key);
      const confirmation = /^确认删除(?:\s+([a-z0-9]+))?$/iu.exec(text.normalize("NFKC"));
      if (confirmation) {
        const pending = lastRecords?.deletion;
        let answer;
        try {
          if (!pending || pending.code !== confirmation[1]?.toLowerCase()) {
            throw new RecordInputError("没有匹配的删除确认，请在原会话复制预览中的完整确认指令，或重新发起删除。");
          }
          const result = store.confirmRecordDeletion(msg.senderId, requestId, pending);
          answer = `已删除${recordLabel(result.kind, result.id)}。`;
          memory.appendTurn(key, "确认删除" + recordLabel(result.kind, result.id), answer);
          console.log(`[tool] user=${msg.senderId} name=delete_record kind=${result.kind} id=${result.id} success=true`);
        } catch (error) {
          console.error(`[tool] user=${msg.senderId} name=delete_record success=false`, { name: error?.name });
          if (!(error instanceof RecordInputError)) throw error;
          answer = error.message;
        }
        await replyCommand(answer);
        return;
      }
      if (msg.kind === "c2c" && msg.replyTarget) {
        bot.sendTyping(msg.replyTarget, 20).catch(() => {});
      }

      const { images, transcript } = attachments.length
        ? await readQQMedia(attachments, ai, () => bot.tokenManager.getAccessToken(qqConfig.appId, qqConfig.appSecret))
        : { images: [], transcript: "" };
      const voiceCommand = /^\/voice(?:\s|$)/u.test(text);
      const question = voiceCommand ? text.slice("/voice".length).trim() : text;
      const prompt = question && transcript ? `${question}\n\n语音转写：${transcript}` : question || transcript;
      if (!prompt && !images.length) {
        await replyCommand(voiceCommand ? "在 /voice 后面加上你的问题，我会用语音回复。" : "这条附件暂时读不了，请试试发图片、QQ 语音或文字。");
        return;
      }
      const requestedFormat = voiceCommand ? "voice" : requestedReplyFormat(text) ?? requestedReplyFormat(transcript);
      const format = requestedFormat ?? (msg.kind === "c2c" ? defaultReplyFormat(store, msg.senderId) : undefined)
        ?? (transcript ? "voice" : "text");
      let voiceReply = format === "voice";
      const history = memory.get(key);
      const recordTurn = new RecordTurn(prompt, lastRecords?.references);
      let reminderTarget;
      if (msg.kind === "c2c") reminderTarget = { scope: "c2c", targetId: msg.senderId };
      if (msg.kind === "group" && msg.groupOpenid) reminderTarget = { scope: "group", targetId: msg.groupOpenid };
      const answer = await ai.chat({
        history,
        prompt,
        images,
        persona: msg.kind === "c2c" ? store?.getPersona(msg.senderId) ?? {} : undefined,
        voiceReply,
        onReplyFormat: requestedFormat === undefined ? (selected) => { voiceReply = selected === "voice"; } : undefined,
        userId: msg.senderId,
        requestId,
        recordTurn,
        reminderTarget,
        messageTimestamp: msg.timestamp,
      });
      // Save before sending: QQ failures must never rerun a completed write.
      store?.saveMessageResult(msg.senderId, requestId, answer);
      const historyPrompt = voiceCommand ? `/voice ${prompt}` : prompt;
      const memoryPrompt = images.length ? `［收到 ${images.length} 张图片］${historyPrompt ? `\n${historyPrompt}` : ""}` : historyPrompt;
      memory.appendTurn(key, memoryPrompt, answer, { ...recordTurn.state, requestId });
      if (voiceReply && !recordTurn.state.deletion) await sendVoiceReply(bot, ai, msg, answer);
      else await sendReply(bot, msg, answer);

      state.messagesProcessed += 1;
      state.lastMessageAt = new Date().toISOString();
      console.log(
        `[message] kind=${msg.kind} sender=${msg.senderId} elapsed=${Date.now() - startedAt}ms`,
      );
    } catch (error) {
      state.lastError = error?.name || "Error";
      memory.clearRecordReferences(key);
      console.error("[message] failed", { name: error?.name, status: error?.status });
      try {
        const saved = store?.getWriteReceipts(msg.senderId, requestId) ?? error.savedResults ?? [];
        await sendReply(bot, msg, error instanceof MediaInputError ? error.message : saved.length
          ? `这次处理或回复未完整完成。${savedStatus(saved)} 也可发送 /status 查看。`
          : "这次处理未完成，没有确认保存成功；请先查询记录或发送 /status 核对，再决定是否重试。");
      } catch (replyError) {
        console.error("[message] fallback reply failed", { name: replyError?.name });
      }
    }
  }

  bot.on("message", async (_ctx, msg) => {
    if ((msg.kind !== "c2c" && msg.kind !== "group") || !msg.replyTarget || msg.senderIsBot) return;
    const text = typeof msg.content === "string" ? msg.content.trim() : "";
    const attachments = Array.isArray(msg.attachments) ? msg.attachments : [];
    if (!text && !attachments.length) return;
    if (typeof msg.senderId !== "string" || !msg.senderId.trim() ||
        typeof msg.messageId !== "string" || !msg.messageId.trim()) {
      console.warn("[message] missing sender or message identity; ignored");
      return;
    }
    try {
      if (text.length > 8000) {
        await sendReply(bot, msg, "消息太长啦，请拆成 8000 字符以内再发。");
        return;
      }
      const rateKeys = [[`user:${msg.senderId}`, 20]];
      if (msg.kind === "group") rateKeys.push([`group:${msg.groupOpenid || msg.replyTarget?.targetId}`, 60]);
      await enqueue(conversationKey(msg), rateKeys, () => processMessage(msg, text, attachments));
    } catch (error) {
      state.lastError = "QQ message processing or delivery failed";
      console.error("[message] processing or delivery failed", { name: error?.name });
      // Queue errors are controlled text; never send raw SDK errors or stacks.
      if (error?.message === "消息队列已满，请稍后再试。" || error?.message === "消息太频繁，请一分钟后再试。") {
        try { await sendReply(bot, msg, error.message); } catch { console.error("[qq] busy reply failed"); }
      }
    }
  });

  return bot;
}
