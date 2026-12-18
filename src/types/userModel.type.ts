import mongoose from "mongoose";

export type UserRole = "admin" | "user";
export type UserLanguage = "id" | "en";

export interface IUser extends Document {
  _id?: mongoose.Types.ObjectId,
  telegramId: number;
  language?: UserLanguage;
  name: string;
  userName?: string;
  whatsappNumber?: string;
  whatsappNumbers?: string[];
  stickerPackName?: string;
  stickerLimit: number;
  isProcessing: boolean;
  role: UserRole;
  isPremium: boolean;
  stickerLimitResetAt?: Date;
  premiumExpiredAt: Date | null;
  isBlocked: boolean;
  nsfwWarnings?: number;
  referralCount: number;
  isTelegramAIEnabled: boolean;
  isWAAIEnabled: boolean;
  hasReviewed: boolean;
  reviewText: string;
  reviewSubmittedAt?: Date | null;
  reviewUpdatedAt?: Date | null;
  reviewRewardGranted: boolean;
  createdAt?: Date;
  updatedAt?: Date;
}