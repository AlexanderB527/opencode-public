// Server-часть плагина «Analyzer» (разбор автотестов TestOps).
//
// Плагин называется plugin-analyser, чтобы не путаться со скиллом
// testops-analysis: плагин считает и запускает, скилл разбирает.
// Каталог: plugins/analyser. Панель называется «Analyzer» и имеет
// две вкладки: «Анализ» (скан, эталон, реран) и «Триаж» (классификация + deep).
//
// Два потребителя:
//   1. GUI-панель — через ctx.rpc (brief/analyze), данные считаются в Node;
//   2. модель — через tool plugin_testops_analyzer_brief (тот же расчёт, текстовый рендер).
//
// Расчёт фильтров повторяет скилл testops-analysis (команда ИЛИ тег тестировщика,
// эталоны QG/RM/HF), но выполняется по REST прямо в плагине — без python.
import { createHash } from "node:crypto"
import { parseLaunchId, testopsConfig } from "./src/api.mjs"
import { Plugin } from "@opencode/plugin"
import { TestopsAnalyzerRpc } from "./src/rpc.ts"
import { buildBrief, collectLaunch } from "./src/brief.mjs"
import { buildPrompt, skillFor } from "./src/prompt.mjs"
import { triagePrompt, parseNumbers, triageSkill, SKILL_RERUN } from "./src/triage.mjs"
import { skillScript } from "./src/skill-paths.mjs"
import { remember, stateSnapshot } from "./src/state.mjs"
import { MODES, teamOptions } from "./src/teams.mjs"
import { rerunPreview, rerunTeam, rerunAllTeams } from "./src/dispatch.mjs"
import { truncateTags } from "./src/tags.mjs"
import { collectTeamReruns } from "./src/brief.mjs"
import { cacheKey } from "./src/cache.mjs"
import { registerCodeMode } from "./src/code-mode/tools.ts"

// ── сетевые ошибки по-человечески ────────────────────────────────────────────

function friendly(e) {
  const msg = String(e?.message ?? e)
  if (msg.includes("ENOTFOUND")) {
    const host = (msg.match(/ENOTFOUND\s+(\S+)/) ?? [])[1] ?? "внутренний хост"
    return `Нет доступа к ${host}: не резолвится DNS. Проверь VPN / корпоративную сеть.`
  }
  if (msg.includes("ETIMEDOUT") || msg.includes("timeout") || msg.includes("таймаут")) {
    return "TestOps не ответил вовремя. Проверь VPN."
  }
  if (msg.includes("401")) {
    return "TestOps отклонил авторизацию (401): проверь токен в opencode.json (mcp.servers.testops.command)."
  }
  if (msg.includes("ECONNREFUSED")) return "Соединение с TestOps отклонено — проверь адрес стенда."
  return msg
}

// RPC и tool НИКОГДА не бросают наружу: платформа отвечает HTTP 500 и панель
// показывает «RPC call failed» без причины. Отдаём { error } — UI покажет текст.
function safe(promise) {
  return Promise.resolve(promise).catch((e) => JSON.stringify({ error: friendly(e) }))
}

// Вход RPC-методов. ctx.rpc.register выводит типы из JSON Schema, поэтому задаём их здесь явно.
type RpcInput = {
  link?: string
  team?: string
  tag?: string
  mode?: string
  runKind?: string
  withMessages?: boolean
  force?: boolean
  numbers?: string
  planId?: string
  autoDispatch?: boolean
}

function briefParams(input: RpcInput) {
  return {
    link: String(input?.link ?? ""),
    team: String(input?.team ?? ""),
    tag: String(input?.tag ?? ""),
    mode: String(input?.mode ?? "QG").toUpperCase(),
    runKind: String(input?.runKind ?? "auto"),
    withMessages: Boolean(input?.withMessages),
  }
}

const inFlight = new Map()
const dispatchInFlight = new Set()
const launchCache = new Map()

