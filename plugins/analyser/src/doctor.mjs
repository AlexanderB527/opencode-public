// Контрольная проверка окружения: что нужно для панели, Code Mode и скиллов, и чего не хватает.
//
// Запуск: node src/doctor.mjs (код возврата 1, если есть обязательное, что не выполнено).
// Значения секретов не выводятся никогда: только факт наличия и имя источника.
// Сетевые проверки (доступность TestOps и Jenkins) здесь не делаются.
import { spawnSync } from "node:child_process"
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs"
import { homedir } from "node:os"
import { dirname, join, resolve } from "node:path"
import { fileURLToPath, pathToFileURL } from "node:url"
import { isLiteralSecret, resolveRef } from "./secrets.mjs"

// Скрипты, без которых скилл не работает. Список совпадает с реальными файлами скиллов.
export const SKILL_SCRIPTS = {
  "testops-analysis": [
    "scan_testops.py", "verify_sets.py", "render_markdown.py", "dispatch_team_reruns.py",
    "fetch_etalons.py", "wait_team_reruns.py", "classify_rerun.py", "publish_results.py",
    "_paths.py", "testops_client.py", "team_canon.py",
  ],
  "testops-rerun-triage": ["classify_rerun.py", "classifier.py", "code_parser.py", "_paths.py", "testops_client.py"],
  "testops-deep-triage": ["deep_dig.py", "_paths.py", "testops_client.py"],
}

const ICON = { ok: "✅", warn: "⚠️ ", fail: "❌", skip: "⏭️ " }

function readJson(path) {
  if (!existsSync(path)) return { ok: false, error: "файла нет" }
  try {
    return { ok: true, data: JSON.parse(readFileSync(path, "utf-8").replace(/^\uFEFF+/, "")) }
  } catch {
    return { ok: false, error: "файл не разбирается как JSON" }
  }
}

function valueAfter(list, flag) {
  const index = Array.isArray(list) ? list.indexOf(flag) : -1
  return index >= 0 ? String(list[index + 1] ?? "") : ""
}

function isDir(path) {
  try {
    return statSync(path).isDirectory()
  } catch {
    return false
  }
}

function defaultProbePython(env) {
  if (env.TESTOPS_CODE_MODE_PYTHON) return env.TESTOPS_CODE_MODE_PYTHON
  const candidates = process.platform === "win32"
    ? [["py", ["-3"]], ["python3", []], ["python", []]]
    : [["python3", []], ["python", []]]
  for (const [command, args] of candidates) {
    // Заглушка Microsoft Store отвечает кодом 0 без «PY3» в выводе — поэтому смотрим на stdout.
    const out = spawnSync(command, [...args, "-c", "import sys;print('PY' + str(sys.version_info[0]))"], {
      shell: false, windowsHide: true, timeout: 10_000, encoding: "utf8",
    })
    if (out.status === 0 && String(out.stdout).includes("PY3")) return [command, ...args].join(" ")
  }
  return null
}

