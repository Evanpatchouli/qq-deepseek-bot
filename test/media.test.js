import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { dispatchEvent, pcmToWav } from "@tencent-connect/qqbot-nodejs/protocol";
import { isSilk } from "silk-wasm";
import { DeepSeekClient } from "../src/deepseek.js";
import { ConversationMemory } from "../src/memory.js";
import { createQQBot } from "../src/qqbot.js";
import { encodeQQVoice } from "../src/media.js";
import { SqliteStore } from "../src/storage.js";

const pcm = Buffer.alloc(24_000 * 2);
const wav = pcmToWav(pcm, 24_000);
const photo = Buffer.from("R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7", "base64");

function setup(t, getMedia, { respond = () => "收到，**这是回答**。", store } = {}) {
  const requests = [];
  const llm = [];
  const ai = new DeepSeekClient({ apiKey: "deepseek-test", baseURL: "https://api.deepseek.com", model: "deepseek-v4-pro", systemPrompt: "test", store });
  ai.client.responses.create = async (request) => {
    llm.push(request);
    return { output_text: respond(request) };
  };
  const memory = new ConversationMemory();
  const bot = createQQBot({ ai, memory, state: { messagesProcessed: 0 },
    qqConfig: { appId: "test", appSecret: "qq-test", balanceAllowedOpenIds: ["alice"], groupRequireMention: true } });
  t.mock.method(bot.tokenManager, "getAccessToken", async () => "qq-token");
  t.mock.method(bot, "sendTyping", async () => {});
  t.mock.method(globalThis, "fetch", async (url, options) => {
    const { hostname, pathname } = new URL(url);
    const body = typeof options.body === "string" ? JSON.parse(options.body) : options.body;
    const request = { hostname, pathname, body, headers: new Headers(options.headers) };
    requests.push(request);
    const custom = await getMedia?.(request);
    if (custom) return custom;
    if (pathname.endsWith("/files")) return Response.json({ file_info: "qq-file", ttl: 30 });
    if (pathname.endsWith("/messages")) return Response.json({ id: "qq-message" });
    assert.fail(`Unexpected request to ${hostname}${pathname}`);
  });

  const c2c = (message) => bot.handleInboundMessage(dispatchEvent("C2C_MESSAGE_CREATE", {
    id: "private", author: { user_openid: "alice" }, ...message,
  }, "test").msg);
  const group = (message, at = true) => bot.handleInboundMessage(dispatchEvent(at ? "GROUP_AT_MESSAGE_CREATE" : "GROUP_MESSAGE_CREATE", {
    id: "group", group_openid: "g", author: { member_openid: "alice" }, ...message,
  }, "test").msg);
  return { c2c, group, llm, requests, memory };
}

test("attachment-only images and group stickers use vision with no attachment data in history", async (t) => {
  const h = setup(t, ({ pathname, headers }) => {
    if (pathname !== "/download") return;
    assert.equal(headers.get("authorization"), "QQBot qq-token");
    return new Response(photo);
  });
  const attachments = [{ content_type: "image/gif", url: "//multimedia.nt.qq.com.cn/download?rkey=temporary" }];
  await h.c2c({ attachments });
  assert.equal(h.llm[0].model, "deepseek-flash");
  assert.deepEqual(h.llm[0].tools, []);
  assert.equal(h.llm[0].stream, false);
  assert.deepEqual(h.llm[0].input.at(-1).content[1], { type: "input_image", image_url: `data:image/gif;base64,${photo.toString("base64")}` });
  assert.equal(h.memory.get("c2c:alice")[0].content, "［收到 1 张图片］");
  await h.group({ content: "这个表情是什么意思？", attachments }, false);
  assert.equal(h.llm.length, 1);
  await h.group({ content: "<@test> 这个表情是什么意思？", attachments });
  assert.equal(h.llm[1].input.at(-1).content[0].text, "这个表情是什么意思？");
  assert.equal(h.requests.at(-1).pathname, "/v2/groups/g/messages");
});

