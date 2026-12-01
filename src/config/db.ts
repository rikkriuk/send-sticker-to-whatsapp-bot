import mongoose from "mongoose";

const MONGO_URI = process.env.MONGO_URI;

export const connectDB = async () => {
  if (!MONGO_URI) {
    console.error("❌ MONGO_URI is not configured.");
    process.exit(1);
  }

  try {
    await mongoose.connect(MONGO_URI);
    console.log("✅ Connected to MongoDB");
  } catch (error) {
    const errorName = error instanceof Error ? error.name : "UnknownError";
    const errorCode =
      typeof error === "object" &&
      error !== null &&
      "code" in error &&
      typeof error.code === "string"
        ? error.code
        : undefined;

    if (errorCode === "ERR_INVALID_URL") {
      console.error(
        "❌ MONGO_URI is invalid. Use a complete mongodb:// or mongodb+srv:// URL."
      );
    } else {
      console.error(
        `❌ MongoDB connection failed (${errorName}${errorCode ? `, ${errorCode}` : ""}).`
      );
    }

    process.exit(1);
  }
};
