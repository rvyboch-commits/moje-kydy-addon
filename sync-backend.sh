#!/bin/sh
# Copy the backend source of truth (../backend) into the add-on folder,
# so the Home Assistant builder can build the image from this repository.
set -e
cd "$(dirname "$0")"
cp ../backend/server.js ../backend/package.json ../backend/package-lock.json moje-kydy/
echo "Backend files copied to moje-kydy/."
echo "Remember to bump the version in moje-kydy/config.yaml and update moje-kydy/CHANGELOG.md."
