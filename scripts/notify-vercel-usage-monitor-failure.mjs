import { readFile, rename, writeFile } from "node:fs/promises"

const [statePath] = process.argv.slice(2)
const topic = process.env.NTFY_TOPIC
const cooldownMs = 6 * 60 * 60 * 1000

if (!statePath) throw new Error("Usage: node notify-vercel-usage-monitor-failure.mjs <state-json>")
if (!topic || !/^[A-Za-z0-9_-]+$/.test(topic)) {
  throw new Error("NTFY_TOPIC is missing or has an unsupported format")
}

let state = { version: 1, metrics: {} }
try {
  state = JSON.parse(await readFile(statePath, "utf8"))
  if (state.version !== 1 || !state.metrics || typeof state.metrics !== "object") {
    throw new Error("Unsupported usage alert state format")
  }
} catch (error) {
  if (error?.code !== "ENOENT") throw error
}

const now = new Date()
const lastAlert = Date.parse(state.monitorFailureNotifiedAt ?? "")
if (Number.isFinite(lastAlert) && now.getTime() - lastAlert < cooldownMs) {
  console.log("Vercel usage retrieval is still failing; the ntfy failure alert is inside its six-hour cooldown.")
  process.exit(0)
}

const response = await fetch(`https://ntfy.sh/${topic}`, {
  method: "POST",
  headers: {
    "Content-Type": "text/plain; charset=utf-8",
    Title: "Vercel usage monitor unavailable",
    Priority: "high",
    Tags: "warning",
  },
  body: [
    "暂时无法读取 Vercel Hobby 配额，当前用量提醒可能延迟。",
    "请查看 GitHub Actions 中的 Vercel Hobby usage monitor 工作流，检查 Vercel token 权限或 Vercel API 状态。",
    "正式站状态：https://race.huosai.ccwu.cc/status",
  ].join("\n"),
  signal: AbortSignal.timeout(10_000),
})
if (!response.ok) throw new Error(`ntfy delivery failed with HTTP ${response.status}`)

const nextState = { ...state, monitorFailureNotifiedAt: now.toISOString() }
const temporaryStatePath = `${statePath}.tmp`
await writeFile(temporaryStatePath, `${JSON.stringify(nextState, null, 2)}\n`, "utf8")
await rename(temporaryStatePath, statePath)
console.log("Sent a throttled ntfy alert because Vercel usage could not be read.")
