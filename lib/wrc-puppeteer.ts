import { mergeWrcTargets } from "./wrc-targets"
import { prioritizeWrcRallies } from "./wrc-crawl-order"
import { getWrcRequestDiagnostics, type WrcRequestDiagnostics, withWrcRequestBudget, fetchWithinWrcBudget, wrcBudgetExpired, memoizeWrcData } from "./wrc-request-budget"
import { mapSettledWithConcurrency } from "./wrc-concurrency"
import type { RaceEvent, RaceSession } from "./types"
import { zonedWallTimeToUtc } from "./tz"
import { buildWrcEvents, buildWrcLiveTimingUrl, type WrcRallyDef } from "./wrc-data"

// ============ 通用请求头（绕过 Akamai WAF） ============

const WRC_HEADERS = {
  "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36",
  "Accept": "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
  "Accept-Language": "en-US,en;q=0.9",
  "Accept-Encoding": "gzip, deflate",
  "Connection": "keep-alive",
  "Upgrade-Insecure-Requests": "1",
}

const WRC_API_HEADERS = {
  "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36",
  "Accept": "application/json, text/plain, */*",
  "Accept-Language": "en-US,en;q=0.9",
  "Accept-Encoding": "gzip, deflate, br",
  "Origin": "https://www.wrc.com",
  "Referer": "https://www.wrc.com/",
}

// ============ 直接 fetch (主要方案) ============

function fetchDirect(url: string, retries: number = 2): Promise<string | null> {
  return memoizeWrcData(`html:${url}`, () => fetchDirectUncached(url, retries))
}

async function fetchDirectUncached(url: string, retries: number): Promise<string | null> {
  for (let i = 0; i <= retries; i++) {
    if (wrcBudgetExpired()) return null
    try {
      const res = await fetchWithinWrcBudget(url, {
        headers: WRC_HEADERS,
        signal: AbortSignal.timeout(15000),
      })
      if (!res.ok) {
        if (res.status >= 500 && i < retries) {
          console.log(`Direct fetch ${url} returned ${res.status}, retrying...`)
          await new Promise(r => setTimeout(r, 1000 * Math.pow(2, i)))
          continue
        }
        return null
      }
      return await res.text()
    } catch (e) {
      if (i < retries && !wrcBudgetExpired()) {
        console.log(`Direct fetch error for ${url}, retrying...`, e)
        await new Promise(r => setTimeout(r, 1000 * Math.pow(2, i)))
        continue
      }
      console.error(`Direct fetch error for ${url}:`, e)
      return null
    }
  }
  return null
}

// ============ PhantomJsCloud API (fallback) ============

const PHANTOMJS_API_KEY = "a-demo-key-with-low-quota-per-ip-address"

async function fetchRenderedHtml(url: string): Promise<string | null> {
  const requestPayload = {
    url,
    renderType: "html",
    requestSettings: {
      doneWhen: [
        { event: "domReady" },
        { event: "timeout", ms: 8000 },
      ],
      userAgent: "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36",
    },
    renderSettings: {
      viewport: { width: 1280, height: 800 },
    },
  }

  try {
    const apiUrl = `https://phantomjscloud.com/api/browser/v2/${PHANTOMJS_API_KEY}/?request=${encodeURIComponent(JSON.stringify(requestPayload))}`
    const res = await fetchWithinWrcBudget(apiUrl, { signal: AbortSignal.timeout(12000) })

    if (!res.ok) {
      console.error(`PhantomJsCloud failed: ${res.status} for ${url}`)
      return null
    }

    const data = await res.text()
    if (data.includes("Access Denied") || data.includes("Cloudflare")) {
      console.error(`PhantomJsCloud blocked: ${url}`)
      return null
    }
    return data
  } catch (e) {
    console.error(`PhantomJsCloud error for ${url}:`, e)
    return null
  }
}

// ============ 提取 rb3-prerender-data-cache JSON ============

function extractPrerenderCache(html: string): Record<string, any> | null {
  for (const match of html.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script\s*>/gi)) {
    if (!/(?:^|\s)id\s*=\s*(["'])rb3-prerender-data-cache\1(?:\s|$)/i.test(match[1])) continue
    try {
      const parsed = JSON.parse(match[2])
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) return parsed
    } catch (e) {
      console.error("Failed to parse prerender cache JSON:", e)
    }
  }
  return null
}

// ============ 从主页提取行程 URL ============

function normalizeWrcPageUrl(raw: unknown, eventSlug: string): string | null {
  if (typeof raw !== "string") return null
  try {
    const url = new URL(raw, "https://www.wrc.com")
    if (url.origin !== "https://www.wrc.com" || url.username || url.password
      || !url.pathname.startsWith(`/en/events/${eventSlug}/`)) return null
    url.hash = ""
    return url.toString()
  } catch { return null }
}

function extractItineraryUrlFromCache(cacheData: Record<string, any>, eventSlug: string): string | null {
  for (const key of Object.keys(cacheData)) {
    if (key.includes("pageTabs")) {
      const value = cacheData[key]
      const tabs = value?.data?.data?.tabs
      if (Array.isArray(tabs)) {
        for (const tab of tabs) {
          if (tab?.label !== "Itinerary") continue
          const url = normalizeWrcPageUrl(tab.url, eventSlug)
          if (url) return url
        }
      }
    }
  }
  return null
}

/** 从 pageTabs 中提取 Results 页面 URL，用于构造 itinerary 的替代入口 */
function extractResultsItineraryUrl(cacheData: Record<string, any>, eventSlug: string): string | null {
  for (const key of Object.keys(cacheData)) {
    if (key.includes("pageTabs")) {
      const value = cacheData[key]
      const tabs = value?.data?.data?.tabs
      if (Array.isArray(tabs)) {
        for (const tab of tabs) {
          if (tab?.label !== "Results") continue
          const normalized = normalizeWrcPageUrl(tab.url, eventSlug)
          if (!normalized) continue
          const url = new URL(normalized)
          url.searchParams.set("page", "results")
          url.searchParams.set("tab", "itinerary")
          return url.toString()
        }
      }
    }
  }

  // Fallback：基于 eventSlug 推导 results URL
  // e.g. wrc-delfi-rally-estonia-2026 → wrc-rally-estonia-results-2026
  const resultsSlug = deriveResultsSlug(eventSlug)
  if (resultsSlug) {
    return `https://www.wrc.com/en/events/${eventSlug}/${resultsSlug}?page=results&tab=itinerary`
  }

  return null
}

/** 根据 eventSlug 推导 results 页面的 slug */
function deriveResultsSlug(eventSlug: string): string | null {
  // 尝试多种已知 pattern：
  // wrc-delfi-rally-estonia-2026 → wrc-rally-estonia-results-2026
  // wrc-secto-rally-finland-2026 → wrc-rally-finland-results-2026
  // wrc-acropolis-rally-greece-2026 → wrc-acropolis-rally-greece-results-2026
  const yearMatch = eventSlug.match(/-(\d{4})$/)
  if (!yearMatch) return null
  const year = yearMatch[1]
  const base = eventSlug.replace(/-\d{4}$/, "")
  return `${base}-results-${year}`
}

// ============ 日期解析 ============

const MONTH_MAP: Record<string, number> = {
  January: 1, February: 2, March: 3, April: 4, May: 5, June: 6,
  July: 7, August: 8, September: 9, October: 10, November: 11, December: 12,
}

function parseDateText(dateText: string, fallbackDate: string): [number, number, number] {
  const iso = dateText.trim().match(/^(\d{4})-(\d{2})-(\d{2})$/)
  let parsed: [number, number, number] | null = iso
    ? [Number(iso[1]), Number(iso[2]), Number(iso[3])]
    : null
  // WRC sometimes formats dates as `06.05.` (with a final period), so the
  // trailing punctuation must not prevent the day/month from being parsed.
  const numeric = dateText.match(/\b(\d{1,2})\.(\d{1,2})(?:\.(\d{4}))?\.?(?!\d)/)
  if (!parsed && numeric) parsed = [Number(numeric[3] || fallbackDate.slice(0, 4)), Number(numeric[2]), Number(numeric[1])]

  const match = dateText.match(/(?:[A-Za-z]+,?\s+)?(\d{1,2})(?:st|nd|rd|th)?\s+([A-Za-z]+)(?:\s+(\d{4}))?\b/i)
  if (!parsed && match) {
    const month = Object.entries(MONTH_MAP).find(([name]) => name.toLowerCase() === match[2].toLowerCase())?.[1]
    const year = match[3] ? Number(match[3]) : Number(fallbackDate.split("-")[0])
    if (month) parsed = [year, month, Number(match[1])]
  }

  // A few official FAQ entries put the month before the day. One Croatia
  // entry currently has the malformed text "April 202611" (year + day).
  if (!parsed) {
    const monthFirst = dateText.match(/\b([A-Za-z]+)\s+(\d{1,2})(?:\s+(\d{4}))?\b/i)
    const malformedYearFirst = dateText.match(/\b([A-Za-z]+)\s+(20\d{2})(\d{1,2})\b/i)
    const month = Object.entries(MONTH_MAP).find(([name]) => name.toLowerCase() === (monthFirst?.[1] || malformedYearFirst?.[1] || "").toLowerCase())?.[1]
    if (month && malformedYearFirst) parsed = [Number(malformedYearFirst[2]), month, Number(malformedYearFirst[3])]
    else if (month && monthFirst) parsed = [Number(monthFirst[3] || fallbackDate.slice(0, 4)), month, Number(monthFirst[2])]
  }

  if (!parsed) return [NaN, NaN, NaN]

  // The Estonia 2026 official itinerary labels Sunday as "18 July" even
  // though July 18 is Saturday and the rally officially runs through Sunday
  // July 19. Keep this correction limited to that known source typo: weekday
  // labels elsewhere must not rewrite an explicit day/month/year.
  const weekdayText = dateText.match(/\b(Monday|Tuesday|Wednesday|Thursday|Friday|Saturday|Sunday)\b/i)?.[1]
  const isKnownEstoniaItineraryTypo = fallbackDate === "2026-07-16"
    && parsed[0] === 2026
    && parsed[1] === 7
    && parsed[2] === 18
    && weekdayText?.toLowerCase() === "sunday"
  if (weekdayText && isKnownEstoniaItineraryTypo) {
    const weekday = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"]
      .findIndex(name => name.toLowerCase() === weekdayText.toLowerCase())
    const actual = new Date(Date.UTC(parsed[0], parsed[1] - 1, parsed[2])).getUTCDay()
    const delta = (weekday - actual + 7) % 7
    if (delta === 1) parsed[2] += 1
    else if (delta === 6) parsed[2] -= 1
  }

  return parsed
}

function itineraryDateBelongsToRally(date: [number, number, number], startDate: string): boolean {
  if (!date.every(Number.isFinite)) return false
  if (date[0] === Number(startDate.slice(0, 4))) return true
  const distance = Math.abs(Date.UTC(date[0], date[1] - 1, date[2]) - Date.parse(`${startDate}T00:00:00Z`))
  return Number.isFinite(distance) && distance <= 7 * 86400000
}

function itineraryUtcOffset(title: string): number | undefined {
  const match = title.match(/\b(?:UTC|GMT)(?:\s*([+-])\s*(\d{1,2})(?::(\d{2}))?)?\b/i)
  if (!match) return undefined
  const hours = Number(match[2] || 0), minutes = Number(match[3] || 0)
  if (hours > 14 || minutes > 59 || hours === 14 && minutes > 0) return NaN
  return (hours * 60 + minutes) * (match[1] === "-" ? -1 : 1)
}

// ============ 从行程页面解析 FAQ 数据 ============

interface ItineraryDay {
  utcOffsetMinutes?: number
  date: [number, number, number]
  stages: { time: string; name: string; isPowerStage: boolean }[]
}

function stripScriptsAndStyles(html: string): string {
  return html
    .replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, "")
    .replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi, "")
}

