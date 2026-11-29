// Абсолютные пути к скриптам скиллов для текстов промптов.
//
// Относительный «scripts/x.py» работает только если модель уже стоит в каталоге скилла,
// а это не гарантировано. Путь берём из корня скиллов (QA_SKILLS_ROOT или ~/.config/opencode/skills)
// и кладём в кавычки: в домашнем каталоге Windows могут быть пробелы.
import { homedir } from "node:os"
import { join } from "node:path"

export function skillsRoot() {
  return process.env.QA_SKILLS_ROOT || join(homedir(), ".config", "opencode", "skills")
}

// Строка аргумента скрипта: "<абсолютный путь>" без команды интерпретатора.
export function skillScript(skill, script) {
  return `"${join(skillsRoot(), skill, "scripts", script)}"`
}
