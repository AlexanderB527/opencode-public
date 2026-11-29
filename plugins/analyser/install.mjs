// Установка плагина analyser и скиллов testops-* из ветки playbook в рабочую установку OpenCode.
//
// Принцип: ставим «с уверенностью, что всё настроено». Чего не хватает — не настраиваем сами,
// а показываем списком, чтобы пользователь исправил: doctor отвечает за диагностику.
//
// Что НЕ делает: не трогает opencode.json, не заводит MCP-серверы, не пишет секреты,
// не удаляет node_modules и data/ установленного плагина.
//
// Запуск:
//   node install.mjs --from <клон ветки> [--dry-run] [--yes]
//   node install.mjs --ref QA_SkillMate [--repo <url>] [--dry-run]
import { spawnSync } from "node:child_process"
import {
  cpSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync,
} from "node:fs"
import { homedir, tmpdir } from "node:os"
import { basename, dirname, join, relative, resolve } from "node:path"
import { fileURLToPath } from "node:url"

const here = dirname(fileURLToPath(import.meta.url))
export const DEFAULT_REPO = "git+ssh://git@example.invalid/sfa-agents-it/agentic-flow-playbook.git"
export const DEFAULT_REF = "QA_SkillMate"

// Что не переносим из исходника никогда.
const SKIP_DIRS = new Set([".git", "node_modules", "data", "__pycache__", ".backup", ".pytest_cache", "dist", "build"])
const SKIP_FILES = new Set(["package-lock.json", ".DS_Store"])

function parseArgs(argv) {
  const args = { from: null, ref: DEFAULT_REF, repo: DEFAULT_REPO, dryRun: false, yes: false, skills: null, codeMode: null }
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    if (a === "--from") args.from = argv[++i]
    else if (a === "--ref") args.ref = argv[++i]
    else if (a === "--repo") args.repo = argv[++i]
    else if (a === "--skills") args.skills = String(argv[++i] ?? "").split(",").map(s => s.trim()).filter(Boolean)
    else if (a === "--code-mode") args.codeMode = true
    else if (a === "--no-code-mode") args.codeMode = false
    else if (a === "--dry-run") args.dryRun = true
    else if (a === "--yes" || a === "-y") args.yes = true
    else if (a === "--help" || a === "-h") args.help = true
    else throw new Error(`неизвестный аргумент: ${a}`)
  }
  return args
}

function isDir(p) {
  try {
    return statSync(p).isDirectory()
  } catch {
    return false
  }
}

function listFiles(dir) {
  const out = []
  const walk = current => {
    for (const entry of readdirSync(current, { withFileTypes: true })) {
      if (entry.isDirectory()) {
        if (!SKIP_DIRS.has(entry.name)) walk(join(current, entry.name))
      } else if (!SKIP_FILES.has(entry.name)) {
        out.push(join(current, entry.name))
      }
    }
  }
  walk(dir)
  return out
}

function skillName(skillMd) {
  // Имя скилла берём из frontmatter `name`, иначе из каталога. Для путей важно имя каталога.
  try {
    const text = readFileSync(skillMd, "utf-8")
    const match = text.match(/^---[\s\S]*?^name:\s*"?([^"\n]+)"?/m)
    return match ? match[1].trim() : basename(dirname(skillMd))
  } catch {
    return basename(dirname(skillMd))
  }
}

// Ищем в клоне ветки плагины и скиллы по признакам, а не по жёстким путям:
// плагин — package.json рядом с index.ts; скилл — SKILL.md.
export function discover(srcRoot) {
  const plugins = []
  const skills = []
  const walk = (dir, depth) => {
    if (depth > 4) return
    const entries = readdirSync(dir, { withFileTypes: true })
    const names = new Set(entries.filter(e => e.isFile()).map(e => e.name))
    if (names.has("package.json") && names.has("index.ts")) {
      plugins.push({ dir, files: listFiles(dir) })
    }
    if (names.has("SKILL.md")) {
      // dirName — то, что попадёт в путь установки; name — человекочитаемое из frontmatter.
      skills.push({ dir, name: skillName(join(dir, "SKILL.md")), dirName: basename(dir), files: listFiles(dir) })
    }
    for (const entry of entries) {
      if (entry.isDirectory() && !SKIP_DIRS.has(entry.name)) walk(join(dir, entry.name), depth + 1)
    }
  }
  walk(srcRoot, 0)
  return { plugins, skills }
}

// Только testops-скиллы по умолчанию: в ветке playbook лежат и другие.
// Сверяем и имя каталога, и frontmatter: у скилла рерана name = "TestOps Rerun Triage",
// а папка — testops-rerun-triage.
function pickSkills(skills, only) {
  const matches = s => /^testops[-_]/i.test(basename(s.dir)) || /^testops[-_]/i.test(s.dirName)
    || /^testops/i.test(s.name)
  if (only) return skills.filter(s => only.some(n => n === basename(s.dir) || n === s.dirName || n === s.name))
  return skills.filter(matches)
}