function parseItineraryFromHtml(html: string, fallbackDate: string): ItineraryDay[] | null {
  // 先移除 script/style，避免 JSON / CSS 中的 `xx:xx` 被误识别为赛段时间
  const cleanHtml = stripScriptsAndStyles(html)
  const daySections: ItineraryDay[] = []
  
  const dayPattern = /<div[^>]*class="[^"]*(?:day|date)[^"]*"[^>]*>([\s\S]*?)<\/div>/gi
  let dayMatch
  
  while ((dayMatch = dayPattern.exec(cleanHtml)) !== null) {
    const dayContent = dayMatch[1]
    
    const dateTextMatch = dayContent.match(/(?:[A-Za-z]+,?\s+)?\d{1,2}(?:st|nd|rd|th)?\s+[A-Za-z]+(?:\s+\d{4})?\b/i)
    if (!dateTextMatch) continue
    
    const date = parseDateText(dateTextMatch[0], fallbackDate)
    if (!itineraryDateBelongsToRally(date, fallbackDate)) continue
    
    const stages: { time: string; name: string; isPowerStage: boolean }[] = []
    
    const stagePattern = /cosmos-text[^>]*>(\d{1,2}:\d{2}):\s*(.+?)<\/cosmos-text>/gi
    let stageMatch
    
    while ((stageMatch = stagePattern.exec(dayContent)) !== null) {
      const time = stageMatch[1].padStart(5, "0")
      const name = stageMatch[2].trim()
      const isPowerStage = name.toLowerCase().includes("power stage") || name.toLowerCase().includes("wolf power")
      stages.push({ time, name, isPowerStage })
    }
    
    if (stages.length === 0) {
      const altStagePattern = />(\d{1,2}:\d{2}):\s*([^<]+)</g
      while ((stageMatch = altStagePattern.exec(dayContent)) !== null) {
        const time = stageMatch[1].padStart(5, "0")
        const name = stageMatch[2].trim()
        const isPowerStage = name.toLowerCase().includes("power stage") || name.toLowerCase().includes("wolf power")
        stages.push({ time, name, isPowerStage })
      }
    }
    
    if (stages.length > 0) {
      daySections.push({ date, stages, utcOffsetMinutes: itineraryUtcOffset(dayContent) })
    }
  }
  
  if (daySections.length > 0) {
    console.log(`Parsed ${daySections.length} days from HTML`)
    return daySections
  }
  
  console.error("No itinerary data found in HTML")
  return null
}

function parseItineraryFromCache(cacheData: Record<string, any>, fallbackDate: string): ItineraryDay[] | null {
  for (const value of Object.values(cacheData)) {
    const items = value?.data?.data?.items
    if (!Array.isArray(items)) continue
    const days = parseItineraryItems(items, fallbackDate)
    if (days) return days
  }
  console.error("No itinerary FAQ found in prerender cache")
  return null
}

/** Both official HTML cache and Feed use the same FAQ validation rules. */
function parseItineraryItems(items: any[], fallbackDate: string): ItineraryDay[] | null {
  for (const item of items) {
    if (item?.type !== "faq") continue

    const title = typeof item.title === "string" ? item.title : ""
    if (!title.toLowerCase().includes("itinerary") && !title.includes("UTC") && !title.includes("Version")) continue

    const elements = item.elements
    if (!Array.isArray(elements)) continue

    const days: ItineraryDay[] = []

    for (const element of elements) {
      const question = element?.question
      const answer = element?.answer

      if (!Array.isArray(question) || !Array.isArray(answer)) continue

      const dateText = question.find((q: any) => q?.variant === "text" && typeof q.text === "string")?.text || ""
      const date = parseDateText(dateText, fallbackDate)
      if (!itineraryDateBelongsToRally(date, fallbackDate)) continue

      const stages: { time: string; name: string; isPowerStage: boolean }[] = []

      for (const ans of answer) {
        if (ans?.type !== "list" || !Array.isArray(ans.items)) continue

        for (const listItem of ans.items) {
          if (!Array.isArray(listItem?.elements)) continue
          for (const el of listItem.elements) {
            if (el?.variant !== "text" || typeof el.text !== "string") continue
            const text = el.text || ""

            const stageMatch = text.match(/^(\d{1,2}:\d{2}):\s*(.+)$/)
            if (!stageMatch) continue

            const time = stageMatch[1].padStart(5, "0")
            const name = stageMatch[2].trim()
            const isPowerStage = name.toLowerCase().includes("power stage") || name.toLowerCase().includes("wolf power")

            stages.push({ time, name, isPowerStage })
          }
        }
      }

      if (stages.length > 0) {
        days.push({ date, stages, utcOffsetMinutes: itineraryUtcOffset(title) })
      }
    }

    if (days.length > 0 && convertDaysToSessions(days, "UTC", "validation").length > 0) return days
  }
  return null
}

// ============ ocblacktop API (第四层 fallback) ============

const OCBLACKTOP_API_KEY = process.env.OCBLACKTOP_API_KEY
const OCBLACKTOP_BASE = "https://api.ocblacktop.com"

async function fetchOcblacktop<T = any>(path: string): Promise<T | null> {
  if (!OCBLACKTOP_API_KEY) return null
  try {
    const res = await fetchWithinWrcBudget(`${OCBLACKTOP_BASE}${path}`, {
      headers: {
        "X-API-Key": OCBLACKTOP_API_KEY,
        "Accept": "application/json",
      },
      // Bound third-party requests independently of the function execution duration.
      signal: AbortSignal.timeout(8000),
    })
    if (!res.ok) {
      console.error(`ocblacktop ${path} failed: ${res.status}`)
      return null
    }
    return (await res.json()) as T
  } catch (e) {
    console.error(`ocblacktop ${path} error:`, e)
    return null
  }
}

function pickString(obj: any, ...keys: string[]): string | undefined {
  for (const key of keys) {
    const v = obj?.[key]
    if (typeof v === "string" && v) return v
  }
  return undefined
}

