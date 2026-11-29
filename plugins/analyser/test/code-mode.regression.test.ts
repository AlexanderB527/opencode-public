import assert from "node:assert/strict"
import { execFile } from "node:child_process"
import { EventEmitter } from "node:events"
import { mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises"
import { existsSync } from "node:fs"
import { createServer } from "node:http"
import https from "node:https"
import { syncBuiltinESMExports } from "node:module"
import { homedir, tmpdir } from "node:os"
import { join } from "node:path"
import test from "node:test"
import { fileURLToPath } from "node:url"
import { promisify } from "node:util"
import { buildBrief, collectLaunch, collectTeamReruns } from "../src/brief.mjs"
import { adapters } from "../src/code-mode/adapters.ts"
import { createRunner } from "../src/code-mode/registry.ts"

const launch = { name: "Fixture", closed: true, projectId: 8 }
const rows = [
  { id: 1, name: "12.34 Param", status: "failed", testCaseId: 10, team: "BIT" },
  { id: 2, name: "12.34 Param", status: "passed", testCaseId: 10, team: "BIT" },
  { id: 3, name: "12.35 Example", status: "skipped", testCaseId: 11, team: "BIT" },
  { id: 4, name: "12.36 Example", status: "passed", testCaseId: 12, team: "BIT" },
]
function response(path: string) {
  if (path.startsWith("/api/uaa")) return { access_token: "fixture-jwt" }
  if (path === "/api/launch/42") return launch
  if (path.startsWith("/api/v2/launch/42/")) return { content: rows, totalElements: rows.length, last: true, totalPages: 1 }
  if (path.startsWith("/api/testcase/__search?")) return { content: [{ id: 10 }, { id: 11 }], totalElements: 2, last: true }
  if (path.includes("/cfv?")) return [{ customField: { name: "Team" }, name: "BIT" }]
  if (path === "/api/testresult/1") return { message: "fixture failure", trace: "fixture trace" }
  if (path === "/api/testresult/3") return {}
  return {}
}

test("bounded and old JS briefs agree on grouped rows, skipped and tag filter", async () => {
  const original = https.request
  https.request = ((url: string, _options: object, callback: (response: object) => void) => {
    const req = new EventEmitter()
    return Object.assign(req, {
      write() {},
      end() {
        queueMicrotask(() => {
          const res = Object.assign(new EventEmitter(), { setEncoding() {}, statusCode: 200 })
          callback(res)
          res.emit("data", JSON.stringify(response(url.slice("https://fixture.invalid".length))))
          res.emit("end")
        })
      },
    })
  }) as typeof https.request
  syncBuiltinESMExports()
  try {
    const input = { link: "42", team: "BIT", tag: "fixture", runKind: "main" }
    const cfg = { url: "https://fixture.invalid", token: "fixture" }
    const old = await buildBrief(input, cfg)
    const run = createRunner(new AbortController().signal, 2, 512)
    const bounded = await buildBrief(input, { ...cfg, runRequest: run } as typeof cfg)
    assert.deepEqual({ ...bounded, fetchedAt: null }, { ...old, fetchedAt: null })
    assert.equal(bounded.filtered.failed, 1)
    assert.equal(bounded.filtered.skipped, 1)
    assert.equal(bounded.filtered.complete, true)
    assert.ok(run.count() >= 3)
  } finally {
    https.request = original
    syncBuiltinESMExports()
  }
})

const exec = promisify(execFile)

test("Python bridge matches the existing CLI artifact and leaves the artifact root untouched", async t => {
  // Тот же подбор интерпретатора, что и в адаптере: заглушка Store отвечает exit 0,
  // поэтому проверяется stdout, а не код возврата.
  const candidates: [string, string[]][] = process.env.TESTOPS_CODE_MODE_PYTHON
    ? [[process.env.TESTOPS_CODE_MODE_PYTHON, []]]
    : process.platform === "win32" ? [["py", ["-3"]], ["python3", []], ["python", []]] : [["python3", []], ["python", []]]
  let python: string | undefined
  let prefix: string[] = []
  for (const [command, args] of candidates) {
    try {
      const probe = await exec(command, [...args, "-c", "import sys;print('PY' + str(sys.version_info[0]))"], { windowsHide: true })
      if (probe.stdout.includes("PY3")) { python = command; prefix = args; break }
    } catch { /* следующий кандидат */ }
  }
  if (!python) return t.skip("Set TESTOPS_CODE_MODE_PYTHON to an installed Python 3")
  // Мост требует classify_rerun.py из скилла testops-rerun-triage: без него тест пропускается с причиной.
  const bridgeCli = [
    fileURLToPath(new URL("../../../skills/testops-rerun-triage/scripts/classify_rerun.py", import.meta.url)),
    join(homedir(), ".config", "opencode", "skills", "testops-rerun-triage", "scripts", "classify_rerun.py"),
  ]
  if (!bridgeCli.some(path => existsSync(path))) return t.skip("classify_rerun.py не найден: мост Code Mode недоступен")
  const root = await mkdtemp(join(tmpdir(), "testops-code-mode-"))
  let cancel: (() => void) | undefined
  const server = createServer((req, res) => {
    if (req.url === "/api/launch/43") cancel?.()
    else res.end(JSON.stringify(response(req.url ?? "")))
  })
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject)
    server.listen(0, "127.0.0.1", resolve)
  })
  const previous = process.env.QA_ARTIFACTS_ROOT
  process.env.QA_ARTIFACTS_ROOT = root
  try {
    const address = server.address()
    assert.ok(address && typeof address === "object")
    await writeFile(join(root, "config.json"), JSON.stringify({
      testops_base_url: `http://127.0.0.1:${address.port}`, testops_token: "fixture",
      testops_token_env: "TESTOPS_CODE_MODE_FIXTURE_TOKEN_UNUSED",
    }))
    const bounded = await adapters.triage(42, new AbortController().signal)
    assert.deepEqual(await readdir(root), ["config.json"])
    const cliCandidates = [
      fileURLToPath(new URL("../../../skills/testops-rerun-triage/scripts/classify_rerun.py", import.meta.url)),
      fileURLToPath(new URL("../../../skills/testing-skills/testops-rerun-triage/scripts/classify_rerun.py", import.meta.url)),
      join(homedir(), ".config", "opencode", "skills", "testops-rerun-triage", "scripts", "classify_rerun.py"),
    ]
    const cli = cliCandidates.find(path => existsSync(path))
    if (!cli) return t.skip("Скилл testops-rerun-triage не найден ни в репозитории, ни в рабочей установке")
    // rules_path в артефакте зависит от QA_HOME — сравниваем остальное.
    const normalize = result => ({ ...result, rules_path: null, generated_at: null })
    await exec(python, [...prefix, "-B", cli, "--launch-id", "42", "--json-only"], { windowsHide: true })
    const expected = JSON.parse(await readFile(join(root, "triage/42/triage_classification.json"), "utf8"))
    assert.deepEqual(normalize(bounded.result), normalize(expected))
    assert.equal(bounded.result.stats.gate_ok, true)
    assert.ok(bounded.requests >= 3)
    const controller = new AbortController()
    cancel = () => controller.abort()
    await assert.rejects(adapters.triage(43, controller.signal), { name: "AbortError" })
  } finally {
    if (previous === undefined) delete process.env.QA_ARTIFACTS_ROOT
    else process.env.QA_ARTIFACTS_ROOT = previous
    await new Promise<void>(resolve => server.close(() => resolve()))
    await rm(root, { recursive: true, force: true })
  }
})

