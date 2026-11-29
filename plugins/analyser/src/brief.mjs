// Сборка «снимка» запуска TestOps: статистика + фильтры (команда / тег тестировщика).
//
// Правила фильтрации — в src/core.mjs и повторяют scan_testops.py:
//   include = (Team ∈ команда И номер ∈ эталон) ИЛИ (тест-кейс имеет тег тестировщика)
// Без тега поведение сводится к фильтру по команде; без команды — ко всему запуску.
//
// Отличие от скилла (сознательное, для панели): если эталона команды нет на диске,
// скилл падает с ошибкой, а плагин фильтрует по одной команде и возвращает warning.
// Полный разбор (классификация, публикация) всё равно делается скиллом в сессии.
import { apiGet, launchUrl, parseLaunchId, testcaseUrl, testopsConfig } from "./api.mjs"
import { skillScript } from "./skill-paths.mjs"
import { readEtalon, testNumber } from "./etalon.mjs"
import { buildTags, verifyTags } from "./tags.mjs"
import { CANON_TEAMS, jobForTeam, MODES, loadTeamJobs, normalizeTeam, resolveTeam, teamOptions } from "./teams.mjs"
import { detectRunKind, etalonCoverage, etalonMismatch, filterResults, compareNumbers, verifyScanCounts, verifyAgainstStatistic, verifyExhaustive } from "./core.mjs"
// Ссылка на страницу Jenkins-джобы команды: нужна в отчёте, который строится
// сразу после «проверить» (реран ещё не запущен, а ссылки на джобы уже есть).
import { jobPageUrl } from "./dispatch.mjs"

const PAGE_SIZE = 100
const MAX_PAGES = 10_000
// Сколько тест-кейсов максимум «обогащаем» командой за один вызов панели.
// Каждый тест-кейс — отдельный GET /api/testcase/{id}/cfv, поэтому панель
// ограничивает объём, а полный проход делает скилл в сессии.
const TEAM_LOOKUP_CONCURRENCY = 8
const TEAM_CACHE_MAX = 20_000
const MESSAGE_LIMIT = 50
const MESSAGE_TRUNCATE = 300

// Кеш «testCaseId -> команда» на процесс сервера: один тест-кейс встречается
// в десятках прогонов, повторно дёргать /cfv незачем.
const teamCache = new Map()

function cacheTeam(key, value) {
  if (teamCache.size >= TEAM_CACHE_MAX) {
    // Простое вытеснение самой старой записи — память не должна расти бесконечно.
    const oldest = teamCache.keys().next().value
    if (oldest !== undefined) teamCache.delete(oldest)
  }
  teamCache.set(key, value)
}

// Команда из названия запуска. Запуски в основном одно-командные
// («DEBUG/TX-T9», «Команды/TACO_QG_QA»): если в названии ровно одна команда —
// её можно присвоить тестам без поля Team. Несколько команд или ноль — null
// (не гадаем в смешанном запуске).
function teamFromLaunchName(name, registry) {
  const tokens = String(name ?? "").split(/[^A-Za-z0-9А-Яа-яЁё-]+/).filter(Boolean)
  const found = new Set()
  for (const tok of tokens) {
    const canon = resolveTeam(tok, registry)
    if (canon) found.add(canon)
  }
  return found.size === 1 ? [...found][0] : null
}

// ── запросы ──────────────────────────────────────────────────────────────────

async function getLaunch(cfg, id) {
  return apiGet(`/api/launch/${id}`, { cfg })
}

// /api/rs/launch/{id}/statistic — независимый агрегат сервера по статусам.
// Проверено на launch 1363380 и 1344527: сумма по статусам == totalElements.
// Это второй источник правды: с его помощью ловится потеря строк при пагинации.
async function getStatistic(cfg, id) {
  try {
    const st = await apiGet(`/api/rs/launch/${id}/statistic`, { cfg })
    const arr = Array.isArray(st) ? st : (st?.statistic ?? [])
    const counts = {}
    let total = 0
    for (const item of arr) {
      const key = String(item?.status ?? "").toLowerCase() || "unknown"
      const n = Number(item?.count ?? 0)
      counts[key] = (counts[key] ?? 0) + n
      total += n
    }
    const known = (counts.passed ?? 0) + (counts.failed ?? 0) + (counts.broken ?? 0) + (counts.skipped ?? 0)
    return {
      passed: counts.passed ?? 0,
      failed: counts.failed ?? 0,
      broken: counts.broken ?? 0,
      skipped: counts.skipped ?? 0,
      other: total - known,
      total,
      raw: counts,
    }
  } catch {
    return null // статистику не получили — не выдумываем нули
  }
}

// Пагинация результатов с НЕЗАВИСИМОЙ проверкой полноты.
//
// Раньше остановка была по `rows.length >= totalElements`, где totalElements —
// тот же ответ API. Это тавтология: если сервер занизил totalElements, цикл
// останавливался раньше и complete оставался true при потерянных строках.
// Теперь три независимых сигнала:
//   1) `last === true` — сервер сам сказал, что страница последняя;
//   2) `totalPages` — номер страницы дошёл до последней;
//   3) totalElements не менялся между страницами (иначе запуск мутирует).
// complete = дошли до последней страницы И число строк == totalElements И total стабилен.
//
// 🔴 Размер страницы. TestOps при offset-пагинации сдвигает окно на границе
// страниц: та же строка приходит дважды, а соседняя выпадает. На живых запусках
// (1344527: 2224 строки, 1378507: 1647, 1361322: 1716, 1344523: 1176) при size=100
// это давало 2-3 дубля и 2-3 потерянные строки, при size=500 и 1000 — ноль.
// Поэтому при любом дубле повторяем проход с бо́льшим размером страницы: это
// дешевле (5 запросов вместо 23) и снимает сам источник сдвига.
const PAGE_SIZES = [PAGE_SIZE, 500, 1000]