async function launchSnapshot(params, fresh = false) {
  const cfg = { ...testopsConfig(), requireStable: true, freshMetadata: fresh }
  if (fresh) return collectLaunch(params, cfg)
  const key = cacheKey("launch", { source: cfg.url, credential: createHash("sha256").update(cfg.token).digest("hex"), launchId: parseLaunchId(params.link), tag: params.tag })
  const previous = launchCache.get(key)
  if (previous && previous.expires > Date.now()) return previous.snapshot
  if (inFlight.has(key)) return inFlight.get(key)
  const work = collectLaunch(params, cfg).then(snapshot => {
    if (snapshot.unchanged && snapshot.results.complete && snapshot.tagged.complete && !snapshot.teams.skipped) {
      if (launchCache.size >= 4) launchCache.delete(launchCache.keys().next().value)
      launchCache.set(key, { snapshot, expires: Date.now() + 30_000 })
    }
    return snapshot
  }).finally(() => inFlight.delete(key))
  inFlight.set(key, work)
  return work
}

async function briefCached(input) {
  const params = briefParams(input)
  const source = await launchSnapshot(params, Boolean(input?.force))
  return buildBrief(params, source.cfg, source)
}

async function planDispatch(input, fresh = false) {
  const params = briefParams(input)
  const source = await launchSnapshot(params, fresh || Boolean(input?.force))
  const snap = await buildBrief(params, source.cfg, source)
  if (!source.stable || !source.statistic || snap.filtered?.partial
      || !snap.integrity?.canDispatch || !snap.filtered?.complete
      || (params.team.trim() && !snap.filters?.teamCanon)
      || snap.noNumberNonPass?.some(row => row.status !== "skipped")) {
    return {
      error: "Состав TestOps не подтверждён: проверь неизменность запуска (lastModifiedDate), полноту чтения, метаданные команд и статистику",
      blocked: true,
    }
  }

  const teamCanon = snap.filters.teamCanon
  let preview
  if (teamCanon) {
    if (snap.nonPassedExcluded.some(row => row.status !== "skipped" && !row.team)) {
      return { error: "Есть упавшие тесты без подтверждённой команды", blocked: true }
    }
    const etalon = snap.filters.etalon
    if (!etalon.exists || !etalon.pin?.ok) {
      return { error: "Эталон команды отсутствует или повреждён", blocked: true }
    }
    const args = {
      teamCanon,
      nonPassedNumbers: snap.nonPassed.filter(row => row.rerun !== false).map(row => row.number),
      newFailedNumbers: snap.newFailed.map(row => row.number),
    }
    preview = { all: false, plan: rerunPreview(args, source.registry), args, etalonRevision: etalon.revision, filtered: snap.filtered, newFailedCount: snap.filtered.newFailed ?? 0 }
  } else {
    const all = await collectTeamReruns(params, source)
    if (all.partial || all.teams.some(team => team.blocked || !team.tagsOk
        || (team.count && (!team.etalonExists || !team.etalonPin?.ok)))) {
      return { error: "Состав по командам не подтверждён", blocked: true, warnings: all.warnings }
    }
    preview = { ...all, all: true }
  }
  const planId = createHash("sha256").update(JSON.stringify({
    launchId: source.launchId,
    modified: source.launch.lastModifiedDate,
    mode: params.mode,
    tag: params.tag,
    rows: source.results.rows.map(row => [String(row.id), row.status]).sort(([a], [b]) => a.localeCompare(b)),
    plans: preview.all ? preview.teams : [preview.plan, preview.etalonRevision],
  })).digest("hex")
  return { ...preview, planId, registry: source.registry }
}

// ── текстовый рендер для tool ────────────────────────────────────────────────

