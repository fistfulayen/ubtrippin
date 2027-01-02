#!/bin/sh
# Exercise a built image without secrets, published ports or external networking.
set -eu
cd "$(dirname "$0")/.."
image=${1:?Pass the image ID from docker build --iidfile}
case "$image" in sha256:*) ;; *) echo 'Expected a local image ID' >&2; exit 1 ;; esac
test "$(docker image inspect --format '{{.Id}}' "$image")" = "$image"
test "$(docker image inspect --format '{{.Config.User}}' "$image")" = node
# Only read Compose with fixture values. Execute its health probe inside the isolated container.
health=$(env -i HOME="$HOME" PATH="$PATH" DOCKER_CONFIG="${DOCKER_CONFIG:-$HOME/.docker}" \
  NEXT_PUBLIC_SUPABASE_URL=https://test.example.invalid \
  NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY=fixture-public-key STRIPE_SECRET_KEY=fixture-runtime-only \
  SUPABASE_SECRET_KEY=fixture-backend RESEND_API_KEY=fixture-resend \
  OPENAI_API_KEY=fixture-openai SVIX_WEBHOOK_SECRET=fixture-hook \
  docker compose --env-file /dev/null config --format json | jq -er '
    .services.ubtrippin
    | select(.read_only and .cap_drop == ["ALL"] and .security_opt == ["no-new-privileges:true"])
    | select(.deploy.resources.limits.pids == 128 and (.ports | length) == 1 and .ports[0].host_ip == "127.0.0.1")
    | select((.build.args | keys) == ["NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY", "NEXT_PUBLIC_SUPABASE_URL"])
    | .healthcheck.test
    | select(.[0:3] == ["CMD", "node", "-e"] and length == 4)
    | .[3] | select(type == "string" and length > 0)')
container=$(docker run --detach --rm --pull=never --network none --read-only --cap-drop ALL \
  --security-opt no-new-privileges --pids-limit 128 --memory 512m \
  --tmpfs /tmp:rw,noexec,nosuid,nodev,size=64m \
  -e NEXT_PUBLIC_SUPABASE_URL=https://test.example.invalid \
  -e NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY=fixture-public-key \
  -e STRIPE_SECRET_KEY=fixture-runtime-only \
  "$image")
cleanup() {
  docker stop --time 5 "$container" >/dev/null 2>&1 || true
}
trap cleanup EXIT
trap 'exit 1' INT TERM
docker exec -i "$container" node --input-type=module <<'JS'
import assert from 'node:assert/strict'
import { existsSync, readFileSync } from 'node:fs'
import { spawnSync } from 'node:child_process'
import { setTimeout as sleep } from 'node:timers/promises'

assert.notEqual(process.getuid(), 0)
const status = readFileSync('/proc/self/status', 'utf8')
assert.match(status, /^CapEff:\s*0+$/m)
assert.match(status, /^NoNewPrivs:\s*1$/m)
assert.equal(process.versions.node.split('.')[0], '24')
for (const path of ['.env', '.env.local', '.git', 'node_modules/vitest', '.next/cache']) {
  assert.equal(existsSync(path), false, path)
}
const job = spawnSync('node_modules/.bin/tsx', ['scripts/discover-events.ts'], {
  encoding: 'utf8', timeout: 10000,
})
assert.equal(job.status, 1, job.error?.message)
assert.match(job.stderr, /Usage: .*discover-events\.ts --city/)
console.log('Event job loaded and rejected missing arguments')
const get = (path, method = 'GET') => fetch('http://127.0.0.1:3000' + path, {
  redirect: 'manual', method, signal: AbortSignal.timeout(5000),
})
let response
for (let i = 0; i < 80; i++) {
  try {
    response = await get('/api/health')
    break
  } catch (error) {
    if (error.cause?.code !== 'ECONNREFUSED') throw error
    await sleep(250)
  }
}
assert.equal(response?.status, 200)
assert.equal((await response.json()).status, 'ok')
assert.equal(response.headers.get('x-content-type-options'), 'nosniff')
const trips = await get('/trips')
assert.equal(trips.status, 307)
assert.equal(new URL(trips.headers.get('location'), trips.url).pathname, '/login')
assert.equal((await get('/api/v1/events/refresh', 'POST')).status, 401)
const article = await get('/dispatches/the-origin-story')
assert.equal(article.status, 200)
assert.match(await article.text(), /The Origin Story/)
console.log('Health, headers, login redirect, access denial and dispatch content passed')
JS
docker exec "$container" node -e "$health"
echo 'Compose isolation and health probe passed'