async function readAllPages(cfg, id, size) {
  const seen = new Map() // result_id -> row (дедуп: offset-пагинация может дать дубль)
  const totalsSeen = new Set()
  let invalidRows = 0
  let firstTotal = null
  let totalPages = null
  let lastSeen = null
  let pages = 0
  let dupes = 0

  for (let page = 0; page <= MAX_PAGES; page++) {
    const data = await apiGet(`/api/v2/launch/${id}/test-result/flat?page=${page}&size=${size}`, { cfg })
    const content = Array.isArray(data?.content) ? data.content : []
    if (!Array.isArray(data?.content)) invalidRows++
    pages += 1

    const t = data?.totalElements == null ? NaN : Number(data.totalElements)
    if (Number.isFinite(t)) totalsSeen.add(t)
    if (page === 0) {
      firstTotal = Number.isFinite(t) ? t : null
      const tp = Number(data?.totalPages)
      totalPages = Number.isFinite(tp) ? tp : null
    }
    if (typeof data?.last === "boolean") lastSeen = data.last

    if (!content.length) break
    for (const row of content) {
      const key = String(row?.id ?? "")
      if (!/^\d+$/.test(key)) { invalidRows++; continue }
      if (seen.has(key)) dupes++
      else seen.set(key, row)
    }
    if (lastSeen === true) break
    if (totalPages !== null && page + 1 >= totalPages) break
  }

  const rows = [...seen.values()]
  const total = firstTotal ?? rows.length
  const totalsStable = totalsSeen.size <= 1
  // API без last/totalPages: единственный сигнал — счётчик. Помечаем как ненадёжный.
  const terminated = lastSeen === true || (lastSeen === null && totalPages !== null && pages >= totalPages)
  // Строгий критерий: `dupes === 0`. Дубль арифметически неотличим от подмены
  // строки (и то и другое даёт `уникальных + дублей === total`), поэтому по счётчику
  // реальную мутацию запуска не отделить от сдвига окна пагинации. Сдвиг лечится
  // повтором с бо́льшим size (PAGE_SIZES), а если и там дубли — это мутация.
  const complete = terminated && firstTotal !== null && rows.length === total && totalsStable && dupes === 0 && invalidRows === 0

  return {
    rows,
    total,
    pages,
    totalPages,
    complete,
    totalsStable,
    totalValues: [...totalsSeen],
    lastSeen,
    dupes,
    invalidRows,
    size,
  }
}

// Первый проход, который сошёлся без дублей. Дубли — признак сдвига окна, а не
// потери данных: тот же запуск с бо́льшим size читается целиком.
async function loadResults(cfg, id) {
  let last = null
  for (const size of PAGE_SIZES) {
    last = await readAllPages(cfg, id, size)
    if (last.dupes === 0) return last
  }
  return last
}

// Тест-кейсы с тегом тестировщика: AQL tag = "<tag>". Пагинация — как в скилле,
// но с той же независимой проверкой: `last`/`totalPages` вместо доверия total.
async function loadTaggedIds(cfg, projectId, tag) {
  const clean = String(tag ?? "").trim()
  if (!clean || !projectId) return { ids: new Set(), total: 0, complete: !clean, error: null }

  const ids = new Set()
  let total = null
  let stable = true
  let complete = false
  try {
    for (let page = 0; page <= MAX_PAGES; page++) {
      const rql = encodeURIComponent(`tag = "${clean}"`)
      const data = await apiGet(
        `/api/testcase/__search?projectId=${projectId}&rql=${rql}&page=${page}&size=${PAGE_SIZE}`,
        { cfg },
      )
      const cases = data?.testCases ?? data?.content
      if (!Array.isArray(cases)) break
      const count = data?.total ?? data?.totalElements
      if (page === 0 && count != null) total = Number(count)
      if (count != null && Number(count) !== total) stable = false
      for (const tc of cases) {
        if (tc?.id == null || ids.has(tc.id)) stable = false
        else ids.add(tc.id)
      }

      const totalPages = Number(data?.totalPages)
      const last = typeof data?.last === "boolean" ? data.last : null
      if (!cases.length) { complete = true; break }
      if (last === true) { complete = true; break }
      if (Number.isFinite(totalPages) && page + 1 >= totalPages) { complete = true; break }
      if (last === null && !Number.isFinite(totalPages) && total !== null && ids.size >= total) { complete = true; break }
    }
    return { ids, total: total ?? ids.size, complete: complete && stable && total !== null && ids.size === total, error: null }
  } catch (e) {
    // Тег не должен ронять снимок: отдаём предупреждение, фильтр просто не применяется.
    return { ids: new Set(), total: 0, complete: false, error: String(e?.message ?? e).slice(0, 200) }
  }
}

// Команда тест-кейса: custom field "Team" (/api/testcase/{id}/cfv).
async function fetchTeamOfTestcase(cfg, projectId, testCaseId) {
  const key = `${cfg.url}:${projectId}:${testCaseId}`
  const cached = teamCache.get(key)
  if (cached && cached.expires > Date.now() && !cfg.freshMetadata) return cached.value
  let team = ""
  try {
    const data = await apiGet(`/api/testcase/${testCaseId}/cfv?projectId=${projectId}`, { cfg })
    if (!Array.isArray(data)) return null
    for (const item of data) {
      const name = String(item?.customField?.name ?? "")
      if (name !== "Team") continue
      const direct = String(item?.name ?? "")
      if (direct) { team = direct; break }
      const values = item?.values ?? []
      team = values.length ? String(values[0]?.name ?? "") : ""
      break
    }
  } catch {
    return null // ошибка запроса не равна отсутствию Team
  }
  cacheTeam(key, { value: team, expires: Date.now() + 120_000 })
  return team
}