test("QQ face-only messages reach chat with readable text", async (t) => {
  const h = setup(t);
  const metadata = Buffer.from(JSON.stringify({ text: "大笑" })).toString("base64");
  for (const [content, expected] of [
    ["[<face,id=16/>]", "👍"],
    ["[<face,id=9999/>]", "［QQ 表情］"],
    [`<faceType=1,faceId="99",ext="${metadata}">`, "【表情: 大笑】"],
  ]) {
    await h.c2c({ id: content, content });
    assert.equal(h.llm.at(-1).input.at(-1).content, expected);
    assert.equal(h.requests.at(-1).pathname, "/v2/users/alice/messages");
  }
});

test("speech transcribes WAV and original SILK and replies as QQ voice media", async (t) => {
  const silk = await encodeQQVoice(pcm);
  const h = setup(t, async ({ pathname, headers, body }) => {
    if (pathname === "/voice.wav") return new Response(wav);
    if (pathname === "/expired.wav") return new Response(null, { status: 404 });
    if (pathname === "/voice.silk") return new Response(silk);
    if (pathname === "/v1/tools/asr") {
      assert.equal(headers.get("authorization"), "Bearer deepseek-test");
      const file = body.get("file");
      assert.equal(file.type, "audio/wav");
      assert.equal(Buffer.from(await file.arrayBuffer()).toString("ascii", 8, 12), "WAVE");
      return Response.json({ text: "今天天气怎么样？" });
    }
    if (pathname === "/v1/tools/tts") {
      assert.equal(headers.get("authorization"), "Bearer deepseek-test");
      assert.deepEqual(body, { text: "收到，**这是回答**。", format: "pcm", filter_markdown: true });
      return new Response(pcm, { headers: { "Content-Type": "audio/pcm" } });
    }
  });
  await h.c2c({ content: "", attachments: [{ content_type: "voice", voice_wav_url: "https://multimedia.nt.qq.com.cn/voice.wav" }] });
  await h.group({ attachments: [{ content_type: "voice", voice_wav_url: "https://multimedia.nt.qq.com.cn/expired.wav",
    url: "https://gchat.qpic.cn/voice.silk" }] });
  for (const request of h.llm) assert.equal(request.input.at(-1).content, "今天天气怎么样？");
  assert.equal(h.llm.length, 2);
  for (const [scope, msg_id] of [["users/alice", "private"], ["groups/g", "group"]]) {
    const upload = h.requests.find(({ pathname }) => pathname === `/v2/${scope}/files`);
    assert.equal(upload.body.file_type, 3);
    assert.equal(upload.body.srv_send_msg, false);
    assert.ok(isSilk(Buffer.from(upload.body.file_data, "base64")));
    const sent = h.requests.find(({ pathname }) => pathname === `/v2/${scope}/messages`);
    assert.equal(sent.body.msg_type, 7);
    assert.equal(sent.body.msg_id, msg_id);
    assert.deepEqual(sent.body.media, { file_info: "qq-file" });
  }
});

test("explicit voice requests in ordinary text send QQ voice without the slash command", async (t) => {
  const h = setup(t, ({ pathname }) => {
    if (pathname === "/v1/tools/tts") return new Response(pcm, { headers: { "Content-Type": "audio/pcm" } });
  });
  const requests = ["请用语音回复我", "用语音告诉我怎么做炒饭", "把上一个回答读给我听", "能给我发一段语音消息吗？"];
  for (const [index, content] of requests.entries()) {
    const id = `text-voice-${index}`;
    await h.c2c({ id, content });
    assert.equal(h.llm.at(-1).input.at(-1).content, content);
    assert.match(h.llm.at(-1).instructions, /本次答复会朗读/);
    assert.equal(h.requests.at(-1).body.msg_type, 7, content);
    assert.equal(h.requests.at(-1).body.msg_id, id);
  }
  await h.group({ content: "请用语音回我" }, false);
  assert.equal(h.llm.length, requests.length);
  await h.group({ content: "<@test> 讲个小故事，用语音回答" });
  assert.equal(h.requests.at(-1).pathname, "/v2/groups/g/messages");
  assert.equal(h.requests.at(-1).body.msg_type, 7);
  assert.equal(h.requests.filter(({ pathname }) => pathname === "/v1/tools/tts").length, requests.length + 1);
});

