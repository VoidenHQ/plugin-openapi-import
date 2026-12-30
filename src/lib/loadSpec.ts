import { existsSync, readFileSync, statSync } from 'node:fs'
import { isAbsolute, join } from 'node:path'
import { CORE_SCHEMA, load } from 'js-yaml'

const FETCH_TIMEOUT_MS = 30_000
const URL_TTL_MS = 60_000

/** Specs already read, so a run with many requests reads each one once. */
const cache = new Map<string, { version: number; spec: any }>()

function parseSpec(text: string): any {
  const content = text.replace(/^\uFEFF/, '')
  let spec: any
  try {
    spec = JSON.parse(content)
  } catch {
    // CORE_SCHEMA keeps an unquoted date as text, as it is in a JSON response.
    spec = load(content, { schema: CORE_SCHEMA })
  }
  if (!spec || typeof spec !== 'object' || !spec.paths) throw new Error('it is not an OpenAPI spec')
  return spec
}

/** Reads a linked spec from a URL or a file. A relative path starts at the project root, as in the app. */
export async function loadSpec(source: string, projectRoot = process.cwd()): Promise<any> {
  try {
    if (/^https?:\/\//i.test(source)) {
      const cached = cache.get(source)
      if (cached && Date.now() - cached.version < URL_TTL_MS) return cached.spec
      const response = await fetch(source, { signal: AbortSignal.timeout(FETCH_TIMEOUT_MS) })
      if (!response.ok) throw new Error(`HTTP ${response.status}`)
      const spec = parseSpec(await response.text())
      cache.set(source, { version: Date.now(), spec })
      return spec
    }

    const inProject = join(projectRoot, source)
    // A leading slash can also mean the project root, as in linked blocks.
    const path = isAbsolute(source) && existsSync(source) ? source : inProject
    if (!existsSync(path)) throw new Error('the file does not exist')
    const version = statSync(path).mtimeMs
    const cached = cache.get(path)
    if (cached?.version === version) return cached.spec
    const spec = parseSpec(readFileSync(path, 'utf-8'))
    cache.set(path, { version, spec })
    return spec
  } catch (error: any) {
    throw new Error(`Could not load the OpenAPI spec ${source}: ${error?.message ?? error}`)
  }
}
