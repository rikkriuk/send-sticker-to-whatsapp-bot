import { IUser } from "./userModel.type";

export type MediaData = {
   user: any;
   fileUrl: string;
   fileName: string;
   downloadPath: string;
   fileUniqueId?: string;
   isVideoFile?: boolean;
}