// Проверки вкладки «Триаж»: парсер номеров, выбор скилла, промпт, бандл.
import assert from "node:assert/strict"
import { test } from "node:test"
import fs from "node:fs"
import { parseNumbers, triageSkill, triagePrompt, launchIdOf, SKILL_DEEP, SKILL_RERUN } from "../src/triage.mjs"

test("parseNumbers принимает @-префикс, запятые, пробелы, переносы", () => {
  assert.deepEqual(parseNumbers("@10.05.03.04"), ["10.05.03.04"])
  assert.deepEqual(parseNumbers("@10.05.03.04,@39.02.04.02"), ["10.05.03.04", "39.02.04.02"])
  assert.deepEqual(parseNumbers("10.05.03.04\n39.02.04.02\n07.99.02.02"),
    ["10.05.03.04", "39.02.04.02", "07.99.02.02"])
  assert.deepEqual(parseNumbers("10.05 07.99"), ["10.05", "07.99"])
})

test("parseNumbers убирает дубликаты и мусор", () => {
  assert.deepEqual(parseNumbers("@10.05.03.04 @10.05.03.04"), ["10.05.03.04"])
  assert.deepEqual(parseNumbers("мусор 1.2.3"), [])
  assert.deepEqual(parseNumbers(""), [])
  assert.deepEqual(parseNumbers(undefined), [])
})

test("launchIdOf разбирает ссылку и число", () => {
  assert.equal(launchIdOf("https://testops/launch/1367360"), "1367360")
  assert.equal(launchIdOf("1367360"), "1367360")
  assert.equal(launchIdOf("https://testops/project/1"), null)
  assert.equal(launchIdOf(""), null)
})

test("пустой список -> классификация запуска", () => {
  const numbers = parseNumbers("")
  assert.equal(triageSkill(numbers), SKILL_RERUN)
  const prompt = triagePrompt({ link: "1367360", numbers: "" })
  assert.match(prompt, /TRIAGE::RERUN launch=1367360/)
  assert.match(prompt, /classify_rerun\.py/)
  assert.doesNotMatch(prompt, /deep_dig\.py/)
})

test("список номеров -> deep по этим тестам", () => {
  const numbers = parseNumbers("@10.05.03.04 @39.02.04.02")
  assert.equal(triageSkill(numbers), SKILL_DEEP)
  const prompt = triagePrompt({ link: "https://testops/launch/777", numbers: "@10.05.03.04 @39.02.04.02" })
  assert.match(prompt, /deep_dig\.py" --launch-id 777 --numbers "10\.05\.03\.04 39\.02\.04\.02"/)
  assert.match(prompt, /не подтверждено/)
  assert.doesNotMatch(prompt, /TRIAGE::RERUN/)
})

test("без ссылки промпт не строится", () => {
  assert.throws(() => triagePrompt({ link: "", numbers: "" }))
  assert.throws(() => triagePrompt({ link: "мусор", numbers: "" }))
})

test("собранный бандл содержит вкладки и оба скилла", () => {
  const file = new URL("../gui-experimental.cjs", import.meta.url)
  assert.ok(fs.existsSync(file), "бандл не собран: npx vite build")
  const source = fs.readFileSync(file, "utf8")
  assert.ok(source.includes("Разбор"), "нет вкладки Разбор")
  assert.ok(source.includes("Анализ"), "нет вкладки Анализ")
  assert.ok(source.includes("тесты для углублённого разбора"), "нет второго поля")
  assert.ok(source.includes("triagePrompt"), "GUI не вызывает triagePrompt")
})