function pickDateField(obj: any, ...keys: string[]): string | undefined {
  for (const key of keys) {
    const v = obj?.[key]
    if (typeof v === "string" && v) return v
    if (v instanceof Date) return v.toISOString()
  }
  return undefined
}

function normalizeName(name: string): string {
  return name.normalize("NFKD").replace(/[\u0300-\u036f]/g, "").toLowerCase().replace(/[^a-z0-9]/g, " ").replace(/\s+/g, " ").trim()
}

function rallyNameMatches(a: string, b: string): boolean {
  const na = normalizeName(a), nb = normalizeName(b)
  if (!na || !nb) return false
  const ignored = new Set(["wrc", "rally", "rallye", "rallying", "world", "championship", "the", "de", "del", "of"])
  const tokens = (name: string) => new Set(name.split(" ").filter(word => word.length > 2 && !ignored.has(word) && !/^\d+$/.test(word)))
  const sa = tokens(na), sb = tokens(nb)
  if (!sa.size || !sb.size) return false
  return [...sa].some(word => sb.has(word))
}

interface OcblacktopRallySummary {
  id?: string
  name?: string
  dateStart?: string
  dateEnd?: string
  startDate?: string
  endDate?: string
  timeZone?: string
  timezone?: string
  location?: { name?: string; country?: { name?: string; twoCode?: string; threeCode?: string } }
}

interface OcblacktopStage {
  name?: string
  title?: string
  scheduledStart?: string
  scheduledStartTime?: string
  scheduledStartTimeUtc?: string
  startTime?: string
  date?: string
  time?: string
  isPowerStage?: boolean
  powerStage?: boolean
  distanceKm?: number
}

async function fetchOcblacktopRallies(): Promise<OcblacktopRallySummary[] | null> {
  const res = await fetchOcblacktop<{ data?: OcblacktopRallySummary[] }>("/v1/wrc/rallies?limit=50")
  if (!res?.data || !Array.isArray(res.data)) return null
  return res.data
}

async function fetchOcblacktopRallyDetail(rallyId: string): Promise<any | null> {
  return fetchOcblacktop(`/v1/wrc/rallies/${rallyId}`)
}

function parseStageTime(stage: OcblacktopStage, rallyTz: string): { utc: string; isMain: boolean } | null {
  const name = pickString(stage, "name", "title") ?? "赛段"
  const isMain = !!(stage?.isPowerStage ?? stage?.powerStage ?? name.toLowerCase().includes("power stage"))

  const parse = (text: string, assumeUtc: boolean): string | null => {
    const m = text.match(/^(\d{4})-(\d{2})-(\d{2})T(\d{1,2}):(\d{2})(?::(\d{2})(?:\.(\d{1,3}))?)?(Z|[+-]\d{2}:\d{2})?$/i)
    if (!m) return null
    const [y, month, day, hour, minute, second] = m.slice(1, 7).map(value => Number(value || 0))
    const date = new Date(Date.UTC(y, month - 1, day))
    if (date.getUTCFullYear() !== y || date.getUTCMonth() !== month - 1 || date.getUTCDate() !== day
      || hour > 23 || minute > 59 || second > 59) return null
    const fraction = Number((m[7] || "").padEnd(3, "0"))
    try {
      if (m[8] || assumeUtc) {
        let offsetMinutes = 0
        if (m[8] && m[8].toUpperCase() !== "Z") {
          const offsetHour = Number(m[8].slice(1, 3))
          const offsetMinute = Number(m[8].slice(4, 6))
          if (offsetHour > 14 || offsetMinute > 59 || (offsetHour === 14 && offsetMinute !== 0)) return null
          offsetMinutes = (offsetHour * 60 + offsetMinute) * (m[8][0] === "-" ? -1 : 1)
        }
        return new Date(Date.UTC(y, month - 1, day, hour, minute, second, fraction) - offsetMinutes * 60000).toISOString()
      }
      return new Date(zonedWallTimeToUtc(y, month, day, hour, minute, rallyTz).getTime() + second * 1000 + fraction).toISOString()
    } catch { return null }
  }
  const explicitUtc = pickDateField(stage, "scheduledStartTimeUtc")
  if (explicitUtc) {
    const utc = parse(explicitUtc, true)
    if (utc) return { utc, isMain }
  }
  const timestamp = pickDateField(stage, "scheduledStart", "scheduledStartTime", "startTime")
  if (timestamp) {
    const utc = parse(timestamp, false)
    if (utc) return { utc, isMain }
  }
  const dateStr = pickDateField(stage, "date")
  const timeStr = pickString(stage, "time")
  if (dateStr && timeStr && /^\d{4}-\d{2}-\d{2}$/.test(dateStr)) {
    const utc = parse(`${dateStr}T${timeStr}`, false)
    if (utc) return { utc, isMain }
  }

  return null
}

function convertOcblacktopStages(detail: any, rallyTz: string): RaceSession[] | null {
  if (!detail || typeof detail !== "object") return null

  // 详情可能直接是对象，也可能包在 data 里
  const payload = detail.data ?? detail

  // 尝试多个可能的 stage 容器字段
  const stageContainers = [
    payload?.stages,
    payload?.schedule,
    payload?.events,
    payload?.itinerary,
    payload?.stageSchedule,
  ].filter(Boolean)

  let rawStages: any[] = []
  for (const container of stageContainers) {
    const arr = Array.isArray(container) ? container : container?.items ?? container?.stages ?? container?.events
    if (Array.isArray(arr) && arr.length > 0) {
      rawStages = arr
      break
    }
  }

  if (rawStages.length === 0) return null

  const sessions: RaceSession[] = []
  for (const stage of rawStages) {
    const parsed = parseStageTime(stage, rallyTz)
    if (!parsed) continue
    const name = pickString(stage, "name", "title") ?? "赛段"
    sessions.push({
      name,
      utc: parsed.utc,
      isMain: parsed.isMain,
    })
  }

  sessions.sort((a, b) => a.utc.localeCompare(b.utc))
  return sessions.length > 0 ? sessions : null
}

async function tryOcblacktopFallback(
  rally: WrcRally,
  ocblacktopRallies: OcblacktopRallySummary[] | null,
): Promise<RaceSession[] | null> {
  if (!ocblacktopRallies || ocblacktopRallies.length === 0) return null

  const matches = ocblacktopRallies.filter((r) => {
    const candidate = pickString(r, "name")
    if (!candidate || !rallyNameMatches(candidate, rally.eventSlug || rally.name)) return false
    const namedYear = candidate.match(/\b(20\d{2})\b/)?.[1]
    const rallyYear = rally.startDate.slice(0, 4)
    if (namedYear && namedYear !== rallyYear) return false
    const candidateDate = pickDateField(r, "dateStart", "startDate")
    if (candidateDate) {
      const difference = Math.abs(Date.parse(candidateDate) - Date.parse(rally.startDate))
      if (!Number.isFinite(difference) || difference > 7 * 86400000) return false
    }
    return true
  })

  const match = matches.length === 1 ? matches[0] : null
  if (!match?.id) {
    console.log(`ocblacktop: no name match for ${rally.name}`)
    return null
  }

  const detail = await fetchOcblacktopRallyDetail(match.id)
  if (!detail) return null

  const tz = pickString(match, "timeZone", "timezone") ?? rally.tz
  const sessions = convertOcblacktopStages(detail, tz)
  if (sessions && sessions.length > 0) {
    console.log(`ocblacktop success: ${rally.name} (${sessions.length} sessions)`)
  }
  return sessions
}

// ============ 直接调用 WRC Feed API (最可靠的方案) ============

function fetchItineraryFromFeedApi(uriSlug: string, startDate: string): Promise<ItineraryDay[] | null> {
  return memoizeWrcData(`feed:${uriSlug}:${startDate}`, () => fetchItineraryFromFeedApiUncached(uriSlug, startDate))
}

async function fetchItineraryFromFeedApiUncached(uriSlug: string, startDate: string): Promise<ItineraryDay[] | null> {
  const feedUrl = `https://www.wrc.com/v3/api/graphql/v1/v3/feed/en-INT?disableUsageRestrictions=true&filter[type]=event-details&filter[uriSlug]=${encodeURIComponent(uriSlug)}&page[limit]=1&rb3Locale=en&rb3Schema=v1:inlineContent`
  console.log(`WRC: calling feed API: ${feedUrl.substring(0, 120)}...`)

  try {
    const res = await fetchWithinWrcBudget(feedUrl, {
      headers: WRC_API_HEADERS,
      signal: AbortSignal.timeout(15000),
    })

    if (!res.ok) {
      console.error(`WRC feed API returned ${res.status}`)
      return null
    }

    const json = await res.json()
    const items = json?.data?.items
    if (!Array.isArray(items)) {
      console.error("WRC feed API: no items in response")
      return null
    }

    const days = parseItineraryItems(items, startDate)
    if (days) {
      console.log(`WRC feed API: parsed ${days.length} days from FAQ`)
      return days
    }

    console.error("WRC feed API: no itinerary FAQ found")
    return null
  } catch (e) {
    console.error(`WRC feed API error:`, e)
    return null
  }
}

