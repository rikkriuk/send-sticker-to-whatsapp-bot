import axios from "axios";
import fs from "fs";
import { sendStickerToWhatsApp } from "../helpers/whatsappHelper";
import { deleteFile } from "../helpers/fileHelper";
import { normalizeLanguage, translate } from "../lang";
import { MediaData } from "../types/media.type";
import { execFile } from "child_process";
import path from "path";
import { promisify } from "util";
import { getUserQueue } from "../helpers/queque";
import { convertToWebp, extractAudioToOggOpus, getWebpDurationSeconds } from "../helpers/compress";
import {
   checkFramesDirNsfw,
   checkImageNsfw,
   checkVideoNsfw,
   isBlockedSticker,
   markStickerBlocked,
   NsfwStickerError,
} from "../helpers/nsfwCheck";

const execFileAsync = promisify(execFile);

const CACHE_DIR = "/tmp/sticker_cache";
const CACHE_MAX_AGE = 7 * 24 * 60 * 60 * 1000; // 7 hari

fs.mkdirSync(CACHE_DIR, { recursive: true });

const pruneCache = () => {
   const now = Date.now();
   try {
      for (const file of fs.readdirSync(CACHE_DIR)) {
         const filePath = `${CACHE_DIR}/${file}`;
         const mtime = fs.statSync(filePath).mtimeMs;
         if (now - mtime > CACHE_MAX_AGE) fs.unlinkSync(filePath);
      }
   } catch (_) {}
};
pruneCache();

const getCachePath = (fileUniqueId: string) => `${CACHE_DIR}/${fileUniqueId}.webp`;
const getSoundCachePath = (fileUniqueId: string) => `${CACHE_DIR}/${fileUniqueId}.ogg`;

const resolveTgsScriptPath = (): string => {
   const primary = path.join(__dirname, "../scripts/tgs2frames.py");
   if (fs.existsSync(primary)) return primary;
   return path.join(__dirname, "../../src/scripts/tgs2frames.py");
};

export const downloadFile = async (mediaData: MediaData, ctx: any) => {
   const queue = getUserQueue(mediaData.user.telegramId);
   return queue.add(async () => {
      const { fileUniqueId, user } = mediaData;
      const dataType = mediaData.fileUrl.split(".");

      if (fileUniqueId && isBlockedSticker(fileUniqueId)) {
         throw new NsfwStickerError();
      }

      // Cache hit: skip FFmpeg
      if (fileUniqueId) {
         const cachePath = getCachePath(fileUniqueId);
         if (fs.existsSync(cachePath)) {
            const soundCachePath = getSoundCachePath(fileUniqueId);
            const hasCachedSound = fs.existsSync(soundCachePath);
            console.log(`Cache hit stiker: ${fileUniqueId}${hasCachedSound ? " (+sound)" : ""}`);
            await sendStickerToWhatsApp(
               {
                  filePath: cachePath,
                  mimeType: "image/webp",
                  user,
                  ...(hasCachedSound ? { soundPath: soundCachePath } : {}),
               },
               ctx
            );
            return;
         }
      }

      try {
         const ext = dataType[dataType.length - 1]?.toLowerCase();
         if (ext === "tgs") {
            await downloadTgsFile(mediaData, ctx);
         } else if (ext === "webm") {
            await downloadWebmFile(mediaData, ctx);
         } else if (mediaData.isVideoFile || ext === "mp4" || ext === "mov" || ext === "mkv") {
            await downloadVideoFile(mediaData, ctx);
         } else {
            await downloadWebpWebmFile(mediaData, ctx, { fileType: "webp", mimeType: "image/webp" });
         }
      } catch (error) {
         if (error instanceof NsfwStickerError) {
            console.warn(`NSFW sticker blocked (user ${user.telegramId}): ${error.message}`);
            throw error;
         }
         await ctx.reply(translate(normalizeLanguage(ctx.state.language), "downloadFailed"), { parse_mode: "Markdown" });
         console.log("Gagal mengunduh file", error);
         throw error;
      }
   });
};

export const downloadTgsFile = async (mediaData: MediaData, ctx: any) => {
   const { user, fileUrl, fileName, downloadPath, fileUniqueId } = mediaData;
   const tgsPath = `${downloadPath}/${fileName}.tgs`;
   const webpPath = `${downloadPath}/${fileName}.webp`;
   const framesDir = `${downloadPath}/${fileName}_frames`;

   try {
      const writer = fs.createWriteStream(tgsPath);
      const response = await axios({ url: fileUrl, method: "GET", responseType: "stream" });
      response.data.pipe(writer);
      await new Promise<void>((resolve, reject) => {
         writer.on("finish", resolve);
         writer.on("error", reject);
      });

      fs.mkdirSync(framesDir, { recursive: true });

      const scriptPath = resolveTgsScriptPath();
      const { stdout } = await execFileAsync("python3", [scriptPath, tgsPath, framesDir]);
      const result = stdout.trim();

      const [, , frStr] = result.split(":");
      const frameRate = parseFloat(frStr) || 60;

      const nsfwResult = await checkFramesDirNsfw(framesDir);
      if (nsfwResult.isNsfw) {
         markStickerBlocked(fileUniqueId);
         throw new NsfwStickerError(nsfwResult.label, nsfwResult.score);
      }

      await convertToWebp(
         `${framesDir}/frame_%04d.png`,
         frameRate,
         webpPath,
         true
      );

      if (fileUniqueId) {
         fs.copyFileSync(webpPath, getCachePath(fileUniqueId));
      }

      const stats = fs.statSync(webpPath);
      console.log("WebP size:", stats.size, "bytes");

      await sendStickerToWhatsApp(
         {
            filePath: webpPath,
            mimeType: "image/webp", user
         },
         ctx
      );
   } catch (error) {
      console.log("Gagal proses tgs file", error);
      throw error;
   } finally {
      deleteFile(tgsPath);
      deleteFile(webpPath);
      try { fs.rmSync(framesDir, { recursive: true }); } catch(_) {}
   }
};

