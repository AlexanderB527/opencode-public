// Юнит-тесты ядра плагина. Фиксируют правила, по которым панель должна совпадать
// со скиллом testops-analysis / dispatch_team_reruns.py. Запуск: node --test test/core.test.mjs
import test from "node:test"
import assert from "node:assert/strict"
import {
  aggregateStatus, isRerunCandidate, newTestIsRerunCandidate,
  testNumber, TEST_NUMBER_RE, compareNumbers, naturalKey,
  filterResults, etalonCoverage, etalonMismatch, detectRunKind, NON_PASS_STATUSES, RERUN_PASS,
  verifyScanCounts, verifyAgainstStatistic, verifyExhaustive,
} from "../src/core.mjs"
import { buildTags, cleanNumber, countTags, numbersFromTags, verifyTags, truncateTags, withAt } from "../src/tags.mjs"

// ── статусы ──────────────────────────────────────────────────────────────────

test("PASS_STATUSES раздачи не совпадают с NON_PASS_STATUSES статистики", () => {
  assert.ok(NON_PASS_STATUSES.includes("skipped"), "skipped входит в NON_PASS (статистика)")
  assert.ok(RERUN_PASS.has("skipped"), "skipped входит в PASS раздачи")
})

test("aggregateStatus: все passed → passed; иначе первый не-pass", () => {
  assert.equal(aggregateStatus(["passed", "passed"]), "passed")
  assert.equal(aggregateStatus([]), "passed")
  assert.equal(aggregateStatus(["passed", "broken"]), "broken")
  assert.equal(aggregateStatus(["skipped", "broken"]), "skipped")
})

test("isRerunCandidate: skipped/failed/broken/passed", () => {
  assert.equal(isRerunCandidate("broken"), true)
  assert.equal(isRerunCandidate("failed"), true)
  assert.equal(isRerunCandidate("skipped"), false, "skipped не идёт в @-список")
  assert.equal(isRerunCandidate("passed"), false)
})

// Реальный кейс 1374034: у 10.31.03.04.01 две строки без статуса (запуск
// autoclose=false) и одна passed. На уровне статуса это НЕ passed, но в раздачу
// номер не идёт: filterResults берёт только NON_PASS, а незавершённое уходит
// в otherAggregate + предупреждение для ручной проверки.
test("aggregateStatus: незавершённая строка не считается passed", () => {
  const agg = aggregateStatus(["", "", "passed"])
  assert.notEqual(agg, "passed")
  assert.equal(agg, "", "агрегат — первая строка, а не выдуманный passed")
})

test("filterResults: номер с незавершённой строкой в @-список не попадает, но виден в счётчиках", () => {
  const rows = [
    row("10.31.03.04.01 незавершённый", "", 1),
    row("10.31.03.04.01 незавершённый", "", 1),
    row("10.31.03.04.01 незавершённый", "passed", 1),
  ]
  const res = filterResults({
    rows,
    teamCanon: "TX-T9",
    etalon: { exists: false, numbers: new Set() },
    teamOfCase: new Map([[1, "TX-T9"]]),
  })
  assert.deepEqual(res.rerunNumbers, [], "вслепую не перезапускаем")
  assert.equal(res.otherAggregate, 1, "номер учтён как «статус вне известных»")
  assert.equal(res.unknownStatusRows, 2, "строки без статуса посчитаны отдельно")
  assert.equal(res.total, 1, "номер в общем счёте остаётся")
})

test("newTestIsRerunCandidate: новый тест уходит в реран, только если не все строки PASS", () => {
  assert.equal(newTestIsRerunCandidate(["broken"]), true)
  assert.equal(newTestIsRerunCandidate(["passed", "skipped"]), false)
  assert.equal(newTestIsRerunCandidate([]), true)
})

// ── номера и сортировка ─────────────────────────────────────────────────────

test("testNumber: форматы NN(.NN)+; без номера — пустая строка", () => {
  assert.equal(testNumber("01.10.03.01.01 Подготовка"), "01.10.03.01.01")
  assert.equal(testNumber("16.01.05.01 ПРОДКАТ"), "16.01.05.01")
  assert.equal(testNumber("нет номера"), "")
  assert.equal(testNumber(""), "")
})

