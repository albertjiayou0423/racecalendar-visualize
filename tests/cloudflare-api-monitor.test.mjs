import test from 'node:test'
import assert from 'node:assert/strict'
import {
  buildTargets,
  checkTarget,
  validateF1LastResult,
  validatePredictionRoster,
} from '../cloudflare/api-monitor/worker.mjs'

test('monitor targets cover the latest F1 result and prediction roster within the request budget', () => {
  const targets = buildTargets(2026, new Date('2026-12-30T12:00:00.000Z'))
  const requestCount = targets.reduce((sum, target) => sum + (target.urls?.length ?? 1), 0)
  const ids = targets.map(({ id }) => id)

  assert.equal(targets.length, 17)
  assert.equal(requestCount, 24)
  assert.equal(new Set(ids).size, ids.length)
  assert.equal(targets.find(({ id }) => id === 'f1-prediction-roster').url,
    'https://race.huosai.ccwu.cc/api/prediction-drivers?season=2026')
  assert.equal(targets.find(({ id }) => id === 'f1-last-result').url,
    'https://race.huosai.ccwu.cc/api/f1-last-result')
})

test('latest F1 result monitor validates the returned race and result rows', () => {
  const valid = {
    MRData: {
      RaceTable: {
        Races: [{
          raceName: 'Example Grand Prix',
          date: '2026-12-06',
          Results: [{
            position: '1',
            points: '25',
            Driver: { driverId: 'driver-one', givenName: 'First', familyName: 'Driver' },
            Constructor: { name: 'Example Racing' },
          }],
        }],
      },
    },
  }

  assert.equal(validateF1LastResult(valid).status, 'up')
  assert.equal(validateF1LastResult({ MRData: { RaceTable: { Races: [] } } }).status, 'down')
  assert.equal(validateF1LastResult({
    MRData: { RaceTable: { Races: [{ ...valid.MRData.RaceTable.Races[0], Results: [{ position: '1' }] }] } },
  }).status, 'down')
})

test('prediction roster monitor validates candidate fields and flags short lists', () => {
  const drivers = Array.from({ length: 10 }, (_, index) => ({
    code: `DR${index}`,
    name: `Driver ${index}`,
    team: 'Example Racing',
  }))

  assert.equal(validatePredictionRoster({ drivers }).status, 'up')
  assert.equal(validatePredictionRoster({ drivers: drivers.slice(0, 3) }).status, 'degraded')
  assert.equal(validatePredictionRoster({ drivers: [{ code: 'DR1', name: 'Driver 1' }] }).status, 'down')
  assert.equal(validatePredictionRoster({ drivers: [] }).status, 'degraded')
})

test('weather monitor accepts its valid schema without an ok envelope', async () => {
  const target = buildTargets(2026, new Date('2026-12-31T02:00:00.000Z'))
    .find(({ id }) => id === 'weather-forecast')
  const originalFetch = globalThis.fetch
  globalThis.fetch = async () => Response.json({
    timezone: 'America/Sao_Paulo',
    source: 'open-meteo',
    daily: Array.from({ length: 7 }, (_, index) => ({
      date: `2026-12-${String(index + 1).padStart(2, '0')}`,
      tempMax: 30,
      tempMin: 20,
      precipitationProbability: 10,
      weatherCode: 2,
      sunrise: '05:00',
      sunset: '18:00',
    })),
  })
  try {
    const check = await checkTarget(target, new Date('2026-12-31T02:00:00.000Z'))
    assert.equal(check.status, 'up')
    assert.match(check.message, /7 天预报字段完整/)
  } finally {
    globalThis.fetch = originalFetch
  }
})

test('weather monitor still rejects an explicit failed ok envelope', async () => {
  const target = buildTargets(2026, new Date('2026-12-31T02:00:00.000Z'))
    .find(({ id }) => id === 'weather-forecast')
  const originalFetch = globalThis.fetch
  globalThis.fetch = async () => Response.json({ ok: false, note: 'upstream unavailable' })
  try {
    const check = await checkTarget(target, new Date('2026-12-31T02:00:00.000Z'))
    assert.equal(check.status, 'down')
  } finally {
    globalThis.fetch = originalFetch
  }
})
