// Помощники панели (gui.tsx), вынесенные отдельно, чтобы покрывать их node --test.
//
// Причина выделения: gui.tsx тянет @opencode/plugin — в node-тесте он не грузится.
// А инвариант «список в панели = список, уходящий в Jenkins» проверять обязательно:
// он уже ломался (launch 1378507 — панель показывала 97, в сборку уходило 100).

// Агрегированный статус набора строк теста: первый non-pass, иначе первый.
// Нужен для упавших вне эталона — у них есть только statuses[], без готового status.
export function statusOf(test) {
  const list = test?.statuses ?? []
  return list.find((s) => s !== "passed" && s !== "skipped") ?? list[0] ?? ""
}

// 🔴 Строки, которые реально уйдут в реран: упавшие по эталону + упавшие вне эталона.
//
// Правило 15b скилла: упавший тест команды вне эталона обязан попасть в перезапуск.
// Раньше панель строилась только на nonPassed, поэтому newFailed не показывались
// и не копировались: @-список в панели оказывался короче того, что уходит в Jenkins.
export function panelRerunRows(snap) {
  const rows = (snap?.nonPassed ?? []).filter((r) => r.rerun !== false)
  const extra = (snap?.newFailed ?? []).map((t) => ({
    number: t.number,
    name: t.name,
    status: statusOf(t),
    statuses: t.statuses ?? [],
    team: t.team || "без команды",
    origin: "team",
    testCaseId: t.testCaseId ?? null,
    resultId: t.resultId ?? null,
    rerun: true,
    inEtalon: false,
    url: null,
  }))
  return [...rows.map((r) => ({ ...r, inEtalon: true })), ...extra]
}

// Только номера в формате Jenkins: без пропусков, без пустых, в порядке rows.
export function numbersOf(rows) {
  return (rows ?? []).filter((r) => r?.rerun !== false).map((r) => r?.number).filter(Boolean)
}