test("compareNumbers: естественная сортировка (2 < 10)", () => {
  const arr = ["10.02", "02.01", "10.02.04.02", "02.01.10", "10.02.04.01"]
  arr.sort(compareNumbers)
  assert.deepEqual(arr, ["02.01", "02.01.10", "10.02", "10.02.04.01", "10.02.04.02"])
})

test("naturalKey: числовые куски — числа, прочие — строки", () => {
  assert.deepEqual(naturalKey("02.01"), [[0, 2], [0, 1]])
  assert.deepEqual(naturalKey("abc"), [[1, "abc"]])
})

// ── фильтрация ───────────────────────────────────────────────────────────────

function row(name, status, testCaseId = 1, id = testCaseId) {
  return { name, status, testCaseId, id }
}

test("filterResults: skipped-номер исключается из @-списка, но остаётся в статистике", () => {
  const rows = [
    row("01.01.01 Сценарий", "broken", 10),
    row("01.01.02 Пропущенный", "skipped", 11),
    row("01.01.03 Прошёл", "passed", 12),
  ]
  const etalon = { exists: true, numbers: new Set(["01.01.01", "01.01.02", "01.01.03"]) }
  const teamOfCase = new Map([[10, "TX-T9"], [11, "TX-T9"], [12, "TX-T9"]])
  const r = filterResults({ rows, teamCanon: "TX-T9", etalon, teamOfCase })
  assert.equal(r.total, 3)
  assert.equal(r.numberCounts.broken, 1)
  assert.equal(r.numberCounts.skipped, 1)
  assert.equal(r.numberCounts.passed, 1)
  assert.deepEqual(r.rerunNumbers, ["01.01.01"], "только broken в @-списке")
  assert.deepEqual(r.skippedNumbers, ["01.01.02"])
})

test("filterResults: строки без номера складываются в один бакет \"\"", () => {
  const rows = [
    row("Сводный без номера A", "passed", 1),
    row("Сводный без номера B", "passed", 2),
  ]
  const r = filterResults({ rows, etalon: { exists: false, numbers: new Set() }, teamCanon: null, taggedIds: new Set(), teamOfCase: new Map() })
  assert.equal(r.total, 1, "обе строки — один бакет без номера")
  assert.equal(r.numberCounts.passed, 1)
  assert.equal(r.rowCounts.passed, 2)
})

test("filterResults: параметризованный тест — один номер, несколько строк", () => {
  const rows = [
    row("10.01.01 Тест, Examples (#1)", "passed", 1),
    row("10.01.01 Тест, Examples (#2)", "broken", 1),
  ]
  const etalon = { exists: true, numbers: new Set(["10.01.01"]) }
  const r = filterResults({ rows, teamCanon: "TX-T9", etalon, teamOfCase: new Map([[1, "TX-T9"]]) })
  assert.equal(r.total, 1)
  assert.equal(r.numberCounts.broken, 1, "агрегат по номеру — broken")
  assert.equal(r.rowCounts.passed, 1)
  assert.equal(r.rowCounts.broken, 1)
})

test("filterResults: origin по паре team+tag", () => {
  const rows = [
    row("10.01.01 A", "broken", 1),
  ]
  const etalon = { exists: true, numbers: new Set(["10.01.01"]) }
  const taggedIds = new Set([1])
  const teamOfCase = new Map([[1, "TX-T9"]])
  const r = filterResults({ rows, teamCanon: "TX-T9", etalon, taggedIds, teamOfCase })
  assert.equal(r.nonPassed[0].origin, "both", "team и tag одновременно")
})

test("etalonCoverage: covered/missing/pct и пересечение в обе стороны", () => {
  const etalon = new Set(["01.01", "01.02", "01.03", "01.04"])
  const ran = new Set(["01.01", "01.02"])
  const c = etalonCoverage(etalon, ran)
  assert.equal(c.total, 4)
  assert.equal(c.covered, 2)
  assert.equal(c.missing, 2)
  assert.equal(c.pct, 50)
  assert.equal(c.pctLaunch, 100, "оба прогнанных номера есть в эталоне")
})

