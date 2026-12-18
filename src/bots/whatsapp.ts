import makeWASocket, {
  useMultiFileAuthState,
  DisconnectReason,
  fetchLatestWaWebVersion,
} from "@whiskeysockets/baileys";
import { downloadContentFromMessage, proto } from "@whiskeysockets/baileys";
import { addStickerMetadata, makeBackgroundTransparent } from "../helpers/stickerExif";
import { checkBufferNsfw, checkVideoNsfw } from "../helpers/nsfwCheck";
import { convertToWebp, extractAudioToOggOpus, getWebpDurationSeconds } from "../helpers/compress";
import { deleteFile } from "../helpers/fileHelper";
import fs from "fs";
import qrcode from "qrcode-terminal";
import whatsappEmitter from "../events/eventEmitter";
import { Boom } from "@hapi/boom";
import { getUserByWhatsappNumber, getAIConfig, checkAndResetPremium, recordNsfwWarning } from "../services/userService";
import { askAI } from "../services/aiService";
import { getBusinessQris } from "../services/businessConfigService";
import {
  MAX_VIDEO_STICKER_MB,
  MAX_VIDEO_STICKER_SECONDS,
  NSFW_MAX_WARNINGS,
  STICKER_PACK_NAME,
} from "../constants/businessConfig";

let sock: ReturnType<typeof makeWASocket>;
let reconnectTimeout: ReturnType<typeof setTimeout> | undefined;

const RECONNECT_DELAY_MS = 5000;
const unregisteredWaWarnings = new Map<string, number>();

const isWhatsappSenderBlocked = (phoneNumber: string, user: any): boolean => {
  if (user?.isBlocked) return true;
  return (unregisteredWaWarnings.get(phoneNumber) ?? 0) >= NSFW_MAX_WARNINGS;
};

const handleWhatsappNsfwViolation = async (resolvedJid: string, phoneNumber: string, user: any) => {
  if (user) {
    const result = await recordNsfwWarning(user.telegramId);
    if (result?.isBlocked) {
      await sock.sendMessage(resolvedJid, {
        text: `🚫 Akun kamu telah diblokir otomatis (Telegram & WhatsApp) karena mencapai ${result.warnings}/${result.maxWarnings} peringatan konten tidak pantas. Hubungi admin.`,
      });
      return;
    }
    const warnings = result?.warnings ?? 1;
    const maxWarnings = result?.maxWarnings ?? NSFW_MAX_WARNINGS;
    const remaining = Math.max(1, maxWarnings - warnings);
    await sock.sendMessage(resolvedJid, {
      text: warnings <= 1
        ? "Hayooo, kirim stiker apa 😏"
        : `Hayooo, kirim stiker apa 😏\n\n${remaining}x lagi kirim stiker porno bakal diblokir 🚫`,
    });
    return;
  }

  const nextCount = (unregisteredWaWarnings.get(phoneNumber) ?? 0) + 1;
  unregisteredWaWarnings.set(phoneNumber, nextCount);
  if (nextCount >= NSFW_MAX_WARNINGS) {
    await sock.sendMessage(resolvedJid, {
      text: `🚫 Nomor kamu telah diblokir karena mencapai ${nextCount}/${NSFW_MAX_WARNINGS} peringatan konten tidak pantas. Hubungi admin.`,
    });
  } else {
    const remaining = Math.max(1, NSFW_MAX_WARNINGS - nextCount);
    await sock.sendMessage(resolvedJid, {
      text: nextCount <= 1
        ? "Hayooo, kirim stiker apa 😏"
        : `Hayooo, kirim stiker apa 😏\n\n${remaining}x lagi kirim stiker porno bakal diblokir 🚫`,
    });
  }
};

const getMessageText = (message: proto.IMessage | null | undefined): string => {
  let currentMessage: any = message;
  for (let depth = 0; currentMessage && depth < 5; depth += 1) {
    const text =
      currentMessage.conversation ||
      currentMessage.extendedTextMessage?.text;
    if (typeof text === "string") return text;

    currentMessage =
      currentMessage.ephemeralMessage?.message ||
      currentMessage.viewOnceMessage?.message ||
      currentMessage.viewOnceMessageV2?.message ||
      currentMessage.documentWithCaptionMessage?.message ||
      currentMessage.editedMessage?.message;
  }
  return "";
};

