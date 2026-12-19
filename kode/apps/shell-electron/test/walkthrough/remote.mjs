import assert from 'node:assert/strict'

export async function remoteDeviceResilience({ fixture, withRemoteFixture, dsh, until, getDirectoryVersion, signal, scan, inShell }) {
  const url = 'http://127.0.0.1:' + fixture.address().port
  await withRemoteFixture(dsh, url, async run => {
    // Establish the background-view precondition after the fixture reload.
    await inShell("window.kodeShell.invoke('walkthrough_focus_shell')")
    await until(async () => !(await run('document.hasFocus()')), 'background remote view', 5000, signal)
    const switcher = '.kode-device-switcher-btn'
    await until(() => getDirectoryVersion() > 0 && run(`!!document.querySelector(${JSON.stringify(switcher)})`), 'remote switcher and directory', 30000, signal)
    const selectDevice = async (label) => {
      await run(`document.querySelector(${JSON.stringify(switcher)}).click()`)
      await until(() => run(`(() => {
        const label = [...document.querySelectorAll('[role=menuitem], [role=menuitemradio], button, .kode-device-switcher-item')]
          .find(element => element.textContent.trim().startsWith(${JSON.stringify(label)}) &&
            !element.closest('.kode-device-switcher-btn'))
        label?.click()
        return Boolean(label)
      })()`), 'device menu entry ' + label)
    }
    await selectDevice('Walkthrough Remote')
    await until(() => run("!!document.querySelector('.kode-remote-session-row')"), 'remote conversation row')
    await run(`[...document.querySelectorAll('.kode-remote-session-row')]
      .find(row => row.textContent.includes('Walkthrough remote conversation')).click()`)
    const link = `[...document.querySelectorAll('a[href="https://example.com/docs"]')].some(link => link.textContent === 'Docs')`
    await until(() => run(link), 'plain Markdown link in remote conversation')
    const before = getDirectoryVersion()
    await until(async () => getDirectoryVersion() > before &&
      await run(`!document.hasFocus() && (${link})`), 'unfocused remote directory refresh preserving selection', 30000, signal)
    await scan('remote-conversation-subagents-pill', { until, run })
    await run(`[...document.querySelectorAll('.kode-remote-conversation header button')]
      .find(button => button.textContent.trim() === '切回此设备').click()`)
    await until(() => run("document.querySelector('.kode-device-switcher')?.dataset.remote === 'false'"), 'local device restored')
    assert.equal(await run(link), false)
  })
}

export async function remoteConversationSubagentsPill({ until, run }) {
  await until(() => run("!!document.querySelector('.kode-subagents-pill')"), 'remote subagents pill')
  await run("document.querySelector('.kode-subagents-pill').click()")
  const rows = await run(`[...document.querySelectorAll('.kode-subagents-panel .kode-subagents-row')].map(row => row.textContent)`)
  assert.equal(rows.length, 2)
  assert.ok(rows[0].includes('Walkthrough running child'))
  assert.ok(rows[1].includes('Walkthrough recent child'))
  assert.ok(await run("document.querySelector('.kode-remote-conversation').textContent.includes('Walkthrough question 3')"))
}