test("voice capability questions, quotations and opt-outs still get text", async (t) => {
  const h = setup(t);
  for (const [index, content] of ["讲个笑话", "你支持用语音回复吗？", "怎么用语音回复？", "翻译‘用语音回复’",
    "用语音回复我，算了别发语音", "我用语音回答过这个问题"].entries()) {
    await h.c2c({ id: `text-${index}`, content });
    assert.match(h.llm.at(-1).instructions, /你可以在 QQ 收发语音/);
    assert.doesNotMatch(h.llm.at(-1).instructions, /本次答复会朗读/);
    assert.equal(h.requests.at(-1).body.msg_type, 2, content);
  }
  assert.ok(h.requests.every(({ pathname }) => pathname === "/v2/users/alice/messages"));
});

test("a clarification can keep the original voice request without carrying it to a new topic", async (t) => {
  const initial = "用语音跟我的同事打个招呼";
  const clarification = "同事就在我旁边，你在这里打招呼就可以啦";
  const greeting = "你好呀，很高兴认识你！";
  const h = setup(t, ({ pathname }) => {
    if (pathname === "/v1/tools/tts") return new Response(pcm, { headers: { "Content-Type": "audio/pcm" } });
  }, { respond({ input, instructions }) {
    assert.match(instructions, /答复发送到当前会话/);
    switch (input.at(-1).content) {
      case initial:
        assert.match(instructions, /本次答复会朗读/);
        return "你好！";
      case clarification:
        assert.ok(input.some((item) => item.role === "user" && item.content === initial));
        assert.match(instructions, /随后只澄清对象、地点、内容或补充细节，沿用该方式/);
        return `[[REPLY_VOICE]]\n${greeting}`;
      case "用语音说，等等，还是用文字回复吧":
        assert.doesNotMatch(instructions, /\[\[REPLY_VOICE\]\]/);
        return "[[REPLY_VOICE]]\n这次给你文字。";
      default:
        assert.match(instructions, /本轮默认发文字.*换了话题.*用本轮的默认方式/);
        return "这是另一个话题的回答。";
    }
  } });

  for (const [index, content] of [initial, clarification, "对了，聊聊电影", "用语音说，等等，还是用文字回复吧"].entries()) {
    await h.c2c({ id: `context-${index}`, content });
    assert.equal(h.requests.at(-1).body.msg_type, index < 2 ? 7 : 2);
  }
  assert.equal(h.llm.length, 4);
  assert.deepEqual(h.requests.filter(({ pathname }) => pathname === "/v1/tools/tts").map(({ body }) => body.text),
    ["你好！", greeting]);
  assert.equal(h.requests.at(-1).body.markdown.content, "这次给你文字。");
  assert.doesNotMatch(JSON.stringify(h.memory.get("c2c:alice")), /REPLY_VOICE/);
});