test("large collection has exact IDs, resolves all Teams and reuses the scan for dispatch planning", async () => {
  const root = await mkdtemp(join(tmpdir(), "testops-large-"))
  const oldRoot = process.env.QA_ARTIFACTS_ROOT
  process.env.QA_ARTIFACTS_ROOT = root
  const fixture = Array.from({ length: 2201 }, (_, index) => ({
    id: index + 1,
    name: `12.${String(index % 100).padStart(2, "0")} Test`,
    status: index < 2 ? "failed" : "passed",
    testCaseId: index + 1000,
  }))
  const original = https.request
  let pages = 0
  let lookups = 0
  let mutate = false
  let badTeam = false
  const cfg = { url: "https://large.invalid", token: "fixture", requireStable: true, freshMetadata: true }
  https.request = ((url: string, _options: object, callback: (response: object) => void) => {
    const request = new EventEmitter()
    return Object.assign(request, {
      write() {},
      end() {
        queueMicrotask(() => {
          const parsed = new URL(url)
          let body: unknown
          let statusCode = 200
          if (parsed.pathname.includes("/flat")) {
            pages++
            const page = Number(parsed.searchParams.get("page"))
            const content = fixture.slice(page * 100, (page + 1) * 100)
            if (mutate && page === 1) content[0] = fixture[99]
            body = { content, totalElements: fixture.length, totalPages: 23, last: page === 22 }
          } else if (parsed.pathname.endsWith("/cfv")) {
            lookups++
            if (badTeam && parsed.pathname.includes("/1000/")) statusCode = 503
            body = [{ customField: { name: "Team" }, name: "BIT" }]
          } else if (parsed.pathname.includes("/uaa/")) body = { access_token: "large-fixture" }
          else if (parsed.pathname.endsWith("/statistic")) body = [{ status: "failed", count: 2 }, { status: "passed", count: 2199 }]
          else body = { name: "Fixture", closed: true, projectId: 8, lastModifiedDate: 1000 }
          const response = Object.assign(new EventEmitter(), { setEncoding() {}, statusCode })
          callback(response)
          response.emit("data", JSON.stringify(body))
          response.emit("end")
        })
      },
    })
  }) as typeof https.request
  syncBuiltinESMExports()
  try {
    const params = { link: "42", mode: "QG" }
    const snapshot = await collectLaunch(params, cfg)
    assert.deepEqual(snapshot.results.rows.map(row => row.id), fixture.map(row => row.id))
    assert.equal(snapshot.unchanged, true)
    assert.equal(lookups, 2201)
    const brief = await buildBrief(params, cfg, snapshot)
    const plan = await collectTeamReruns(params, snapshot)
    assert.equal(brief.filtered.complete, true)
    assert.equal(plan.partial, false)
    assert.deepEqual(plan.teams.find(team => team.team === "BIT")?.numbers, ["12.00", "12.01"])
    assert.equal(pages, 23)

    mutate = true
    badTeam = true
    const incomplete = await collectLaunch(params, cfg)
    assert.equal(incomplete.results.complete, false)
    assert.equal(incomplete.teams.skipped, 1)
    assert.equal((await collectTeamReruns(params, incomplete)).partial, true)
  } finally {
    https.request = original
    syncBuiltinESMExports()
    if (oldRoot === undefined) delete process.env.QA_ARTIFACTS_ROOT
    else process.env.QA_ARTIFACTS_ROOT = oldRoot
    await rm(root, { recursive: true, force: true })
  }
})