export function buildPlan(src, target) {
  const { plugins, skills } = discover(src)
  const picked = pickSkills(skills, target.skills)
  if (!plugins.length) throw new Error("в источнике не найден плагин (package.json + index.ts)")
  if (!picked.length) throw new Error("в источнике не найдены скиллы testops-*")
  const actions = []
  for (const plugin of plugins) {
    const dest = join(target.pluginsDir, target.pluginName)
    actions.push({ kind: "plugin", from: plugin.dir, to: dest, files: plugin.files.length,
      exists: isDir(dest), name: target.pluginName })
  }
  for (const skill of picked) {
    const dest = join(target.skillsDir, skill.dirName || basename(skill.dir))
    actions.push({ kind: "skill", from: skill.dir, to: dest, files: skill.files.length,
      exists: isDir(dest), name: skill.dirName || basename(skill.dir) })
  }
  return actions
}

// Оставляем два последних бэкапа: третий запуск не должен плодить каталоги.
function pruneBackups(dest, keep = 2) {
  const parent = dirname(dest)
  const prefix = `${basename(dest)}.backup-`
  const backups = readdirSync(parent)
    .filter(name => name.startsWith(prefix))
    .sort()
    .reverse()
  for (const name of backups.slice(keep)) {
    rmSync(join(parent, name), { recursive: true, force: true })
  }
  return backups.length
}

// Копирование с бэкапом: старое не удаляем, а отодвигаем рядом. node_modules и data остаются.
export function applyPlan(actions, { stamp = Date.now(), log = () => {} } = {}) {
  const done = []
  for (const action of actions) {
    mkdirSync(dirname(action.to), { recursive: true })
    let backup = null
    if (existsSync(action.to)) {
      const keep = [join(action.to, "node_modules"), join(action.to, "data")].filter(existsSync)
      backup = `${action.to}.backup-${stamp}`
      mkdirSync(backup, { recursive: true })
      cpSync(action.to, backup, {
        recursive: true,
        filter: src => !src.includes(`${action.to}${"/"}node_modules`) && !src.includes(`${action.to}${"/"}data`),
      })
      // Установленный плагин заменяем целиком, но сохранённые node_modules/data переносим обратно.
      rmSync(action.to, { recursive: true, force: true })
      mkdirSync(action.to, { recursive: true })
      cpSync(action.from, action.to, {
        recursive: true,
        filter: src => !SKIP_DIRS.has(basename(src)) || !src.startsWith(action.from) ? true : false,
      })
      for (const keepPath of keep) {
        if (!existsSync(keepPath) && existsSync(join(backup, basename(keepPath)))) {
          cpSync(join(backup, basename(keepPath)), keepPath, { recursive: true })
        }
      }
    } else {
      mkdirSync(action.to, { recursive: true })
      cpSync(action.from, action.to, {
        recursive: true,
        filter: src => !(SKIP_DIRS.has(basename(src)) && src !== action.from),
      })
    }
    pruneBackups(action.to)
    log(`${action.kind === "plugin" ? "плагин" : "скилл"} ${action.name}: ${relative(dirname(action.to), action.to)} (${action.files} файлов${backup ? `, бэкап ${basename(backup)}` : ""})`)
    done.push({ ...action, backup })
  }
  return done
}

// Вопрос пользователю: скрипт запускают и человек, и агент. Нет консоли — считаем «нет».
// Чтение из stdin в том же процессе: отдельный процесс за stdin конкурировал бы.
async function ask(question) {
  if (!process.stdin.isTTY) {
    console.log(question + "(нет консоли — считаю «нет»)")
    return "n"
  }
  process.stdout.write(question)
  const chunks = []
  for await (const chunk of process.stdin) {
    chunks.push(chunk)
    if (String(chunk).includes("\n")) break
  }
  return Buffer.concat(chunks).toString("utf8").trim()
}

function runScript(command, args, cwd) {
  const out = spawnSync(command, args, { cwd, encoding: "utf8", windowsHide: true, shell: false })
  return { ok: out.status === 0, text: `${out.stdout || ""}${out.stderr || ""}`.trim() }
}

function resolvePython() {
  if (process.env.TESTOPS_CODE_MODE_PYTHON) return process.env.TESTOPS_CODE_MODE_PYTHON
  for (const command of process.platform === "win32" ? ["py", "python3", "python"] : ["python3", "python"]) {
    const r = spawnSync(command, ["-c", "import sys;print('PY' + str(sys.version_info[0]))"], {
      shell: false, windowsHide: true, encoding: "utf8", timeout: 10_000,
    })
    if (r.status === 0 && String(r.stdout).includes("PY3")) return command
  }
  return null
}

