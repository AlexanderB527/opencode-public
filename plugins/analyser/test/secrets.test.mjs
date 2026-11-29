// Ссылки {env:…} в opencode.json: разрешение в значение и распознавание буквальных секретов.
import assert from "node:assert/strict"
import { test } from "node:test"
import { isEnvRef, isLiteralSecret, resolveRef } from "../src/secrets.mjs"

test("ссылка разрешается в значение переменной", () => {
  assert.equal(resolveRef("{env:TESTOPS_TOKEN}", { TESTOPS_TOKEN: "abc" }), "abc")
})

test("нераскрытая ссылка даёт null, а не текст ссылки", () => {
  assert.equal(resolveRef("{env:MISSING}", {}), null)
  assert.equal(resolveRef("{env:EMPTY}", { EMPTY: "" }), null)
})

test("буквальная строка возвращается как есть", () => {
  assert.equal(resolveRef("https://t.example", {}), "https://t.example")
})

test("пустое значение — null", () => {
  assert.equal(resolveRef(undefined, {}), null)
  assert.equal(resolveRef("", {}), null)
})

test("isLiteralSecret: буквальный секрет да, ссылка и пусто — нет", () => {
  assert.equal(isLiteralSecret("abc123"), true)
  assert.equal(isLiteralSecret("{env:TESTOPS_TOKEN}"), false)
  assert.equal(isLiteralSecret(""), false)
  assert.equal(isLiteralSecret(undefined), false)
})

test("isEnvRef распознаёт только точную форму", () => {
  assert.equal(isEnvRef("{env:A_B1}"), true)
  assert.equal(isEnvRef("{env:1BAD}"), false)
  assert.equal(isEnvRef("prefix {env:A}"), false)
})
