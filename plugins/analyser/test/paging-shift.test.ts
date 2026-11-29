// Регресс: дубль на границе страниц должен лечиться повтором с бо́льшим size.
// Мокаем TestOps: при size=100 страница 1 повторяет строку страницы 0 и теряет
// соседнюю (как реальный launch 1344527), при size=500 отдаёт всё честно.
import assert from "node:assert/strict"
import { EventEmitter } from "node:events"
import https from "node:https"
import { syncBuiltinESMExports } from "node:module"
import test from "node:test"

import { collectLaunch } from "../src/brief.mjs"

test("shifted window at size=100 is recovered by a larger page size", async () => {
  const total = 301
  const all = Array.from({ length: total }, (_, i) => ({
    id: i + 1,
    name: `12.${String(i % 100).padStart(2, "0")} Test`,
    status: "passed",
    testCaseId: 1000 + i,
  }))

  const sizesAsked = []
  const original = https.request
  https.request = ((url: string, _o: object, callback: (r: object) => void) => {
    const req = new EventEmitter() as EventEmitter & { write(): void; end(): void }
    return Object.assign(req, {
      write() {},
      end() {
        queueMicrotask(() => {
          const parsed = new URL(url)
          let body: unknown
          if (parsed.pathname.includes("/flat")) {
            const size = Number(parsed.searchParams.get("size"))
            const page = Number(parsed.searchParams.get("page"))
            sizesAsked.push(size)
            let content = all.slice(page * size, (page + 1) * size)
            // Сдвиг окна только при маленьком размере страницы: дубль + потеря.
            if (size === 100 && page === 1) {
              content = [all[99], ...all.slice(100, 199)]
            }
            body = {
              content,
              totalElements: total,
              totalPages: Math.ceil(total / size),
              last: (page + 1) >= Math.ceil(total / size),
            }
          } else if (parsed.pathname.endsWith("/cfv")) {
            body = [{ customField: { name: "Team" }, name: "BIT" }]
          } else if (parsed.pathname.includes("/uaa/")) body = { access_token: "fixture" }
          else if (parsed.pathname.endsWith("/statistic")) body = [{ status: "passed", count: total }]
          else body = { name: "Fixture", closed: true, projectId: 8, lastModifiedDate: 1000 }
          const response = Object.assign(new EventEmitter(), { setEncoding() {}, statusCode: 200 })
          callback(response)
          response.emit("data", JSON.stringify(body))
          response.emit("end")
        })
      },
    })
  }) as typeof https.request
  syncBuiltinESMExports()

  try {
    const cfg = { url: "https://shift.invalid", token: "fixture", requireStable: true, freshMetadata: true }
    const snapshot = await collectLaunch({ link: "42", mode: "QG" }, cfg)

    // Прочитан весь запуск, дублей нет — значит сработал повтор с size=500.
    assert.equal(snapshot.results.rows.length, total)
    assert.equal(snapshot.results.dupes, 0)
    assert.equal(snapshot.results.complete, true)
    assert.deepEqual([...new Set(sizesAsked)].sort((a, b) => a - b), [100, 500],
      "должен быть повтор с бо́льшим размером страницы")
  } finally {
    https.request = original
    syncBuiltinESMExports()
  }
})