/** 从 prerender cache 中提取 itinerary tab 的 uriSlug */
function extractItineraryUriSlugFromCache(cacheData: Record<string, any>, eventSlug: string): string | null {
  for (const key of Object.keys(cacheData)) {
    if (key.includes("pageTabs")) {
      const value = cacheData[key]
      const tabs = value?.data?.data?.tabs
      if (Array.isArray(tabs)) {
        for (const tab of tabs) {
          if (typeof tab?.label !== "string" || !tab.label.includes("Itinerary")) continue
          const normalized = normalizeWrcPageUrl(tab.url, eventSlug)
          if (!normalized) continue
          const parts = new URL(normalized).pathname.split("/").filter(Boolean)
          const slug = parts[parts.length - 1]
          if (/^[a-z0-9][a-z0-9-]*$/.test(slug)) return slug
        }
      }
    }
  }
  return null
}

// ============ 新方案：WRC Feed API 直接多 slug 尝试 + mainSubPage 补充 ============

/** 通用 JSON API fetch（带完整浏览器头） */
function fetchJsonApi(url: string): Promise<any | null> {
  return memoizeWrcData(`json:${url}`, () => fetchJsonApiUncached(url))
}

async function fetchJsonApiUncached(url: string): Promise<any | null> {
  try {
    const res = await fetchWithinWrcBudget(url, {
      headers: WRC_API_HEADERS,
      signal: AbortSignal.timeout(12000),
    })
    if (!res.ok) {
      console.error(`WRC API ${url.substring(0, 100)} returned ${res.status}`)
      return null
    }
    return await res.json()
  } catch (e) {
    console.error(`WRC API error for ${url.substring(0, 100)}:`, e)
    return null
  }
}

/** 从 mainSubPage 提取赛事关键信息（stages 数量、surface、date 范围） */
interface MainSubPageInfo {
  stagesCount: number | null
  surface: string | null
  dateRange: string | null
  servicePark: string | null
  itineraryStatus: string | null  // "TBC" 或 "Download PDF"
  mapsUrl: string | null
}

async function fetchMainSubPage(itinerarySlug: string): Promise<MainSubPageInfo | null> {
  const url = `https://www.wrc.com/v3/api/graphql/v1/v3/feed/en-INT?disableUsageRestrictions=true&filter[type]=event-details&filter[uriSlug]=${encodeURIComponent(itinerarySlug)}&page[limit]=1&rb3Locale=en&rb3Schema=v1:mainSubPage`
  const json = await fetchJsonApi(url)
  if (!json?.data?.items?.[0]) return null

  const item = json.data.items[0]
  const elements = item.elements || []
  const info: MainSubPageInfo = {
    stagesCount: null,
    surface: null,
    dateRange: null,
    servicePark: null,
    itineraryStatus: null,
    mapsUrl: null,
  }

  for (const el of elements) {
    const label = el.question?.find((q: any) => q.variant === "text")?.text || ""
    const answerText = el.answer?.find((a: any) => a.type === "text")?.text || ""
    const labelLower = label.toLowerCase()

    if (labelLower.includes("stages")) {
      const numMatch = answerText.match(/(\d+)/)
      if (numMatch) info.stagesCount = parseInt(numMatch[1], 10)
    } else if (labelLower.includes("surface")) {
      info.surface = answerText
    } else if (labelLower.includes("date")) {
      info.dateRange = answerText
    } else if (labelLower.includes("service")) {
      info.servicePark = answerText
    } else if (labelLower.includes("itinerary")) {
      info.itineraryStatus = answerText
    } else if (labelLower.includes("map")) {
      const linkAnswer = el.answer?.find((a: any) => a.type === "link")
      if (linkAnswer?.url) info.mapsUrl = linkAnswer.url
    }
  }

  return info
}

/** 从 unifiedEventHero API 获取赛事完整元数据（坐标、日期、logo） */
async function fetchEventHero(eventSlug: string): Promise<{ lat: number; lon: number; startDate: string; endDate: string } | null> {
  const url = `https://www.wrc.com/v3/api/graphql/v1/v3/content/rrn:slug:event-profiles:en-INT:${eventSlug}?rb3Locale=en&rb3Schema=v1:unifiedEventHero`
  const json = await fetchJsonApi(url)
  if (!json?.data) return null
  const d = json.data
  const lat = d.geo?.latitude ?? d.latitude
  const lon = d.geo?.longitude ?? d.longitude
  if (lat == null || lon == null) return null
  return {
    lat,
    lon,
    startDate: d.startDate || d.eventStartDate || "",
    endDate: d.endDate || d.eventEndDate || "",
  }
}

/** 从 iCal API 获取赛事日期范围（带时区） */
async function fetchICalEvent(eventSlug: string): Promise<{ startUtc: string; endUtc: string } | null> {
  const url = `https://www.wrc.com/v3/api/ical/en/events/${eventSlug}.ics`
  try {
    const res = await fetchWithinWrcBudget(url, {
      headers: WRC_API_HEADERS,
      signal: AbortSignal.timeout(10000),
    })
    if (!res.ok) return null
    const text = await res.text()
    // 解析 iCal 中的 DTSTART 和 DTEND
    const startMatch = text.match(/DTSTART[^:]*:(.+)/)
    const endMatch = text.match(/DTEND[^:]*:(.+)/)
    if (!startMatch) return null
    const parseICalDate = (s: string): string | null => {
      // 格式: 20260730T070100Z 或 20260730T070100
      const m = s.match(/(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})Z?/)
      if (!m) return null
      return `${m[1]}-${m[2]}-${m[3]}T${m[4]}:${m[5]}:${m[6]}${s.endsWith("Z") ? "Z" : ""}`
    }
    const startUtc = parseICalDate(startMatch[1].trim())
    const endUtc = endMatch ? parseICalDate(endMatch[1].trim()) : null
    if (!startUtc) return null
    return { startUtc, endUtc: endUtc || startUtc }
  } catch (e) {
    console.error(`WRC iCal error:`, e)
    return null
  }
}

/** 新方案：直接并行尝试多种 itinerary slug 模式调用 Feed API（无需先获取 HTML 页面） */
async function scrapeWrcItineraryV2(eventSlug: string, tz: string, startDate: string): Promise<RaceSession[] | null> {
  console.log(`WRC v2: direct Feed API multi-slug attempt for ${eventSlug}`)

  // 生成多种可能的 itinerary slug 模式
  const slugNoYear = eventSlug.replace(/-\d{4}$/, "")
  const candidateSlugs = [
    `itinerary-${eventSlug}`,
    `itinerary-stages-${slugNoYear}`,
    `itinerary-${slugNoYear}`,
    `itinerary-stages-${eventSlug}`,
    ...(eventSlug.includes("rally-del-paraguay")
      ? [`itinerary-${eventSlug.replace("wrc-rally-del-paraguay", "wrc-ueno-rally-del-paraguay")}`]
      : []),
    ...(eventSlug.includes("delfi-rally-estonia")
      ? [`itinerary-${eventSlug.replace("wrc-delfi-rally-estonia", "wrc-rally-estonia")}`]
      : []),
  ]

  // 并行尝试所有 slug 模式
  const results = await Promise.all(
    candidateSlugs.map(async (slug) => {
      const days = await fetchItineraryFromFeedApi(slug, startDate)
      return { slug, days }
    })
  )

  // 找到第一个成功的结果
  for (const { slug, days } of results) {
    if (days && days.length > 0) {
      console.log(`WRC v2: success with slug "${slug}" (${days.length} days)`)
      const sessions = applyPublishedWrcItineraryCorrections(eventSlug, convertDaysToSessions(days, tz, eventSlug))
      if (sessions.length) return sessions
    }
  }

  console.log(`WRC v2: all slug patterns failed for ${eventSlug}`)

  // 获取 mainSubPage 补充信息（即使 itinerary 未发布也有效）
  const subPageInfo = await fetchMainSubPage(`itinerary-${eventSlug}`)
  if (subPageInfo) {
    console.log(`WRC v2: mainSubPage - stages=${subPageInfo.stagesCount}, surface=${subPageInfo.surface}, itinerary=${subPageInfo.itineraryStatus}`)
  }

  // itinerary 未发布，无法获取具体赛段时间
  return null
}

// ============ 主爬取函数 ============

/** Prefer the structured Feed API, then official HTML and legacy page fallbacks. */
async function scrapeWrcItinerary(eventSlug: string, tz: string, startDate: string): Promise<RaceSession[] | null> {
  // Prefer the official structured Feed API: the rendered page can collapse
  // several itinerary days onto one date when its markup changes.
  const feed = await scrapeWrcItineraryV2(eventSlug, tz, startDate)
  if (feed?.length) return feed

  const primary = await scrapeOfficialItineraryPage(eventSlug, tz, startDate)
  if (primary?.sessions.length) {
    const distinctDays = new Set(primary.sessions.map(session => session.utc.slice(0, 10))).size
    if (primary.sessions.length < 12 || distinctDays > 1) return primary.sessions
    console.warn(`WRC: rejecting likely collapsed itinerary dates for ${eventSlug}`, {
      sessionCount: primary.sessions.length,
      distinctDays,
    })
  }

  return scrapeWrcItineraryLegacy(eventSlug, tz, startDate, primary?.homeHtml)
}