export const downloadWebmFile = async (mediaData: MediaData, ctx: any) => {
   const { user, fileUrl, fileName, downloadPath, fileUniqueId } = mediaData;
   const webmPath = `${downloadPath}/${fileName}.webm`;
   const webpPath = `${downloadPath}/${fileName}.webp`;

   try {
      const writer = fs.createWriteStream(webmPath);
      const response = await axios({ url: fileUrl, method: "GET", responseType: "stream" });
      response.data.pipe(writer);

      await new Promise<void>((resolve, reject) => {
         writer.on("finish", resolve);
         writer.on("error", reject);
      });

      const fileSize = fs.statSync(webmPath).size;
      if (fileSize === 0) {
         throw new Error("Downloaded WebM file is empty");
      }

      const nsfwResult = await checkVideoNsfw(webmPath);
      if (nsfwResult.isNsfw) {
         markStickerBlocked(fileUniqueId);
         throw new NsfwStickerError(nsfwResult.label, nsfwResult.score);
      }

      await convertToWebp(webmPath, 0, webpPath, true);

      if (fileUniqueId) {
         fs.copyFileSync(webpPath, getCachePath(fileUniqueId));
      }

      const stats = fs.statSync(webpPath);
      console.log("WebP size:", stats.size, "bytes");

      await sendStickerToWhatsApp({ filePath: webpPath, mimeType: "image/webp", user }, ctx);
   } catch (error) {
      console.log("Gagal proses webm file", error);
      throw error;
   } finally {
      deleteFile(webmPath);
      deleteFile(webpPath);
   }
};

export const downloadWebpWebmFile = async (
  mediaData: MediaData,
  ctx: any,
  options: { fileType: string; mimeType: string }
) => {
   const { user, fileUrl, fileName, downloadPath, fileUniqueId } = mediaData;
   const { fileType, mimeType } = options;
   const filePath = `${downloadPath}/${fileName}.${fileType}`;
   const outPath = `${downloadPath}/${fileName}_out.webp`;

   try {
      const writer = fs.createWriteStream(filePath);
      const response = await axios({ url: fileUrl, method: "GET", responseType: "stream" });
      response.data.pipe(writer);

      await new Promise<void>((resolve, reject) => {
         writer.on("finish", resolve);
         writer.on("error", reject);
      });

      const nsfwResult = await checkImageNsfw(filePath);
      if (nsfwResult.isNsfw) {
         markStickerBlocked(fileUniqueId);
         throw new NsfwStickerError(nsfwResult.label, nsfwResult.score);
      }

      await convertToWebp(filePath, 30, outPath, false);

      if (fileUniqueId) {
         fs.copyFileSync(outPath, getCachePath(fileUniqueId));
      }

      await sendStickerToWhatsApp({ filePath: outPath, mimeType, user }, ctx);
   } catch (error) {
      console.log("Gagal proses webp/webm file", error);
      throw error;
   } finally {
      deleteFile(filePath);
      deleteFile(outPath);
   }
};

export const downloadVideoFile = async (mediaData: MediaData, ctx: any) => {
   const { user, fileUrl, fileName, downloadPath, fileUniqueId } = mediaData;
   const videoPath = `${downloadPath}/${fileName}.mp4`;
   const webpPath = `${downloadPath}/${fileName}.webp`;
   const soundPath = `${downloadPath}/${fileName}.ogg`;

   try {
      const writer = fs.createWriteStream(videoPath);
      const response = await axios({ url: fileUrl, method: "GET", responseType: "stream" });
      response.data.pipe(writer);

      await new Promise<void>((resolve, reject) => {
         writer.on("finish", resolve);
         writer.on("error", reject);
      });

      const fileSize = fs.statSync(videoPath).size;
      if (fileSize === 0) {
         throw new Error("Downloaded video file is empty");
      }

      const nsfwResult = await checkVideoNsfw(videoPath);
      if (nsfwResult.isNsfw) {
         markStickerBlocked(fileUniqueId);
         throw new NsfwStickerError(nsfwResult.label, nsfwResult.score);
      }

      await convertToWebp(videoPath, 0, webpPath, true);
      const webpDuration = await getWebpDurationSeconds(webpPath);
      const hasSound = await extractAudioToOggOpus(videoPath, soundPath, webpDuration);

      if (fileUniqueId) {
         fs.copyFileSync(webpPath, getCachePath(fileUniqueId));
         if (hasSound && fs.existsSync(soundPath)) {
            fs.copyFileSync(soundPath, getSoundCachePath(fileUniqueId));
         }
      }

      await sendStickerToWhatsApp(
         {
            filePath: webpPath,
            mimeType: "image/webp",
            user,
            ...(hasSound ? { soundPath } : {}),
         },
         ctx
      );
   } catch (error) {
      console.log("Gagal proses video file", error);
      throw error;
   } finally {
      deleteFile(videoPath);
      deleteFile(webpPath);
      deleteFile(soundPath);
   }
};