// ── тип прогона ─────────────────────────────────────────────────────────────

test("detectRunKind: DEBUG-джоба → реран с high confidence", () => {
  const k = detectRunKind({ name: "DEBUG - qa (DEBUG/TX-T9 - #9)", rowsCount: 269, etalonCount: 283 })
  assert.equal(k.value, "rerun")
  assert.equal(k.confidence, "high")
})

test("detectRunKind: небольшой основной прогон не считается рераном по числу строк", () => {
  const k = detectRunKind({ name: "Обычный прогон", rowsCount: 15, etalonCount: 283 })
  assert.equal(k.value, "main", "правило rowsCount<=20 убрано")
})

test("detectRunKind: явный выбор пользователя приоритетен", () => {
  const k = detectRunKind({ name: "DEBUG/TX-T9", requested: "main" })
  assert.equal(k.value, "main")
  assert.equal(k.source, "user")
})

// ── гейт эталона ────────────────────────────────────────────────────────────

test("etalonMismatch: нулевое пересечение при непустых обеих сторонах — блокировка", () => {
  assert.equal(
    etalonMismatch({ etalonExists: true, launchTeamCount: 188, overlapLaunch: 0 }),
    true,
    "реальный кейс: TREX с эталоном RM (25) на QG-запуске давал 188 «новых» номеров",
  )
})

test("etalonMismatch: частичное пересечение — НЕ блокировка (неполный охват)", () => {
  assert.equal(etalonMismatch({ etalonExists: true, launchTeamCount: 208, overlapLaunch: 152 }), false)
})

test("etalonMismatch: нет эталона или нет номеров команды — не блокировка", () => {
  assert.equal(etalonMismatch({ etalonExists: false, launchTeamCount: 10, overlapLaunch: 0 }), false)
  assert.equal(etalonMismatch({ etalonExists: true, launchTeamCount: 0, overlapLaunch: 0 }), false)
})

test("filterResults: тест команды вне эталона попадает в newFailed (как в read_nonpass скилла)", () => {
  const rows = [
    row("39.02.03.07 Упал вне эталона", "broken", 1),
  ]
  const etalon = { exists: true, numbers: new Set(["01.01.01"]) }
  const r = filterResults({ rows, teamCanon: "TX-T9", etalon, teamOfCase: new Map([[1, "TX-T9"]]) })
  assert.deepEqual(r.rerunNumbers, [], "в эталонном фильтре его нет")
  assert.deepEqual(r.newFailed.map((t) => t.number), ["39.02.03.07"], "но он уходит в перезапуск")
})

// Регрессия launch 1378507: панель строилась только на nonPassed, поэтому упавшие
// вне эталона (newFailed) в списке и при копировании отсутствовали — @-список в
// панели выходил короче того, что реально уезжало в Jenkins (97 против 100).
test("rerunRows (панель): @-список панели совпадает с составом рерана — эталон + вне эталона", async () => {
  const { panelRerunRows } = await import("../src/gui-helpers.mjs")
  const snap = {
    nonPassed: [
      { number: "10.02.01", name: "эталонный упавший", status: "broken", rerun: true },
      { number: "11.08.01", name: "эталонный skipped", status: "skipped", rerun: false },
    ],
    newFailed: [
      { number: "08.01.19.01", name: "вне эталона", statuses: ["broken"] },
      { number: "08.01.19.02", name: "вне эталона", statuses: ["passed", "broken"] },
    ],
  }
  const rows = panelRerunRows(snap)
  assert.deepEqual(rows.map((r) => r.number), ["10.02.01", "08.01.19.01", "08.01.19.02"], "skipped не входит")
  assert.deepEqual(rows.map((r) => r.inEtalon), [true, false, false], "внеэталонные помечены")
  assert.equal(rows[1].status, "broken", "статус берётся из statuses[]")
  assert.equal(rows[2].status, "broken", "первый non-pass важнее passed")

  // Инвариант: панель + newFailed = ровно @-список, который уходит в Jenkins.
  const tags = buildTags(rows.map((r) => r.number))
  assert.equal(countTags(tags), 3)
  assert.ok(tags.includes("@08.01.19.01"), "внеэталонный упавший обязан быть в @-списке (правило 15b)")
})

