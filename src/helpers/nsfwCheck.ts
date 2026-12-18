import { ChildProcessWithoutNullStreams, spawn } from "child_process";
import ffmpeg from "fluent-ffmpeg";
import fs from "fs";
import path from "path";
import PQueue from "p-queue";
import readline from "readline";

export interface NsfwCheckResult {
   isNsfw: boolean;
   label?: string;
   score?: number;
}

export class NsfwStickerError extends Error {
   label?: string;
   score?: number;

   constructor(label?: string, score?: number) {
      super(`NSFW content detected${label ? `: ${label} (${score?.toFixed(2) ?? ""})` : ""}`);
      this.name = "NsfwStickerError";
      this.label = label;
      this.score = score;
   }
}

const MAX_BLOCKED_CACHE_SIZE = 5000;
const REQUEST_TIMEOUT_MS = 30_000;
const WORKER_READY_TIMEOUT_MS = 45_000;

const nsfwQueue = new PQueue({ concurrency: 1 });
const blockedFileUniqueIds = new Set<string>();

let worker: ChildProcessWithoutNullStreams | null = null;
let workerReadyPromise: Promise<boolean> | null = null;
let workerUnavailable = false;
let requestCounter = 0;

const pendingRequests = new Map<
   string,
   {
      resolve: (result: NsfwCheckResult) => void;
      timer: ReturnType<typeof setTimeout>;
   }
>();

const isNsfwCheckEnabled = (): boolean => process.env.NSFW_CHECK_ENABLED !== "false";

const resolveScriptPath = (): string => {
   const primary = path.join(__dirname, "../scripts/nsfw_check.py");
   if (fs.existsSync(primary)) return primary;
   return path.join(__dirname, "../../src/scripts/nsfw_check.py");
};

export const isBlockedSticker = (fileUniqueId?: string): boolean => {
   if (!fileUniqueId || !isNsfwCheckEnabled()) return false;
   return blockedFileUniqueIds.has(fileUniqueId);
};

export const markStickerBlocked = (fileUniqueId?: string): void => {
   if (!fileUniqueId) return;
   if (blockedFileUniqueIds.size >= MAX_BLOCKED_CACHE_SIZE) {
      const oldest = blockedFileUniqueIds.values().next().value;
      if (oldest) blockedFileUniqueIds.delete(oldest);
   }
   blockedFileUniqueIds.add(fileUniqueId);
};

const cleanupPending = (reason: string) => {
   for (const [id, pending] of pendingRequests) {
      clearTimeout(pending.timer);
      pending.resolve({ isNsfw: false });
      pendingRequests.delete(id);
   }
   if (reason) {
      console.warn(`[NSFW] Cleared pending checks: ${reason}`);
   }
};

const ensureWorker = async (): Promise<boolean> => {
   if (!isNsfwCheckEnabled() || workerUnavailable) return false;
   if (worker && workerReadyPromise) return workerReadyPromise;

   workerReadyPromise = new Promise<boolean>((resolve) => {
      const scriptPath = resolveScriptPath();
      if (!fs.existsSync(scriptPath)) {
         console.warn(`[NSFW] Script not found at ${scriptPath}. NSFW check disabled.`);
         workerUnavailable = true;
         resolve(false);
         return;
      }

      const proc = spawn("python3", [scriptPath], { stdio: ["pipe", "pipe", "pipe"] });
      worker = proc;
      let readySettled = false;

      const readyTimer = setTimeout(() => {
         if (!readySettled) {
            readySettled = true;
            console.warn("[NSFW] Worker startup timed out.");
            resolve(false);
         }
      }, WORKER_READY_TIMEOUT_MS);

      const rl = readline.createInterface({ input: proc.stdout });
      rl.on("line", (line) => {
         const trimmed = line.trim();
         if (!trimmed) return;

         try {
            const msg = JSON.parse(trimmed);
            if (msg.ready === true) {
               if (!readySettled) {
                  readySettled = true;
                  clearTimeout(readyTimer);
                  console.log("[NSFW] Detector worker ready.");
                  resolve(true);
               }
               return;
            }

            const reqId = msg.id ? String(msg.id) : "";
            const pending = pendingRequests.get(reqId);
            if (pending) {
               clearTimeout(pending.timer);
               pendingRequests.delete(reqId);
               if (msg.error) {
                  console.warn(`[NSFW] Detection error: ${msg.error}`);
               }
               pending.resolve({
                  isNsfw: Boolean(msg.nsfw),
                  label: msg.label,
                  score: typeof msg.score === "number" ? msg.score : undefined,
               });
            }
         } catch (err) {
            console.warn("[NSFW] Invalid JSON from worker:", trimmed, err);
         }
      });

      proc.stderr.on("data", (chunk) => {
         const text = chunk.toString().trim();
         if (text) console.warn(`[NSFW worker stderr] ${text}`);
      });

      proc.on("error", (err) => {
         console.warn("[NSFW] Failed to spawn python3 worker:", err.message);
         if (!readySettled) {
            readySettled = true;
            clearTimeout(readyTimer);
            resolve(false);
         }
         worker = null;
         workerReadyPromise = null;
         cleanupPending("worker spawn error");
      });

      proc.on("close", (code) => {
         if (code === 2) {
            console.warn("[NSFW] nudenet is not installed in python3. Run 'pip3 install nudenet' to enable NSFW filtering.");
            workerUnavailable = true;
         } else if (code !== 0) {
            console.warn(`[NSFW] Worker exited with code ${code}. Will restart on next request.`);
         }
         if (!readySettled) {
            readySettled = true;
            clearTimeout(readyTimer);
            resolve(false);
         }
         worker = null;
         workerReadyPromise = null;
         cleanupPending(`worker exited (${code})`);
      });
   });

   return workerReadyPromise;
};

