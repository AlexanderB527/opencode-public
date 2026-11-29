// Пути к скриптам в промптах абсолютные и в кавычках (R7).
import assert from "node:assert/strict"
import { isAbsolute, join } from "node:path"
import { test } from "node:test"
import { skillScript, skillsRoot } from "../src/skill-paths.mjs"
import { triagePrompt } from "../src/triage.mjs"

const quoted = s => s.slice(1, -1)

test("skillScript отдаёт абсолютный путь в кавычках", () => {
  const value = skillScript("testops-deep-triage", "deep_dig.py")
  assert.ok(value.startsWith('"') && value.endsWith('"'))
  assert.ok(isAbsolute(quoted(value)))
  assert.equal(quoted(value), join(skillsRoot(), "testops-deep-triage", "scripts", "deep_dig.py"))
})

test("QA_SKILLS_ROOT переопределяет корень скиллов", () => {
  const previous = process.env.QA_SKILLS_ROOT
  process.env.QA_SKILLS_ROOT = join("C:", "custom", "skills")
  try {
    assert.equal(quoted(skillScript("x", "y.py")), join("C:", "custom", "skills", "x", "scripts", "y.py"))
  } finally {
    if (previous === undefined) delete process.env.QA_SKILLS_ROOT
    else process.env.QA_SKILLS_ROOT = previous
  }
})

test("промпт deep и промпт классификации не содержат относительного scripts/", () => {
  for (const numbers of ["", "@10.05.03.04"]) {
    const prompt = triagePrompt({ link: "777", numbers })
    assert.doesNotMatch(prompt, /(^|\s)scripts\//m)
    const match = prompt.match(/py -X utf8 "([^"]+\.py)"/)
    assert.ok(match, "нет команды запуска с кавычками")
    assert.ok(isAbsolute(match[1]), `путь не абсолютный: ${match[1]}`)
  }
})
