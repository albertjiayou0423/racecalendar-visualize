import { readFile, rename, writeFile } from "node:fs/promises"

const [usagePath, statePath] = process.argv.slice(2)
const expectedTeam = "tangjiayou23-7566s-projects"
const thresholds = [70, 85, 95, 100]

if (!usagePath || !statePath) {
  throw new Error("Usage: node check-vercel-hobby-usage.mjs <usage-json> <state-json>")
}

const usage = JSON.parse(await readFile(usagePath, "utf8"))
if (usage.plan !== "hobby") {
  throw new Error(`Expected Vercel Hobby usage data, received plan: ${usage.plan ?? "unknown"}`)
}

const actualTeam = usage.context ?? usage.contextName
if (actualTeam !== expectedTeam) {
  throw new Error(`Usage response is for unexpected Vercel team: ${actualTeam ?? "unknown"}`)
}

if (!Array.isArray(usage.allowances) || usage.allowances.length === 0) {
  throw new Error("Vercel returned no Hobby allowances; refusing to interpret missing usage as zero")
}

let priorState = { version: 1, metrics: {} }
try {
  priorState = JSON.parse(await readFile(statePath, "utf8"))
  if (priorState.version !== 1 || !priorState.metrics || typeof priorState.metrics !== "object") {
    throw new Error("Unsupported usage alert state format")
  }
} catch (error) {
  if (error?.code !== "ENOENT") throw error
}

const nextState = { version: 1, metrics: { ...priorState.metrics }, updatedAt: new Date().toISOString() }
delete nextState.monitorFailureNotifiedAt
const notices = []
const usageRows = []

for (const allowance of usage.allowances) {
  if (allowance.overage !== "blocked") continue
  const metricId = allowance.metric ?? allowance.product
  const percentUsed = Number(allowance.percentUsed)
  const used = Number(allowance.used)
  const limit = Number(allowance.limit)
  if (!metricId || !Number.isFinite(percentUsed) || !Number.isFinite(used) || !Number.isFinite(limit) || limit <= 0) {
    throw new Error(`Vercel returned an invalid allowance record: ${allowance.name ?? "unnamed allowance"}`)
  }
  const safeName = String(allowance.name ?? metricId).replace(/[|\r\n]/g, " ")
  const unit = allowance.unit ? ` ${allowance.unit}` : ""
  usageRows.push(`| ${safeName} | ${percentUsed.toFixed(1)}% | ${used.toLocaleString("en-US")}${unit} | ${limit.toLocaleString("en-US")}${unit} |`)

  const previous = Number(priorState.metrics[metricId]?.highestThreshold ?? 0)
  const resetAfterDrop = previous > 0 && percentUsed < previous - 15
  const priorThreshold = resetAfterDrop ? 0 : previous
  const crossed = thresholds.filter((threshold) => percentUsed >= threshold && threshold > priorThreshold)
  nextState.metrics[metricId] = {
    highestThreshold: crossed.length ? Math.max(...crossed) : priorThreshold,
    name: allowance.name,
    updatedAt: nextState.updatedAt,
  }

  if (crossed.length) {
    const thresholdLabel = crossed.map((value) => `${value}%`).join("、")
    notices.push(`• ${allowance.name}：${percentUsed.toFixed(1)}%（${used.toLocaleString("en-US")}${unit} / ${limit.toLocaleString("en-US")}${unit}），新跨过 ${thresholdLabel}`)
  }
}

const usageSummary = [
  "Vercel Hobby 最近 30 天用量（仅列出超额后会暂停的额度）",
  "| 资源 | 已用比例 | 已用 | 上限 |",
  "| --- | ---: | ---: | ---: |",
  ...usageRows,
].join("\n")
console.log(usageSummary)
if (process.env.GITHUB_STEP_SUMMARY) {
  const { appendFile } = await import("node:fs/promises")
  await appendFile(process.env.GITHUB_STEP_SUMMARY, `## Vercel Hobby 用量\n\n${usageSummary}\n\n`, "utf8")
}

if (notices.length > 0) {
  const topic = process.env.NTFY_TOPIC
  if (!topic || !/^[A-Za-z0-9_-]+$/.test(topic)) {
    throw new Error("NTFY_TOPIC is missing or has an unsupported format")
  }

  const highestPercent = Math.max(...usage.allowances.map((allowance) => Number(allowance.percentUsed) || 0))
  const body = [
    "Vercel Hobby 用量接近暂停门槛。",
    ...notices,
    highestPercent >= 100
      ? "已达到至少一项免费额度上限；该资源继续超限时可能暂停。"
      : "请打开 Vercel Usage 查看详情；用量数据可能有延迟。",
    "https://vercel.com/dashboard",
  ].join("\n")

  const response = await fetch(`https://ntfy.sh/${topic}`, {
    method: "POST",
    headers: {
      "Content-Type": "text/plain; charset=utf-8",
      Title: "Vercel Hobby quota warning",
      Priority: highestPercent >= 95 ? "high" : "default",
      Tags: "warning",
    },
    body,
    signal: AbortSignal.timeout(10_000),
  })
  if (!response.ok) throw new Error(`ntfy delivery failed with HTTP ${response.status}`)
  console.log(`Sent one ntfy alert for ${notices.length} quota metric(s).`)
} else {
  console.log(`No new quota thresholds crossed across ${usage.allowances.length} pause-sensitive Hobby allowances.`)
}

const temporaryStatePath = `${statePath}.tmp`
await writeFile(temporaryStatePath, `${JSON.stringify(nextState, null, 2)}\n`, "utf8")
await rename(temporaryStatePath, statePath)