// ── @-список ────────────────────────────────────────────────────────────────

test("buildTags: @-префикс, дедуп, естественная сортировка, разделитель пробел", () => {
  assert.equal(buildTags(["10.02", "02.01", "10.02"]), "@02.01 @10.02")
})

test("cleanNumber: убирает запятую и пробелы", () => {
  assert.equal(cleanNumber("10,02.01"), "1002.01")
  assert.equal(cleanNumber(" 10.02.01 "), "10.02.01")
})

test("verifyTags: ловит пустой список, дубль, токен без @", () => {
  assert.equal(verifyTags("", null).ok, false)
  assert.equal(verifyTags("@01.01 @01.01", 2).ok, false, "дубль")
  assert.equal(verifyTags("01.01", 1).ok, false, "без @")
  assert.equal(verifyTags("@01.01 @02.01", 2).ok, true)
})

// 🔴 Реальный кейс launch 1374034 (регресс): 107 упавших номеров против 107
// токенов, где один номер был заменён путём к .feature. По КОЛИЧЕСТВУ дефект не
// виден — нужна сверка по множествам.
test("verifyTags: сверка по множествам ловит путь вместо номера", () => {
  const expected = ["39.02.15.10", "39.02.15.12", "39.02.15.13", "39.02.15.14"]
  const tags = "@39.02.15.10 @39.02.15.12 @39.02.15.13 "
    + "@RubymineProjects/sfa/features/Tests/QG/TX+T9/TX/39.02/39.02.15/39.02.15.14.feature"

  // Количество совпадает: 4 упавших номера и 4 токена.
  assert.equal(countTags(tags), 4)

  const check = verifyTags(tags, expected)
  assert.equal(check.ok, false, "сверка по множествам обязана упасть")
  assert.deepEqual(check.missing, ["39.02.15.14"], "потерянный номер виден поимённо")
  assert.equal(check.unique, 3, "валидных номеров только 3")
  assert.ok(check.problems.some((p) => p.includes("номер не по формату")), "путь помечен как неверный формат")
})

test("verifyTags: только количество НЕ видит подмену среди валидных номеров", () => {
  const expected = ["01.01", "02.02", "39.02.15.14"]
  const tags = "@01.01 @02.02 @39.02.15.13" // три валидных токена, один номер не тот

  assert.equal(verifyTags(tags, 3).ok, true, "сверка по длине дефект пропускает — так и было")
  const check = verifyTags(tags, expected)
  assert.equal(check.ok, false)
  assert.deepEqual(check.missing, ["39.02.15.14"])
  assert.deepEqual(check.extra, ["39.02.15.13"])
})

test("verifyTags: лишний номер (в списке есть, в запуске не упал) виден поимённо", () => {
  const check = verifyTags("@01.01 @02.02 @03.03", ["01.01", "02.02"])
  assert.equal(check.ok, false)
  assert.deepEqual(check.extra, ["03.03"])
  assert.deepEqual(check.missing, [])
})

test("verifyTags: Set как ожидание работает так же, как массив", () => {
  const ok = verifyTags("@01.01 @02.02", new Set(["02.02", "01.01"]))
  assert.equal(ok.ok, true)
  assert.equal(ok.expected, 2)
})

test("numbersFromTags: путь к .feature и мусор отбрасываются, номера дедуплицируются", () => {
  const tags = "@10.02 @01.01 @01.01 @RubymineProjects/sfa/features/19.08.02.feature"
  assert.deepEqual(numbersFromTags(tags), ["01.01", "10.02"])
})

// ── инварианты счёта скана ──────────────────────────────────────────────────

