// Контрольная проверка окружения (doctor): статусы и отсутствие секретов в выводе.
import assert from "node:assert/strict"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test } from "node:test"
import { formatReport, runChecks, SKILL_SCRIPTS } from "../src/doctor.mjs"

const TOKEN = "TOKEN-SECRET-7f3a91"
const JPASS = "JENKINS-SECRET-b04c"

// literal: true — токен и пароль записаны прямо в opencode.json (старая схема, которую doctor должен поймать).
function fixture({ codeMode = true, plugin = true, skipScript = null, envToken = TOKEN, literal = false } = {}) {
  const home = mkdtempSync(join(tmpdir(), "doctor-"))
  const opencodeDir = join(home, ".config", "opencode")
  const skills = join(opencodeDir, "skills")
  mkdirSync(join(opencodeDir, "plugins", "analyser", "src", "code-mode"), { recursive: true })
  writeFileSync(join(opencodeDir, "plugins", "analyser", "src", "code-mode", "triage_bridge.py"), "")
  const testops = literal
    ? { command: ["npx", "@x/testops", "--url", "https://t.example", "--token", TOKEN], environment: {} }
    : { command: ["npx", "@x/testops", "--url", "https://t.example"], environment: { TESTOPS_TOKEN: "{env:TESTOPS_TOKEN}" } }
  const jenkins = literal
    ? { environment: { JENKINS_USERNAME: "u", JENKINS_PASSWORD: JPASS } }
    : { environment: { JENKINS_USERNAME: "{env:JENKINS_USERNAME}", JENKINS_PASSWORD: "{env:JENKINS_PASSWORD}" } }
  writeFileSync(join(opencodeDir, "opencode.json"), JSON.stringify({
    plugins: plugin ? [{ package: "./plugins/analyser", options: { codeMode } }] : [],
    mcp: { servers: { testops, jenkins } },
    permission: { "*": "allow" },
  }))
  for (const [skill, scripts] of Object.entries(SKILL_SCRIPTS)) {
    for (const script of scripts) {
      if (script === skipScript) continue
      mkdirSync(join(skills, skill, "scripts"), { recursive: true })
      writeFileSync(join(skills, skill, "scripts", script), "")
    }
  }
  mkdirSync(join(skills, "testops-analysis", "config"), { recursive: true })
  writeFileSync(join(skills, "testops-analysis", "config", "team_jobs.json"), JSON.stringify({ _note: "x", BIT: {} }))
  mkdirSync(join(skills, "testops-rerun-triage", "config"), { recursive: true })
  writeFileSync(join(skills, "testops-rerun-triage", "config", "triage_rules.json"), "{}")
  const artifacts = join(home, ".qa-artifacts")
  mkdirSync(join(artifacts, "etalons", "TX-T9"), { recursive: true })
  writeFileSync(join(artifacts, "etalons", "TX-T9", "etalon_QG.txt"), "10.05.03.04\n")
  const env = {
    QA_ARTIFACTS_ROOT: artifacts,
    ...(envToken === null ? {} : { TESTOPS_TOKEN: envToken }),
    JENKINS_USERNAME: "u", JENKINS_PASSWORD: JPASS,
  }
  return {
    home, env,
    run: (over = {}) => runChecks({ home, env, opencodeDir, skillsRoot: skills, pluginDir: join(opencodeDir, "plugins", "analyser"),
      probePython: () => "py -3", ...over }),
    cleanup: () => rmSync(home, { recursive: true, force: true }),
  }
}

const find = (results, title) => results.find(r => r.title === title)

test("полная конфигурация с переменными окружения: обязательного не хватает нет", () => {
  const f = fixture()
  try {
    const results = f.run()
    assert.equal(results.filter(r => r.status === "fail").length, 0, JSON.stringify(results.filter(r => r.status === "fail")))
    assert.equal(find(results, "токен TestOps").status, "ok")
    assert.equal(find(results, "Code Mode включён").status, "ok")
  } finally { f.cleanup() }
})

