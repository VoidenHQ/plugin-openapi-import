#!/usr/bin/env node
import { build } from 'esbuild'
import { readFileSync } from 'fs'

const { id } = JSON.parse(readFileSync('./manifest.json', 'utf8'))

await build({
  entryPoints: ['./src/runner.ts'],
  bundle: true,
  platform: 'node',
  format: 'cjs',
  outfile: `dist/${id}-runner.js`,
  minify: true,
})
console.log(`Built dist/${id}-runner.js`)
