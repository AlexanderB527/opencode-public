// Серверная часть: RPC triagePrompt выбирает скилл по наличию номеров.
import assert from "node:assert/strict"
import { test } from "node:test"
import { triagePrompt, parseNumbers, triageSkill, SKILL_DEEP, SKILL_RERUN } from "../src/triage.mjs"

test("сервер и GUI согласованы: пусто -> rerun-скилл", () => {
  const numbers = parseNumbers("")
  const prompt = triagePrompt({ link: "https://testops/launch/1", numbers: "" })
  assert.equal(triageSkill(numbers), SKILL_RERUN)
  assert.match(prompt, /classify_rerun/)
})

test("сервер и GUI согласованы: номера -> deep-скилл", () => {
  const numbers = parseNumbers("@10.05.03.04")
  const prompt = triagePrompt({ link: "https://testops/launch/1", numbers: "@10.05.03.04" })
  assert.equal(triageSkill(numbers), SKILL_DEEP)
  assert.match(prompt, /deep_dig/)
})

test("промпт deep не просит классифицировать весь прогон", () => {
  const prompt = triagePrompt({ link: "1", numbers: "10.05.03.04" })
  assert.doesNotMatch(prompt, /всех упавших/)
  assert.match(prompt, /Номера тестов для разбора/)
})

test("промпт классификации не просит deep", () => {
  const prompt = triagePrompt({ link: "1", numbers: "" })
  assert.doesNotMatch(prompt, /deep_dig/)
  assert.match(prompt, /разбор всех упавших/)
})