async function scrapeOfficialItineraryPage(eventSlug: string, tz: string, startDate: string): Promise<{ sessions: RaceSession[]; homeHtml: string | null }> {
  const homeUrl = `https://www.wrc.com/en/events/${eventSlug}`
  const homeHtml = await fetchDirect(homeUrl, 0)
  if (!homeHtml) return { sessions: [], homeHtml: null }
  const homeCache = extractPrerenderCache(homeHtml)
  const itineraryUrl = (homeCache && extractItineraryUrlFromCache(homeCache, eventSlug))
    || `${homeUrl}/itinerary-${eventSlug}`
  const html = await fetchDirect(itineraryUrl, 0)
  if (!html) return { sessions: [], homeHtml }
  const cache = extractPrerenderCache(html)
  const days = (cache && parseItineraryFromCache(cache, startDate)) || parseItineraryFromHtml(html, startDate)
  return { sessions: days?.length ? convertDaysToSessions(days, tz, eventSlug) : [], homeHtml }
}

async function scrapeWrcItineraryLegacy(eventSlug: string, tz: string, startDate: string, existingHomeHtml?: string | null): Promise<RaceSession[] | null> {
  // 原有方案作为 fallback
  const homeUrl = `https://www.wrc.com/en/events/${eventSlug}`
  console.log(`WRC: fetching ${homeUrl}`)

  // Step 1: Fetch homepage (try direct, then with _escaped_fragment_ for SSR)
  let homeHtml = existingHomeHtml || await fetchDirect(homeUrl)
  if (!homeHtml || !homeHtml.includes("rb3-prerender-data-cache")) {
    console.log(`WRC: direct fetch no cache, trying _escaped_fragment_ for ${homeUrl}`)
    homeHtml = await fetchDirect(`${homeUrl}?_escaped_fragment_=`)
  }
  if (!homeHtml || !homeHtml.includes("rb3-prerender-data-cache")) {
    console.log(`WRC: still no cache, trying PhantomJsCloud for ${homeUrl}`)
    homeHtml = await fetchRenderedHtml(homeUrl)
  }
  if (!homeHtml) {
    console.error(`WRC: failed to fetch homepage for ${eventSlug}`)
    return null
  }

  const homeCache = extractPrerenderCache(homeHtml)

  // Step 2: 提取 itinerary uriSlug
  let itineraryUriSlug: string | null = null
  if (homeCache) {
    itineraryUriSlug = extractItineraryUriSlugFromCache(homeCache, eventSlug)
  }

  // Fallback: 尝试常见的 slug 模式
  if (!itineraryUriSlug) {
    const slugNoYear = eventSlug.replace(/-\d{4}$/, "")
    itineraryUriSlug = `itinerary-${eventSlug}`
    console.log(`WRC: pageTabs not found, trying fallback uriSlug: ${itineraryUriSlug}`)
    // 也尝试其他模式
    const altSlugs = [
      `itinerary-stages-${slugNoYear}`,
      `itinerary-${slugNoYear}`,
      `itinerary-stages-${eventSlug}`,
    ]
    // 先用第一个尝试，后面会 fallback
    for (const alt of altSlugs) {
      const testDays = await fetchItineraryFromFeedApi(alt, startDate)
      if (testDays && testDays.length > 0) {
        const sessions = convertDaysToSessions(testDays, tz, eventSlug)
        if (sessions.length) return sessions
      }
    }
  } else {
    console.log(`WRC: found itinerary uriSlug: ${itineraryUriSlug}`)
  }

  if (!itineraryUriSlug) {
    console.error(`WRC: no itinerary uriSlug for ${eventSlug}`)
    return null
  }

  // Step 3: 直接调用 WRC Feed API（最可靠）
  let days = await fetchItineraryFromFeedApi(itineraryUriSlug, startDate)

  // Step 4: 如果 Feed API 失败，尝试用 _escaped_fragment_ 获取 SSR 页面
  if (!days || days.length === 0) {
    console.log(`WRC: feed API failed, trying SSR itinerary page`)
    const ssrUrl = `https://www.wrc.com/en/events/${eventSlug}/${itineraryUriSlug}?_escaped_fragment_=`
    const ssrHtml = await fetchDirect(ssrUrl)
    if (ssrHtml && ssrHtml.includes("rb3-prerender-data-cache")) {
      const ssrCache = extractPrerenderCache(ssrHtml)
      if (ssrCache) {
        days = parseItineraryFromCache(ssrCache, startDate)
      }
      if (!days || days.length === 0) {
        days = parseItineraryFromHtml(ssrHtml, startDate)
      }
    }
  }

  // Step 5: 如果还是失败，尝试旧方案（PhantomJsCloud 渲染 itinerary 页面）
  if ((!days || convertDaysToSessions(days, tz, eventSlug).length === 0) && homeCache) {
    console.log(`WRC: SSR failed, trying old approach with itinerary page`)
    const itineraryUrl = extractItineraryUrlFromCache(homeCache, eventSlug)
    const resultsItineraryUrl = extractResultsItineraryUrl(homeCache, eventSlug)
    const urls = [
      itineraryUrl || `https://www.wrc.com/en/events/${eventSlug}/itinerary-${eventSlug}`,
      ...(resultsItineraryUrl ? [resultsItineraryUrl] : []),
    ]

    for (const url of urls) {
      let html = await fetchDirect(url)
      if (!html || !html.includes("rb3-prerender-data-cache")) {
        html = await fetchRenderedHtml(url)
      }
      if (!html) continue

      const cache = extractPrerenderCache(html)
      let parsedDays: ItineraryDay[] | null = null
      if (cache) {
        parsedDays = parseItineraryFromCache(cache, startDate)
      }
      if (!parsedDays || parsedDays.length === 0) {
        parsedDays = parseItineraryFromHtml(html, startDate)
      }
      if (parsedDays && convertDaysToSessions(parsedDays, tz, eventSlug).length > 0) {
        days = parsedDays
        break
      }
    }
  }

  if (!days || days.length === 0) {
    console.error(`WRC: no itinerary data parsed for ${eventSlug}`)
    return null
  }

  return convertDaysToSessions(days, tz, eventSlug)
}

/** 将 ItineraryDay[] 转换为 RaceSession[] */
export function parseClientWrcFeed(json: unknown, event: RaceEvent): RaceEvent[] {
  const items = (json as any)?.data?.items
  if (!Array.isArray(items) || items.length > 100 || !event.eventSlug || !event.sessions.length) throw new Error("WRC 响应无效")
  const fallback = event.sessions[0].utc.slice(0, 10)
  const days = parseItineraryItems(items, fallback)
  if (!days) throw new Error("未找到已确认行程")
  const sessions = convertDaysToSessions(days, event.tz, event.eventSlug)
  if (!sessions.length || sessions.length > 100 || sessions.some(session => session.name.length > 200)) throw new Error("赛段无效")
  return [{ ...event, sessions, tentative: false }]
}

function convertDaysToSessions(days: ItineraryDay[], tz: string, eventSlug: string): RaceSession[] {
  const sessions: RaceSession[] = []

  for (const day of days) {
    if (day.utcOffsetMinutes !== undefined && !Number.isFinite(day.utcOffsetMinutes)) continue
    const [y, m, d] = day.date
    const calendarDate = new Date(Date.UTC(y, m - 1, d))
    if (!Number.isInteger(y) || !Number.isInteger(m) || !Number.isInteger(d)
      || calendarDate.getUTCFullYear() !== y || calendarDate.getUTCMonth() !== m - 1 || calendarDate.getUTCDate() !== d) continue
    for (const stage of day.stages) {
      const [h, min] = stage.time.split(":").map(Number)
      if (!/^\d{1,2}:\d{2}$/.test(stage.time) || !Number.isInteger(h) || !Number.isInteger(min)
        || h < 0 || h > 23 || min < 0 || min > 59 || !stage.name.trim()) continue
      sessions.push({
        name: stage.name,
        utc: (day.utcOffsetMinutes === undefined
          ? zonedWallTimeToUtc(y, m, d, h, min, tz)
          : new Date(Date.UTC(y, m - 1, d, h, min) - day.utcOffsetMinutes * 60000)).toISOString(),
        isMain: stage.isPowerStage,
        tentative: false,
      })
    }
  }

  const unique = sessions.filter((session, i) => sessions.findIndex(other => other.utc === session.utc && other.name === session.name) === i)
  unique.sort((a, b) => a.utc.localeCompare(b.utc))
  console.log(`WRC: parsed ${unique.length} sessions for ${eventSlug}`)
  return unique
}

