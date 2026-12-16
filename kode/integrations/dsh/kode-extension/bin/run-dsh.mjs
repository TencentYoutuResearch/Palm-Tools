#!/usr/bin/env node
// Run the installed DSH CLI in this process so the launcher can supply its
// bundled package manager instead of relying on a global pnpm on PATH.
import { pathToFileURL } from 'node:url'

const [entry, packageManagerJson, ...args] = process.argv.slice(2)
if (!entry || packageManagerJson === undefined) {
  throw new Error('run-dsh.mjs requires the DSH entry point and package manager')
}

const packageManager = JSON.parse(packageManagerJson)
process.argv = [process.argv[0], entry, ...args]
const { runCli } = await import(pathToFileURL(entry).href)
if (typeof runCli !== 'function') throw new Error('Installed DSH CLI does not export runCli')
await runCli({ packageManager })