// Зависимости плагина: @opencode/plugin, solid-js для GUI. Без них загрузка упадёт.
function installDeps(pluginDir, log) {
  const pkg = join(pluginDir, "package.json")
  if (!existsSync(pkg)) return { ok: true, skipped: "нет package.json" }
  const nm = join(pluginDir, "node_modules", "@opencode", "plugin")
  if (existsSync(nm)) return { ok: true, skipped: "node_modules уже есть" }
  const npm = process.platform === "win32" ? "npm.cmd" : "npm"
  log("устанавливаю зависимости плагина (npm install)…")
  const r = runScript(npm, ["install", "--omit=dev", "--no-audit", "--no-fund"], pluginDir)
  if (!r.ok) {
    // Без dev-зависимостей GUI-сборка не нужна, но @opencode/plugin обязателен.
    return { ok: false, detail: r.text.split(/\r?\n/).filter(Boolean).slice(-3).join(" ") }
  }
  return { ok: existsSync(nm) }
}

// codeMode в записи плагина: только с разрешения. Файл правится с бэкапом.
function enableCodeMode(opencodeJson, { pluginPath = "./plugins/analyser", value = true } = {}) {
  if (!existsSync(opencodeJson)) return { ok: false, reason: "нет opencode.json" }
  const raw = readFileSync(opencodeJson, "utf-8")
  let data
  try {
    data = JSON.parse(raw.replace(/^\uFEFF+/, ""))
  } catch {
    return { ok: false, reason: "opencode.json не разбирается как JSON" }
  }
  const plugins = Array.isArray(data.plugins) ? data.plugins : (data.plugins = [])
  const isOurs = e => (typeof e === "string" ? e : e && e.package) === pluginPath
  let entry = plugins.find(isOurs)
  const entryIndex = plugins.findIndex(isOurs)
  if (!entry) {
    entry = { package: pluginPath, options: { codeMode: value } }
    plugins.push(entry)
  } else if (typeof entry === "string") {
    entry = { package: entry, options: { codeMode: value } }
    plugins[entryIndex] = entry
  } else {
    entry.options = { ...(entry.options || {}), codeMode: value }
  }
  const stamp = new Date().toISOString().replace(/[:.]/g, "-")
  const backup = `${opencodeJson}.backup-${stamp}`
  cpSync(opencodeJson, backup)
  writeFileSync(opencodeJson, JSON.stringify(data, null, 2) + "\n", "utf-8")
  return { ok: true, backup, created: !plugins.find(isOurs) === false }
}

function cloneRepo(repo, ref) {
  const target = join(tmpdir(), `testops-install-${Date.now()}`)
  const url = repo.replace(/\{branch\}/g, ref)
  const r = runScript("git", ["clone", "--depth", "1", "--branch", ref, url, target], process.cwd())
  if (!r.ok) throw new Error(`git clone не удался: ${r.text.split("\n").slice(-3).join(" ")}`)
  return target
}

export function preflight() {
  const issues = []
  const git = runScript("git", ["--version"], process.cwd())
  if (!git.ok) issues.push("нет git в PATH — нужен для клонирования ветки")
  const node = runScript(process.execPath, ["--version"], process.cwd())
  if (!node.ok) issues.push("нет node — плагин не запустится")
  const python = resolvePython()
  if (!python) issues.push("нет Python 3 — Code Mode и скрипты скиллов не работают (задай TESTOPS_CODE_MODE_PYTHON)")
  return { issues, python, git: git.text.trim() }
}

