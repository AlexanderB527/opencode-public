// RPC-контракт между server-частью плагина и окном десктопа.
//
// id обязан начинаться с id плагина: контракт `plugin-analyser.data` может
// предоставить только плагин `plugin-analyser`.
//
// Импорт именно из "@opencode/plugin/rpc": GUI-бандлу доступен только этот
// модуль (корневой "@opencode/plugin" в renderer недоступен — сборка падает).
import { Rpc } from "@opencode/plugin/rpc"

const TEXT = { type: "string" }

// Параметры одного разбора. Общая схема для brief/analyze.
const BRIEF_IN = {
  type: "object",
  properties: {
    link: { type: "string" },
    team: { type: "string" },
    tag: { type: "string" },
    mode: { type: "string", enum: ["QG", "RM", "HF"] },
    runKind: { type: "string", enum: ["auto", "main", "rerun"] },
    withMessages: { type: "boolean" },
    force: { type: "boolean" },
  },
  required: ["link"],
  additionalProperties: false,
}

const RERUN_IN = {
  ...BRIEF_IN,
  properties: { ...BRIEF_IN.properties, planId: { type: "string" }, autoDispatch: { type: "boolean" } },
}

const EMPTY_IN = { type: "object", properties: {}, additionalProperties: false }

// Вкладка «Триаж»: ссылка на запуск и необязательный список номеров тестов.
const TRIAGE_IN = {
  type: "object",
  properties: {
    link: { type: "string" },
    numbers: { type: "string" },
  },
  required: ["link"],
  additionalProperties: false,
}

// Данные передаём JSON-строкой: одна схема на все методы, окно само разбирает.
export const TestopsAnalyzerRpc = Rpc.define({
  id: "plugin-analyser.data",
  methods: {
    // Команды из team_jobs.json, режимы и последние использованные настройки.
    options: { input: EMPTY_IN, output: TEXT },
    // Быстрый снимок без AI: статистика, не-passed список, предупреждения.
    brief: { input: BRIEF_IN, output: TEXT },
    // Готовый промпт разбора (единый шаблон для панели и tool) + запоминание настроек.
    analyze: { input: BRIEF_IN, output: TEXT },
    // План рерана без запуска: джоба, число тестов, @-список.
    rerunPreview: { input: BRIEF_IN, output: TEXT },
    // Фактический запуск Jenkins-джобы рерана (по подтверждению).
    // Классификация рерана — скилл testops-rerun-triage, deep по номерам — testops-deep-triage.
    rerun: { input: RERUN_IN, output: TEXT },
    // Вкладка «Триаж»: ссылка на запуск + необязательный список номеров.
    triagePrompt: { input: TRIAGE_IN, output: TEXT },
  },
  events: {},
})
