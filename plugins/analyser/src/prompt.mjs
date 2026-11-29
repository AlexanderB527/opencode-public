// Единый шаблон промпта для кнопки «Разобрать»: панель и tool отдают один текст,
// чтобы разбор в чате и в сессии был одинаковым.
//
// ВАЖНО про контекст: полный развёрнутый список «@номер статус — название» из сотен
// тестов раздувает промпт и жжёт контекст. Поэтому сюда попадает только компактный
// @-список для Jenkins (номера через пробел, с обрезкой), а полный список с именами
// остаётся в панели. Скилл сам пересчитает всё по запуску — дублировать не нужно.
//
// РАЗДЕЛЕНИЕ РЕЖИМОВ (два скилла):
//   основной прогон -> testops-analysis, режим разбора запуска;
//   реран           -> testops-rerun-triage, режим classify (кодовое слово TRIAGE::RERUN).
// Скилл рерана прикрепляется детерминированно (skills:[{id,name}]) — панель передаёт его
// через guessSkill в session.prompt, а кодовое слово остаётся резервным сигналом для
// сценариев, где скилл не прикрепился (tool, ручной ввод, старый клиент).
import { truncateTags } from "./tags.mjs"

// Сколько максимум символов @-списка тащить в промпт (Jenkins-формат компактный).
const TAGS_MAX_CHARS = 3000

// Кодовое слово запуска режима classify. Должно совпадать с
// skills/testops-rerun-triage/scripts/code_parser.py (CODE_WORD).
const CODE_WORD = "TRIAGE::RERUN"

// Имена скиллов, которые плагин прикрепляет к сообщению.
export const SKILL_RERUN = "testops-rerun-triage"
export const SKILL_ANALYSIS = "testops-analysis"

// Какой скилл прикрепить к этому разбору: реран — триаж, основной прогон — анализ.
export function skillFor(brief) {
  return brief?.runKind?.value === "rerun" ? SKILL_RERUN : SKILL_ANALYSIS
}