function applyPublishedWrcItineraryCorrections(eventSlug: string, sessions: RaceSession[]): RaceSession[] {
  // The Paraguay 2026 WRC FAQ omits the shakedown start time and SS3,
  // although the organizer publishes both in its official spectator schedule.
  // Apply only when the surrounding confirmed Friday stages are present.
  if (!/rally-del-paraguay-2026/i.test(eventSlug)) return sessions

  const corrections: RaceSession[] = []
  if (!sessions.some(session => /shakedown/i.test(session.name))) {
    corrections.push({
      name: "Shakedown - Carmen del Paraná",
      utc: "2026-08-27T14:00:00.000Z",
      isMain: false,
      tentative: false,
    })
  }

  const ss2 = sessions.find(session => /\bSS\s*2\b/i.test(session.name))
  const ss4 = sessions.find(session => /\bSSS?\s*4\b/i.test(session.name))
  if (!sessions.some(session => /\bSSS?\s*3\b/i.test(session.name))
    && ss2?.utc.startsWith("2026-08-28")
    && ss4?.utc.startsWith("2026-08-28")) {
    corrections.push({
      name: "SS3 Yerbateras 1",
      utc: "2026-08-28T13:49:00.000Z",
      isMain: false,
      tentative: false,
    })
  }

  return [...sessions, ...corrections].sort((a, b) => a.utc.localeCompare(b.utc))
}

// ============ WRC 赛事列表 ============

interface WrcRally {
  year: number
  round: number
  name: string
  hq: string
  city: string
  country: string
  code: string
  tz: string
  eventSlug: string
  startDate: string
}

const WRC_RALLIES: WrcRally[] = [
  { year: 2026, round: 1, name: "蒙特卡洛拉力赛", hq: "加普（Gap）", city: "普罗旺斯", country: "法国", code: "FR", tz: "Europe/Paris", eventSlug: "wrc-rallye-monte-carlo-2026", startDate: "2026-01-22" },
  { year: 2026, round: 2, name: "瑞典拉力赛", hq: "于默奥（Umeå）", city: "西博滕省", country: "瑞典", code: "SE", tz: "Europe/Stockholm", eventSlug: "wrc-rally-sweden-2026", startDate: "2026-02-12" },
  { year: 2026, round: 3, name: "肯尼亚狩猎拉力赛", hq: "内罗毕", city: "纳库鲁郡", country: "肯尼亚", code: "KE", tz: "Africa/Nairobi", eventSlug: "wrc-safari-rally-kenya-2026", startDate: "2026-03-12" },
  { year: 2026, round: 4, name: "克罗地亚拉力赛", hq: "里耶卡（Rijeka）", city: "滨海高地县", country: "克罗地亚", code: "HR", tz: "Europe/Zagreb", eventSlug: "wrc-croatia-rally-2026", startDate: "2026-04-09" },
  { year: 2026, round: 5, name: "加那利群岛拉力赛", hq: "拉斯帕尔马斯", city: "大加那利岛", country: "西班牙", code: "ES", tz: "Atlantic/Canary", eventSlug: "wrc-rally-islas-canarias-2026", startDate: "2026-04-23" },
  { year: 2026, round: 6, name: "葡萄牙拉力赛", hq: "马托西纽什", city: "波尔图", country: "葡萄牙", code: "PT", tz: "Europe/Lisbon", eventSlug: "wrc-vodafone-rally-de-portugal-2026", startDate: "2026-05-07" },
  { year: 2026, round: 7, name: "日本拉力赛", hq: "丰田市", city: "爱知县", country: "日本", code: "JP", tz: "Asia/Tokyo", eventSlug: "wrc-forum8-rally-japan-2026", startDate: "2026-05-28" },
  { year: 2026, round: 8, name: "希腊卫城拉力赛", hq: "卢特拉基（Loutraki）", city: "科林西亚", country: "希腊", code: "GR", tz: "Europe/Athens", eventSlug: "wrc-eko-acropolis-rally-greece-2026", startDate: "2026-06-25" },
  { year: 2026, round: 9, name: "爱沙尼亚拉力赛", hq: "塔尔图（Tartu）", city: "塔尔图", country: "爱沙尼亚", code: "EE", tz: "Europe/Tallinn", eventSlug: "wrc-delfi-rally-estonia-2026", startDate: "2026-07-16" },
  { year: 2026, round: 10, name: "芬兰拉力赛", hq: "于韦斯屈莱", city: "中芬兰", country: "芬兰", code: "FI", tz: "Europe/Helsinki", eventSlug: "wrc-secto-rally-finland-2026", startDate: "2026-07-30" },
  { year: 2026, round: 11, name: "巴拉圭拉力赛", hq: "恩卡纳西翁", city: "伊塔普阿", country: "巴拉圭", code: "PY", tz: "America/Asuncion", eventSlug: "wrc-rally-del-paraguay-2026", startDate: "2026-08-27" },
  { year: 2026, round: 12, name: "智利拉力赛", hq: "康塞普西翁", city: "比奥比奥", country: "智利", code: "CL", tz: "America/Santiago", eventSlug: "wrc-rally-chile-bio-bio-2026", startDate: "2026-09-10" },
  { year: 2026, round: 13, name: "意大利撒丁岛拉力赛", hq: "阿尔盖罗（Alghero）", city: "撒丁岛", country: "意大利", code: "IT", tz: "Europe/Rome", eventSlug: "wrc-rally-italia-sardegna-2026", startDate: "2026-10-01" },
  // Official 2027 dates are confirmed, but the WRC series API is intermittently
  // inaccessible from serverless hosts. Keep calendar dates available as a fallback;
  // generated stage times remain tentative until the official itinerary is reachable.
  { year: 2027, round: 1, name: "蒙特卡洛拉力赛", hq: "摩纳哥", city: "摩纳哥", country: "摩纳哥", code: "MC", tz: "Europe/Monaco", eventSlug: "wrc-rallye-monte-carlo-2027", startDate: "2027-01-21" },
  { year: 2027, round: 2, name: "瑞典拉力赛", hq: "于默奥（Umeå）", city: "西博滕省", country: "瑞典", code: "SE", tz: "Europe/Stockholm", eventSlug: "wrc-rally-sweden-2027", startDate: "2027-02-18" },
  { year: 2027, round: 3, name: "肯尼亚狩猎拉力赛", hq: "纳瓦沙（Naivasha）", city: "纳库鲁郡", country: "肯尼亚", code: "KE", tz: "Africa/Nairobi", eventSlug: "wrc-safari-rally-kenya-2027", startDate: "2027-03-18" },
  { year: 2027, round: 4, name: "克罗地亚拉力赛", hq: "克罗地亚", city: "克罗地亚", country: "克罗地亚", code: "HR", tz: "Europe/Zagreb", eventSlug: "wrc-croatia-rally-2027", startDate: "2027-04-08" },
  { year: 2027, round: 5, name: "加那利群岛拉力赛", hq: "拉斯帕尔马斯", city: "大加那利岛", country: "西班牙", code: "ES", tz: "Atlantic/Canary", eventSlug: "wrc-rally-islas-canarias-2027", startDate: "2027-05-06" },
  { year: 2027, round: 6, name: "日本拉力赛", hq: "日本", city: "日本", country: "日本", code: "JP", tz: "Asia/Tokyo", eventSlug: "wrc-forum8-rally-japan-2027", startDate: "2027-06-03" },
  { year: 2027, round: 7, name: "希腊卫城拉力赛", hq: "希腊", city: "希腊", country: "希腊", code: "GR", tz: "Europe/Athens", eventSlug: "wrc-eko-acropolis-rally-greece-2027", startDate: "2027-06-24" },
  { year: 2027, round: 8, name: "意大利拉力赛", hq: "罗马", city: "拉齐奥", country: "意大利", code: "IT", tz: "Europe/Rome", eventSlug: "wrc-rally-italia-2027", startDate: "2027-07-08" },
  { year: 2027, round: 9, name: "爱沙尼亚拉力赛", hq: "塔尔图（Tartu）", city: "塔尔图", country: "爱沙尼亚", code: "EE", tz: "Europe/Tallinn", eventSlug: "wrc-delfi-rally-estonia-2027", startDate: "2027-07-22" },
  { year: 2027, round: 10, name: "芬兰拉力赛", hq: "于韦斯屈莱", city: "中芬兰", country: "芬兰", code: "FI", tz: "Europe/Helsinki", eventSlug: "wrc-secto-rally-finland-2027", startDate: "2027-07-29" },
  { year: 2027, round: 11, name: "美国拉力赛", hq: "诺克斯维尔", city: "田纳西州", country: "美国", code: "US", tz: "America/Chicago", eventSlug: "wrc-rally-us-2027", startDate: "2027-08-26" },
  { year: 2027, round: 12, name: "苏格兰拉力赛", hq: "阿伯丁", city: "苏格兰东北部", country: "英国", code: "GB", tz: "Europe/London", eventSlug: "wrc-rally-scotland-2027", startDate: "2027-09-30" },
  { year: 2027, round: 13, name: "巴拉圭拉力赛", hq: "恩卡纳西翁", city: "伊塔普阿", country: "巴拉圭", code: "PY", tz: "America/Asuncion", eventSlug: "wrc-rally-del-paraguay-2027", startDate: "2027-10-21" },
  { year: 2027, round: 14, name: "智利拉力赛", hq: "康塞普西翁", city: "比奥比奥", country: "智利", code: "CL", tz: "America/Santiago", eventSlug: "wrc-rally-chile-bio-bio-2027", startDate: "2027-11-04" },
  { year: 2027, round: 15, name: "沙特阿拉伯拉力赛", hq: "沙特阿拉伯", city: "沙特阿拉伯", country: "沙特阿拉伯", code: "SA", tz: "Asia/Riyadh", eventSlug: "wrc-rally-saudi-arabia-2027", startDate: "2027-11-24" },
]

