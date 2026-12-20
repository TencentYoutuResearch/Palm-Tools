import assert from 'node:assert/strict'

export async function sharedMemoryPanel({ inShell, inDsh, until }) {
  const body = 'The walkthrough memory fixture is visible in the shared memory panel.'
  await inShell(`window.kodeShell.invoke('memory_propose', { args: { scope: 'shared', body: ${JSON.stringify(body)} } })`)
  const fact = 'The approved fixture documents Kode renderer diagnostics.'
  await inShell(`(async () => {
    const id = await window.kodeShell.invoke('memory_propose', { args: { scope: 'shared', body: ${JSON.stringify(fact)} } })
    await window.kodeShell.invoke('memory_review', { id, verdict: { kind: 'approve' } })
  })()`)
  await inDsh("window.dispatchEvent(new KeyboardEvent('keydown', { key: 'm', ctrlKey: true, shiftKey: true }))")
  await until(() => inDsh(`document.querySelector('#kode-memory-pending')?.textContent.includes(${JSON.stringify(body)})`), 'pending memory fixture')
  await inDsh("document.querySelector('.kode-digest-trigger').click()")
  await until(() => inDsh(`(() => {
    const popover = document.querySelector('#kode-digest-popover')
    const quota = popover?.querySelector('select')
    return popover?.querySelectorAll('[role=switch]').length === 2 &&
      popover.querySelectorAll('.kode-segmented').length === 1 &&
      quota?.options.length === 50 && quota.options[0].value === '1' &&
      quota.options[49].value === '50'
  })()`), 'Auto Digest controls')
  await inDsh("document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }))")
  await until(() => inDsh("!document.querySelector('#kode-digest-popover')"), 'Auto Digest popover closed')
  const gitSettings = '.kode-memory-git button[aria-controls="kode-memory-git-options"]'
  await until(() => inDsh(`document.querySelector('${gitSettings}')?.disabled === false`), 'Git sync status loaded')
  await inDsh(`document.querySelector('${gitSettings}').click()`)
  await until(() => inDsh(`(() => {
    const form = document.querySelector('#kode-memory-git-options')
    return form?.querySelector('input[required]')?.value &&
      form.querySelectorAll('input[type=checkbox]').length === 3 &&
      !document.querySelector('.kode-memory-git [role=alert]')
  })()`), 'Git sync configuration without errors')
  const checkbox = '#kode-memory-git-options input[type=checkbox]'
  const checked = () => inDsh(`document.querySelector('${checkbox}')?.checked`)
  const saved = await checked()
  assert.equal(typeof saved, 'boolean')
  await inDsh(`document.querySelector('${checkbox}').click()`)
  await until(async () => await checked() === !saved, 'editable Git sync draft')
  await inDsh(`document.querySelector('${gitSettings}').click()`)
  await until(() => inDsh("!document.querySelector('#kode-memory-git-options')"), 'Git settings closed')
  await inDsh(`document.querySelector('${gitSettings}').click()`)
  await until(async () => await checked() === saved, 'unsaved Git draft discarded')
  await inDsh("document.querySelector('#kode-memory-tab-facts').click()")
  await until(() => inDsh("!!document.querySelector('#kode-memory-facts')"), 'approved memory tab')
  for (const label of ['列表', '图谱']) {
    assert.ok(await inDsh(`(() => {
      const mode = [...document.querySelectorAll('.kode-memory-modes button')]
        .find(button => button.textContent.trim() === ${JSON.stringify(label)})
      mode?.click()
      return Boolean(mode)
    })()`), label + ' control is missing')
    await until(() => inDsh(`document.querySelector('.kode-memory-modes [aria-pressed=true]')?.textContent.trim() === ${JSON.stringify(label)}`), label + ' memory mode')
    const rendered = label === '列表'
      ? `document.querySelector('#kode-memory-facts .kode-agent-rows')?.textContent.includes(${JSON.stringify(fact)})`
      : "!!document.querySelector('#kode-memory-facts canvas.kode-memory-sphere')"
    await until(() => inDsh(rendered), label + ' memory content')
  }
}