test("the private reply-format card reflects the user's default and sends setting commands", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "qgent-reply-format-"));
  const dbPath = path.join(dir, "test.db");
  const store = new SqliteStore({ dbPath });
  t.after(() => { store.close(); fs.rmSync(dir, { recursive: true, force: true }); });
  const h = setup(t, ({ pathname }) => {
    if (pathname === "/v1/tools/tts") return new Response(pcm, { headers: { "Content-Type": "audio/pcm" } });
  }, { store, respond: ({ input }) => input.at(-1).content === "我在开会，不方便听"
    ? "[[REPLY_TEXT]]\n给你文字。" : "收到。" });

  const say = (id, content) => h.c2c({ id, content });
  const lastMessage = () => h.requests.at(-1).body;
  await say("open-card", "/reply-format");
  assert.equal(lastMessage().msg_type, 2);
  assert.equal(lastMessage().msg_id, "open-card");
  assert.match(lastMessage().markdown.content, /当前：\*\*自动\*\*/);
  const buttons = lastMessage().keyboard.content.rows[0].buttons;
  assert.deepEqual(buttons.map(({ render_data }) => render_data), [
    { label: "语音", style: 0 }, { label: "文本", style: 0 }, { label: "自动", style: 1 },
  ]);
  for (const [index, format] of ["voice", "text", "auto"].entries()) {
    assert.deepEqual(buttons[index].action, { type: 2, data: `/reply-format-${format}`, enter: true,
      permission: { type: 2 } });
  }
  assert.equal(store.getWriteReceipts("alice", "c2c:alice:message:open-card").length, 0);

  store.saveMessageResult("alice", "c2c:alice:message:old-menu", "没有找到这项偏好。");
  await say("old-menu", "/prefs+回复方式");
  assert.match(lastMessage().markdown.content, /当前：\*\*自动\*\*/);
  assert.ok(lastMessage().keyboard);

  await say("set-voice", buttons[0].action.data);
  assert.equal(h.llm.length, 0);
  assert.equal(lastMessage().msg_type, 2);
  assert.equal(lastMessage().keyboard, undefined);
  assert.match(lastMessage().markdown.content, /默认使用语音回复/);
  await say("reset", "/reset");
  const reopened = new SqliteStore({ dbPath });
  try { assert.equal(reopened.preferenceValue("alice", "回复方式"), "语音"); } finally { reopened.close(); }
  await say("ordinary", "说个笑话");
  assert.equal(lastMessage().msg_type, 7);
  assert.match(h.llm.at(-1).instructions, /本轮默认发语音/);

  await say("quiet", "我在开会，不方便听");
  assert.equal(lastMessage().markdown.content, "给你文字。");
  await say("one-time-text", "请用文字回复");
  assert.equal(lastMessage().msg_type, 2);
  assert.equal(store.preferenceValue("alice", "回复方式"), "语音");
  await h.c2c({ id: "bob", content: "说个笑话", author: { user_openid: "bob" } });
  assert.equal(lastMessage().msg_type, 2);
  assert.equal(store.preferenceValue("bob", "回复方式"), undefined);
  await h.c2c({ id: "bob-setting", content: buttons[1].action.data, author: { user_openid: "bob" } });
  assert.equal(store.preferenceValue("bob", "回复方式"), "文本");
  assert.equal(store.preferenceValue("alice", "回复方式"), "语音");
  await h.group({ id: "group-normal", content: "说个笑话" });
  assert.equal(lastMessage().msg_type, 2);

  await say("set-text", buttons[1].action.data);
  assert.match(lastMessage().markdown.content, /默认使用文本回复/);
  await say("set-voice", buttons[0].action.data);
  assert.equal(store.preferenceValue("alice", "回复方式"), "文本");
  await say("open-card", "/prefs 回复方式");
  assert.match(lastMessage().markdown.content, /当前：\*\*文本\*\*/);
  assert.equal(lastMessage().keyboard.content.rows[0].buttons[1].render_data.style, 1);
  await h.group({ id: "group-card", content: "/prefs+回复方式" });
  assert.match(lastMessage().markdown.content, /QQ 私聊中设置/);
  assert.equal(lastMessage().keyboard, undefined);
  await h.group({ id: "group-setting", content: buttons[0].action.data });
  assert.match(lastMessage().markdown.content, /QQ 私聊中设置/);
  assert.equal(store.preferenceValue("alice", "回复方式"), "文本");

  const attachments = [{ content_type: "voice", asr_refer_text: "说个笑话" }];
  await h.c2c({ id: "voice-input", attachments });
  assert.equal(lastMessage().msg_type, 2);
  await say("one-time-voice", "/voice 说个笑话");
  assert.equal(lastMessage().msg_type, 7);
  const aiCalls = h.llm.length;
  await say("old-button", "/prefs+回复方式+语音");
  assert.match(lastMessage().markdown.content, /默认使用语音回复/);
  await say("auto", buttons[2].action.data);
  assert.match(lastMessage().markdown.content, /已恢复自动/);
  assert.equal(h.llm.length, aiCalls);
  await h.c2c({ id: "auto-voice-input", attachments });
  assert.equal(lastMessage().msg_type, 7);
});