// 国家到时区映射（用于动态赛历）
const COUNTRY_TZ: Record<string, string> = {
  "Monaco": "Europe/Paris",
  "France": "Europe/Paris",
  "Sweden": "Europe/Stockholm",
  "Kenya": "Africa/Nairobi",
  "Croatia": "Europe/Zagreb",
  "Spain": "Atlantic/Canary",
  "Portugal": "Europe/Lisbon",
  "Japan": "Asia/Tokyo",
  "Greece": "Europe/Athens",
  "Estonia": "Europe/Tallinn",
  "Finland": "Europe/Helsinki",
  "Paraguay": "America/Asuncion",
  "Chile": "America/Santiago",
  "Italy": "Europe/Rome",
  "Saudi Arabia": "Asia/Riyadh",
  "United Kingdom": "Europe/London",
  "United States": "America/Chicago",
}

const WRC_COUNTRY_INFO: Record<string, { country: string; code: string }> = {
  Monaco: { country: "摩纳哥", code: "MC" }, France: { country: "法国", code: "FR" }, Sweden: { country: "瑞典", code: "SE" },
  Kenya: { country: "肯尼亚", code: "KE" }, Croatia: { country: "克罗地亚", code: "HR" }, Spain: { country: "西班牙", code: "ES" },
  Portugal: { country: "葡萄牙", code: "PT" }, Japan: { country: "日本", code: "JP" }, Greece: { country: "希腊", code: "GR" },
  Estonia: { country: "爱沙尼亚", code: "EE" }, Finland: { country: "芬兰", code: "FI" }, Paraguay: { country: "巴拉圭", code: "PY" },
  Chile: { country: "智利", code: "CL" }, Italy: { country: "意大利", code: "IT" }, "Saudi Arabia": { country: "沙特阿拉伯", code: "SA" },
  "United Kingdom": { country: "英国", code: "GB" }, "United States": { country: "美国", code: "US" },
}

function translateWrcEventName(name: string, slug: string): string {
  const translations: Array<[string, string]> = [
    ["rallye-monte-carlo", "蒙特卡洛拉力赛"], ["rally-sweden", "瑞典拉力赛"],
    ["safari-rally-kenya", "肯尼亚狩猎拉力赛"], ["croatia-rally", "克罗地亚拉力赛"],
    ["rally-islas-canarias", "加那利群岛拉力赛"], ["rally-de-portugal", "葡萄牙拉力赛"],
    ["rally-japan", "日本拉力赛"], ["acropolis-rally-greece", "希腊卫城拉力赛"],
    ["rally-estonia", "爱沙尼亚拉力赛"], ["rally-finland", "芬兰拉力赛"],
    ["rally-us", "美国拉力赛"], ["rally-scotland", "苏格兰拉力赛"],
    ["rally-del-paraguay", "巴拉圭拉力赛"], ["rally-chile", "智利拉力赛"],
    ["rally-saudi-arabia", "沙特阿拉伯拉力赛"],
  ]
  return translations.find(([fragment]) => slug.includes(fragment))?.[1] || name
}

const WRC_EVENT_SERIES_ID = "rrn:content:event-series:444b650c-978a-4b2f-bcb6-e11e0b22a42a:en-INT"

/** 从WRC官网 Event Series API 动态获取赛季完整赛历 */
type WrcCalendarTarget = { year: number; round: number; name: string; eventSlug: string; startDate: string; tz: string; country?: string; city?: string }

function findWrcSeriesId(value: unknown, slug: string, depth = 0): string | null {
  if (!value || typeof value !== "object" || depth > 12) return null
  if (Array.isArray(value)) {
    for (const child of value) { const found = findWrcSeriesId(child, slug, depth + 1); if (found) return found }
    return null
  }
  const item = value as Record<string, any>
  if ((item.reference?.uriSlug === slug || item.uriSlug === slug) && typeof (item.reference?.id ?? item.id) === "string") return item.reference?.id ?? item.id
  for (const child of Object.values(item)) { const found = findWrcSeriesId(child, slug, depth + 1); if (found) return found }
  return null
}

async function fetchWrcCalendar(year: number = new Date().getFullYear()): Promise<WrcCalendarTarget[] | null> {
  console.log(`WRC: discovering official ${year} calendar...`)

  let seriesId = year === 2026 ? WRC_EVENT_SERIES_ID : null
  if (!seriesId) {
    const discoveryPages = [
      `https://www.wrc.com/en/event-series/wrc-${year}`,
      `https://www.wrc.com/en/events/wrc-rallye-monte-carlo-${year}`,
    ]
    for (const pageUrl of discoveryPages) {
      const html = await fetchDirect(pageUrl)
      const cache = html ? extractPrerenderCache(html) : null
      seriesId = cache ? findWrcSeriesId(cache, `wrc-${year}`) : null
      if (seriesId) break
    }
  }
  if (!seriesId) return null
  const seriesUrl = `https://www.wrc.com/v3/api/graphql/v1/v3/content/${seriesId}?rb3Locale=en&rb3Schema=v1:card`
  const seriesJson = await fetchJsonApi(seriesUrl)
  const entries = seriesJson?.data?.events
  const eventIds: string[] = Array.isArray(entries)
    ? [...new Set(entries.map((event: any) => event?.id).filter((id: unknown): id is string => typeof id === "string" && id.length > 0))] : []

  if (eventIds.length === 0) {
    console.log("WRC: no events found in series, will use hardcoded list")
    return null
  }

  // 2. 并行获取每个 event 的详细信息
  const eventDetails = await mapSettledWithConcurrency(eventIds, 4, async (id: string) => {
      const cardUrl = `https://www.wrc.com/v3/api/graphql/v1/v3/content/${id}?rb3Locale=en&rb3Schema=v1:card`
      const json = await fetchJsonApi(cardUrl)
      const d = json?.data
      if (!d) return null

      const roundMatch = typeof d.content?.standfirst === "string" ? d.content.standfirst.match(/Round (\d+)/i) : null
      const round = roundMatch ? parseInt(roundMatch[1]) : 0
      const slug = d.reference?.uriSlug
      const startDate = typeof d.event?.startDate === "string" ? d.event.startDate.slice(0, 10) : ""
      const country = d.location?.countryName

      if (!Number.isInteger(round) || round < 1 || typeof slug !== "string" || !/^[a-z0-9][a-z0-9-]*$/.test(slug)
        || !startDate.startsWith(`${year}-`) || !/^\d{4}-\d{2}-\d{2}$/.test(startDate)) return null
      const date = new Date(startDate)
      if (!Number.isFinite(date.getTime()) || date.toISOString().slice(0, 10) !== startDate) return null

      return {
        year,
        round,
        name: translateWrcEventName(typeof d.content?.title === "string" ? d.content.title : slug, slug),
        eventSlug: slug,
        startDate,
        tz: COUNTRY_TZ[country] || "UTC",
        country: typeof country === "string" ? country : undefined,
        city: typeof d.location?.cityName === "string" ? d.location.cityName : undefined,
      }
    })

  const parsed = eventDetails.flatMap(result => result.status === "fulfilled" && result.value ? [result.value] : [])
  const rounds = new Map<number, number>()
  for (const event of parsed) rounds.set(event.round, (rounds.get(event.round) || 0) + 1)
  // Rally Saudi Arabia remains an event in the regional MERC calendar, but the FIA/WRC
  // Promoter removed it from the 2026 WRC season. The WRC event-series feed can still
  // contain the original entry, so keep that cancelled round out of the WRC schedule.
  const valid = parsed.filter(event => rounds.get(event.round) === 1
    && !(year === 2026 && /saudi-arabia/.test(event.eventSlug)))
  valid.sort((a, b) => a.round - b.round)

  if (valid.length === 0) {
    console.log("WRC: failed to parse any events from calendar")
    return null
  }

  console.log(`WRC: calendar fetched, ${valid.length} rallies found`)
  for (const r of valid) {
    console.log(`  R${r.round}: ${r.eventSlug} (${r.startDate})`)
  }

  return valid
}

// ============ 主函数 ============

export function fetchWrc(options?: { allowApiFallback?: boolean }): Promise<{ events: RaceEvent[]; ok: boolean; note?: string; dataSource: "scraped" | "api" | "mixed"; diagnostics?: WrcRequestDiagnostics }> {
  // Leave room for snapshot persistence before the route's 300-second limit.
  return withWrcRequestBudget(180000, () => fetchWrcWithinBudget(options))
}