const runWorkerCheck = (type: "image" | "dir", targetPath: string): Promise<NsfwCheckResult> => {
   return nsfwQueue.add(async (): Promise<NsfwCheckResult> => {
      const ready = await ensureWorker();
      if (!ready || !worker || !worker.stdin.writable) {
         return { isNsfw: false };
      }

      const id = `nsfw_${++requestCounter}`;
      return new Promise<NsfwCheckResult>((resolve) => {
         const timer = setTimeout(() => {
            pendingRequests.delete(id);
            console.warn(`[NSFW] Check timed out for ${targetPath}`);
            resolve({ isNsfw: false });
         }, REQUEST_TIMEOUT_MS);

         pendingRequests.set(id, { resolve, timer });
         const payload = JSON.stringify({ id, type, path: targetPath }) + "\n";
         worker!.stdin.write(payload, (err) => {
            if (err) {
               clearTimeout(timer);
               pendingRequests.delete(id);
               console.warn("[NSFW] Failed writing to worker stdin:", err.message);
               resolve({ isNsfw: false });
            }
         });
      });
   });
};

export const checkImageNsfw = async (filePath: string): Promise<NsfwCheckResult> => {
   if (!isNsfwCheckEnabled()) return { isNsfw: false };
   return runWorkerCheck("image", filePath);
};

export const checkFramesDirNsfw = async (dirPath: string): Promise<NsfwCheckResult> => {
   if (!isNsfwCheckEnabled()) return { isNsfw: false };
   return runWorkerCheck("dir", dirPath);
};

export const checkBufferNsfw = async (buffer: Buffer, ext = "jpg"): Promise<NsfwCheckResult> => {
   if (!isNsfwCheckEnabled()) return { isNsfw: false };
   const tmpPath = `/tmp/nsfw_buf_${Date.now()}_${Math.random().toString(36).slice(2)}.${ext}`;
   try {
      await fs.promises.writeFile(tmpPath, buffer);
      return await checkImageNsfw(tmpPath);
   } finally {
      try {
         if (fs.existsSync(tmpPath)) await fs.promises.unlink(tmpPath);
      } catch (_) {}
   }
};

const extractVideoFrames = (videoPath: string, outDir: string): Promise<void> => {
   return new Promise((resolve, reject) => {
      ffmpeg(videoPath)
         .outputOptions(["-vf", "fps=1", "-frames:v", "3"])
         .output(path.join(outDir, "frame_%02d.jpg"))
         .on("end", () => resolve())
         .on("error", (err) => reject(err))
         .run();
   });
};

export const checkVideoNsfw = async (videoPath: string): Promise<NsfwCheckResult> => {
   if (!isNsfwCheckEnabled()) return { isNsfw: false };
   const framesDir = `/tmp/nsfw_video_${Date.now()}_${Math.random().toString(36).slice(2)}`;
   try {
      await fs.promises.mkdir(framesDir, { recursive: true });
      await extractVideoFrames(videoPath, framesDir);
      return await checkFramesDirNsfw(framesDir);
   } catch (err) {
      console.warn("[NSFW] Failed extracting video frames:", err);
      return { isNsfw: false };
   } finally {
      try {
         fs.rmSync(framesDir, { recursive: true, force: true });
      } catch (_) {}
   }
};
