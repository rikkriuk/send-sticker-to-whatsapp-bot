#!/bin/bash
# deploy.sh

echo "🚀 Deploying..."

git pull origin main

echo "📦 Installing dependencies..."
npm install

echo "🔨 Building..."
npm run build

mkdir -p dist/scripts && cp src/scripts/*.py dist/scripts/

echo "♻️ Restarting bot..."
pm2 restart send-sticker-bot

echo "✅ Deploy selesai!"
