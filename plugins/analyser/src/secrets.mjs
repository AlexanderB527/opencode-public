// Секреты из opencode.json: только ссылки на переменные окружения, значения — из окружения.
//
// В конфиге пишется "{env:TESTOPS_TOKEN}". OpenCode подставляет такие ссылки сам; если по какой-то
// причине строка дошла до кода буквально, разрешаем её здесь. Нераскрытая ссылка — это «не задано»,
// а не сам текст ссылки, чтобы не уйти в запрос как секрет.
const REF = /^\{env:([A-Za-z_][A-Za-z0-9_]*)\}$/

export function isEnvRef(value) {
  return typeof value === "string" && REF.test(value)
}

// Значение из конфига: ссылка -> значение переменной (или null), буквальная строка -> как есть.
export function resolveRef(value, env = process.env) {
  if (value === undefined || value === null || value === "") return null
  if (typeof value !== "string") return String(value)
  const match = value.match(REF)
  if (!match) return value
  const resolved = env[match[1]]
  return resolved === undefined || resolved === "" ? null : resolved
}

// Буквальный секрет в конфиге (не ссылка): то, что нужно вынести в переменную окружения.
export function isLiteralSecret(value) {
  return typeof value === "string" && value !== "" && !REF.test(value)
}