async function fetchMessage(cfg, resultId) {
  try {
    const detail = await apiGet(`/api/testresult/${resultId}`, { cfg })
    let msg = String(detail?.message ?? "").trim()
    if (msg.length > MESSAGE_TRUNCATE) msg = `${msg.slice(0, MESSAGE_TRUNCATE)}...`
    return msg
  } catch {
    return ""
  }
}

// Пул: ограничивает параллельные запросы, чтобы не задушить TestOps.
async function mapPool(items, limit, worker) {
  const out = new Array(items.length)
  let cursor = 0
  const runners = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (cursor < items.length) {
      const index = cursor++
      out[index] = await worker(items[index], index)
    }
  })
  await Promise.all(runners)
  return out
}

// ── команда тест-кейсов ──────────────────────────────────────────────────────

// Нормализует и разрешает команду в канон (T9 / ТX / «SFA Команда Т9» → TX-T9).
function canonOf(rawTeam, registry) {
  const norm = normalizeTeam(rawTeam)
  if (!norm) return ""
  return resolveTeam(norm, registry) ?? norm
}

async function resolveTeamByCase(cfg, projectId, ids, registry) {
  const map = new Map()
  if (!projectId) return { map, skipped: ids.length }
  const resolved = await mapPool(ids, TEAM_LOOKUP_CONCURRENCY, id =>
    fetchTeamOfTestcase(cfg, projectId, id))
  let skipped = 0
  ids.forEach((id, i) => {
    if (resolved[i] === null) skipped++
    else map.set(id, canonOf(resolved[i], registry))
  })
  return { map, skipped }
}

// Номер -> команда по эталонам. Только ОДНОЗНАЧНЫЕ номера: если номер есть
// в эталонах двух команд, приписать его одной из них нельзя — оставляем пусто.
function etalonsForMode(source, mode) {
  source.etalons ??= new Map()
  if (!source.etalons.has(mode)) {
    source.etalons.set(mode, new Map(teamOptions(source.registry).map(team => [team.id, readEtalon(team.id, mode)])))
  }
  return source.etalons.get(mode)
}

function buildTeamByEtalonNumber(etalons) {
  const owners = new Map()
  for (const [team, e] of etalons) {
    if (!e.exists || !e.pin?.ok) continue
    for (const n of e.numbers) {
      if (!owners.has(n)) owners.set(n, new Set())
      owners.get(n).add(team)
    }
  }
  const unique = new Map()
  let ambiguous = 0
  for (const [n, set] of owners) {
    if (set.size === 1) unique.set(n, [...set][0])
    else ambiguous += 1
  }
  return { map: unique, ambiguous }
}

// ── снимок ───────────────────────────────────────────────────────────────────

export async function collectLaunch({ link, tag = "" } = {}, cfg = testopsConfig()) {
  const launchId = parseLaunchId(link)
  const launch = await getLaunch(cfg, launchId)
  const projectId = launch?.projectId ?? null
  const [statistic, results, tagged] = await Promise.all([
    getStatistic(cfg, launchId),
    loadResults(cfg, launchId),
    loadTaggedIds(cfg, projectId, tag),
  ])
  const registry = loadTeamJobs()
  const ids = [...new Set(results.rows.map(row => row.testCaseId).filter(id => id != null))]
  const teams = await resolveTeamByCase(cfg, projectId, ids, registry)
  const latest = cfg.requireStable ? await getLaunch(cfg, launchId) : launch
  // Три разных факта, раньше слитых в один `unchanged`:
  //   stable  — lastModifiedDate не изменился между двумя чтениями (доказательство неизменности);
  //   closed  — запуск закрыт в TestOps (намерение владельца, не доказательство);
  //   unchanged — и то и другое вместе (для строгого режима).
  // План рерана защищён planId'ом (хеш от rows[id,status] + lastModifiedDate), поэтому
  // достаточно `stable`: если запуск правят между планом и подтверждением, planId разойдётся.
  const stable = Boolean(launch?.lastModifiedDate) && launch.lastModifiedDate === latest?.lastModifiedDate
  const closed = launch?.closed === true && latest?.closed === true
  const unchanged = closed && stable
  return { cfg, launchId, launch, latest, results, tagged, statistic, registry, teams, unchanged, stable, closed }
}