function renderBrief(snap) {
  const f = snap.filtered ?? {}
  const fl = snap.filters ?? {}
  const rk = snap.runKind ?? {}
  const kindLabel = rk.value === "rerun" ? "РЕРАН (перезапуск только упавших)" : "основной прогон"
  const kindSource = rk.source === "user" ? "указано пользователем" : "определено автоматически"
  const kindConfidence = rk.source === "detected" && rk.confidence === "low" ? " — НЕ подтверждено, уточни" : ""

  const head = [
    `Запуск: ${snap.launch?.name ?? "—"}`,
    `  ${snap.launch?.url ?? ""}`,
    `  изменён ${snap.launch?.modified ?? "—"} · ${snap.launch?.closed ? "закрыт" : "идёт"} · проект ${snap.launch?.projectId ?? "—"}`,
    `Фильтры: команда ${fl.teamCanon || "не задана"} · тег ${fl.tag || "не задан"} · режим ${fl.mode}`
      + (fl.etalon?.exists
        ? ` · эталон ${fl.etalon.count} тестов, покрытие ${fl.etalon.coverage ?? "?"}%`
          + (fl.etalon.missing ? `, не запускалось ${fl.etalon.missing}` : "")
        : " · эталона нет"),
    `Тип: ${kindLabel} (${kindSource})${kindConfidence}`,
  ]

  const stat = snap.launchStatistic
  if (stat) {
    head.push(`Весь запуск: passed ${stat.passed} · failed ${stat.failed} · broken ${stat.broken} · skipped ${stat.skipped}`
      + (stat.total ? ` · всего ${stat.total}` : ""))
  }
  // Полнота чтения: без этой строки потеря строк при пагинации выглядела бы как норма.
  head.push(
    `Прочитано: страниц ${f.pages ?? "?"} · строк ${f.totalElements ?? f.results ?? 0}`
      + ` · complete ${f.complete ? "да" : "НЕТ"}`,
  )
  head.push(
    `По фильтру (по номерам тестов): ${f.total ?? 0} · passed ${f.passed ?? 0} · failed ${f.failed ?? 0}`
      + ` · broken ${f.broken ?? 0} · skipped ${f.skipped ?? 0}`
      + (f.passRate !== null && f.passRate !== undefined ? ` · проходимость ${f.passRate}%` : "")
      + ` · с ошибками ${f.nonPassedNumbers ?? 0}`,
  )
  head.push(
    `Строк результатов: ${f.results ?? 0}`
      + ` (passed ${f.passedRows ?? 0} · failed ${f.failedRows ?? 0}`
      + ` · broken ${f.brokenRows ?? 0} · skipped ${f.skippedRows ?? 0})`,
  )
  if (f.skippedExcluded) {
    head.push(`В @-список не входят: ${f.skippedExcluded} skipped (для раздачи skipped = PASS, как в dispatch скилла).`)
  }
  if (f.partial) head.push("ВНИМАНИЕ: сводка частичная (лимит определения команды) — полный проход делает скилл.")
  if (f.complete === false) head.push("ВНИМАНИЕ: чтение результатов неполное — цифры могут быть занижены.")

  // Для модели — компактный Jenkins @-список (с обрезкой), а не развёрнутый
  // «номер статус — название» из сотен строк: иначе вывод забивает контекст.
  const tags = truncateTags(snap.rerunTags ?? "", { maxChars: 3000 })
  const warnings = (snap.warnings ?? []).map((w) => `- ${w}`)

  // Целостность: сходимость счёта и сверка @-списка по множествам (а не по длине).
  // Показываем до списка — иначе модель примет расхождение за норму.
  const integrity = snap.integrity
  if (integrity) {
    const t = integrity.tags ?? {}
    const st = integrity.statistic ?? {}
    head.push(
      `Целостность: счёт ${integrity.scan?.ok ? "сходится" : "НЕ сходится"}`
        + ` · со статистикой TestOps ${st.checked ? (st.ok ? "совпадает" : "РАСХОДИТСЯ") : (integrity.scanTotals?.ok === false ? "РАСХОДИТСЯ" : "не сверялось")}`
        + ` · учёт упавших ${integrity.accounting?.ok ? "сходится" : "НЕ сходится"}`
        + ` · @-список ${t.blocked ? "заблокирован (гейт эталона)" : t.ok ? "согласован" : "НЕ согласован"}`
        + ` (токенов ${t.tokens ?? 0} · уникальных ${t.unique ?? 0} · ожидалось ${t.expected ?? 0})`,
    )
    if (integrity.canDispatch === false) {
      head.push("ВНИМАНИЕ: реран по этому снимку запускать НЕЛЬЗЯ — сначала устрани расхождения.")
    }
  }

  const out = [...head]
  if (tags.text) {
    out.push(
      "",
      `@-список для Jenkins (${tags.total} тестов${tags.truncated ? ", показана часть" : ""}):`,
      tags.text,
    )
    if (tags.truncated) {
      out.push(
        `(список обрезан: ${tags.count ?? "?"} из ${tags.total} — копировать отсюда НЕЛЬЗЯ, `
          + "полный @-список только из панели, кнопка «копировать @-список»)",
      )
    }
  } else {
    out.push("", "Не прошедших тестов нет.")
  }

  // Первые несколько с именами — чтобы было видно, о чём речь, без раздувания.
  const preview = (snap.nonPassed ?? []).slice(0, 8).map((r) => {
    const mark = r.origin === "tag" ? " [по тегу]" : r.origin === "both" ? " [команда+тег]" : ""
    return `@${r.number || "—"} ${r.status}${mark} ${r.name}`
  })
  if (preview.length) out.push("", "Первые упавшие:", ...preview)

  // 🔴 Упали, но не прошли фильтр команды/тега — видны отдельно, не в @-списке.
  const excl = snap.nonPassedExcluded ?? []
  if (excl.length) {
    const byReason = {}
    for (const e of excl) byReason[e.reason] = (byReason[e.reason] ?? 0) + 1
    out.push("", `⚠️ Упали, но НЕ попали в фильтр (${excl.length}) — в @-список не входят:`);
    out.push("   причины: " + Object.entries(byReason).map(([k, v]) => `${k}=${v}`).join(", "))
    out.push(...excl.slice(0, 8).map((e) => `   @${e.number} ${e.status} (${e.reason}) ${e.name}`))
  }
  const noNum = snap.noNumberNonPass ?? []
  if (noNum.length) {
    out.push("", `⚠️ Упали без распознанного номера (${noNum.length}) — проверить вручную:`);
    out.push(...noNum.slice(0, 8).map((e) => `   ${e.status} ${e.name}`))
  }

  return [
    ...out,
    ...(warnings.length ? ["", "Предупреждения:", ...warnings] : []),
  ].join("\n")
}