const connectToWhatsApp = async () => {
  const { state, saveCreds } = await useMultiFileAuthState("auth_info_baileys");
  const { version, isLatest, error } = await fetchLatestWaWebVersion();
  if (error || !isLatest) {
    const reason = error instanceof Error ? error.message : "Unknown fetch error";
    throw new Error(`Could not fetch the current WhatsApp Web version: ${reason}`);
  }
  console.log(`Using WhatsApp Web version ${version.join(".")}.`);

  sock = makeWASocket({
    version,
    auth: state,
    printQRInTerminal: false,
  });

  sock.ev.on("creds.update", saveCreds);

  sock.ev.on("connection.update", async (update) => {
    const { connection, lastDisconnect, qr } = update;

    if (qr) {
      console.log("📱 Scan this QR code from WhatsApp > Linked devices:");
      qrcode.generate(qr, { small: true });
    }

    if (connection === "open") {
      console.log("✅ Client is ready!");
      whatsappEmitter.emit("whatsappReady");
    }

    if (connection === "close") {
      const disconnectError = lastDisconnect?.error as Boom | undefined;
      const statusCode = disconnectError?.output?.statusCode;
      const shouldReconnect = statusCode !== DisconnectReason.loggedOut;

      console.log(
        `❌ Disconnected. Status: ${statusCode ?? "unknown"}. ` +
          `Reason: ${disconnectError?.message ?? "unknown"}. ` +
          `Reconnecting: ${shouldReconnect}`
      );

      if (shouldReconnect) {
        scheduleReconnect();
      }
    }
  });

  sock.ev.on("messages.upsert", async (m) => {
    try {
      const messages = m.messages;
      for (const msg of messages) {
        if (!msg.message) continue;

        const jid = msg.key.remoteJid as string;

        if (jid.endsWith("@g.us")) continue;

        const resolvedJid = jid.endsWith("@lid")
          ? ((msg.key as any).remoteJidAlt ?? jid)
          : jid;

        const message = msg.message;
        if ((message as any)?.audioStickerMessage) {
          const inner = (message as any).audioStickerMessage?.message?.stickerMessage;
          console.log("[WA audioStickerMessage observed]", {
            isAnimated: inner?.isAnimated,
            width: inner?.width,
            height: inner?.height,
            mimetype: inner?.mimetype,
            fileLength: inner?.fileLength?.toString?.(),
            audioMimetype: inner?.audioMessage?.mimetype,
            audioSeconds: inner?.audioMessage?.seconds,
            audioPtt: inner?.audioMessage?.ptt,
            audioFileLength: inner?.audioMessage?.fileLength?.toString?.(),
            hasWaveform: Boolean(inner?.audioMessage?.waveform?.length),
          });
        }
        const messageText = getMessageText(message).trim();
        const isQrisCommand = messageText.toLowerCase() === "qris";
        if (isQrisCommand) {
          console.log(
            `QRIS message observed: type=${m.type}, fromMe=${Boolean(msg.key.fromMe)}, destination=${resolvedJid}.`
          );
        }

        if (msg.key.fromMe) {
          if (isQrisCommand) {
            console.log(`Perintah QRIS terdeteksi untuk tujuan ${resolvedJid}.`);
            const qrisImage = await getBusinessQris();
            if (!qrisImage) {
              console.warn("QRIS belum didaftarkan melalui Telegram superadmin.");
              await sock.sendMessage(resolvedJid, {
                text: "QRIS bisnis belum tersedia. Daftarkan gambar melalui Telegram dengan /setqris.",
              });
            } else {
              await sock.sendMessage(resolvedJid, {
                image: qrisImage,
                // caption: "QRIS pembayaran",
              });
              console.log(`Gambar QRIS bisnis terkirim ke ${resolvedJid}.`);
            }
          }
          continue;
        }

        if (resolvedJid.endsWith("@lid")) continue;

        const imageMsg =
          (message as any).imageMessage || (message as any).documentMessage;

        const caption =
          imageMsg?.caption
            || (message?.conversation as any)
            || (message?.extendedTextMessage?.text as any);

        if (imageMsg && caption) {
          const trimmed = String(caption).trim();

          if (trimmed === ".sticker" || trimmed === ".sticker-t") {
            const phoneNumber = resolvedJid.replace("@s.whatsapp.net", "");
            const stickerUser = await getUserByWhatsappNumber(phoneNumber);
            if (isWhatsappSenderBlocked(phoneNumber, stickerUser)) {
              await sock.sendMessage(resolvedJid, {
                text: "🚫 Akun kamu telah diblokir. Hubungi admin.",
              });
              continue;
            }

            const stream = await downloadContentFromMessage(imageMsg, "image");
            const chunks: Buffer[] = [];
            for await (const chunk of stream) {
              chunks.push(Buffer.from(chunk));
            }
            let buffer: Buffer = Buffer.concat(chunks);

            const nsfwResult = await checkBufferNsfw(buffer, "jpg");
            if (nsfwResult.isNsfw) {
              console.warn(`NSFW WhatsApp sticker blocked from ${resolvedJid}: ${nsfwResult.label}`);
              await handleWhatsappNsfwViolation(resolvedJid, phoneNumber, stickerUser);
              continue;
            }

            if (trimmed === ".sticker-t") {
              try {
                buffer = await makeBackgroundTransparent(buffer);
              } catch (e) {
                console.warn("Failed to make background transparent:", e);
              }
            }

            const hasPremiumAccess = stickerUser
              ? await checkAndResetPremium(stickerUser)
              : false;
            const stickerAuthor = hasPremiumAccess && stickerUser?.stickerPackName
              ? stickerUser.stickerPackName
              : "Created by @SendStickerBot (WhatsApp)";
            const stickerBuffer = await addStickerMetadata(
              buffer,
              STICKER_PACK_NAME,
              stickerAuthor
            );

            await sock.sendMessage(resolvedJid, { sticker: stickerBuffer });
          }
          continue;
        }

        const videoMsg = (message as any).videoMessage;
        const videoCaption = videoMsg?.caption;
        if (videoMsg && videoCaption && String(videoCaption).trim() === ".sticker") {
          const phoneNumber = resolvedJid.replace("@s.whatsapp.net", "");
          const stickerUser = await getUserByWhatsappNumber(phoneNumber);
          if (isWhatsappSenderBlocked(phoneNumber, stickerUser)) {
            await sock.sendMessage(resolvedJid, {
              text: "🚫 Akun kamu telah diblokir. Hubungi admin.",
            });
            continue;
          }

          const videoSeconds = Number(videoMsg.seconds || 0);
          const videoBytes = Number(videoMsg.fileLength || 0);
          if (
            videoSeconds > MAX_VIDEO_STICKER_SECONDS ||
            videoBytes > MAX_VIDEO_STICKER_MB * 1024 * 1024
          ) {
            await sock.sendMessage(resolvedJid, {
              text: `⚠️ Video maksimal ${MAX_VIDEO_STICKER_SECONDS} detik dan ukuran ${MAX_VIDEO_STICKER_MB} MB.`,
            });
            continue;
          }

          const id = `${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
          const videoPath = `/tmp/wa_vid_${id}.mp4`;
          const webpPath = `/tmp/wa_vid_${id}.webp`;
          const soundPath = `/tmp/wa_vid_${id}.ogg`;

          try {
            const stream = await downloadContentFromMessage(videoMsg, "video");
            const chunks: Buffer[] = [];
            for await (const chunk of stream) {
              chunks.push(Buffer.from(chunk));
            }
            await fs.promises.writeFile(videoPath, Buffer.concat(chunks));

            const nsfwResult = await checkVideoNsfw(videoPath);
            if (nsfwResult.isNsfw) {
              console.warn(`NSFW WhatsApp video sticker blocked from ${resolvedJid}: ${nsfwResult.label}`);
              await handleWhatsappNsfwViolation(resolvedJid, phoneNumber, stickerUser);
              continue;
            }

            await convertToWebp(videoPath, 0, webpPath, true);
            const webpDuration = await getWebpDurationSeconds(webpPath);
            const hasSound = await extractAudioToOggOpus(videoPath, soundPath, webpDuration);
            const webpBuffer = await fs.promises.readFile(webpPath);
            const soundBuffer = hasSound && fs.existsSync(soundPath)
              ? await fs.promises.readFile(soundPath)
              : undefined;

            const hasPremiumAccess = stickerUser
              ? await checkAndResetPremium(stickerUser)
              : false;
            const stickerAuthor = hasPremiumAccess && stickerUser?.stickerPackName
              ? stickerUser.stickerPackName
              : "Created by @SendStickerBot (WhatsApp)";
            const stickerBuffer = await addStickerMetadata(
              webpBuffer,
              STICKER_PACK_NAME,
              stickerAuthor
            );

            await sock.sendMessage(resolvedJid, {
              sticker: stickerBuffer,
              width: 512,
              height: 512,
              isAnimated: true,
              ...(soundBuffer ? { sound: soundBuffer } : {}),
            });
          } finally {
            deleteFile(videoPath);
            deleteFile(webpPath);
            deleteFile(soundPath);
          }
          continue;
        }

        const text =
          (message?.conversation as string) ||
          (message?.extendedTextMessage?.text as string);

        if (!text) continue;

        const trimmedText = text.trim();

        if (trimmedText.startsWith(".")) continue;

        const aiConfig = await getAIConfig();
        if (!aiConfig.isWAAIEnabled) continue;

        const phoneNumber = resolvedJid.replace("@s.whatsapp.net", "");
        const user = await getUserByWhatsappNumber(phoneNumber);
        if (!user || user.isBlocked) continue;

        const reply = await askAI(trimmedText, "whatsapp");
        const finalReply = reply?.trim();

        if (!finalReply) continue;

        await sock.sendMessage(resolvedJid, { text: finalReply });
      }
    } catch (error) {
      console.error("Error processing incoming whatsapp message:", error);
    }
  });
};

const scheduleReconnect = () => {
  if (reconnectTimeout) return;

  reconnectTimeout = setTimeout(() => {
    reconnectTimeout = undefined;
    void connectToWhatsApp().catch((error) => {
      console.error("Failed to initialize WhatsApp connection:", error);
      scheduleReconnect();
    });
  }, RECONNECT_DELAY_MS);
};

void connectToWhatsApp().catch((error) => {
  console.error("Failed to initialize WhatsApp connection:", error);
  scheduleReconnect();
});

export { sock as client };
export { whatsappEmitter };