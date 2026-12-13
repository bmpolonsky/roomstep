import { copyFileSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
const dest = new URL('../supabase/functions/_shared/roomstep/', import.meta.url)
mkdirSync(dest, { recursive: true })
for (const f of ['protocol.ts', 'relay.ts', 'server.ts', 'table.ts']) {
  copyFileSync(new URL('../src/' + f, import.meta.url), new URL(f, dest))
}

// TypeScript rewrites relative source extensions in JS output only.
// Consumers of .d.ts files must be able to use NodeNext without .ts imports.
const dist = new URL('../dist/', import.meta.url)
for (const f of readdirSync(dist).filter((f) => f.endsWith('.d.ts'))) {
  const file = new URL(f, dist)
  writeFileSync(file, readFileSync(file, 'utf8').replaceAll(/(from ['"][.][/][^'"]+)[.]ts(['"])/g, '$1.js$2'))
}