async function fetchWrcWithinBudget(options?: { allowApiFallback?: boolean }): Promise<{ events: RaceEvent[]; ok: boolean; note?: string; dataSource: "scraped" | "api" | "mixed"; diagnostics?: WrcRequestDiagnostics }> {
  const allowApiFallback = options?.allowApiFallback ?? true
  const currentYear = new Date().getFullYear()
  const targetYears = [currentYear, currentYear + 1, currentYear + 2]
  const calendars = await Promise.all(targetYears.map(year => fetchWrcCalendar(year)))
  const officialCalendarCount = calendars.reduce((count, calendar, index) => count + (calendar?.filter(
    target => target.startDate.slice(0, 4) === String(targetYears[index]),
  ).length || 0), 0)
  const rallies = targetYears.flatMap((year, index) => {
    const local = WRC_RALLIES.filter(rally => (rally.year || Number(rally.startDate.slice(0, 4))) === year)
      .map(rally => ({ ...rally, year }))
    const official = (calendars[index] || []).filter(target => target.startDate.slice(0, 4) === String(year))
    if (local.length) {
      const merged = mergeWrcTargets(local, official)
      return merged.map(rally => {
        const match = official.find(target => target.round === rally.round && target.startDate.slice(0, 4) === String(year))
        return match ? { ...rally, ...match, year, hq: match.city || rally.hq, city: match.city || rally.city,
          country: WRC_COUNTRY_INFO[match.country || ""]?.country || rally.country,
          code: WRC_COUNTRY_INFO[match.country || ""]?.code || rally.code } : rally
      })
    }
    if (official.length) return official.map(target => {
      const countryInfo = WRC_COUNTRY_INFO[target.country || ""]
      return {
        year, round: target.round, name: target.name, hq: target.city || target.country || "待公布地点",
        city: target.city || target.country || "", country: countryInfo?.country || target.country || "",
        code: countryInfo?.code || "", tz: target.tz || "UTC", eventSlug: target.eventSlug, startDate: target.startDate,
      }
    })
    return local
  })
  const localEvents = buildWrcEvents()
  const events = rallies.map(rally => {
    const eventId = `wrc-${rally.year}-${rally.round}`
    const existing = localEvents.find(event => event.id === eventId)
      || (localEvents.some(event => /^wrc-\d{4}-\d+$/.test(event.id)) ? undefined : localEvents.find(event => event.round === rally.round))
    if (existing && existing.eventSlug === rally.eventSlug && !existing.tentative
      && existing.sessions[0]?.utc.startsWith(rally.startDate)) return existing
    const [year, month, day] = rally.startDate.split("-").map(Number)
    const start = new Date(Date.UTC(year, month - 1, day))
    const finish = new Date(start.getTime() + 3 * 86400000)
    const dateTuple = (date: Date): [number, number, number] => [date.getUTCFullYear(), date.getUTCMonth() + 1, date.getUTCDate()]
    const countryToChinese = rally.country
    const def: WrcRallyDef = {
      round: rally.round, name: rally.name, hq: rally.hq, city: rally.city, country: countryToChinese,
      code: rally.code, tz: rally.tz, eventSlug: rally.eventSlug, start: dateTuple(start), finish: dateTuple(finish),
      wikipediaUrl: `https://www.wrc.com/en/events/${rally.eventSlug}`,
    }
    const generatedCandidate = buildWrcEvents([def]).find(event => event.round === rally.round)
    const generated = generatedCandidate ? { ...generatedCandidate, id: eventId, round: rally.round } : {
      ...localEvents[0], id: eventId, round: rally.round, sessions: [], eventSlug: rally.eventSlug,
    }
    return existing ? {
      ...existing,
      id: eventId,
      round: rally.round,
      name: existing.name,
      circuit: `${rally.hq} · 赛事总部`,
      locality: rally.city || existing.locality,
      country: rally.country || existing.country,
      countryCode: rally.code || existing.countryCode,
      tz: rally.tz,
      sessions: generated.sessions,
      eventSlug: rally.eventSlug,
      liveTimingUrl: buildWrcLiveTimingUrl(rally.eventSlug),
      url: `https://www.wrc.com/en/events/${rally.eventSlug}`,
      tentative: true,
    } : generated
  })
  let successCount = 0
  let ocblacktopCount = 0
  const errors: string[] = []
  const prioritizedRallies = prioritizeWrcRallies(rallies)

  console.log(`WRC: scraping ${prioritizedRallies.length} rallies from seasons ${targetYears.join(", ")}, allowApiFallback=${allowApiFallback}`)

  // Fetch the paid/quota-limited index only after an official itinerary fails.
  // A shared promise ensures concurrent failures issue at most one index request.
  let indexPromise: Promise<OcblacktopRallySummary[] | null> | undefined
  const loadThirdPartyIndex = () => {
    if (!OCBLACKTOP_API_KEY || !allowApiFallback) return Promise.resolve(null)
    return indexPromise ??= fetchOcblacktopRallies()
  }

  const firstResults = await mapSettledWithConcurrency(prioritizedRallies, 4, async (rally) => {
    if (wrcBudgetExpired()) return { rally, sessions: null, source: "wrc-official" }
    let sessions = await scrapeWrcItinerary(rally.eventSlug, rally.tz, rally.startDate)
    let source = "wrc-official"
    if (!sessions?.length && rally.year === currentYear) {
      const index = await loadThirdPartyIndex()
      if (index) {
        sessions = await tryOcblacktopFallback(rally, index)
        if (sessions?.length) source = "ocblacktop"
      }
    }
    return { rally, sessions, source }
  })

  // 收集第一轮结果，记录失败的 rally
  const resultMap = new Map<number, { rally: WrcRally; sessions: RaceSession[] | null; source: string }>()

  for (let i = 0; i < firstResults.length; i++) {
    const result = firstResults[i]
    if (result.status === "fulfilled") {
      const { rally, sessions, source } = result.value
      resultMap.set(i, { rally, sessions, source })
    } else {
      console.error(`WRC error: ${result.reason}`)
      const rally = prioritizedRallies[i]
      resultMap.set(i, { rally, sessions: null, source: "wrc-official" })
    }
  }

  // Network helpers already retry transient failures. Do not repeat the entire
  // multi-source chain for unpublished itineraries or deterministic 404s.

  // 应用结果
  for (const [_, { rally, sessions, source }] of resultMap) {
    if (sessions && sessions.length > 0) {
      const index = events.findIndex((e) => e.id === `wrc-${rally.year}-${rally.round}`)
      if (index === -1) {
        errors.push(`${rally.name}（未匹配到赛历轮次 ${rally.round}）`)
        continue
      }
      if (index !== -1) {
        // 同步官方动态 slug 到 eventSlug/liveTimingUrl，避免用旧硬编码 slug 指向 404
        const updatedSlug = rally.eventSlug ?? events[index].eventSlug
        events[index] = {
          ...events[index],
          sessions,
          tz: rally.tz,
          eventSlug: updatedSlug,
          liveTimingUrl: buildWrcLiveTimingUrl(updatedSlug ?? ""),
          url: source === "ocblacktop"
            ? `https://ocblacktop.com`
            : `https://www.wrc.com/en/events/${updatedSlug}`,
          tentative: source === "ocblacktop",
        }
      }
      if (source === "ocblacktop") {
        ocblacktopCount++
      } else {
        successCount++
      }
      console.log(`WRC success (${source}): ${rally.name} (${sessions.length} sessions)`)
    } else {
      errors.push(rally.name)
      console.log(`WRC failed: ${rally.name} (using fallback)`)
    }
  }

  const ok = officialCalendarCount > 0 || successCount > 0 || ocblacktopCount > 0
  
  let dataSource: "scraped" | "api" | "mixed" = "scraped"
  if (ocblacktopCount > 0 && successCount === 0) {
    dataSource = "api"
  } else if (ocblacktopCount > 0 && successCount > 0) {
    dataSource = "mixed"
  }

  const parts: string[] = []
  if (wrcBudgetExpired()) parts.push("抓取达到时间上限，保留已获取结果")
  if (officialCalendarCount > 0) parts.push(`${officialCalendarCount} 场赛事来自官网年度赛历`)
  if (successCount > 0) parts.push(`${successCount} 场官网爬取成功`)
  if (ocblacktopCount > 0) parts.push(`${ocblacktopCount} 场来自 ocblacktop API`)
  const estimatedEvents = events.filter(event => event.tentative || event.sessions.some(session => session.tentative))
  if (estimatedEvents.length > 0) parts.push(`${estimatedEvents.length} 场仍有待确认赛段`)
  if (errors.length > 0) parts.push(`未取得有效数据：${errors.join(", ")}`)
  const note = parts.length > 0 ? parts.join("，") : "所有爬取的赛事均获取成功"

  return { events, ok, note, dataSource, diagnostics: getWrcRequestDiagnostics() }
}