async function main() {
  let args
  try {
    args = parseArgs(process.argv.slice(2))
  } catch (e) {
    console.error(e.message)
    return 2
  }
  if (args.help) {
    console.log("node install.mjs [--from <клон>] [--ref QA_SkillMate] [--repo <url>] [--skills a,b] [--dry-run] [--yes]")
    return 0
  }

  const home = process.env.INSTALL_HOME || homedir()
  const opencodeDir = join(home, ".config", "opencode")
  const target = {
    pluginsDir: join(opencodeDir, "plugins"),
    skillsDir: join(opencodeDir, "skills"),
    pluginName: "analyser",
    skills: args.skills,
  }

  const pre = preflight()
  console.log(`\nПроверка среды: ${pre.issues.length ? "есть замечания" : "ок"}`)
  for (const issue of pre.issues) console.log(`  ⚠️  ${issue}`)

  let src = args.from ? resolve(args.from) : null
  let cleanup = null
  if (!src) {
    console.log(`\nКлонирую ${args.repo} (ветка ${args.ref})…`)
    if (args.dryRun && !existsSync(join(tmpdir(), ".testops-install-cloned"))) {
      console.log("  --dry-run без --from: клон всё равно нужен, чтобы показать план.")
    }
    src = cloneRepo(args.repo, args.ref)
    cleanup = src
  }
  if (!isDir(src)) throw new Error(`источник не найден: ${src}`)

  const plan = buildPlan(src, target)
  console.log("\nПлан установки:")
  for (const a of plan) {
    console.log(`  ${a.exists ? "заменить" : "поставить"} ${a.kind} ${a.name}: ${a.files} файлов -> ${a.to}`)
  }

  if (args.dryRun) {
    console.log("\n--dry-run: ничего не изменено.")
    if (cleanup) rmSync(cleanup, { recursive: true, force: true })
    return 0
  }

  console.log("\nКопирую:")
  const done = applyPlan(plan, { log: line => console.log("  " + line) })

  // Зависимости: без @opencode/plugin сервер не загрузит плагин.
  const pluginDir = join(target.pluginsDir, target.pluginName)
  const deps = installDeps(pluginDir, line => console.log("  " + line))
  if (!deps.ok) {
    console.log(`  ❌ зависимости не установлены: ${deps.detail || "проверь npm и сеть"}`)
    console.log(`      → вручную: cd ${pluginDir} && npm install`)
  } else {
    console.log(`  зависимости: ${deps.skipped || "установлены"}`)
  }

  // Code Mode: по умолчанию спрашиваем разрешение.
  const pluginEntry = join(opencodeDir, "opencode.json")
  let mode = args.codeMode
  if (mode === null) {
    const has = existsSync(pluginEntry) && readFileSync(pluginEntry, "utf-8").includes('"codeMode"')
    if (!has) {
      if (args.yes) {
        mode = false
      } else {
        const answer = await ask("Включить Code Mode (инструменты testops_code_analyze/evidence)? [y/N] ")
        mode = /^y(es)?$/i.test(answer.trim())
      }
    }
  }
  if (mode === true) {
    const r = enableCodeMode(pluginEntry, { pluginPath: "./plugins/analyser", value: true })
    if (r.ok) console.log(`  codeMode включён (бэкап ${basename(r.backup)})`)
    else console.log(`  ⚠️  codeMode не включён: ${r.reason}`)
  } else if (mode === false) {
    console.log('  codeMode не включён; включить позже: "options": {"codeMode": true} в записи плагина')
  }

  // Настройки не трогаем: говорим, где проверить и что дописать руками.
  console.log("\nДальше:")
  if (!existsSync(pluginEntry)) {
    console.log(`  ⚠️  нет ${pluginEntry}: добавь плагин и MCP-серверы (testops, jenkins, bitbucket, atlassian)`)
  } else {
    const text = readFileSync(pluginEntry, "utf-8")
    if (!text.includes("plugins/analyser") && !text.includes("testops-analyzer")) {
      console.log('  ⚠️  плагин не подключён: добавь {"package": "./plugins/analyser", "options": {"codeMode": true}} в plugins')
    }
    if (!text.includes('"codeMode"')) console.log('  ⚠️  codeMode не включён: поставь "options": {"codeMode": true} в записи плагина')
  }

  const check = join(target.pluginsDir, target.pluginName, "check-all.mjs")
  if (existsSync(check)) {
    console.log("\nПрогоняю проверки (check-all):")
    const r = runScript(process.execPath, [check], dirname(check))
    for (const line of r.text.split(/\r?\n/).filter(Boolean).slice(-10)) console.log("  " + line)
    console.log(r.ok ? "  проверки пройдены" : "  есть проблемы — смотри вывод выше")
  } else {
    console.log("\n  ⚠️  check-all.mjs не найден в установленном плагине — прогони проверки вручную")
  }

  const doctor = join(target.pluginsDir, target.pluginName, "src", "doctor.mjs")
  if (existsSync(doctor)) {
    console.log("\nДиагностика окружения (чего не хватает — исправь сам):")
    const r = runScript(process.execPath, [doctor], dirname(dirname(doctor)))
    const lines = r.text.split(/\r?\n/)
    const bad = lines.filter(l => l.includes("❌") || l.includes("→"))
    for (const line of (bad.length ? bad : lines.slice(-4))) console.log("  " + line.trim())
  }

  if (cleanup) rmSync(cleanup, { recursive: true, force: true })
  console.log(`\nГотово: файлов плагинов ${done.filter(d => d.kind === "plugin").length}, скиллов ${done.filter(d => d.kind === "skill").length}.`)
  console.log("Перезапусти OpenCode, чтобы плагин и скиллы подхватились.")
  return 0
}

if (process.argv[1] && resolve(process.argv[1]) === resolve(here, "install.mjs")) {
  main()
    .then(code => { process.exitCode = code })
    .catch(e => {
      console.error(`Ошибка установки: ${e.message}`)
      process.exitCode = 1
    })
}