export async function buildBrief({
  link, team = "", tag = "", mode = "QG", runKind = "auto", withMessages = false,
} = {}, cfg = testopsConfig(), snapshot) {
  const source = snapshot ?? await collectLaunch({ link, tag }, cfg)
  const { launchId, launch, results, tagged, statistic, registry, teams } = source
  const projectId = launch?.projectId ?? null

  const modeUp = String(mode ?? "QG").toUpperCase()
  if (!MODES.includes(modeUp)) throw new Error(`неизвестный режим «${mode}»: допустимы ${MODES.join(", ")}`)

  const warnings = []
  // Запуск открыт — не блокер, а предупреждение: план рерана всё равно защищён planId
  // (хеш от rows + lastModifiedDate), а закрытие запуска от нас не зависит.
  if (cfg.requireStable && !source.stable) {
    warnings.push("Запуск менялся во время чтения (lastModifiedDate сдвинулся) — цифры предварительные, перечитай снимок.")
  } else if (cfg.requireStable && !source.closed) {
    warnings.push("Запуск ещё не закрыт в TestOps — состав может измениться. План рерана сверяется по planId, но закрытие всё же безопаснее.")
  }
  const teamCanon = String(team ?? "").trim() ? resolveTeam(team, registry) : null
  if (String(team ?? "").trim() && !teamCanon) {
    warnings.push(`команда «${team}» не распознана по реестру — фильтр по команде не применён`)
  }

  const etalon = teamCanon
    ? etalonsForMode(source, modeUp).get(teamCanon) ?? readEtalon(teamCanon, modeUp)
    : { exists: false, path: null, numbers: new Set(), count: 0, pin: { checked: false, ok: true, message: "нет команды" } }

  // Реестр нужен, чтобы имя команды из TestOps («SFA Команда T9») сводилось к канону
  // (TX-T9). Без этого сравнение шло бы «T9» vs «TX-T9» и фильтр всегда давал ноль.

  // Fallback по эталону: тест-кейс без команды в TestOps (Team пустой) определяем
  // по номеру через эталоны всех команд — только когда номер однозначен.
  const { map: teamByEtalonNumber, ambiguous: ambiguousNumbers } = buildTeamByEtalonNumber(etalonsForMode(source, modeUp))

  // Fallback по названию запуска: одно-командный запуск → тесты без Team
  // принадлежат этой команде (закрывает и тесты вне эталона). Применяется
  // ПОСЛЕ определения команд тест-кейсов: если в строках несколько команд,
  // fallback по имени отключается (иначе чужой тест без Team припишется не той
  // команде — см. gating ниже).
  let launchTeam = teamFromLaunchName(launch?.name, registry)

  // ── полнота чтения ─────────────────────────────────────────────────────────
  if (!results.complete) {
    warnings.push(
      `прочитано ${results.rows.length} строк, totalElements=${results.total} — `
        + "пагинация не сошлась, данные могут быть неполными. Перечитай запуск",
    )
  }
  if (!results.totalsStable) {
    warnings.push(
      `totalElements менялся во время чтения (${results.totalValues.join(" → ")}) — `
        + "запуск дописывается прямо сейчас; перечитай после остановки",
    )
  }
  // 🔴 I1: сверка всего прочитанного со статистикой сервера — ВСЕГДА, независимо
  // от фильтра команды/тега. При фильтре проверка тем важнее: теряется не команда,
  // а хвост запуска, и без нее потеря была бы невидима.
  const scanTotalsMatch = !statistic || statistic.total === results.rows.length
  if (!scanTotalsMatch) {
    warnings.push(
      `статистика запуска (${statistic.total}) не совпадает с прочитанными результатами `
        + `(${results.rows.length}) — запуск менялся во время чтения или прочитан не полностью`,
    )
  }
  if (results.dupes > 0) {
    // Дубль — признак сдвига окна пагинации, а не мутации запуска: строки сошлись
    // по `rows + dupes === totalElements`. Пишем как факт чтения, не как ошибку.
    warnings.push(`${results.dupes} строк пришли повторно на границе страниц (size=${results.size}) — прочитаны уникальные, счёт сошёлся`)
  }
  if (tagged.error) warnings.push(cfg.runRequest ? "поиск по тегу не удался" : `поиск по тегу не удался: ${tagged.error}`)
  if (!tagged.complete && !tagged.error && String(tag ?? "").trim()) {
    warnings.push(`поиск по тегу «${tag}» прочитан не полностью — фильтр по тегу может быть неполным`)
  }
  if (String(tag ?? "").trim() && !tagged.error && tagged.ids.size === 0) {
    warnings.push(`по тегу «${tag}» не найдено ни одного тест-кейса`)
  }
  if (teamCanon && !etalon.exists) {
    warnings.push(
      `эталон ${teamCanon}/${modeUp} не найден (${etalon.path}) — фильтр только по полю Team; `
        + "скачать эталон: py -X utf8 " + skillScript("testops-analysis", "fetch_etalons.py"),
    )
  }
  if (etalon.exists && etalon.pin && etalon.pin.checked && !etalon.pin.ok) {
    warnings.push(`эталон ${teamCanon}/${modeUp}: ${etalon.pin.message} — перекачать эталон (fetch_etalons.py)`)
  }

  // ── команда для тест-кейсов ────────────────────────────────────────────────
  const { map: teamOfCase, skipped: teamLookupSkipped } = teams
  if (teamLookupSkipped > 0) warnings.push(`не получены метаданные Team для ${teamLookupSkipped} кейсов`)

  // Гейтинг fallback по имени: если в строках больше одной команды — не приписываем
  // «бесхозные» тесты команде из названия (риск B4/L5).
  if (launchTeam) {
    const distinctTeams = new Set([...teamOfCase.values()].filter(Boolean))
    if ([...distinctTeams].some(team => team !== launchTeam)) {
      warnings.push(
        `название запуска указывает на ${launchTeam}, но в результатах ${distinctTeams.size} команд — `
          + "fallback по имени отключён: тесты без Team не приписаны команде (см. «упали вне фильтра»)",
      )
      launchTeam = null
    }
  }

  // ── фильтрация по правилам скилла (ядро) ───────────────────────────────────
  const res = filterResults({
    rows: results.rows,
    teamCanon,
    etalon,
    taggedIds: tagged.ids,
    hasTagFilter: Boolean(String(tag ?? "").trim()),
    teamOfCase,
    launchTeam,
    teamByEtalonNumber,
  })

  if (res.unknownStatusRows > 0) {
    warnings.push(
      `${res.unknownStatusRows} строк с неизвестным статусом (не passed/failed/broken/skipped) — `
        + "в статистику по статусам они не попали, но в общий счёт номеров входят",
    )
  }
  if (res.otherAggregate > 0) {
    warnings.push(`${res.otherAggregate} номеров имеют статус вне четырёх известных — проверь их вручную`)
  }
  if (res.teamRowsWithoutNumber > 0) {
    warnings.push(`${res.teamRowsWithoutNumber} строк команды без номера в имени — с эталоном не сопоставимы`)
  }
  const fallbackRows = res.teamSource.etalon + res.teamSource.launch
  if (teamCanon && fallbackRows > 0) {
    warnings.push(
      `команда для ${fallbackRows} строк определена не по полю Team `
        + `(по эталону: ${res.teamSource.etalon}, по названию запуска: ${res.teamSource.launch})`,
    )
  }
  if (ambiguousNumbers > 0) {
    warnings.push(
      `${ambiguousNumbers} номеров входят в эталоны нескольких команд — по номеру не приписываются ни одной`,
    )
  }

  // ── охват эталона ──────────────────────────────────────────────────────────
  const coverage = teamCanon && etalon.exists
    ? etalonCoverage(etalon.numbers, res.launchTeamNumbers)
    : null

  // 🔴 Гейт как в скилле: эталон не пересекается с запуском → неверный тип/команда.
  // В этом состоянии цифры и @-список недействительны: каждый тест команды выглядит
  // «вне эталона» и уходит в перезапуск. Скилл в таком случае артефакты не пишет
  // и публикацию блокирует — панель обязана вести себя так же.
  const mismatch = etalonMismatch({
    etalonExists: Boolean(teamCanon && etalon.exists),
    launchTeamCount: res.launchTeamNumbers.size,
    overlapLaunch: coverage ? coverage.overlapLaunch : 0,
  })

  if (mismatch) {
    warnings.push(
      `ЭТАЛОН НЕ ПЕРЕСЕКАЕТСЯ С ЗАПУСКОМ: эталон ${teamCanon}/${modeUp} (${etalon.count} номеров) `
        + `и ${res.launchTeamNumbers.size} номеров команды в запуске не имеют общих тестов — `
        + "вероятно, выбран неверный режим QG/RM/HF или неверная команда. "
        + "Цифры и @-список НЕДЕЙСТВИТЕЛЬНЫ, реран запускать нельзя. Скилл в этом случае блокирует работу.",
    )
  }
  if (teamCanon && res.byNumber.size === 0) {
    warnings.push(
      `по фильтру не осталось ни одного теста команды ${teamCanon}`
        + (etalon.exists ? " — проверь режим и актуальность эталона" : " — эталон не найден"),
    )
  }
  if (res.newTests.length > 0) {
    warnings.push(
      `${res.newTests.length} тестов команды ${teamCanon} нет в эталоне ${modeUp} `
        + `(кандидаты в эталон, в фильтр не входят): `
        + res.newTests.slice(0, 12).map((t) => t.number).join(", ")
        + (res.newTests.length > 12 ? " …" : ""),
    )
  }

  // ── сообщения об ошибках (по запросу) ──────────────────────────────────────
  const nonPassed = res.nonPassed
    .map((r) => ({ ...r, url: r.testCaseId ? testcaseUrl(cfg.url, r.testCaseId) : null }))
    .sort((a, b) => compareForSort(a.number, b.number))

  if (withMessages && nonPassed.length) {
    const slice = nonPassed.slice(0, MESSAGE_LIMIT)
    const messages = await mapPool(slice, TEAM_LOOKUP_CONCURRENCY, (row) =>
      row.resultId ? fetchMessage(cfg, row.resultId) : "")
    slice.forEach((row, i) => { row.message = messages[i] })
    if (nonPassed.length > slice.length) {
      warnings.push(`сообщения об ошибках запрошены только для первых ${slice.length} из ${nonPassed.length}`)
    }
  }

  const numbersTotal = res.total
  const failedTotal = res.numberCounts.failed + res.numberCounts.broken
  const kind = detectRunKind({
    name: launch?.name,
    rowsCount: results.rows.length,
    etalonCount: etalon.count,
    requested: runKind,
  })

  // @-список для Jenkins: упавшие (агрегат вне PASS_STATUSES раздачи) + упавшие
  // вне эталона. skipped в список НЕ входит — так же, как в dispatch_team_reruns.py.
  //
  // 🔴 При сработавшем гейте эталона список обнуляется. Причина: номера «вне
  // эталона» появляются ровно потому, что эталон не подошёл, и отправлять их —
  // значит перезапускать чужой набор. Скилл в этом состоянии артефакты не пишет.
  const rerunNumbers = mismatch ? [] : [...res.rerunNumbers, ...res.newFailed.map((t) => t.number)]
  const rerunTags = buildTags(rerunNumbers)

  // ── целостность снимка и @-списка ──────────────────────────────────────────
  // Два независимых гейта, оба видны в снимке и в предупреждениях:
  //   1) арифметика скана сходится (verifyScanCounts) — иначе цифрам нельзя верить;
  //   2) @-список совпадает с набором номеров ПО МНОЖЕСТВУ, а не по количеству
  //      (verifyTags): только так видно потерянный/подменённый номер.
  // Реальный кейс 1374034: 107 упавших номеров против 107 токенов, где один номер
  // был заменён путём к .feature — по количеству сходилось, тест терялся.
  const scanCheck = verifyScanCounts({
    rowsScanned: results.rows.length,
    totalElements: results.total,
    // 🔴 rowCounts здесь — ГЛОБАЛЬНЫЙ счёт строк (до фильтра). Раньше был
    // отфильтрованный res.rowCounts, и на любом фильтре команды/тега Σ статусов
    // не сходилась с числом прочитанных строк → ложное «арифметика не сходится».
    rowCounts: res.allRowCounts,
    unknownStatusRows: res.unknownStatusRows,
    numberCounts: res.numberCounts,
    numbersTotal: res.total,
    otherAggregate: res.otherAggregate,
  })
  // Сверка с серверным агрегатом имеет смысл только когда фильтр покрыл запуск
  // целиком: при фильтре по команде/тегу наши числа — подмножество.
  const statCheck = verifyAgainstStatistic({
    statistic,
    rowCounts: res.rowCounts,
    unknownStatusRows: res.unknownStatusRows,
    covered: results.rows.length > 0 && res.included === results.rows.length,
  })
  if (!statCheck.ok) {
    warnings.push(
      `наш скан расходится со статистикой TestOps по строкам: ${statCheck.problems.join("; ")}`,
    )
  }
  // 🔴 I3: ни один упавший не исчез. Σ упавших строк == вкл фильтром + вне фильтра + без номера.
  const exhaustCheck = verifyExhaustive({
    allRowCounts: res.allRowCounts,
    nonPassIncludedRows: res.nonPassIncludedRows,
    nonPassExcludedRows: res.nonPassExcludedRows,
    noNumberNonPassRows: res.noNumberNonPassRows,
  })
  if (!exhaustCheck.ok) {
    warnings.push(
      `учёт упавших не сходится — часть падений могла выпасть из разбора: ${exhaustCheck.problems.join("; ")}`,
    )
  }
  const tagsCheck = mismatch
    ? { ok: true, blocked: true, count: 0, unique: 0, expected: 0, missing: [], extra: [], problems: [] }
    // Пустой @-список — законное состояние, когда перезапускать нечего (в запуске
    // нет ни одного failed/broken). Раньше verifyTags("") отдавал «пустой @-список»
    // с ok:false, и панель писала «реран блокировать» на запуске без падений.
    : (rerunNumbers.length === 0 && exhaustCheck.ok)
      ? { ok: true, blocked: false, count: 0, unique: 0, expected: 0, missing: [], extra: [], problems: [] }
      : verifyTags(rerunTags, rerunNumbers)

  if (!scanCheck.ok) {
    warnings.push(
      `арифметика скана не сходится — цифрам и @-списку верить нельзя: ${scanCheck.problems.join("; ")}`,
    )
  }
  if (!tagsCheck.ok) {
    warnings.push(
      `@-список не согласован с упавшими номерами (реран блокировать): ${tagsCheck.problems.join("; ")}`,
    )
  }

  return {
    source: "plugin-analyser",
    fetchedAt: new Date().toISOString(),
    input: { link: String(link ?? ""), team: String(team ?? ""), tag: String(tag ?? ""), mode: modeUp, runKind: String(runKind ?? "auto") },
    launch: {
      id: launchId,
      url: launchUrl(cfg.url, launchId),
      name: String(launch?.name ?? `launch ${launchId}`).trim(),
      closed: Boolean(launch?.closed),
      projectId,
      createdBy: launch?.createdBy ?? null,
      modified: launch?.lastModifiedDate
        ? new Date(launch.lastModifiedDate).toISOString().slice(0, 16).replace("T", " ")
        : null,
    },
    // Статистика всего запуска — независимый агрегат сервера, для сверки.
    launchStatistic: statistic,
    filters: {
      team: String(team ?? ""),
      teamCanon,
      tag: String(tag ?? "").trim(),
      mode: modeUp,
      taggedTestcases: tagged.ids.size,
      etalon: {
        exists: etalon.exists,
        path: etalon.path,
        count: etalon.count,
        coverage: coverage ? coverage.pct : null,
        coverageLaunch: coverage ? coverage.pctLaunch : null,
        covered: coverage ? coverage.covered : null,
        missing: coverage ? coverage.missing : null,
        // Полный список, а не срез: это вход для «догнать непрогнанное»
        // (скилл отдаёт etalon_missing_numbers целиком). Обрезка — на выводе.
        missingNumbers: coverage ? coverage.missingNumbers : [],
        // Гейт «эталон не пересекается с запуском»: цифры недействительны.
        mismatch,
        pin: etalon.pin ?? null,
        revision: etalon.revision,
      },
      // Блокирует ли снимок раздачу (гейт эталона). Панель обязана показать это
      // до кнопки «запустить», а не после.
      blocked: mismatch,
    },
    filtered: {
      // Агрегаты по НОМЕРУ теста — так же, как expected_set.json в скилле.
      total: numbersTotal,
      passed: res.numberCounts.passed,
      failed: res.numberCounts.failed,
      broken: res.numberCounts.broken,
      skipped: res.numberCounts.skipped,
      failedTotal,
      passRate: res.passRate,
      // Строки результата: параметризованные тесты дают несколько строк на номер.
      results: res.included,
      passedRows: res.rowCounts.passed,
      failedRows: res.rowCounts.failed,
      brokenRows: res.rowCounts.broken,
      skippedRows: res.rowCounts.skipped,
      nonPassedNumbers: nonPassed.length,
      // @-список: сколько номеров реально уйдёт в Jenkins.
      rerunNumbers: res.rerunNumbers.length + res.newFailed.length,
      skippedExcluded: res.skippedNumbers.length,
      matchedByTeam: res.matchedByTeam,
      includedByTag: res.includedByTag,
      partial: teamLookupSkipped > 0 || !tagged.complete || Boolean(tag && !projectId),
      // Полнота чтения — то, чего раньше не было видно в панели.
      complete: results.complete,
      pages: results.pages,
      totalPages: results.totalPages,
      totalElements: results.total,
      totalsStable: results.totalsStable,
      teamRowsWithoutNumber: res.teamRowsWithoutNumber,
      unknownStatusRows: res.unknownStatusRows,
      // Упавшие, не прошедшие фильтр команды/тега — видимы, не для рерана.
      nonPassedExcluded: res.nonPassedExcluded.length,
      excludedByReason: countByReason(res.nonPassedExcluded),
      // Упавшие без распознанного номера — требуют ручного разбора.
      noNumberNonPass: res.noNumberNonPass.length,
      // Кандидаты в эталон: тесты команды, которых в эталоне ещё нет.
      newTests: res.newTests.length,
      newFailed: res.newFailed.length,
    },
    // 🔴 Полные корзины полноты (панель показывает их отдельными секциями).
    nonPassedExcluded: res.nonPassedExcluded,
    noNumberNonPass: res.noNumberNonPass,
    newFailed: res.newFailed,
    perTeam: [...res.perTeam.entries()]
      .map(([team_, count]) => ({ team: team_, nonPassed: count }))
      .sort((a, b) => b.nonPassed - a.nonPassed),
    nonPassed,
    // Готовый @-список для Jenkins (параметр tags): упавшие + упавшие вне эталона.
    rerunTags,
    // Целостность снимка: сходимость счёта + сверка @-списка по множествам.
    // Панель показывает это ДО кнопки «запустить»; при canDispatch=false реран
    // не запускается (dispatch сам проверит список ещё раз).
    integrity: {
      // scan — внутренняя арифметика снимка; statistic — сверка с серверным
      // агрегатом строк (независимый источник, только при полном покрытии запуска).
      scan: { ok: scanCheck.ok, problems: scanCheck.problems },
      // I1: прочитанные строки совпадают со статистикой сервера (всегда).
      scanTotals: { ok: scanTotalsMatch },
      statistic: { ok: statCheck.ok, checked: statCheck.checked, problems: statCheck.problems },
      // I3: учёт упавших сходится (ни один не исчез).
      accounting: { ok: exhaustCheck.ok, totalNonPass: exhaustCheck.totalNonPass, accounted: exhaustCheck.accounted, problems: exhaustCheck.problems },
      tags: {
        ok: tagsCheck.ok,
        blocked: Boolean(tagsCheck.blocked),
        tokens: tagsCheck.count,
        unique: tagsCheck.unique,
        expected: tagsCheck.expected,
        missing: tagsCheck.missing,
        extra: tagsCheck.extra,
        problems: tagsCheck.problems,
      },
      canDispatch: Boolean(scanCheck.ok && scanTotalsMatch && statCheck.ok && exhaustCheck.ok && tagsCheck.ok && !mismatch),
    },
    runKind: kind,
    warnings,
  }
}

