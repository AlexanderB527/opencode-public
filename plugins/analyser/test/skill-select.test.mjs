// Проверка серверной части: skillFor доступен и RPC-контракт цел.
import { buildPrompt, skillFor, SKILL_RERUN, SKILL_ANALYSIS } from "../src/prompt.mjs"

const rerun = { runKind: { value: "rerun" }, launch: { id: 7, name: "R" }, filtered: {}, integrity: {} }
const main = { runKind: { value: "main" }, launch: { id: 8, name: "M" }, filtered: {}, integrity: {} }

const checks = {
  "SKILL_RERUN value": SKILL_RERUN === "testops-rerun-triage",
  "SKILL_ANALYSIS value": SKILL_ANALYSIS === "testops-analysis",
  "rerun -> triage": skillFor(rerun) === SKILL_RERUN,
  "main -> analysis": skillFor(main) === SKILL_ANALYSIS,
  "undefined brief is safe": skillFor(undefined) === SKILL_ANALYSIS,
  "prompt builds for rerun": buildPrompt(rerun).includes("TRIAGE::RERUN"),
  "prompt builds for main": buildPrompt(main).includes("testops-analysis"),
}

let failed = 0
for (const [name, ok] of Object.entries(checks)) {
  if (!ok) failed++
  console.log((ok ? "OK   " : "FAIL ") + name)
}
console.log(failed ? `${failed} FAILED` : "server-side checks passed")
process.exit(failed ? 1 : 0)