export function buildPrompt(brief) {
  const isRerun = brief.runKind?.value === "rerun"
  const launchId = brief.launch?.id ?? ""

  const runKind = isRerun
    ? "РЕРАН — перезапуск только упавших тестов"
    : "ОСНОВНОЙ прогон"
  const runKindNote = brief.runKind?.source === "user"
    ? "тип прогона указал пользователь"
    : `тип прогона определён автоматически (${(brief.runKind?.reasons ?? []).join("; ") || "по составу"})`
      + (brief.runKind?.confidence === "low" ? " — предположительно, уточни, если не совпадает" : "")

  const filters = brief.filters ?? {}
  const tags = truncateTags(brief.rerunTags ?? "", { maxChars: TAGS_MAX_CHARS })

  // 🔴 Первая строка промпта — кодовая строка для рерана: она выбирает скилл
  // и режим до того, как модель начнёт читать остальной текст.
  const parts = []
  if (isRerun && launchId) {
    parts.push(`${CODE_WORD} launch=${launchId}`, "")
  }

  parts.push(
    `Разбери прогон TestOps: ${brief.launch?.url ?? brief.input?.link}`,
    "",
    `Запуск: ${brief.launch?.name ?? "—"}`,
    `Изменён: ${brief.launch?.modified ?? "—"} · закрыт: ${brief.launch?.closed ? "да" : "нет"}`,
    `Режим: ${filters.mode ?? "QG"} · команда: ${filters.teamCanon || filters.team || "все"}`
      + ` · тег тестировщика: ${filters.tag || "не задан"}`,
    `Тип прогона: ${runKind} (${runKindNote})`,
    "",
    `Уже посчитано панелью по фильтрам (${filters.teamCanon || "весь запуск"}${filters.tag ? `, тег «${filters.tag}»` : ""}), счёт по номерам тестов:`,
    `- номеров: ${brief.filtered?.total ?? 0} · passed ${brief.filtered?.passed ?? 0}`
      + ` · failed ${brief.filtered?.failed ?? 0} · broken ${brief.filtered?.broken ?? 0}`
      + ` · skipped ${brief.filtered?.skipped ?? 0}`
      + (brief.filtered?.passRate !== null ? ` · проходимость ${brief.filtered.passRate}%` : ""),
    `- номеров с ошибками: ${brief.filtered?.nonPassedNumbers ?? 0}`
      + (brief.filtered?.newFailed ? ` · из них вне эталона: ${brief.filtered.newFailed}` : ""),
    `- строк результатов: ${brief.filtered?.results ?? 0} (параметризованные тесты дают несколько строк на номер)`,
    `- чтение запуска: ${brief.filtered?.complete ? "полное" : "НЕПОЛНОЕ — цифры могут быть занижены"}`
      + ` (страниц ${brief.filtered?.pages ?? "?"}, строк ${brief.filtered?.results ?? 0}, totalElements ${brief.filtered?.totalElements ?? "?"})`,
  )

  if (brief.filtered?.skippedExcluded) {
    parts.push(`- skipped в @-список не входят (${brief.filtered.skippedExcluded}): для раздачи skipped считается PASS, как в dispatch скилла`)
  }

  if (filters.etalon?.exists) {
    parts.push(`- эталон ${filters.teamCanon}/${filters.mode}: ${filters.etalon.count} тестов, покрытие запуском ${filters.etalon.coverage ?? "?"}%`
      + (filters.etalon.missing ? `, не запускалось ${filters.etalon.missing}` : ""))
  } else if (filters.teamCanon) {
    parts.push(`- эталон ${filters.teamCanon}/${filters.mode} не найден: фильтр был только по полю Team`)
  }
  if (brief.warnings?.length) parts.push("", "Предупреждения:", ...brief.warnings.map((w) => `- ${w}`))

  // Целостность: панель считает два гейта (сходимость счёта + сверка @-списка по
  // множествам). Модель обязана знать результат ДО того, как возьмёт список в работу.
  const integrity = brief.integrity
  if (integrity) {
    const t = integrity.tags ?? {}
    const st = integrity.statistic ?? {}
    parts.push(
      "",
      `Целостность снимка: счёт ${integrity.scan?.ok ? "сходится" : "НЕ сходится"}`
        + ` · со статистикой TestOps ${st.checked ? (st.ok ? "совпадает" : "РАСХОДИТСЯ") : "не сверялось"}`
        + ` · @-список ${t.blocked ? "заблокирован гейтом эталона" : t.ok ? "согласован" : "НЕ согласован"}`
        + ` (токенов ${t.tokens ?? 0}, уникальных номеров ${t.unique ?? 0}, ожидалось ${t.expected ?? 0})`,
    )
    if (Array.isArray(t.missing) && t.missing.length) {
      parts.push(`- в запуске упали, а в списке НЕТ: ${t.missing.map((n) => `@${n}`).join(" ")}`)
    }
    if (Array.isArray(t.extra) && t.extra.length) {
      parts.push(`- в списке есть, а в запуске НЕ упали: ${t.extra.map((n) => `@${n}`).join(" ")}`)
    }
    if (integrity.canDispatch === false) {
      parts.push("- 🔴 Реран по этому снимку запускать НЕЛЬЗЯ: сначала устрани расхождения выше.")
    }
  }

  if (tags.text) {
    parts.push(
      "",
      `@-список для Jenkins (параметр tags, ${tags.total} тестов${tags.truncated ? ", показана часть" : ""}):`,
      tags.text,
    )
    if (tags.truncated) {
      // Копирование обрезанного списка из промпта молча теряет тесты — именно так
      // появлялись «пропущенные» номера. Полный список берётся только из панели.
      parts.push(
        `(список обрезан на ${tags.count ?? "?"} из ${tags.total} — копировать отсюда НЕЛЬЗЯ, `
          + "полный @-список возьми в панели, кнопка «копировать @-список»)",
      )
    }
  }

  // Инструкции различаются по уровню: у рерана — классификация, у основного — полный разбор.
  if (isRerun) {
    parts.push(
      "",
      "Что сделать:",
      `1. Скилл ${SKILL_RERUN} прикреплён к этому сообщению — работай по нему, режим classify (код ${CODE_WORD} в первой строке). Сбор упавших и перезапуск уже выполнен панелью, повторять его не нужно.`,
      "2. Источник данных — TestOps API. Тип сбоя определяй по trace (backtrace результата), а не по одному message:",
      "   `undefined method 'each' for nil:NilClass` при `savon/soap_fault.rb` в стеке — это сбой бэкенда, а не тестовых данных.",
      "3. Проверь гейты скилла: скан complete, «Гейт сходимости групп: OK», доля триажа.",
      "4. Отдай результат строго по канону скилла (порядок блоков не менять): шапка → гейты → типы с долями (система / автотест / дефект / триаж) → группы с подгруппами → триаж-хвост → кандидат на deep → @-список.",
      "   🔴 Построчную таблицу по каждому тесту в чат НЕ выводи: это детализация `items` в JSON. Запускай скрипт без флага --with-rows. Самодельные секции и перестановки блоков запрещены.",
      "5. Триаж-хвост (low confidence) назови отдельно как «требует точечного разбора»; крупнейший кластер предложи на уровень 3 (deep).",
      "6. Отчёт остаётся в чате. Внешние системы публикации не используются.",
    )
  } else {
    parts.push(
      "",
      "Что сделать:",
      "1. Скилл testops-analysis прикреплён к этому сообщению — работай по нему (источник данных — TestOps MCP / REST), не пересчитывай фильтры заново без причины.",
      "2. Если это РЕРАН — анализируй ТОЛЬКО перезапущенные тесты и прямо скажи в отчёте, что это реран;",
      "   отсутствующие в нём тесты падениями НЕ считай. Если основной — оценивай всю картину.",
      "3. Дай @-список для перезапуска, статистику с процентами и классификацию падений (система / автотест / дефект).",
      `4. Если запуск на самом деле РЕРАН (перезапуск только упавших: состав полный, но это повторный прогон), не ограничивайся первичным разбором — перейди в скилл ${SKILL_RERUN} (он тоже прикреплён), режим classify, код: ${CODE_WORD} launch=${launchId || "<ID>"}`,
      "   Автоопределение типа идёт по составу запуска и для полных реранов (когда перезапущено много тестов) может ошибиться в сторону «основного».",
      "5. Отчёт остаётся в чате. Внешние системы публикации не используются.",
    )
  }

  return parts.join("\n")
}