test("verifyScanCounts: сходится на реальных цифрах launch 1374034", () => {
  // 301 строка: passed 144, broken 153, failed 2, пустых 2; номеров 157.
  const check = verifyScanCounts({
    rowsScanned: 301,
    totalElements: 301,
    rowCounts: { passed: 144, failed: 2, broken: 153, skipped: 0 },
    unknownStatusRows: 2,
    numberCounts: { passed: 49, failed: 0, broken: 107, skipped: 0 },
    numbersTotal: 157,
    otherAggregate: 1,
  })
  assert.equal(check.ok, true, check.problems.join("; "))
  assert.equal(check.rowsSum, 301)
  assert.equal(check.numSum, 157)
})

test("verifyScanCounts: потерянный хвост прогона ловится", () => {
  const check = verifyScanCounts({
    rowsScanned: 200,
    totalElements: 301,
    rowCounts: { passed: 200, failed: 0, broken: 0, skipped: 0 },
    numberCounts: { passed: 200, failed: 0, broken: 0, skipped: 0 },
    numbersTotal: 200,
  })
  assert.equal(check.ok, false)
  assert.ok(check.problems.some((p) => p.includes("хвост")))
})

test("verifyScanCounts: невыясненный статус строки не должен теряться", () => {
  const check = verifyScanCounts({
    rowsScanned: 301,
    totalElements: 301,
    rowCounts: { passed: 144, failed: 2, broken: 153, skipped: 0 }, // пустые не учтены
    unknownStatusRows: 0,
    numberCounts: { passed: 49, failed: 0, broken: 107, skipped: 0 },
    numbersTotal: 157,
    otherAggregate: 1,
  })
  assert.equal(check.ok, false)
  assert.ok(check.problems.some((p) => p.includes("Σ статусов строк 299")))
})

test("verifyScanCounts: расхождение по номерам ловится", () => {
  const check = verifyScanCounts({
    rowsScanned: 10,
    totalElements: 10,
    rowCounts: { passed: 8, failed: 2, broken: 0, skipped: 0 },
    numberCounts: { passed: 7, failed: 0, broken: 0, skipped: 0 },
    numbersTotal: 10,
  })
  assert.equal(check.ok, false)
  assert.ok(check.problems.some((p) => p.includes("по номерам")))
})

// Независимый источник: агрегат строк самого TestOps (/api/rs/launch/{id}/statistic).
test("verifyAgainstStatistic: совпадает с сервером на launch 1374034", () => {
  const check = verifyAgainstStatistic({
    statistic: { passed: 144, failed: 2, broken: 153, skipped: 0, other: 2, total: 301 },
    rowCounts: { passed: 144, failed: 2, broken: 153, skipped: 0 },
    unknownStatusRows: 2,
    covered: true,
  })
  assert.equal(check.checked, true)
  assert.equal(check.ok, true, check.problems.join("; "))
})

test("verifyAgainstStatistic: расхождение по статусу и по total ловит", () => {
  const check = verifyAgainstStatistic({
    statistic: { passed: 144, failed: 2, broken: 153, skipped: 0, other: 2, total: 301 },
    rowCounts: { passed: 143, failed: 2, broken: 153, skipped: 0 },
    unknownStatusRows: 2,
    covered: true,
  })
  assert.equal(check.ok, false)
  assert.ok(check.problems.some((p) => p.includes("passed: у нас 143")))
  assert.ok(check.problems.some((p) => p.includes("всего строк")))
})

test("verifyAgainstStatistic: при частичном покрытии (фильтр по команде) не сверяет", () => {
  const check = verifyAgainstStatistic({
    statistic: { passed: 144, failed: 2, broken: 153, skipped: 0, other: 2, total: 301 },
    rowCounts: { passed: 20, failed: 0, broken: 5, skipped: 0 },
    unknownStatusRows: 0,
    covered: false,
  })
  assert.equal(check.checked, false)
  assert.equal(check.ok, true, "сравнивать подмножество с целым нельзя")
})

