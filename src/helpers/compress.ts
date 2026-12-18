import fs from "fs";
import ffmpeg from "fluent-ffmpeg";
import { animatedProcessingQueue, staticProcessingQueue } from "./queque";
// eslint-disable-next-line @typescript-eslint/no-var-requires
const { Image: WebpImage } = require("node-webpmux");

const MAX_STATIC_ASSET_SIZE = 900 * 1024;
const MAX_ANIMATED_ASSET_SIZE = 470 * 1024; // batas aman stiker animasi Android (< 500 KB)
const MAX_SOUND_SIZE = 950 * 1024; // <= 1 MB untuk sound sticker WhatsApp
const SOUND_BITRATES = ["64k", "48k", "32k", "24k"];

const animatedSizes = [
   { q: 50, fps: 15 },
   { q: 35, fps: 12 },
   { q: 20, fps: 10 },
   { q: 10, fps: 8 },
];

const animatedTrimmedSizes = [
   { q: 30, fps: 12 },
   { q: 15, fps: 10 },
   { q: 5, fps: 6 },
];

const staticSizes = [
   { q: 80 },
   { q: 50 },
   { q: 20 },
];

const convertToWebp = async (input: string, frameRate: number, output: string, animated = false): Promise<void> => {
   const queue = animated ? animatedProcessingQueue : staticProcessingQueue;

   await queue.add(async () => {
      if (animated) {
         let startIndex = 0;
         if (!input.includes('%')) {
            const inputSize = fs.statSync(input).size;
            if (inputSize > 5 * 1024 * 1024) startIndex = 2;
            else if (inputSize > 2 * 1024 * 1024) startIndex = 1;
         }

         let fitted = false;
         for (const { q, fps } of animatedSizes.slice(startIndex)) {
            const options = [
               "-vcodec", "libwebp_anim",
               "-vf", `scale=512:512:force_original_aspect_ratio=decrease,format=rgba,pad=512:512:(ow-iw)/2:(oh-ih)/2:color=0x00000000,fps=${fps}`,
               "-loop", "0",
               "-preset", "default",
               "-compression_level", "6",
               "-q:v", `${q}`,
               "-an",
               "-t", "00:00:30",
            ];

            await runFfmpeg(input, frameRate, output, options);

            const size = fs.statSync(output).size;
            console.log(`[animated] WebP size q=${q} fps=${fps}: ${size} bytes`);
            if (size <= MAX_ANIMATED_ASSET_SIZE) {
               fitted = true;
               break;
            }
         }

         if (!fitted) {
            for (const { q, fps } of animatedTrimmedSizes) {
               const options = [
                  "-vcodec", "libwebp_anim",
                  "-vf", `scale=512:512:force_original_aspect_ratio=decrease,format=rgba,pad=512:512:(ow-iw)/2:(oh-ih)/2:color=0x00000000,fps=${fps}`,
                  "-loop", "0",
                  "-preset", "default",
                  "-compression_level", "6",
                  "-q:v", `${q}`,
                  "-an",
                  "-t", "00:00:10",
               ];

               await runFfmpeg(input, frameRate, output, options);

               const size = fs.statSync(output).size;
               console.log(`[animated-10s] WebP size q=${q} fps=${fps}: ${size} bytes`);
               if (size <= MAX_ANIMATED_ASSET_SIZE) break;
            }
         }
      } else {
         // Static WebP: gunakan libwebp, bukan libwebp_anim
         for (const { q } of staticSizes) {
            const options = [
               "-vcodec", "libwebp",
               "-vf", "scale=512:512:force_original_aspect_ratio=decrease,format=rgba,pad=512:512:(ow-iw)/2:(oh-ih)/2:color=0x00000000",
               "-compression_level", "6",
               "-q:v", `${q}`,
               "-an",
            ];

            await runFfmpeg(input, 0, output, options);

            const size = fs.statSync(output).size;
            console.log(`[static] WebP size q=${q}: ${size} bytes`);
            if (size <= MAX_STATIC_ASSET_SIZE) break;
         }
      }
   });
};

const runFfmpeg = (input: string, frameRate: number, output: string, options: string[]): Promise<void> => {
   return new Promise<void>((resolve, reject) => {
      let stderr = "";
      const cmd = ffmpeg().input(input);
      if (frameRate > 0) cmd.inputFPS(frameRate);
      cmd
         .outputOptions(options)
         .output(output)
         .on("stderr", (line: string) => { stderr += line + "\n"; })
         .on("end", () => resolve())
         .on("error", (err: Error) => {
            console.error(`[ffmpeg stderr]\n${stderr}`);
            reject(err);
         })
         .run();
   });
};

const getWebpDurationSeconds = async (webpPath: string): Promise<number | undefined> => {
   try {
      const img = new WebpImage();
      await img.load(webpPath);
      if (!img.frames || img.frames.length === 0) return undefined;
      const totalMs = img.frames.reduce((sum: number, frame: any) => sum + (Number(frame?.delay) || 0), 0);
      if (totalMs <= 0) return undefined;
      const seconds = Math.min(30, totalMs / 1000);
      console.log(`[animated] WebP duration: ${seconds.toFixed(2)}s (${img.frames.length} frames)`);
      return seconds;
   } catch (err) {
      console.warn("[animated] Failed reading WebP duration:", err);
      return undefined;
   }
};

const extractAudioToOggOpus = async (
   input: string,
   output: string,
   maxSeconds?: number
): Promise<boolean> => {
   const targetSeconds = maxSeconds && maxSeconds > 0 ? Math.min(30, maxSeconds) : 30;
   return staticProcessingQueue.add(async (): Promise<boolean> => {
      for (const bitrate of SOUND_BITRATES) {
         const options = [
            "-map", "0:a:0",
            "-vn",
            "-af", "aresample=async=1:first_pts=0,asetpts=PTS-STARTPTS",
            "-c:a", "libopus",
            "-b:a", bitrate,
            "-ac", "1",
            "-ar", "48000",
            "-f", "ogg",
            "-t", targetSeconds.toFixed(3),
         ];

         try {
            await runFfmpeg(input, 0, output, options);
         } catch (err: any) {
            const msg = String(err?.message || "");
            if (
               msg.includes("does not contain any stream") ||
               msg.includes("Output file does not contain any stream") ||
               msg.includes("Stream map '0:a:0' matches no streams") ||
               msg.includes("matches no streams")
            ) {
               try { if (fs.existsSync(output)) fs.unlinkSync(output); } catch (_) {}
               return false;
            }
            throw err;
         }

         if (fs.existsSync(output)) {
            const size = fs.statSync(output).size;
            console.log(`[sound] Ogg Opus size b=${bitrate}: ${size} bytes`);
            if (size > 0 && size <= MAX_SOUND_SIZE) {
               return true;
            }
         }
      }

      if (fs.existsSync(output)) {
         const size = fs.statSync(output).size;
         if (size > 0 && size <= 1024 * 1024) return true;
         try { fs.unlinkSync(output); } catch (_) {}
      }
      return false;
   });
};

export {
   convertToWebp,
   extractAudioToOggOpus,
   getWebpDurationSeconds,
}