test("a rejected settings keyboard falls back to copyable commands", async (t) => {
  const h = setup(t, ({ body }) => {
    if (body?.keyboard) return Response.json({ code: 40034106, message: "unsupported button" }, { status: 400 });
  });
  await h.c2c({ content: "/reply-format" });
  assert.equal(h.llm.length, 0);
  assert.deepEqual(h.requests.map(({ body }) => body.msg_type), [2, 0]);
  assert.equal(h.requests.at(-1).body.content, "当前默认回复方式：自动\n请选择一条指令发送：\n语音：/reply-format-voice\n文本：/reply-format-text\n自动：/reply-format-auto");
});

test("private persona can be set, inspected, and restored without leaking to another user or a group", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "qq-persona-"));
  const store = new SqliteStore({ dbPath: path.join(dir, "test.db") });
  t.after(() => { store.close(); fs.rmSync(dir, { recursive: true, force: true }); });
  const h = setup(t, ({ pathname, body }) => {
    if (pathname === "/v1/tools/tts") {
      assert.equal(body.text, "这是语音回复。");
      return new Response(pcm, { headers: { "content-type": "audio/pcm" } });
    }
  }, { store, respond: ({ instructions }) => instructions.includes("本次答复会朗读") ? "这是语音回复。" : "收到。" });
  const say = (id, content, user_openid = "alice") => h.c2c({ id, content, author: { user_openid } });
  const lastMessage = () => h.requests.at(-1).body;
  const savedPersona = () => {
    const item = h.llm.at(-1).input.at(-2);
    assert.equal(item.role, "user");
    assert.match(item.content, /^【已保存的私聊个性设置】\n/);
    return JSON.parse(item.content.split("\n")[1]);
  };

  await say("help", "/help");
  assert.match(lastMessage().markdown.content, /\/persona/);
  await say("open", "个性设置");
  assert.match(lastMessage().markdown.content, /- 称呼：默认称呼\n- 风格：默认风格/);
  const [presets, custom] = lastMessage().keyboard.content.rows;
  assert.equal(custom.buttons[0].action.enter, false);
  assert.equal(custom.buttons[0].action.data, "/persona 称呼 ");
  assert.equal(presets.buttons[1].action.enter, true);
  await say("name", "以后就叫你「小橘」吧");
  await say("preset", presets.buttons[1].action.data.replaceAll(" ", "+"));
  assert.match(lastMessage().markdown.content, /已更新风格/);
  await say("open", "/persona");
  assert.match(lastMessage().markdown.content, /- 称呼：小橘\n- 风格：温和耐心/);
  assert.equal(lastMessage().keyboard.content.rows[0].buttons[1].render_data.style, 1);
  const restore = lastMessage().keyboard.content.rows[2].buttons;
  assert.equal(h.llm.length, 0);

  await say("ask-name", "以后叫你什么？");
  await say("temporary-style", "这次说话温柔一点");
  assert.deepEqual(store.getPersona("alice"), { nickname: "小橘", style: "温和耐心" });

  await say("style", "把你的说话风格设为温柔简洁，少用表情");
  await say("reset", "/reset");
  await say("chat", "你叫什么？");
  assert.deepEqual(savedPersona(), { nickname: "小橘", style: "温柔简洁，少用表情" });
  assert.match(h.llm.at(-1).instructions, /style 只用于措辞和语气/);
  assert.doesNotMatch(h.llm.at(-1).instructions, /小橘|少用表情/);
  assert.equal(h.llm.at(-1).input.at(-1).content, "你叫什么？");
  assert.doesNotMatch(JSON.stringify(h.memory.get("c2c:alice")), /已保存的私聊个性设置/);
  await say("voice", "/voice 介绍一下自己");
  assert.deepEqual(savedPersona(), { nickname: "小橘", style: "温柔简洁，少用表情" });
  assert.equal(lastMessage().msg_type, 7);

  await say("bob-name", "/persona 称呼 阿枫", "bob");
  await say("bob-chat", "你叫什么？", "bob");
  assert.deepEqual(savedPersona(), { nickname: "阿枫" });
  await h.group({ id: "group-edit", content: "<@test> /persona 称呼 群称呼" });
  assert.match(lastMessage().markdown.content, /QQ 私聊/);
  assert.equal(lastMessage().keyboard, undefined);
  await h.group({ id: "group-chat", content: "<@test> 你叫什么？" });
  assert.doesNotMatch(JSON.stringify(h.llm.at(-1)), /阿枫|小橘|少用表情|私聊个性设置/);
  await h.group({ id: "group-status", content: "<@test> /status" });
  assert.doesNotMatch(lastMessage().markdown.content, /设置/);

  await say("name-reset", restore[0].action.data);
  await say("cleared-name", "说个笑话");
  assert.deepEqual(savedPersona(), { style: "温柔简洁，少用表情" });
  await say("style-reset", restore[1].action.data);
  await say("cleared-both", "你好");
  assert.equal(h.llm.at(-1).input.at(-1).content, "你好");
  assert.doesNotMatch(JSON.stringify(h.llm.at(-1).input), /已保存的私聊个性设置/);
  assert.deepEqual(store.getPersona("alice"), {});
  assert.deepEqual(store.getPersona("bob"), { nickname: "阿枫" });
});

