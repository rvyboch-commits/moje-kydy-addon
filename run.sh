#!/bin/sh
# Moje kydy backend add-on entrypoint.
# Reads add-on options from /data/options.json (written by Supervisor),
# exports them as environment variables and starts the backend.
# The token is never printed to the log.
set -e

OPTIONS_FILE="/data/options.json"

if [ ! -f "$OPTIONS_FILE" ]; then
  echo "ERROR: $OPTIONS_FILE not found. Set the add-on options first."
  exit 1
fi

# Extract one option value with node (always present in this image).
read_option() {
  node -e '
    const fs = require("fs");
    try {
      const options = JSON.parse(fs.readFileSync(process.argv[1], "utf8"));
      const value = options[process.argv[2]];
      process.stdout.write(value === undefined || value === null ? "" : String(value));
    } catch (_) { process.stdout.write(""); }
  ' "$OPTIONS_FILE" "$1"
}

MCP_TOKEN="$(read_option mcp_token)"
TIME_ZONE="$(read_option time_zone)"

if [ "${#MCP_TOKEN}" -lt 16 ]; then
  echo "ERROR: Option mcp_token is empty or shorter than 16 characters."
  echo "Open the add-on Configuration tab, set the same token as in the"
  echo "Moje kydy app / Render backend, save and start the add-on again."
  exit 1
fi

export MCP_TOKEN
export TIME_ZONE="${TIME_ZONE:-Europe/Bratislava}"
export PORT="${PORT:-3000}"
export DATA_FILE="${DATA_FILE:-/data/data.json}"

mkdir -p "$(dirname "$DATA_FILE")"

echo "Starting Moje kydy backend (port $PORT, data $DATA_FILE, time zone $TIME_ZONE)"
exec node /app/server.js
