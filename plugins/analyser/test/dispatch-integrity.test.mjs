import assert from "node:assert/strict"
import { EventEmitter } from "node:events"
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises"
import https from "node:https"
import { registerHooks, syncBuiltinESMExports } from "node:module"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import test from "node:test"

test("Jenkins RPC blocks incomplete or changed plans before POST", async t => {
  const root = await mkdtemp(join(tmpdir(), "testops-dispatch-"))
  const config = join(root, ".config", "opencode")
  const registryPath = join(config, "skills", "testops-analysis", "config", "team_jobs.json")
  const etalons = join(root, "etalons", "BIT")
  await mkdir(dirname(registryPath), { recursive: true })
  await mkdir(etalons, { recursive: true })
  const writeRegistry = parallel => writeFile(registryPath, JSON.stringify({ BIT: { job: "DEBUG/BIT", parallel } }))
  await writeRegistry(15)
  await writeFile(join(etalons, "etalon_QG.txt"), "12.34\n")
  await writeFile(join(config, "opencode.json"), JSON.stringify({ mcp: { servers: {
    testops: { command: ["--url", "https://testops.invalid", "--token", "fixture"] },
    jenkins: { environment: {
      JENKINS_URL: "https://jenkins.invalid", JENKINS_USERNAME: "fixture", JENKINS_PASSWORD: "fixture",
    } },
  } } }))
  const env = { HOME: root, USERPROFILE: root, QA_ARTIFACTS_ROOT: root }
  const previous = Object.fromEntries(Object.keys(env).map(key => [key, process.env[key]]))
  Object.assign(process.env, env)
  t.after(async () => {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
    await rm(root, { recursive: true, force: true })
  })

  const mocks = {
    "@opencode/plugin": "export const Plugin = { define: options => options }",
    "@opencode/plugin/rpc": "export const Rpc = { define: options => options }",
  }
  const hooks = registerHooks({
    resolve(specifier, context, nextResolve) {
      if (Object.hasOwn(mocks, specifier)) {
        return { url: "data:text/javascript," + encodeURIComponent(mocks[specifier]), shortCircuit: true }
      }
      return nextResolve(specifier, context)
    },
  })
  let plugin
  try {
    plugin = (await import("../index.ts")).default
  } finally {
    hooks.deregister()
  }

  const posts = []
  let resultId = 10
  let tagStatus = 200
  let tagTotal = 1
  const request = https.request
  https.request = (url, options, callback) => {
    const parsed = new URL(url)
    let statusCode = 200
    let response
    let body
    if (parsed.hostname === "jenkins.invalid") {
      assert.equal(options.method, "POST")
      assert.ok(parsed.pathname.endsWith("/buildWithParameters"))
      statusCode = 201
      response = ""
    } else {
      assert.equal(parsed.hostname, "testops.invalid")
      if (parsed.pathname.endsWith("/uaa/oauth/token")) response = { access_token: "fixture" }
      else if (parsed.pathname === "/api/launch/42") {
        response = { closed: true, lastModifiedDate: 1000, projectId: 8, name: "Fixture" }
      } else if (parsed.pathname.endsWith("/statistic")) response = [{ status: "failed", count: 1 }]
      else if (parsed.pathname.endsWith("/flat")) {
        response = {
          content: [{ id: resultId, testCaseId: 5, name: "12.34 Test", status: "failed" }],
          totalElements: 1, last: true,
        }
      } else if (parsed.pathname.endsWith("/cfv")) response = [{ customField: { name: "Team" }, name: "BIT" }]
      else if (parsed.pathname.endsWith("/__search")) {
        statusCode = tagStatus
        response = { content: [{ id: 5 }], totalElements: tagTotal, last: true }
      } else assert.fail("Unexpected mock request: " + parsed.pathname)
    }
    return Object.assign(new EventEmitter(), {
      write(chunk) { body = String(chunk) },
      end(chunk) {
        if (parsed.hostname === "jenkins.invalid") posts.push(new URLSearchParams(chunk ?? body))
        queueMicrotask(() => {
          const res = Object.assign(new EventEmitter(), { statusCode, headers: {}, setEncoding() {} })
          callback(res)
          res.emit("data", JSON.stringify(response))
          res.emit("end")
        })
      },
    })
  }
  syncBuiltinESMExports()
  t.after(() => { https.request = request; syncBuiltinESMExports() })

  let handlers
  await plugin.setup({
    options: {},
    rpc: { async register(_schema, methods) { handlers = methods } },
    tool: { async transform(register) { register({ add() {} }) } },
  })
  const invoke = async (method, params) => JSON.parse(await handlers[method](params))
  const params = { link: "42", team: "BIT", mode: "QG", tag: "fixture" }

  for (const team of ["BIT", ""]) {
    const input = { ...params, team, force: true }
    const before = await invoke("rerunPreview", input)
    assert.match(before.planId ?? before.error, /^[a-f0-9]{64}$/)

    resultId++
    const changed = await invoke("rerun", { ...input, planId: before.planId })
    assert.equal(changed.blocked, true)
    assert.match(changed.preview?.planId ?? "", /^[a-f0-9]{64}$/)
    assert.notEqual(changed.preview?.planId, before.planId)
    assert.equal(posts.length, 0)

    const beforeConfigChange = await invoke("rerunPreview", input)
    await writeRegistry(20)
    const changedConfig = await invoke("rerun", { ...input, planId: beforeConfigChange.planId })
    assert.equal(changedConfig.blocked, true)
    assert.match(changedConfig.preview?.planId ?? "", /^[a-f0-9]{64}$/)
    assert.notEqual(changedConfig.preview?.planId, beforeConfigChange.planId)
    assert.equal(posts.length, 0)

    tagStatus = 503
    const failedTag = await invoke("rerun", { ...input, autoDispatch: true })
    assert.equal(failedTag.blocked, true)
    assert.match(failedTag.error, /не подтверждён/)
    assert.equal(posts.length, 0)
    tagStatus = 200
    tagTotal = 2
    const incompleteTag = await invoke("rerun", { ...input, autoDispatch: true })
    assert.equal(incompleteTag.blocked, true)
    assert.equal(posts.length, 0)
    tagTotal = 1
    await writeRegistry(15)
  }

  const plan = await invoke("rerunPreview", { ...params, force: true })
  const sent = await invoke("rerun", { ...params, planId: plan.planId })
  assert.equal(sent.status, "triggered", sent.error)
  assert.equal(posts.length, 1)
  assert.equal(posts[0].get("tags"), "@12.34")
  assert.equal(posts[0].get("parallel"), "15")
})
