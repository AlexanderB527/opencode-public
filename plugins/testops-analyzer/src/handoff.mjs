import { randomUUID } from "node:crypto"
import { mkdir, readdir, stat, unlink, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { artifactsRoot } from "./etalon.mjs"

const MAX_AGE = 15 * 60_000

export async function saveTriageSnapshot(source) {
  const directory = join(artifactsRoot(), "testops-handoff")
  await mkdir(directory, { recursive: true })
  for (const name of await readdir(directory)) {
    if (!/^[0-9a-f-]{36}\.json$/.test(name)) continue
    const path = join(directory, name)
    try {
      if (Date.now() - (await stat(path)).mtimeMs > MAX_AGE) await unlink(path)
    } catch (error) {
      if (error?.code !== "ENOENT") throw error
    }
  }
  const id = randomUUID()
  await writeFile(join(directory, id + ".json"), JSON.stringify({
    version: 1,
    expires: Date.now() + MAX_AGE,
    source: source.cfg.url,
    launchId: source.launchId,
    launch: { name: source.launch.name },
    rows: source.results.rows.map(({ id, name, status, testCaseId, duration, flaky }) =>
      ({ id, name, status, testCaseId, duration, flaky })),
    scan: { complete: true, total: source.results.total, rows_scanned: source.results.rows.length, pages: source.results.pages },
  }), { flag: "wx", mode: 0o600 })
  return id
}
