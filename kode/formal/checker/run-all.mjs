import { writeFileSync } from 'node:fs'
import { explore } from './bfs.mjs'
import { cases } from './cases.mjs'
import { fixture, traceFile } from './fixtures.mjs'

const options = process.argv.slice(2)
const reports = {}
for (const [id, config] of Object.entries(cases)) {
  reports[id] = explore(config.model)
  if (options.includes('--export-traces')) {
    writeFileSync(traceFile(id), JSON.stringify(fixture(id, config)) + '\n')
  }
}
if (options.includes('--json')) {
  console.log(JSON.stringify(reports, null, 2))
} else {
  for (const [id, report] of Object.entries(reports)) console.log(id, report)
}
if (Object.values(reports).some(report => report.violations.length)) process.exitCode = 1