test("отчёт никогда не содержит значений секретов", () => {
  const f = fixture({ literal: true })
  try {
    const text = formatReport(f.run())
    for (const secret of [TOKEN, JPASS]) {
      assert.equal(text.includes(secret), false, "утечка секрета в отчёт")
    }
  } finally { f.cleanup() }
})

test("буквальный токен в opencode.json: warn с просьбой вынести в переменную", () => {
  const f = fixture({ literal: true })
  try {
    const row = find(f.run(), "токен TestOps в opencode.json")
    assert.equal(row.status, "warn")
    assert.match(row.fix, /\{env:TESTOPS_TOKEN\}/)
  } finally { f.cleanup() }
})

test("буквальный пароль Jenkins в opencode.json: warn", () => {
  const f = fixture({ literal: true })
  try {
    assert.equal(find(f.run(), "пароль Jenkins в opencode.json").status, "warn")
  } finally { f.cleanup() }
})

test("ссылка {env:TESTOPS_TOKEN} без переменной: токен не найден — fail", () => {
  const f = fixture({ envToken: null })
  try {
    assert.equal(find(f.run(), "токен TestOps").status, "fail")
  } finally { f.cleanup() }
})

test("один и тот же токен в конфиге и в переменной: warn о дублировании", () => {
  const f = fixture({ literal: true, envToken: TOKEN })
  try {
    const row = find(f.run(), "токен TestOps")
    assert.equal(row.status, "warn")
    assert.match(row.detail, /дублируется/)
    assert.equal(row.detail.includes(TOKEN), false)
  } finally { f.cleanup() }
})

test("токены в конфиге и в переменной разные: warn о расхождении", () => {
  const f = fixture({ literal: true, envToken: "DIFFERENT-TOKEN" })
  try {
    const row = find(f.run(), "токен TestOps")
    assert.equal(row.status, "warn")
    assert.match(row.detail, /расходятся/)
  } finally { f.cleanup() }
})

test("пропущенный скрипт скилла: fail с именем файла и подсказкой", () => {
  const f = fixture({ skipScript: "deep_dig.py" })
  try {
    const row = find(f.run(), "testops-deep-triage")
    assert.equal(row.status, "fail")
    assert.match(row.detail, /deep_dig\.py/)
    assert.ok(row.fix.length > 0)
  } finally { f.cleanup() }
})

test("плагин не подключён: fail", () => {
  const f = fixture({ plugin: false })
  try {
    assert.equal(find(f.run(), "плагин analyser подключён").status, "fail")
  } finally { f.cleanup() }
})

test("Code Mode выключен: мост не проверяется, это skip, а не fail", () => {
  const f = fixture({ codeMode: false })
  try {
    const results = f.run()
    assert.equal(find(results, "Code Mode включён").status, "warn")
    assert.equal(find(results, "мост к классификатору").status, "skip")
    assert.equal(results.filter(r => r.status === "fail").length, 0)
  } finally { f.cleanup() }
})

test("без Python при включённом Code Mode: fail", () => {
  const f = fixture()
  try {
    assert.equal(find(f.run({ probePython: () => null }), "Python 3").status, "fail")
  } finally { f.cleanup() }
})

test("служебный файл в каталоге эталонов не ломает проверку", () => {
  const f = fixture()
  try {
    writeFileSync(join(f.env.QA_ARTIFACTS_ROOT, "etalons", ".source.json"), "{}")
    const row = find(f.run(), "эталоны команд")
    assert.equal(row.status, "ok")
    assert.match(row.detail, /команд с эталонами: 1/)
  } finally { f.cleanup() }
})

test("пустой дом: opencode.json и скиллы отсутствуют, есть fail", () => {
  const home = mkdtempSync(join(tmpdir(), "doctor-empty-"))
  try {
    const results = runChecks({ home, env: {}, opencodeDir: join(home, ".config", "opencode"), skillsRoot: join(home, "s"),
      probePython: () => null })
    assert.equal(find(results, "opencode.json").status, "fail")
    assert.ok(results.filter(r => r.status === "fail").length >= 3)
  } finally { rmSync(home, { recursive: true, force: true }) }
})