test("truncateTags: режет по целым токенам", () => {
  const t = truncateTags("@01.01 @02.02 @03.03", { maxChars: 12 })
  assert.equal(t.truncated, true)
  assert.ok(t.text.endsWith("@02.02") || t.text.split(" ").length <= 2)
  assert.equal(t.total, 3, "всего токенов известно и при обрезке")
  assert.ok(t.count < t.total, "count — сколько осталось, чтобы предупредить о потере")
})

test("countTags: считает токены", () => {
  assert.equal(countTags("@01.01 @02.02"), 2)
  assert.equal(countTags(""), 0)
})

// ── полнота упавших: ни один не исчезает (I3) ───────────────────────────────

test("filterResults: упавший без Team при выбранной команде НЕ исчезает (в nonPassedExcluded)", () => {
  const rows = [
    row("01.01.01 Свой", "broken", 10),
    row("01.01.02 Чужой без Team", "failed", 11),
  ]
  const etalon = { exists: true, numbers: new Set(["01.01.01", "01.01.02"]) }
  // teamOfCase не содержит 11 → команда не определена
  const teamOfCase = new Map([[10, "TX-T9"]])
  const r = filterResults({ rows, teamCanon: "TX-T9", etalon, teamOfCase })
  assert.deepEqual(r.nonPassed.map((x) => x.number), ["01.01.01"], "в основной список только свой")
  assert.equal(r.nonPassedExcluded.length, 1, "чужой не потерян")
  assert.equal(r.nonPassedExcluded[0].number, "01.01.02")
  assert.equal(r.nonPassedExcluded[0].reason, "no-team")
})

test("filterResults: упавший без номера — в noNumberNonPass, не в бакете \"\"", () => {
  const rows = [
    row("Без номера упал", "broken", 5),
    row("01.01.01 Свой", "passed", 10),
  ]
  const r = filterResults({
    rows, teamCanon: null, etalon: { exists: false, numbers: new Set() },
    taggedIds: new Set(), teamOfCase: new Map(),
  })
  assert.equal(r.noNumberNonPass.length, 1)
  assert.equal(r.noNumberNonPass[0].status, "broken")
  assert.deepEqual(r.rerunNumbers, [], "без номера в @-список не идёт")
})

test("verifyExhaustive: все упавшие разложены — ok", () => {
  const check = verifyExhaustive({
    allRowCounts: { passed: 10, failed: 2, broken: 3, skipped: 1 },
    nonPassIncludedRows: 4,
    nonPassExcludedRows: 2,
    noNumberNonPassRows: 0,
  })
  // failed 2 + broken 3 + skipped 1 = 6; вкл 4 + вне 2 + без номера 0 = 6
  assert.equal(check.totalNonPass, 6)
  assert.equal(check.ok, true, check.problems.join("; "))
})

test("verifyExhaustive: пропавший упавший ловится", () => {
  const check = verifyExhaustive({
    allRowCounts: { passed: 10, failed: 2, broken: 3, skipped: 0 },
    nonPassIncludedRows: 3,
    nonPassExcludedRows: 1,
    noNumberNonPassRows: 0,
  })
  // 5 упавших, разложено 4
  assert.equal(check.ok, false)
  assert.ok(check.problems[0].includes("упавших"))
})

test("filterResults: глобальный allRowCounts считает ВСЕ строки (до фильтра)", () => {
  const rows = [
    row("01.01.01 Свой", "passed", 10),
    row("01.01.02 Чужой", "passed", 11),
    row("01.01.03 Свой упал", "broken", 12),
  ]
  const etalon = { exists: true, numbers: new Set(["01.01.01", "01.01.03"]) }
  const teamOfCase = new Map([[10, "TX-T9"], [12, "TX-T9"]]) // 11 — чужая
  const r = filterResults({ rows, teamCanon: "TX-T9", etalon, teamOfCase })
  assert.equal(r.allRowCounts.passed, 2, "обе passed-строки в глобальном счёте")
  assert.equal(r.allRowCounts.broken, 1)
  assert.equal(r.rowCounts.passed, 1, "а в отфильтрованном — только своя")
})
