// Один прогон всех проверок: тесты плагина, тесты скиллов, контроль дублей, doctor.
//
// Запуск: node check-all.mjs (код возврата 1, если что-то упало).
// Сеть не используется, кроме doctor: он сети не делает вовсе.
import { spawnSync } from "node:child_process"
import { existsSync, readdirSync } from "node:fs"
import { homedir } from "node:os"
import { dirname, join, resolve } from "node:path"
import { fileURLToPath } from "node:url"

const here = dirname(fileURLToPath(import.meta.url))
const skillsRoot = process.env.QA_SKILLS_ROOT || join(homedir(), ".config", "opencode", "skills")

// Python ищется так же, как в code-mode/adapters.ts: заглушка Store отвечает кодом 0 без «PY3».
function resolvePython() {
  if (process.env.TESTOPS_CODE_MODE_PYTHON) return [process.env.TESTOPS_CODE_MODE_PYTHON]
  const candidates = process.platform === "win32"
    ? [["py", "-3"], ["python3"], ["python"]]
    : [["python3"], ["python"]]
  for (const [command, ...args] of candidates) {
    const out = spawnSync(command, [...args, "-c", "import sys;print('PY' + str(sys.version_info[0]))"], {
      shell: false, windowsHide: true, timeout: 10_000, encoding: "utf8",
    })
    if (out.status === 0 && String(out.stdout).includes("PY3")) return [command, ...args]
  }
  return null
}

function run(title, command, args, cwd) {
  const started = Date.now()
  const out = spawnSync(command, args, { cwd, encoding: "utf8", windowsHide: true, shell: false })
  const ok = out.status === 0
  const tail = `${out.stdout || ""}${out.stderr || ""}`.trim().split(/\r?\n/).filter(Boolean).slice(-3)
  return { title, ok, ms: Date.now() - started, tail }
}

function main() {
  const results = []

  const tests = existsSync(join(here, "test"))
    ? readdirSync(join(here, "test")).filter(f => /\.test\.(mjs|ts)$/.test(f)).map(f => join("test", f))
    : []
  results.push(run("тесты плагина", process.execPath, ["--test", ...tests], here))

  const python = resolvePython()
  if (!python) {
    results.push({ title: "тесты скиллов", ok: false, ms: 0, tail: ["Python 3 не найден в PATH"] })
  } else {
    const [command, ...prefix] = python
    for (const [skill, script] of [
      ["testops-analysis", "test_secret_refs.py"],
      ["testops-rerun-triage", "test_classify_rerun.py"],
      ["testops-rerun-triage", "test_copies_in_sync.py"],
      ["testops-deep-triage", "test_deep_dig.py"],
    ]) {
      const cwd = join(skillsRoot, skill, "scripts")
      if (!existsSync(join(cwd, script))) {
        results.push({ title: `${skill}/${script}`, ok: false, ms: 0, tail: ["файла нет"] })
        continue
      }
      results.push(run(`${skill}/${script}`, command, [...prefix, "-X", "utf8", script], cwd))
    }
  }

  const doctor = run("doctor (окружение)", process.execPath, [join("src", "doctor.mjs")], here)
  results.push(doctor)

  for (const r of results) {
    console.log(`${r.ok ? "PASS" : "FAIL"}  ${r.title}  (${r.ms} мс)`)
    if (!r.ok) for (const line of r.tail) console.log(`        ${line}`)
  }
  const failed = results.filter(r => !r.ok)
  console.log(`\nВсего: ${results.length} · провалов: ${failed.length}`)
  if (failed.length) {
    // doctor возвращает 1, когда не хватает обязательного: это его контракт, а не сбой теста.
    const onlyDoctor = failed.length === 1 && failed[0].title === "doctor (окружение)"
    if (!onlyDoctor) return 1
    console.log("Тесты прошли; doctor указывает на нехватку настроек — смотри его вывод.")
  }
  return 0
}

process.exitCode = main()
