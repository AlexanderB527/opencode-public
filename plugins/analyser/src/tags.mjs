// @-список тестов для Jenkins: параметр `tags` джобы DEBUG/<TEAM>.
//
// Формат один-в-один со скиллом (dispatch_team_reruns.py:build_tags):
//   номера с префиксом '@', дедуп, естественная сортировка, разделитель — ПРОБЕЛ.
// Пример: "@01.10.04 @02.01.06 @10.31.06 ..."
import { compareNumbers } from "./core.mjs"

export function withAt(number) {
  const s = String(number ?? "").trim()
  return s.startsWith("@") ? s : `@${s}`
}

// _clean_number: запятая ломает rake-вызов, пробелы внутри — тоже.
export function cleanNumber(number) {
  return String(number ?? "").replace(/[,，]/g, "").replace(/\s+/g, "")
}

export function buildTags(numbers) {
  const unique = [...new Set((numbers ?? []).map(cleanNumber).filter(Boolean))]
  unique.sort(compareNumbers)
  return unique.map(withAt).join(" ")
}

export function countTags(tagsText) {
  const text = String(tagsText ?? "").trim()
  return text ? text.split(/\s+/).length : 0
}

// Формат номера теста в @-списке. Путь к `.feature` (…/39.02.15.14.feature),
// URL и прочие «умные ссылки» под этот шаблон не проходят — и это главное,
// что ловит проверка: Jenkins такой тег не сматчит ни с одним тестом.
const TAG_NUMBER_RE = /^\d{2}(?:\.\d{2,3})+$/

// Номера, разобранные из готового @-списка (только валидные токены, дедуп).
export function numbersFromTags(tagsText) {
  const text = String(tagsText ?? "").trim()
  if (!text) return []
  const out = new Set()
  for (const tok of text.split(/\s+/)) {
    const bare = cleanNumber(tok.replace(/^@/, ""))
    if (TAG_NUMBER_RE.test(bare)) out.add(bare)
  }
  return [...out].sort(compareNumbers)
}

// Проверка готового @-списка перед отправкой в Jenkins.
//
// expected:
//   • массив / Set номеров — СВЕРКА ПО МНОЖЕСТВАМ (канон): ловит и потерянный
//     номер, и лишний токен (в т.ч. путь к .feature вместо номера). Только так
//     видно частичную подмену: 107 упавших против 107 токенов, где один номер
//     заменён путём, по количеству сходится и остаётся незамеченным.
//   • число — историческая сверка «только количество». Оставлено для обратной
//     совместимости, но по количеству дефект подмены не виден — не использовать
//     в новом коде.
//   • null — только структурные проверки (пустой список, @, формат, дубли).
export function verifyTags(tagsText, expected = null) {
  const problems = []
  const text = String(tagsText ?? "").trim()
  const tokens = text ? text.split(/\s+/) : []
  if (!text) problems.push("пустой @-список")

  const seen = new Set()
  for (const tok of tokens) {
    if (!tok.startsWith("@")) problems.push(`токен без @: «${tok}»`)
    const raw = tok.replace(/^@/, "")
    const bare = cleanNumber(raw)
    if (!TAG_NUMBER_RE.test(bare)) {
      problems.push(`номер не по формату: «${tok}»`)
      continue // путь/мусор в множество номеров не попадает — он уйдёт в extra ниже
    }
    if (bare !== raw) problems.push(`в номере мусор: «${tok}»`)
    if (seen.has(bare)) problems.push(`дубль: «${tok}»`)
    seen.add(bare)
  }

  let expectedCount = null
  let missing = []
  let extra = []

  if (Array.isArray(expected) || expected instanceof Set) {
    const want = new Set([...(expected ?? [])].map(cleanNumber).filter(Boolean))
    expectedCount = want.size
    missing = [...want].filter((n) => !seen.has(n)).sort(compareNumbers)
    extra = [...seen].filter((n) => !want.has(n)).sort(compareNumbers)
    if (missing.length) {
      problems.push(`в запуске упали, а в списке НЕТ (${missing.length}): ${missing.map(withAt).join(" ")}`)
    }
    if (extra.length) {
      problems.push(`в списке есть, а в запуске НЕ упали (${extra.length}): ${extra.map(withAt).join(" ")}`)
    }
  } else if (typeof expected === "number") {
    expectedCount = expected
  }

  if (expectedCount !== null && tokens.length !== expectedCount) {
    problems.push(`в списке ${tokens.length} номеров, ожидалось ${expectedCount}`)
  }

  return { ok: problems.length === 0, count: tokens.length, unique: seen.size, expected: expectedCount, missing, extra, problems }
}

// Обрезка готового @-списка для промпта/чата: полный список из сотен номеров
// не должен забивать контекст. Принимает уже собранную строку tags.
// Возвращает { text, truncated, total, count } — text можно вставлять в параметр
// tags как есть, только если truncated = false; count — сколько токенов осталось.
export function truncateTags(tagsText, { maxChars = 2000 } = {}) {
  const full = String(tagsText ?? "").trim()
  const total = countTags(full)
  if (full.length <= maxChars) return { text: full, truncated: false, total, count: total }

  // Режем по целым токенам, чтобы не оборвать номер на середине.
  let cut = ""
  for (const token of full.split(/\s+/)) {
    const next = cut ? `${cut} ${token}` : token
    if (next.length > maxChars) break
    cut = next
  }
  // count — сколько токенов реально осталось в text: вызывающая сторона обязана
  // предупредить, что копировать обрезанный список нельзя (потеря тестов).
  return { text: cut, truncated: true, total, count: countTags(cut) }
}
