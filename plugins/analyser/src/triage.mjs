// Промпт для вкладки «Триаж».
//
// Два режима по одному признаку — заполнен ли список номеров:
//   пусто      -> классификация всего запуска (скилл testops-rerun-triage);
//   заполнено  -> deep по перечисленным тестам (скилл testops-deep-triage).
// Плагин передаёт скилл детерминированно (skills:[{id,name}]), поэтому полагаться
// на догадку модели по описанию не нужно. Кодовое слово остаётся резервным сигналом.

import { skillScript } from "./skill-paths.mjs"

export const SKILL_RERUN = "testops-rerun-triage"
export const SKILL_DEEP = "testops-deep-triage"

const CODE_WORD = "TRIAGE::RERUN"

// Допустимый номер теста SFA: 10.05, 10.05.03, 10.05.03.04.
const NUMBER_RE = /^\d{2}\.\d{2}(?:\.\d{2})*$/

export function parseNumbers(raw) {
  const seen = new Set()
  const result = []
  for (const token of String(raw ?? "").split(/[\s,;]+/)) {
    const value = token.trim().replace(/^@/, "")
    if (!value || !NUMBER_RE.test(value) || seen.has(value)) continue
    seen.add(value)
    result.push(value)
  }
  return result
}

// Что за разбор: deep (есть номера) или классификация запуска.
export function triageSkill(numbers) {
  return numbers?.length ? SKILL_DEEP : SKILL_RERUN
}

// launchId из ссылки или числа — для подстановки в кодовую строку.
export function launchIdOf(link) {
  const text = String(link ?? "").trim()
  if (!text) return null
  if (/^\d+$/.test(text)) return text
  const match = text.match(/\/(?:launch|launches)\/(\d+)/i)
  return match ? match[1] : null
}

export function triagePrompt({ link, numbers }) {
  const launchId = launchIdOf(link)
  if (!launchId) {
    throw new Error("Нужна ссылка на запуск TestOps вида …/launch/1367360 или его числовой id.")
  }
  const parsed = parseNumbers(numbers)
  const skill = triageSkill(parsed)

  if (skill === SKILL_DEEP) {
    const list = parsed.join(" ")
    return [
      `Глубокий разбор тестов запуска ${launchId} (уровень 3).`,
      `Корень артефактов: ~/.qa-artifacts. Номера тестов для разбора: ${list}.`,
      "Что сделать:",
      "1. Запусти py -X utf8 " + skillScript(SKILL_DEEP, "deep_dig.py") + " --launch-id " + launchId + ' --numbers "' + list + '"',
      "   (номер без @ тоже принимается; повторные номера не нужны).",
      "2. Проверь, что каждый номер реально есть в запуске и не PASS: расхождение назови явно,",
      '   а не подменяй догадкой. Номера не из запуска — в блок «нет в запуске».',
      "3. На каждый кластер дай блок: тип (система / автотест / не подтверждено), ошибка, стек,",
      "   evidence, причина, confidence, решение и адресат.",
      "4. Причина без evidence не выдаётся: «не подтверждено» — валидный результат.",
      "5. Скрипт сам читает из TestOps: message, trace, шаги тест-кейса (/api/testcase/{id}/step) и описание.",
      "   Git, Confluence и логи он НЕ проверяет — это делаешь ты, и только инструментами:",
      "   - git: MCP bitbucket или локальный клон (номер теста → локатор из own_frame → фрагмент ошибки; не больше 4 попыток);",
      "   - Confluence: MCP atlassian (поиск по номеру теста и тексту ошибки);",
      "   - логи: только если в окружении есть UI-инструмент. Скриншоты в чат НЕ выгружать — цитировать текст.",
      "   Ключи для поиска бери из вывода скрипта: own_frame, локатор, первый текстовый шаг.",
      "6. В каждом блоке строка «Источники: …» с фактическим статусом: проверено / не проверялось / недоступно.",
      "   «Проверено» ставится только при выводе инструмента в этом разговоре (файл:строка, ссылка, текст лога).",
      "7. Код не менять, дефекты не заводить, в Confluence не публиковать.",
      "",
      "Если доступа к TestOps API нет — назови это и остановись, не выдумывай данные.",
    ].join("\n")
  }

  return [
    `${CODE_WORD} launch=${launchId}`,
    `Классификация запуска ${launchId} (уровень 2): разбор всех упавших, без списка номеров.`,
    "Что сделать:",
    "1. Запусти py -X utf8 " + skillScript(SKILL_RERUN, "classify_rerun.py") + " --launch-id " + launchId + ".",
    "2. Тип сбоя определяй по trace (backtrace), а не по одному message.",
    "3. Проверь гейты: скан complete, схождение групп, доля триажа. Не сошлось — вердикт не выдавай.",
    "4. Отдай результат по канону: шапка → гейты → типы с долями → группы с подгруппами →",
    "   триаж-хвост → кандидат на deep → @-список. Построчную таблицу по каждому тесту не выводить.",
    "5. Крупнейший подтверждённый кластер предложи на уровень 3 (вкладка «Триаж» с номерами).",
  ].join("\n")
}
