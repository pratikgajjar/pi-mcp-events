#!/bin/sh
# Run assets/demo-launch.sh to start pi with the local demo fixture.
# PI_BIN selects pi, DEMO_DIR selects its scratch directory, and DEMO_MODEL_PORT sets the port.
set -eu
umask 077
REPO=$(CDPATH= cd -- "$(dirname "$0")/.." && pwd -P)
FIXTURE=$REPO/assets/demo-fixture.mjs
FIX=${DEMO_DIR:-/tmp/pi-mcp-events-demo}
PORT=${DEMO_MODEL_PORT:-18765}
PI=${PI_BIN:-}
if [ -z "$PI" ]; then
  PI=$REPO/node_modules/.bin/pi
  [ -x "$PI" ] || PI=pi
fi
if ! PI=$(command -v "$PI"); then
  echo "demo-launch: pi not found; run npm ci or set PI_BIN" >&2
  exit 1
fi
case "$PI" in
  /*) ;;
  */*) PI=$PWD/$PI ;;
esac

case "$FIX" in
  /*) ;;
  *) FIX=$PWD/$FIX ;;
esac
mkdir -p "$FIX"
FIX=$(CDPATH= cd -- "$FIX" && pwd -P)

# A stale PID may have been reused, so check the command before signaling it.
fixture_running() {
  case "$(ps -ww -p "$1" -o args= 2>/dev/null)" in
    *"/assets/demo-fixture.mjs serve $FIX") return 0 ;;
    *) return 1 ;;
  esac
}

if [ -f "$FIX/serve.pid" ]; then
  old_pid=$(cat "$FIX/serve.pid")
  case "$old_pid" in
    ''|*[!0-9]*) ;;
    *)
      if fixture_running "$old_pid"; then
        kill "$old_pid" 2>/dev/null || :
        tries=0
        while fixture_running "$old_pid"; do
          tries=$((tries + 1))
          if [ "$tries" -ge 50 ]; then
            echo "demo-launch: old fixture did not stop (PID $old_pid)" >&2
            exit 1
          fi
          sleep 0.1
        done
      fi
      ;;
  esac
fi

# Reset the previous recording's state inside the scratch directory.
rm -rf "$FIX/agent" "$FIX/work"
rm -f "$FIX/serve.pid" "$FIX/serve.out" "$FIX/model-ready" "$FIX/streams.jsonl" \
  "$FIX/fixture.log" "$FIX/model-requests.jsonl" "$FIX/emit-deploy" "$FIX/emit-run"
mkdir -p "$FIX/agent" "$FIX/work"

node --input-type=module - "$FIX" "$FIXTURE" "$PORT" <<'EOF'
import { writeFileSync } from "node:fs";
import { join } from "node:path";

const [dir, fixture, port] = process.argv.slice(2);
const writeConfig = (name, config) => writeFileSync(join(dir, "agent", name), JSON.stringify(config) + "\n");
writeConfig("mcp.json", { mcpServers: { ci: { command: "node", args: [fixture, "mcp", dir] } } });
writeConfig("models.json", {
	providers: {
		fixture: {
			baseUrl: `http://127.0.0.1:${port}/v1`,
			api: "openai-completions",
			apiKey: "local-only",
			models: [{ id: "demo-fixture", name: "demo fixture", reasoning: false, contextWindow: 200000, maxTokens: 4096 }],
		},
	},
});
writeConfig("settings.json", { theme: "dark", quietStartup: true });
EOF

# Pi checks for fd at startup. File search is unused in this offline demo.
if ! command -v fd >/dev/null 2>&1 && ! command -v fdfind >/dev/null 2>&1 && [ ! -e "$FIX/agent/bin/fd" ]; then
  mkdir -p "$FIX/agent/bin"
  printf '#!/bin/sh\nexit 0\n' > "$FIX/agent/bin/fd"
  chmod +x "$FIX/agent/bin/fd"
fi

cleanup() {
  kill "$serve_pid" 2>/dev/null || :
  wait "$serve_pid" 2>/dev/null || :
  if [ "$(cat "$FIX/serve.pid" 2>/dev/null || :)" = "$serve_pid" ]; then
    rm -f "$FIX/serve.pid"
  fi
}

DEMO_MODEL_PORT=$PORT node "$FIXTURE" serve "$FIX" >"$FIX/serve.out" 2>&1 &
serve_pid=$!
trap cleanup 0
trap 'exit 129' HUP
trap 'exit 130' INT
trap 'exit 143' TERM
printf '%s\n' "$serve_pid" > "$FIX/serve.pid"

tries=0
while [ ! -f "$FIX/model-ready" ]; do
  tries=$((tries + 1))
  if [ "$tries" -ge 50 ] || ! kill -0 "$serve_pid" 2>/dev/null; then
    cat "$FIX/serve.out" >&2
    echo "demo-launch: the model server failed to start" >&2
    exit 1
  fi
  sleep 0.1
done

cd "$FIX/work"
COLORTERM=truecolor PI_CODING_AGENT_DIR="$FIX/agent" PI_OFFLINE=1 PI_SKIP_VERSION_CHECK=1 \
  "$PI" -e "$REPO/src/index.ts" --no-skills --no-context-files \
  --no-prompt-templates --provider fixture --model demo-fixture --thinking off \
  --system-prompt "You are a helpful assistant. Answer briefly."