// ── плагин ───────────────────────────────────────────────────────────────────

export default Plugin.define({
  id: "plugin-analyser",

  async setup(ctx) {
    await ctx.rpc.register(TestopsAnalyzerRpc, {
      options: async () => safe(Promise.resolve(JSON.stringify({
        teams: teamOptions(),
        modes: MODES,
        runKinds: ["auto", "main", "rerun"],
        state: stateSnapshot(),
      }))),

      brief: async (input: RpcInput) => safe(briefCached(input).then((snap) => JSON.stringify(snap))),

      // analyze = снимок + готовый промпт + запоминание настроек для следующего открытия панели.
      analyze: async (input: RpcInput) => safe((async () => {
        const params = briefParams(input)
        const source = await launchSnapshot(params, Boolean(input?.force))
        const snap = await buildBrief(params, source.cfg, source)
        let prompt = buildPrompt(snap)
        if (snap.runKind.value === "rerun") {
          if (!source.stable || !source.statistic || !snap.filtered.complete || !snap.integrity.statistic.ok) {
            return JSON.stringify({ error: "Сбор рерана не подтверждён: запуск менялся во время чтения или прочитан не полностью. Перечитай запуск." })
          }
          // Скилл сканирует запуск сам (отдельного снимка он не читает), поэтому плагин
          // только проверил состав выше и передаёт команду запуска классификатора.
          prompt += "\nСостав рерана сверен плагином. Для классификации запусти "
            + "py -X utf8 " + skillScript(SKILL_RERUN, "classify_rerun.py") + " --launch-id " + source.launchId + "."
        }
        const state = remember(briefParams(input))
        // Скилл прикрепляется детерминированно: панель передаёт его в session.prompt(skills).
        return JSON.stringify({ prompt, state, launch: snap.launch, filtered: snap.filtered, runKind: snap.runKind,
          skill: skillFor(snap) })
      })()),

      rerunPreview: async (input: RpcInput) => safe(planDispatch(input).then(({ registry, ...preview }) => JSON.stringify(preview))),

      // Вкладка «Триаж»: ссылка + необязательные номера. Скилл выбирается по наличию номеров.
      triagePrompt: async (input: RpcInput) => safe(Promise.resolve((() => {
        const numbers = parseNumbers(input?.numbers)
        const prompt = triagePrompt({ link: input?.link, numbers: input?.numbers })
        return JSON.stringify({ prompt, numbers, skill: triageSkill(numbers) })
      })())),

      rerun: async (input: RpcInput) => safe((async () => {
        const { registry, ...preview } = await planDispatch(input, true)
        if (preview.error) return JSON.stringify(preview)
        if (input?.planId && input.planId !== preview.planId) {
          return JSON.stringify({ error: "План изменился. Проверь новый состав и подтверди повторно.", blocked: true, preview })
        }
        if (!input?.planId && input?.autoDispatch !== true) {
          return JSON.stringify({ error: "Сначала сформируй и подтверди план рерана.", blocked: true, preview })
        }
        if (dispatchInFlight.has(preview.planId)) {
          return JSON.stringify({ error: "Этот план уже отправляется в Jenkins", blocked: true })
        }
        dispatchInFlight.add(preview.planId)
        try {
          if (!preview.all) return JSON.stringify({ all: false, ok: true, ...await rerunTeam(preview.args, registry) })
          const results = await rerunAllTeams(preview.teams, registry)
          const byStatus = value => results.filter(row => row.status === value).length
          return JSON.stringify({
            all: true, launch: preview.launch, totalTests: preview.totalTests,
            withFailures: preview.withFailures, warnings: preview.warnings, results,
            triggered: byStatus("triggered"), alreadyDispatched: byStatus("already_dispatched"),
            noFailures: byStatus("no_failures"),
            errors: byStatus("error") + byStatus("no_job") + byStatus("disabled"),
          })
        } finally {
          dispatchInFlight.delete(preview.planId)
        }
      })()),
    })

    await ctx.tool.transform((editor) => {
      editor.add({
        name: "plugin_testops_analyzer_brief",
        description:
          "Снимок запуска TestOps по ссылке: статистика, фильтр по команде (team_jobs) и тегу тестировщика, "
          + "режим QG/RM/HF, основной прогон или реран, список не прошедших тестов с номерами @NN.NN. "
          + "Правила фильтрации совпадают со скиллом testops-analysis. "
          + "Дальше разбор делает скилл testops-analysis: для РЕРАНА — режим classify (кодовое слово TRIAGE::RERUN), "
          + "для основного прогона — режим разбора запуска.",
        input: {
          type: "object",
          properties: {
            link: { type: "string", description: "Ссылка на запуск TestOps (/launch/<id>) или его id" },
            team: { type: "string", description: "Команда: BIT, ECOM, TACO, TAMUL, TCAT, TE, TFU, TMMB, TPR, TREX, TSPB, TT, TX-T9" },
            tag: { type: "string", description: "Тег тестировщика в TestOps (AQL tag = \"...\")" },
            mode: { type: "string", enum: ["QG", "RM", "HF"], description: "Тип прогона: QG, RM или HF" },
            runKind: { type: "string", enum: ["auto", "main", "rerun"], description: "Основной прогон или реран (auto — эвристика)" },
          },
          required: ["link"],
          additionalProperties: false,
        },
        execute: async (args) => {
          try {
            const snap = await briefCached(args ?? {})
            return { content: renderBrief(snap) }
          } catch (e) {
            return { content: `Ошибка разбора: ${friendly(e)}` }
          }
        },
      })
    })
    try {
      return await registerCodeMode(ctx)
    } catch {
      console.warn("[testops-code-mode] Registration unavailable; existing TestOps tools remain active.")
    }
  },
})