// Возвращает список результатов: { group, title, status: ok|warn|fail|skip, detail, fix }.
export function runChecks(opts = {}) {
  const home = opts.home ?? homedir()
  const env = opts.env ?? process.env
  const opencodeDir = opts.opencodeDir ?? join(home, ".config", "opencode")
  const opencodePath = join(opencodeDir, "opencode.json")
  const skillsRoot = opts.skillsRoot ?? env.QA_SKILLS_ROOT ?? join(opencodeDir, "skills")
  const artifactsRoot = env.QA_ARTIFACTS_ROOT || join(home, ".qa-artifacts")
  const pluginDir = opts.pluginDir ?? resolve(dirname(fileURLToPath(import.meta.url)), "..")
  const probePython = opts.probePython ?? (() => defaultProbePython(env))

  const results = []
  const add = (group, title, status, detail = "", fix = "") => results.push({ group, title, status, detail, fix })

  // 1. Конфигурация OpenCode
  const oc = readJson(opencodePath)
  if (!oc.ok) {
    add("Конфигурация", "opencode.json", "fail", `${opencodePath}: ${oc.error}`,
      "создай ~/.config/opencode/opencode.json (см. README плагина)")
  } else {
    add("Конфигурация", "opencode.json", "ok", opencodePath)
  }
  const cfg = oc.ok ? oc.data : {}

  const entries = Array.isArray(cfg.plugins) ? cfg.plugins : []
  const entryName = e => (typeof e === "string" ? e : e?.package)
  const analyser = entries.find(e => entryName(e) === "./plugins/analyser")
  if (!analyser) {
    add("Конфигурация", "плагин analyser подключён", "fail", "в plugins нет ./plugins/analyser",
      'добавь {"package": "./plugins/analyser"} в список plugins')
  } else {
    add("Конфигурация", "плагин analyser подключён", "ok")
  }

  const missingPlugins = entries.map(entryName)
    .filter(p => typeof p === "string" && p.startsWith("./"))
    .filter(p => !existsSync(resolve(opencodeDir, p)))
  if (missingPlugins.length) {
    add("Конфигурация", "локальные плагины на диске", "fail", `нет каталогов: ${missingPlugins.join(", ")}`,
      "восстанови каталог плагина или удали его из plugins")
  } else {
    add("Конфигурация", "локальные плагины на диске", "ok")
  }

  const codeMode = analyser && typeof analyser === "object" && analyser.options?.codeMode === true
  if (codeMode) {
    add("Конфигурация", "Code Mode включён", "ok")
  } else {
    add("Конфигурация", "Code Mode включён", "warn",
      "выключен: панель и разбор работают, инструменты testops_code_* недоступны",
      'поставь "codeMode": true в options плагина analyser, когда мост проверен')
  }

  const perm = cfg.permission && typeof cfg.permission === "object"
    ? (cfg.permission.testops_code_mode ?? cfg.permission["*"]) : undefined
  if (perm === "deny") {
    add("Конфигурация", "разрешение testops_code_mode", "fail", "запрещено правилом permission",
      "разреши testops_code_mode в permission")
  } else if (perm === undefined) {
    add("Конфигурация", "разрешение testops_code_mode", "warn", "явного правила нет",
      'добавь "testops_code_mode": "allow" в permission')
  } else {
    add("Конфигурация", "разрешение testops_code_mode", "ok")
  }

  // 2. Секреты: единственный источник — переменные окружения. В opencode.json допустимы только ссылки {env:…}.
  const mcpTestops = cfg.mcp?.servers?.testops ?? {}
  const literalMcpToken = valueAfter(mcpTestops.command, "--token") || mcpTestops.environment?.TESTOPS_TOKEN
  const qa = readJson(join(artifactsRoot, "config.json"))
  if (isLiteralSecret(literalMcpToken)) {
    add("Секреты", "токен TestOps в opencode.json", "warn", "записан открытым текстом",
      'перенеси в переменную окружения TESTOPS_TOKEN и поставь в конфиге "{env:TESTOPS_TOKEN}"')
  }
  const envToken = env.TESTOPS_TOKEN || ""
  const fileToken = qa.ok ? (qa.data.testops_token || "") : ""
  const sources = [
    envToken && ["переменная TESTOPS_TOKEN", envToken],
    fileToken && ["config.json скилла", fileToken],
    isLiteralSecret(literalMcpToken) && ["opencode.json (открытым текстом)", literalMcpToken],
  ].filter(Boolean)
  const viaRef = resolveRef(mcpTestops.environment?.TESTOPS_TOKEN, env)
  if (!sources.length) {
    add("Секреты", "токен TestOps", "fail", "не задан ни в переменной TESTOPS_TOKEN, ни в конфиге",
      "задай переменную окружения TESTOPS_TOKEN (на уровне пользователя) и перезапусти OpenCode")
  } else if (new Set(sources.map(s => s[1])).size > 1) {
    add("Секреты", "токен TestOps", "warn", `значения расходятся: ${sources.map(s => s[0]).join("; ")}`,
      "оставь один источник: переменную окружения")
  } else if (sources.length > 1) {
    add("Секреты", "токен TestOps", "warn", `дублируется в ${sources.length} местах: ${sources.map(s => s[0]).join("; ")}`,
      "оставь один источник: переменную окружения")
  } else {
    const via = viaRef ? " (MCP берёт через {env:TESTOPS_TOKEN})" : ""
    add("Секреты", "токен TestOps", "ok", `задан: ${sources[0][0]}${via}`)
  }

  const jenkinsEnv = cfg.mcp?.servers?.jenkins?.environment ?? {}
  const jenkinsLiteral = [jenkinsEnv.JENKINS_PASSWORD].some(isLiteralSecret)
  if (jenkinsLiteral) {
    add("Секреты", "пароль Jenkins в opencode.json", "warn", "записан открытым текстом",
      'перенеси в переменную окружения JENKINS_PASSWORD и поставь "{env:JENKINS_PASSWORD}"')
  }
  const jenkinsOk = Boolean(resolveRef(jenkinsEnv.JENKINS_USERNAME, env) && resolveRef(jenkinsEnv.JENKINS_PASSWORD, env))
  if (jenkinsOk) {
    add("Секреты", "креды Jenkins", "ok", "заданы (нужны для запуска реранов)")
  } else {
    add("Секреты", "креды Jenkins", "warn", "не найдены: запуск реранов недоступен",
      "задай переменные окружения JENKINS_USERNAME и JENKINS_PASSWORD (на уровне пользователя)")
  }

  // 3. Python
  const python = probePython()
  if (python) {
    add("Python", "Python 3", "ok", python)
  } else {
    add("Python", "Python 3", codeMode ? "fail" : "warn", "не найден в PATH",
      "установи Python 3 или задай TESTOPS_CODE_MODE_PYTHON на интерпретатор")
  }

  // 4. Скиллы и их конфиги
  for (const [skill, scripts] of Object.entries(SKILL_SCRIPTS)) {
    const dir = join(skillsRoot, skill)
    if (!isDir(dir)) {
      add("Скиллы", skill, "fail", `каталога нет: ${dir}`, "установи скилл или задай QA_SKILLS_ROOT")
      continue
    }
    const missing = scripts.filter(s => !existsSync(join(dir, "scripts", s)))
    if (missing.length) {
      add("Скиллы", skill, "fail", `нет файлов: ${missing.join(", ")}`, "переустанови скилл целиком")
    } else {
      add("Скиллы", skill, "ok", `скриптов на месте: ${scripts.length}`)
    }
  }

  const teamJobs = readJson(join(skillsRoot, "testops-analysis", "config", "team_jobs.json"))
  if (teamJobs.ok) {
    const teams = Object.keys(teamJobs.data).filter(k => !k.startsWith("_"))
    add("Данные", "team_jobs.json (команды и джобы)", "ok", `${teams.length} команд`)
  } else {
    add("Данные", "team_jobs.json (команды и джобы)", "fail", teamJobs.error,
      "проверь testops-analysis/config/team_jobs.json")
  }
  if (existsSync(join(skillsRoot, "testops-rerun-triage", "config", "triage_rules.json"))) {
    add("Данные", "triage_rules.json (классификатор рерана)", "ok")
  } else {
    add("Данные", "triage_rules.json (классификатор рерана)", "fail", "файла нет",
      "переустанови testops-rerun-triage")
  }

  // 5. Мост Code Mode
  if (!codeMode) {
    add("Code Mode", "мост к классификатору", "skip", "Code Mode выключен, не проверяется")
  } else {
    const bridge = join(pluginDir, "src", "code-mode", "triage_bridge.py")
    add("Code Mode", "файл моста triage_bridge.py", existsSync(bridge) ? "ok" : "fail", bridge,
      "переустанови плагин analyser")
    const target = env.TESTOPS_CODE_MODE_TRIAGE_HOME
      ? join(env.TESTOPS_CODE_MODE_TRIAGE_HOME, "scripts", "classify_rerun.py")
      : join(skillsRoot, "testops-rerun-triage", "scripts", "classify_rerun.py")
    add("Code Mode", "классификатор, который вызывает мост", existsSync(target) ? "ok" : "fail", target,
      "установи скилл testops-rerun-triage или задай TESTOPS_CODE_MODE_TRIAGE_HOME")
  }

  // 6. Данные на диске
  if (!existsSync(artifactsRoot)) {
    add("Артефакты", "каталог артефактов", "warn", `нет: ${artifactsRoot}`,
      "создастся при первом разборе; эталоны — через fetch_etalons.py")
  } else {
    add("Артефакты", "каталог артефактов", "ok", artifactsRoot)
    // В каталоге эталонов лежат и служебные файлы (например .source.json): считаем только папки команд.
    const etalonsDir = join(artifactsRoot, "etalons")
    const teams = existsSync(etalonsDir)
      ? readdirSync(etalonsDir).filter(t => isDir(join(etalonsDir, t))
        && readdirSync(join(etalonsDir, t)).some(f => /^etalon_.*\.txt$/.test(f)))
      : []
    if (teams.length) {
      add("Артефакты", "эталоны команд", "ok", `команд с эталонами: ${teams.length}`)
    } else {
      add("Артефакты", "эталоны команд", "warn", "не скачаны: сверка с эталоном не сработает",
        `py -X utf8 "${join(skillsRoot, "testops-analysis", "scripts", "fetch_etalons.py")}"`)
    }
  }

  return results
}

export function formatReport(results) {
  const lines = []
  let group = null
  for (const r of results) {
    if (r.group !== group) {
      group = r.group
      lines.push("", group)
    }
    lines.push(`  ${ICON[r.status]} ${r.title}${r.detail ? ": " + r.detail : ""}`)
    if (r.fix && (r.status === "fail" || r.status === "warn")) lines.push(`      → ${r.fix}`)
  }
  const count = s => results.filter(r => r.status === s).length
  const verdict = count("fail")
    ? "Не хватает обязательного: исправь ❌ перед работой"
    : count("warn")
      ? "Работает с ограничениями: см. ⚠️"
      : "Всё на месте"
  lines.push("", `Итог: ✅ ${count("ok")} · ⚠️ ${count("warn")} · ❌ ${count("fail")} · ⏭️ ${count("skip")}`, verdict)
  lines.push("Сетевые проверки (доступность TestOps и Jenkins) не выполнялись.")
  return lines.join("\n")
}

export function main() {
  const results = runChecks()
  process.stdout.write(formatReport(results) + "\n")
  return results.some(r => r.status === "fail") ? 1 : 0
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  process.exitCode = main()
}
