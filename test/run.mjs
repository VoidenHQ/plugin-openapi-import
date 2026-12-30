// Bundles each test with the esbuild that ships with Vite, then runs it.
import { spawnSync } from 'node:child_process'
import { readdirSync } from 'node:fs'
import { build } from 'esbuild'

const tests = readdirSync('test').filter((name) => name.endsWith('.test.ts'))
await build({
  entryPoints: tests.map((name) => `test/${name}`),
  bundle: true,
  platform: 'node',
  format: 'esm',
  mainFields: ['module', 'main'], // the same files Vite puts in the plugin
  outdir: '.tmp-test',
  outExtension: { '.js': '.mjs' },
  // yaml is CommonJS under Node and calls require() for Node built-ins.
  banner: { js: "import { createRequire } from 'node:module'; const require = createRequire(import.meta.url);" },
  logLevel: 'warning',
})
let failed = false
for (const name of tests) {
  const { status } = spawnSync(process.execPath, [`.tmp-test/${name.replace(/\.ts$/, '.mjs')}`], { stdio: 'inherit' })
  if (status) failed = true
}
process.exit(failed ? 1 : 0)
