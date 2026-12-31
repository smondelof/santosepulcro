#!/bin/sh
# Prepara dist/procesion/ y dist/procesion.zip: la carpeta que se sube a santosepulcro.com.
set -e
cd "$(dirname "$0")/.."
rm -rf dist/procesion dist/procesion.zip
mkdir -p dist/procesion/api
cp -R web/public/. dist/procesion/
cp php/web/.htaccess dist/procesion/.htaccess
cp -R php/api/lib php/api/.htaccess php/api/index.php php/api/cron.php php/api/config.example.php dist/procesion/api/
(cd dist && zip -qr procesion.zip procesion)
echo "dist/procesion.zip"