// Счётчик «причина -> сколько», для снимка и панели.
function countByReason(rows) {
  const out = {}
  for (const r of rows ?? []) {
    const k = r?.reason || "filtered"
    out[k] = (out[k] ?? 0) + 1
  }
  return out
}

// Сортировка: естественная по номеру, строки без номера — в конце.
function compareForSort(a, b) {
  if (!a && b) return 1
  if (a && !b) return -1
  if (!a && !b) return 0
  return compareNumbers(a, b)
}

// ── «все команды»: @-список упавших по каждой команде для fan-out рерана ──────
//
// Когда в панели команда не выбрана, реран идёт по ВСЕМ командам с упавшими —
// как dispatch скилла. Тест попадает ТОЛЬКО в список своей команды (по полю Team,
// затем по однозначному номеру эталона, затем по названию запуска). Раньше
// тег-совпадение добавляло тест в списки ВСЕХ 13 команд — это давало 13 запусков
// одного и того же теста.
export async function collectTeamReruns({ link, mode = "QG", tag = "" } = {}, snapshot) {
  const source = snapshot ?? await collectLaunch({ link, tag })
  const { cfg, launchId, launch, results, tagged, registry, teams: lookup } = source
  const { map: teamOfCase, skipped } = lookup
  const modeUp = String(mode ?? "QG").toUpperCase()
  const warnings = []
  const { map: teamByEtalonNumber } = buildTeamByEtalonNumber(etalonsForMode(source, modeUp))
  let launchTeam = teamFromLaunchName(launch?.name, registry)

  if (!results.complete) {
    warnings.push(`прочитано ${results.rows.length} из ${results.total} строк — пагинация не сошлась, раздача может быть неполной`)
  }
  if (skipped > 0) {
    warnings.push(`не получены метаданные Team для ${skipped} кейсов — раздача частичная`)
  }
  // Гейтинг fallback по имени: в смешанном запуске не приписываем «бесхозные» тесты.
  if (launchTeam) {
    const distinctTeams = new Set([...teamOfCase.values()].filter(Boolean))
    if (distinctTeams.size > 1) launchTeam = null
  }

  const teams = []
  // Команды без эталона: их номера фильтруются ТОЛЬКО по полю Team и в эталон
  // не сверяются — это шире, чем скилл (он без эталона падает). Молчать нельзя:
  // иначе в Jenkins уедет больше тестов, чем скилл бы отправил.
  const teamsWithoutEtalon = []
  const teamsWithBadPin = []

  for (const opt of teamOptions(registry)) {
    const etalon = etalonsForMode(source, modeUp).get(opt.id)
    const res = filterResults({
      rows: results.rows,
      teamCanon: opt.id,
      etalon,
      taggedIds: new Set(), // тег уже учтён распределением по командам
      teamOfCase,
      launchTeam,
      teamByEtalonNumber,
    })
    const numbers = [...res.rerunNumbers, ...res.newFailed.map((t) => t.number)]
    if (!etalon.exists && numbers.length > 0) teamsWithoutEtalon.push(opt.id)
    if (etalon.exists && etalon.pin?.checked && !etalon.pin.ok) teamsWithBadPin.push(opt.id)

    // Гейт эталона по этой команде (как в скилле): без пересечения эталона
    // с запуском фильтр эталона не работал, и в @-список попало всё подряд.
    const cov = etalon.exists ? etalonCoverage(etalon.numbers, res.launchTeamNumbers) : null
    const blocked = etalonMismatch({
      etalonExists: etalon.exists,
      launchTeamCount: res.launchTeamNumbers.size,
      overlapLaunch: cov ? cov.overlapLaunch : 0,
    })

    // Заблокированная команда ничего не отправляет: её список целиком построен
    // на «тестах вне эталона», то есть на неверном эталоне.
    const sendable = blocked ? [] : numbers
    const teamTags = buildTags(sendable)
    // Сверка по множествам (не по длине). Пустой список у заблокированной команды —
    // легальное состояние, поэтому проверяем только непустой.
    const tagsCheck = sendable.length ? verifyTags(teamTags, sendable) : { ok: true, problems: [] }
    if (!tagsCheck.ok) {
      warnings.push(`@-список команды ${opt.id} не согласован с номерами — запуск команды блокируется: ${tagsCheck.problems.join("; ")}`)
    }

    teams.push({
      team: opt.id,
      job: opt.job,
      // Ссылка на страницу джобы: в отчёте-плане (после «проверить») это
      // единственная ссылка в Jenkins, пока билда нет.
      jobUrl: opt.job ? jobPageUrl(opt.job) : null,
      etalonExists: etalon.exists,
      etalonCount: etalon.count,
      etalonPin: etalon.pin ?? null,
      etalonRevision: etalon.revision,
      dispatchConfig: jobForTeam(opt.id, registry),
      blocked,
      blockedReason: blocked
        ? `эталон ${opt.id}/${modeUp} (${etalon.count} номеров) не пересекается с ${res.launchTeamNumbers.size} номерами команды в запуске — проверь режим QG/RM/HF`
        : null,
      nonPassed: res.rerunNumbers.length,
      newFailed: res.newFailed.length,
      skipped: res.skippedNumbers.length,
      // count — то, что реально уйдёт в Jenkins (0 у заблокированных).
      count: sendable.length,
      suppressed: blocked ? numbers.length : 0,
      // Номера рядом со списком: dispatch сверяет tags с ними по множествам.
      numbers: sendable,
      tags: teamTags,
      tagsOk: tagsCheck.ok,
      tagsProblems: tagsCheck.problems,
    })
  }

  if (teamsWithoutEtalon.length > 0) {
    warnings.push(
      `нет эталона ${modeUp} у команд: ${teamsWithoutEtalon.join(", ")} — их номера не сверены с эталоном `
        + "(фильтр только по полю Team), @-список может быть шире, чем у скилла; "
        + "скачать эталон: py -X utf8 " + skillScript("testops-analysis", "fetch_etalons.py"),
    )
  }
  if (teamsWithBadPin.length > 0) {
    warnings.push(
      `эталон не совпадает с пломбой у команд: ${teamsWithBadPin.join(", ")} — `
        + "перекачать эталон (fetch_etalons.py); раздача по ним недостоверна",
    )
  }
  const blockedTeams = teams.filter((t) => t.blocked)
  if (blockedTeams.length > 0) {
    warnings.push(
      `ЭТАЛОН НЕ ПЕРЕСЕКАЕТСЯ С ЗАПУСКОМ у команд: ${blockedTeams.map((t) => t.team).join(", ")} — `
        + "вероятно, неверный режим QG/RM/HF; их @-список недействителен, запуск заблокирован (как в скилле)",
    )
  }

  // Падения без определённого маршрута по командам блокируют раздачу.
  let unassigned = 0
  const knownTeams = new Set(CANON_TEAMS)
  for (const row of results.rows) {
      const status = String(row?.status ?? "").toLowerCase()
      if (status !== "failed" && status !== "broken") continue
      const number = testNumber(row?.name)
      const canon = teamOfCase.get(row.testCaseId)
        || (number ? teamByEtalonNumber.get(number) : "")
        || launchTeam
        || ""
      if (!knownTeams.has(canon)) unassigned += 1
  }
  if (unassigned > 0) {
    warnings.push(`${unassigned} строк падений без подтверждённой команды`)
  }

  teams.sort((a, b) => b.count - a.count)
  return {
    launch: {
      id: launchId,
      url: launchUrl(cfg.url, launchId),
      name: String(launch?.name ?? `launch ${launchId}`).trim(),
      modified: launch?.lastModifiedDate
        ? new Date(launch.lastModifiedDate).toISOString().slice(0, 16).replace("T", " ")
        : null,
    },
    mode: modeUp,
    teams,
    withFailures: teams.filter((t) => t.count > 0).length,
    totalTests: teams.reduce((s, t) => s + t.count, 0),
    partial: skipped > 0 || !results.complete || !tagged.complete || unassigned > 0,
    warnings,
  }
}