test("a rejected persona card leaves current settings and copyable commands in plain text", async (t) => {
  const h = setup(t, ({ body }) => {
    if (body?.keyboard) return Response.json({ code: 40034106, message: "unsupported button" }, { status: 400 });
  });
  await h.c2c({ content: "/persona" });
  assert.equal(h.llm.length, 0);
  assert.deepEqual(h.requests.map(({ body }) => body.msg_type), [2, 0]);
  const text = h.requests.at(-1).body.content;
  assert.match(text, /称呼：默认称呼\n风格：默认风格/);
  assert.match(text, /\/persona 称呼 小橘/);
  assert.match(text, /\/persona 恢复风格/);
});

test("speech and TTS failures give a useful text response without fetching untrusted URLs", async (t) => {
  const h = setup(t, ({ pathname }) => {
    if (pathname === "/v1/tools/tts") return new Response(null, { status: 503 });
  });
  await h.c2c({ id: "bad-image", attachments: [{ content_type: "image/png", url: "https://private.example.com/image" }] });
  assert.equal(h.llm.length, 0);
  assert.match(h.requests.at(-1).body.markdown.content, /图片暂时读不到/);
  const attachment = { content_type: "voice", url: "http://gchat.qpic.cn/voice" };
  await h.c2c({ id: "bad-voice", attachments: [attachment] });
  assert.match(h.requests.at(-1).body.markdown.content, /语音暂时无法识别/);
  await h.c2c({ id: "reference", attachments: [{ ...attachment, asr_refer_text: "语音的参考转写" }] });
  assert.equal(h.llm.at(-1).input.at(-1).content, "语音的参考转写");
  await h.c2c({ id: "explicit", content: "/voice 说个笑话" });
  assert.equal(h.llm.at(-1).input.at(-1).content, "说个笑话");
  assert.match(h.requests.at(-1).body.markdown.content, /语音暂时发不出去.*文字版/s);
  await h.c2c({ id: "natural", content: "请用语音回复我" });
  assert.match(h.requests.at(-1).body.markdown.content, /语音暂时发不出去.*文字版/s);
  assert.ok(h.requests.every(({ pathname }) => ["/v1/tools/tts", "/v2/users/alice/messages"].includes(pathname)));
});
