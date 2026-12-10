import test from 'node:test'
import assert from 'node:assert/strict'
import vm from 'node:vm'
import { readAgentClientSource } from '../scripts/build-agent-client.js'

test('the classic client combo can be evaluated twice without duplicate lexical declarations', async () => {
  const source = await readAgentClientSource()
  const loaded = []
  const scope = vm.createContext({ window: { __ModuleLoader__: { load: entry => loaded.push(entry) } } })
  // A plugin update / HMR re-evaluates the whole combo in the same classic
  // script scope. Top-level `const` used to throw
  // "Can't create duplicate variable: 'COMPOSER_HISTORY_PREFIX'".
  vm.runInContext(source, scope)
  vm.runInContext(source, scope)
  assert.equal(loaded.length, 2)
  assert.equal(loaded[0].id, '@kode/dsh')
  assert.equal(typeof loaded[1].factory, 'function')
  assert.equal(scope.COMPOSER_HISTORY_PREFIX, 'kode.composer-history:v1:')
  assert.equal(scope.COMPOSER_ARROW_BY_KEYCODE[39], 'ArrowRight')
  assert.equal(typeof scope.groupProjectWorkspaces, 'function')
  const lexical = source.replace('var COMPOSER_HISTORY_PREFIX =', 'const COMPOSER_HISTORY_PREFIX =')
  const failScope = vm.createContext({ window: { __ModuleLoader__: { load() {} } } })
  assert.throws(() => { vm.runInContext(lexical, failScope); vm.runInContext(lexical, failScope) }, /has already been declared|duplicate variable/, 'the regression is a top-level const in the combo')
})
