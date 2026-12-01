import { pcmToWav } from "@tencent-connect/qqbot-nodejs/protocol";
import { decode, encode, getDuration, isSilk, isWav } from "silk-wasm";

const MIB = 1024 * 1024;
const MAX_IMAGE_BYTES = 4 * MIB;
export const MAX_AUDIO_BYTES = 8 * MIB;
export const MEDIA_TIMEOUT_MS = 20_000;
const SPEECH_SAMPLE_RATE = 24_000;

export class MediaInputError extends Error {}

export async function readMediaBody(response, limit) {
  if (!response.ok || Number(response.headers.get("content-length")) > limit) {
    await response.body?.cancel();
    throw new Error(`Media response rejected (HTTP ${response.status})`);
  }
  if (!response.body) throw new Error("Empty media response");
  const chunks = [];
  let length = 0;
  for await (const chunk of response.body) {
    length += chunk.byteLength;
    if (length > limit) throw new Error("Media exceeds size limit");
    chunks.push(chunk);
  }
  if (!length) throw new Error("Empty media response");
  return Buffer.concat(chunks, length);
}

function qqMediaUrl(value) {
  if (typeof value !== "string" || value.length > 8192) throw new Error("Invalid QQ media URL");
  const url = new URL(value.startsWith("//") ? `https:${value}` : value);
  const trustedHost = ["qq.com", "qq.com.cn", "qpic.cn"].some((domain) =>
    url.hostname === domain || url.hostname.endsWith(`.${domain}`));
  if (!trustedHost || url.protocol !== "https:" || url.port || url.username || url.password) {
    throw new Error("Unsupported QQ media URL");
  }
  return url;
}

async function downloadQQMedia(value, limit, signal, accessToken) {
  let url = qqMediaUrl(value);
  for (let redirects = 0; redirects <= 2; redirects += 1) {
    signal.throwIfAborted();
    const headers = url.hostname === "multimedia.nt.qq.com.cn"
      ? { Authorization: `QQBot ${await accessToken()}` }
      : undefined;
    const response = await fetch(url, { headers, signal, redirect: "manual" });
    if (![301, 302, 303, 307, 308].includes(response.status)) return readMediaBody(response, limit);
    await response.body?.cancel();
    const location = response.headers.get("location");
    if (!location) break;
    url = qqMediaUrl(new URL(location, url).href);
  }
  throw new Error("QQ media redirect limit exceeded");
}

function imageMime(bytes) {
  if (bytes.subarray(0, 3).equals(Buffer.from([0xff, 0xd8, 0xff]))) return "image/jpeg";
  if (bytes.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return "image/png";
  if (["GIF87a", "GIF89a"].includes(bytes.toString("ascii", 0, 6))) return "image/gif";
  if (bytes.toString("ascii", 0, 4) === "RIFF" && bytes.toString("ascii", 8, 12) === "WEBP") return "image/webp";
}

export async function asrFile(audio) {
  if (isWav(audio)) return new File([audio], "voice.wav", { type: "audio/wav" });
  if (audio.toString("ascii", 0, 4) === "OggS") {
    return new File([audio], "voice.ogg", { type: "audio/ogg" });
  }
  if (isSilk(audio)) {
    const duration = getDuration(audio);
    if (duration > 0 && duration <= 120_000) {
      const pcm = await decode(audio, SPEECH_SAMPLE_RATE);
      if (pcm.data.length) return new File([pcmToWav(pcm.data, SPEECH_SAMPLE_RATE)], "voice.wav", { type: "audio/wav" });
    }
  }
  throw new Error("Unsupported or oversized QQ voice format");
}

export async function encodeQQVoice(pcm) {
  if (!pcm.length || pcm.length % 2 !== 0) throw new Error("Invalid speech PCM response");
  const { data } = await encode(pcm, SPEECH_SAMPLE_RATE);
  if (!isSilk(data)) throw new Error("Speech encoding did not return SILK audio");
  return Buffer.from(data);
}

function attachmentKind(attachment) {
  const type = String(attachment?.content_type ?? "").toLowerCase();
  if (type.startsWith("image/") || type === "image") return "image";
  if (type === "voice" || type.startsWith("audio/") || attachment?.voice_wav_url || attachment?.asr_refer_text) return "voice";
}

async function readVoice(attachment, ai, signal, accessToken) {
  const reference = typeof attachment.asr_refer_text === "string" ? attachment.asr_refer_text.trim() : "";
  try {
    let file;
    if (attachment.voice_wav_url && attachment.voice_wav_url !== attachment.url) {
      try {
        file = await asrFile(await downloadQQMedia(attachment.voice_wav_url, MAX_AUDIO_BYTES, signal, accessToken));
      } catch (error) {
        if (!attachment.url) throw error;
      }
    }
    file ??= await asrFile(await downloadQQMedia(attachment.url, MAX_AUDIO_BYTES, signal, accessToken));
    return await ai.transcribe(file, signal);
  } catch (error) {
    console.warn("[media] voice transcription fallback", { name: error?.name });
    if (reference) return reference;
    throw new MediaInputError("这段语音暂时无法识别，请重发一段较短的语音，或发文字。", { cause: error });
  }
}

export async function readQQMedia(attachments, ai, accessToken) {
  const signal = AbortSignal.timeout(MEDIA_TIMEOUT_MS);
  const images = [];
  let transcript = "";
  const imageAttachments = attachments.filter((item) => attachmentKind(item) === "image");
  const voices = attachments.filter((item) => attachmentKind(item) === "voice");
  if (imageAttachments.length > 3 || voices.length > 1) {
    throw new MediaInputError("每条消息最多读取 3 张图片和 1 条语音，请分开发送。");
  }
  for (const attachment of imageAttachments) {
    try {
      const bytes = await downloadQQMedia(attachment.url, MAX_IMAGE_BYTES, signal, accessToken);
      const mime = imageMime(bytes);
      if (!mime) throw new Error("Unsupported image format");
      images.push(`data:${mime};base64,${bytes.toString("base64")}`);
    } catch (error) {
      throw new MediaInputError("这张图片暂时读不到。请重发 JPEG、PNG、GIF 或 WebP 图片，单张不超过 4 MiB。", { cause: error });
    }
  }
  if (voices.length) transcript = await readVoice(voices[0], ai, signal, accessToken);
  if (transcript.length > 8000) throw new MediaInputError("这段语音转写太长了，请分段发送。");
  return { images, transcript };
}
