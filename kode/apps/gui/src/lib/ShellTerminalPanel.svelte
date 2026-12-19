<script lang="ts" module>
  import type { EndpointId, ShellId } from './ipc'

  export type ShellTerminalPosition = 'right' | 'bottom'

  type ShellTerminalTab = {
    id: ShellId
    title: string
    cwd: string
    endpointId: EndpointId
  }
  type ShellTerminalState = {
    terminals: ShellTerminalTab[]
    activeId: ShellId | null
  }

  /// 按 workspace(endpoint + cwd)缓存终端面板状态。
  /// 同一路径下的不同 kode session 共享 shell tabs;不同 endpoint 的同名路径隔离。
  /// 只缓存"终端列表 + activeId",shell PTY 在 Rust 后端保持存活,
  /// 切回时重新 subscribe(ring buffer 回放最近输出)。
  /// 放在 module 作用域:面板关闭或在右侧/底部之间切换位置会重新挂载组件,
  /// 实例级缓存会丢失已有 shell 列表(PTY 仍活着但前端再也找不回来)。
  const shellStateCache = new Map<string, ShellTerminalState>()
</script>

<script lang="ts">
  /**
   * ShellTerminalPanel.svelte —— shell 终端面板,可停靠在工作区检查器底部或对话区下方。
   *
   * 独立于主终端 session 系统:用 shellIpc 管理轻量 shell PTY,
   * 不走 kode-core 的 Session/CoreEvent/jsonl 体系。
   *
   * 特性:
   *   - 多开(每个 tab 一个独立 shell PTY),tab 栏在顶部,双击重命名
   *   - per-workspace 缓存(shellStateCache):同 endpoint + cwd 的 session 共享终端列表
   *   - shell PTY 在 session 切换时保持存活,切回时重新 subscribe + ring buffer 回放
   *   - 字体大小可调(Cmd+= / Cmd+- / Cmd+0,持久化到 localStorage)
   *
   * xterm.js 初始化逻辑从 Terminal.svelte 精简而来:
   *   - 保留:lazy import、buildXtermTheme、IME #5887 patch、modifier-scroll patch、
   *           waitForLayout、safeFit、ResizeObserver 50ms debounce、MIN_COLS/MIN_ROWS
   *   - 去掉:screen snapshot(ring buffer 回放替代)、link provider、search addon、
   *           viewport repair(主终端专用,shell 终端不需要)
   */
  import { onDestroy, onMount } from 'svelte'
  import { guardViewport, terminalTasks } from './terminal_tasks'
  import { handleWindowsClipboard } from './terminal_clipboard'
  import { ENDPOINT_LOCAL, ipc, shellIpc } from './ipc'
  import type { TabInfo } from './sessions'
  import Icon from './Icon.svelte'
  import {
    TERMINAL_FONT_SIZE_DEFAULT,
    TERMINAL_FONT_SIZE_MIN,
    TERMINAL_FONT_SIZE_MAX,
    buildXtermTheme,
    loadTerminalAppearance,
    onTerminalSettingsChanged,
    updateTerminalFontSize,
    currentTermTheme,
    type TerminalAppearance,
  } from './terminal_settings'
  import { terminalFontFamilyStack } from './terminal_font'
  import { TerminalAnsiThemeAdapter } from './terminal_ansi_theme'

  type Props = {
    tab: TabInfo | null
    isDark: boolean
    onClose: () => void
    position: ShellTerminalPosition
    onTogglePosition: () => void
    ensureTerminalToken?: number
  }
  let { tab, isDark, onClose, position, onTogglePosition, ensureTerminalToken = 0 }: Props = $props()

  let terminals = $state<ShellTerminalTab[]>([])
  let activeTerminalId = $state<ShellId | null>(null)
  let prevWorkspaceKey: string | null = null

  // xterm 实例 + 容器 + unsubscribe,按 shell ID 索引
  const termInstances = new Map<
    ShellId,
    { term: any; fitAddon: any; unsub: (() => Promise<void>) | null; resizeObs: ResizeObserver | null; container: HTMLDivElement | null; markDisposed: () => void; syncSize: () => void }
  >()
  let containerEls = new Map<ShellId, HTMLDivElement>()
  // 正在 init 的 shell id,防止并发 init(action 触发 + effect fallback 同时跑)
  const initializing = new Set<ShellId>()

  /// Svelte action:元素 mount 时注册到 containerEls,unmount 时移除。
  /// init xterm 也在这里触发 —— 不能放 $effect 里,因为 Svelte 5 后续更新里
  /// effect 在 DOM 更新**之前**跑,此时 containerEls 还是旧值,init 会被跳过。
  /// action 在元素插入后同步执行,container 一定就绪。
  function registerContainer(node: HTMLDivElement, tab: ShellTerminalTab) {
    const id = tab.id
    containerEls.set(id, node)
    // container 就绪,立即触发 init(防并发守卫在 initShellTerminal 内)
    if (!termInstances.has(id) && !initializing.has(id)) {
      initShellTerminal(tab, node).catch((e) =>
        console.error('[shell-term] init failed:', e),
      )
    }
    return {
      destroy() {
        containerEls.delete(id)
      },
    }
  }

  const MIN_COLS = 20
  const MIN_ROWS = 5

  function endpointKey(endpointId: EndpointId | null | undefined): string {
    return endpointId?.kind === 'remote' ? `remote:${endpointId.id}` : 'local'
  }

  function workspaceKeyFor(t: TabInfo | null): string | null {
    const path = t?.cwd?.trim()
    if (!path) return null
    return `${endpointKey(t?.endpointId)}\u0000${path}`
  }

  // ── 字体(全局共享,持久化到 localStorage)──────────────────
  /// 字体 fallback 链:用户选的字体 → SF Mono → Menlo → Monaco →
  /// Symbols Nerd Font Mono(powerline/nerd-font 图标兜底,装了才生效,没装跳过)→
  /// Apple Symbols(系统符号)→ monospace。
  /// 保证 box-drawing / powerline / 常见图标至少有一个字体能兜出来,不至于全方框。
  /// init 和 applyAppearance 都用这个,避免切字体后丢 fallback。
  const FONT_FALLBACK = `"Cascadia Mono", "Cascadia Code", Consolas, "SF Mono", Menlo, Monaco, "Symbols Nerd Font Mono", "Noto Sans Mono", "Apple Symbols", monospace`
  const initialAppearance = loadTerminalAppearance('shell')
  let appearance = $state<TerminalAppearance>(initialAppearance)
  let fontSize = $state(initialAppearance.fontSize)
  let fontFamily = $state(initialAppearance.fontFamily)
  function resolvedFontFamily(value = fontFamily) {
    return terminalFontFamilyStack(value, FONT_FALLBACK)
  }
  function adjustFontSize(delta: number) {
    const next = Math.min(TERMINAL_FONT_SIZE_MAX, Math.max(TERMINAL_FONT_SIZE_MIN, fontSize + delta))
    if (next === fontSize) return
    appearance = updateTerminalFontSize('shell', next)
    fontSize = appearance.fontSize
    applyFontSize()
  }
  function resetFontSize() {
    appearance = updateTerminalFontSize('shell', TERMINAL_FONT_SIZE_DEFAULT)
    fontSize = appearance.fontSize
    applyFontSize()
  }
  /// 字号变了容器尺寸不变,ResizeObserver 不会触发,必须主动把新行列数同步给 PTY。
  function applyFontSize() {
    for (const { term, syncSize } of termInstances.values()) {
      try { term.options.fontSize = fontSize } catch {}
      tasks.timeout(syncSize, 0)
    }
  }

  const tasks = terminalTasks()
  let destroyed = false

  function waitForLayout(el: HTMLElement): Promise<void> {
    return new Promise((resolve) => {
      let tries = 0
      const tick = () => {
        if (!el || (el.offsetWidth > 0 && el.offsetHeight > 0)) { resolve(); return }
        if (++tries > 30) { resolve(); return }
        tasks.frame(tick, resolve)
      }
      tasks.frame(tick, resolve)
    })
  }

  function getRenderDimensions(term: any) {
    return (term as any)?._core?._renderService?._renderer?.value?.dimensions
  }
  function hasHealthyRenderDimensions(term: any): boolean {
    const dims = getRenderDimensions(term)
    return !!(
      dims?.css?.cell?.width > 0 && dims?.css?.cell?.height > 0 &&
      dims?.css?.canvas?.height > 0 && dims?.device?.cell?.height > 0
    )
  }
  /// 只有新尺寸不低于 MIN_COLS/MIN_ROWS 才 fit。xterm 和 PTY 必须同进同退:
  /// 先 fit 再检查会让 xterm 缩到 2 列而 PTY 留在旧宽度,shell 按旧宽度
  /// 输出的提示符就被硬折成一列。
  function safeFit(term: any, fitAddon: any): boolean {
    if (destroyed || !term || !fitAddon || !hasHealthyRenderDimensions(term)) return false
    try {
      const dims = fitAddon.proposeDimensions()
      if (!dims || dims.cols < MIN_COLS || dims.rows < MIN_ROWS) return false
      fitAddon.fit()
      return true
    } catch { return false }
  }

  /// 初始化一个 shell 的 xterm 实例。在容器 DOM 就绪后调用(registerContainer action 触发)。
  /// 重新初始化时(切回 session),先清空容器 innerHTML,防止旧 xterm DOM 残留。
  /// 关键:每个 await 后都要检查 container 是否还有效(containerEls.get(shellId) === container)。
  /// 切 tab 时 container 会被 action destroy 删除并换成新的,旧 init 必须中止,否则 xterm 挂到离队 DOM。
  async function initShellTerminal(shellTab: ShellTerminalTab, container: HTMLDivElement) {
    const shellId = shellTab.id
    if (initializing.has(shellId) || termInstances.has(shellId)) return
    initializing.add(shellId)
    try {
      // 清空容器:上次 term.dispose() 可能残留 xterm 内部 DOM
      container.innerHTML = ''

      try {
        await (document as any).fonts?.load?.(`${fontSize}px ${resolvedFontFamily()}`)
      } catch {}
      if (destroyed || containerEls.get(shellId) !== container) return

      const [{ Terminal }, { FitAddon }] = await Promise.all([
        import('@xterm/xterm'),
        import('@xterm/addon-fit'),
      ])
      if (destroyed || containerEls.get(shellId) !== container) return
      await import('@xterm/xterm/css/xterm.css')
      if (destroyed || containerEls.get(shellId) !== container) return

      const term = new Terminal({
        fontFamily: resolvedFontFamily(),
        fontSize: fontSize,
        cursorBlink: true,
        allowProposedApi: true,
        scrollback: 5000,
        theme: buildXtermTheme(isDark, appearance.themeMode),
        convertEol: false,
        minimumContrastRatio: 4.5,
      })
      const ansiThemeAdapter = new TerminalAnsiThemeAdapter()
      const fitAddon = new FitAddon()
      term.loadAddon(fitAddon)
      term.open(container)
      guardViewport(term, () => !destroyed && containerEls.get(shellId) === container && hasHealthyRenderDimensions(term))
      if (destroyed || containerEls.get(shellId) !== container) { term.dispose(); return }

      // WebGL 优先
      try {
        const { WebglAddon } = await import('@xterm/addon-webgl')
        if (destroyed || containerEls.get(shellId) !== container || !term) { term?.dispose(); return }
        if (!hasHealthyRenderDimensions(term)) throw new Error('renderer is not ready')
        const wg = new WebglAddon()
        wg.onContextLoss(() => { try { wg.dispose() } catch {} })
        term.loadAddon(wg)
      } catch (e) {
        console.warn('[shell-term] WebGL addon failed:', e)
      }

      // IME-fix #5887(从 Terminal.svelte 复制)
      try {
        const core: any = (term as any)._core
        const compHelper = core?._compositionHelper
        const origInputEvent = core?._inputEvent?.bind(core)
        if (core && compHelper && origInputEvent) {
          core._inputEvent = function (ev: InputEvent): boolean {
            const composing = !!(compHelper._isComposing || compHelper._isSendingComposition)
            if (ev.data && ev.inputType === 'insertText' && !composing &&
                !core.optionsService.rawOptions.screenReaderMode) {
              if (core._keyPressHandled) return false
              core._unprocessedDeadKey = false
              core.coreService.triggerDataEvent(ev.data, true)
              try { core.textarea.value = '' } catch {}
              try { (ev as any).preventDefault?.() } catch {}
              try { (ev as any).stopPropagation?.() } catch {}
              return true
            }
            return origInputEvent(ev)
          }
        }
      } catch (e) {
        console.warn('[shell-term] IME #5887 patch failed', e)
      }

      // modifier-scroll patch(从 Terminal.svelte 复制)
      try {
        const core = (term as any)._core
        const origScrollToBottom = term.scrollToBottom.bind(term)
        const origCoreScrollToBottom = core?.scrollToBottom?.bind(core)
        let _modifierKeyHeld = false
        const _onModKeyDown = (e: KeyboardEvent) => {
          _modifierKeyHeld = ['Meta', 'Control', 'Alt', 'Shift'].includes(e.key)
        }
        const _onModKeyUp = (e: KeyboardEvent) => {
          if (['Meta', 'Control', 'Alt', 'Shift'].includes(e.key)) _modifierKeyHeld = false
        }
        window.addEventListener('keydown', _onModKeyDown, { capture: true })
        window.addEventListener('keyup', _onModKeyUp, { capture: true })
        ;(term as any).scrollToBottom = function () {
          if (_modifierKeyHeld) return
          origScrollToBottom()
        }
        if (core && origCoreScrollToBottom) {
          core.scrollToBottom = function () {
            if (_modifierKeyHeld) return
            origCoreScrollToBottom()
          }
        }
        const _origDestroy = term.dispose.bind(term)
        ;(term as any).dispose = function () {
          window.removeEventListener('keydown', _onModKeyDown, { capture: true } as any)
          window.removeEventListener('keyup', _onModKeyUp, { capture: true } as any)
          if (core && origCoreScrollToBottom) core.scrollToBottom = origCoreScrollToBottom
          _origDestroy()
        }
      } catch (e) {
        console.warn('[shell-term] modifier-scroll patch failed:', e)
      }

      // 字体缩放快捷键拦截(Cmd+= / Cmd+- / Cmd+0)+ Cmd+K 清屏 + 剪贴板复制/粘贴
      // (参考 Terminal.svelte:Cmd+C 复制选区;Cmd+V 通过 Rust 读剪贴板粘贴到 PTY,
      //  绕过 WKWebView 每次都弹权限窗的问题)
      function onKeydown(e: KeyboardEvent) {
        if (!e.metaKey) return
        if (e.key === '=' || e.key === '+') {
          e.preventDefault(); e.stopPropagation()
          adjustFontSize(1)
        } else if (e.key === '-') {
          e.preventDefault(); e.stopPropagation()
          adjustFontSize(-1)
        } else if (e.key === '0') {
          e.preventDefault(); e.stopPropagation()
          resetFontSize()
        } else if (!e.ctrlKey && !e.altKey && (e.key === 'k' || e.key === 'K')) {
          e.preventDefault(); e.stopPropagation()
          try { term.clear() } catch {}
        } else if (!e.ctrlKey && !e.altKey && e.key === 'c') {
          // Cmd+C:有选区 → 复制;无选区 → 仍 preventDefault(避免 WKWebView undo-focus)
          e.preventDefault(); e.stopPropagation()
          const sel = term.getSelection()
          if (sel) {
            navigator.clipboard.writeText(sel).catch((err) => {
              console.warn('[shell-term] clipboard write failed:', err)
            })
          }
        } else if (!e.ctrlKey && !e.altKey && e.key === 'v') {
          // Cmd+V:通过 Rust 侧读剪贴板,绕过 WKWebView 权限弹窗
          e.preventDefault(); e.stopPropagation()
          ipc.readClipboard().then((text) => {
            if (!text) return
            const bytes = new TextEncoder().encode(text)
            shellIpc.write(shellId, bytes, shellTab.endpointId).catch(console.error)
          }).catch((err) => {
            console.warn('[shell-term] clipboard read failed:', err)
          })
        }
      }
      container.addEventListener('keydown', (e) => {
        handleWindowsClipboard(e, term, ipc.readClipboard)
      }, { capture: true })
      container.addEventListener('keydown', onKeydown)

      await waitForLayout(container)
      if (destroyed || containerEls.get(shellId) !== container) { term.dispose(); return }
      if (container.offsetWidth > 0 && container.offsetHeight > 0) {
        safeFit(term, fitAddon)
      }

      // 输入回写
      term.onData((data: string) => {
        const bytes = new TextEncoder().encode(data)
        shellIpc.write(shellId, bytes, shellTab.endpointId).catch(console.error)
      })

      // 订阅字节流(ring buffer 会先回放)
      // alive flag:disposeShellTerminal 同步置 false 后,Rust 侧 unsub 还在途,
      // 这段时间到达的旧 channel 字节直接丢弃,避免写已 dispose 的 term。
      const state = { alive: true }
      const unsub = await shellIpc.subscribeBytes(shellId, shellTab.endpointId, (bytes) => {
        if (!state.alive || !term) return
        const themedBytes = ansiThemeAdapter.transform(bytes)
        if (themedBytes.length > 0) term.write(themedBytes)
      })
      // subscribe 期间可能切走了,再检查一次
      if (destroyed || containerEls.get(shellId) !== container) {
        state.alive = false
        try { term.dispose() } catch {}
        unsub?.().catch(() => {})
        return
      }

      const syncSize = () => {
        if (!state.alive || !term) return
        if (container.offsetWidth === 0 || container.offsetHeight === 0) return
        if (!safeFit(term, fitAddon)) return
        shellIpc.resize(shellId, term.cols, term.rows, shellTab.endpointId).catch(() => {})
      }

      // 首次 resize
      if (term.cols >= MIN_COLS && term.rows >= MIN_ROWS) {
        shellIpc.resize(shellId, term.cols, term.rows, shellTab.endpointId).catch(() => {})
      }

      // ResizeObserver 50ms debounce
      let resizeTimer: number | null = null
      const resizeObs = new ResizeObserver(() => {
        if (resizeTimer != null) tasks.cancelTimeout(resizeTimer)
        resizeTimer = tasks.timeout(syncSize, 50)
      })
      resizeObs.observe(container)

      termInstances.set(shellId, { term, fitAddon, unsub, resizeObs, container, markDisposed: () => {
        state.alive = false
        if (resizeTimer != null) tasks.cancelTimeout(resizeTimer)
      }, syncSize })
    } finally {
      initializing.delete(shellId)
    }
  }

  /// 清理一个 shell 的 xterm 实例(不杀 PTY,只断开前端)。
  /// 必须同步:切 session 时 registerContainer action 重建 DOM 后会检查
  /// `!termInstances.has(id)`,若这里还 await 着 unsub IPC,termInstances 没及时 delete,
  /// action 会跳过 init → 空白。
  /// unsub 不 await:IPC 消息按发送顺序到达 Rust,unsub 一定先于后续 subscribe 被处理,
  /// 所以不会出现旧 unsub 把新 channel 清掉的反序。
  function disposeShellTerminal(shellId: ShellId) {
    const inst = termInstances.get(shellId)
    if (!inst) return
    inst.markDisposed?.()
    inst.resizeObs?.disconnect()
    try { inst.term.dispose() } catch {}
    termInstances.delete(shellId)
    inst.unsub?.().catch(() => {})
  }

  // ── tab 操作 ──────────────────────────────────────────────

  let creatingTerminal = false
  let terminalError = $state<string | null>(null)
  let terminalSettingsUnsubscribe: (() => void) | null = null

  function formatTerminalError(error: unknown): string {
    const message = error instanceof Error ? error.message : String(error)
    if (message.includes('remote bridge does not support shell terminals')) {
      return 'Remote bridge is too old for shell terminals. Redeploy/update kode-bridge on this endpoint.'
    }
    return message
  }

  function applyAppearance(next = appearance) {
    for (const { term, syncSize } of termInstances.values()) {
      try {
        term.options.fontFamily = resolvedFontFamily(next.fontFamily)
        term.options.fontSize = next.fontSize
        term.options.theme = buildXtermTheme(isDark, next.themeMode)
        try { term.clearTextureAtlas?.() } catch {}
        term.refresh(0, term.rows - 1)
        tasks.timeout(syncSize, 0)
      } catch {}
    }
  }

  // 点击右上角终端图标直接开 shell:面板挂载时若当前 tab 没有终端,自动 spawn 一个。
  onMount(() => {
    terminalSettingsUnsubscribe = onTerminalSettingsChanged(({ target, settings }) => {
      if (target !== 'shell') return
      appearance = settings
      fontSize = settings.fontSize
      fontFamily = settings.fontFamily
      applyAppearance(settings)
    })
    // 重新挂载(切换位置 / 重新打开)时,缓存里已有的 shell 由下方 $effect 恢复,不再多开。
    const cached = shellStateCache.get(workspaceKeyFor(tab) ?? '')
    if (terminals.length === 0 && !cached?.terminals.length && tab?.cwd) {
      newTerminal().catch((e) => console.error('[shell-term] auto-spawn failed:', e))
    }
  })

  async function newTerminal() {
    if (!tab?.cwd || creatingTerminal) return
    creatingTerminal = true
    terminalError = null
    try {
      const cols = 80, rows = 24
      const endpointId = tab.endpointId ?? ENDPOINT_LOCAL
      const id = await shellIpc.spawn(tab.cwd, cols, rows, endpointId, currentTermTheme('shell'))
      const newTab: ShellTerminalTab = { id, title: 'Shell', cwd: tab.cwd, endpointId }
      terminals = [...terminals, newTab]
      activeTerminalId = id
    } catch (error) {
      terminalError = formatTerminalError(error)
      console.error('[shell-term] create failed:', error)
    } finally {
      creatingTerminal = false
    }
  }

  async function closeTerminal(shellTab: ShellTerminalTab) {
    const id = shellTab.id
    await disposeShellTerminal(id)
    await shellIpc.kill(id, shellTab.endpointId).catch(() => {})
    const remaining = terminals.filter((t) => t.id !== id)
    containerEls.delete(id)
    if (activeTerminalId === id) {
      activeTerminalId = remaining[0]?.id ?? null
    }
    terminals = remaining
  }

  // ── 重命名 ──────────────────────────────────────────────
  let renamingId = $state<ShellId | null>(null)
  let renameValue = $state('')
  let renameInputEl: HTMLInputElement | null = $state(null)

  function startRename(id: ShellId, currentTitle: string) {
    renamingId = id
    renameValue = currentTitle
    // 等 input 渲染后聚焦 + 全选
    tasks.frame(() => {
      renameInputEl?.focus()
      renameInputEl?.select()
    })
  }
  function commitRename() {
    if (renamingId == null) return
    const v = renameValue.trim()
    if (v) {
      terminals = terminals.map((t) =>
        t.id === renamingId ? { ...t, title: v } : t,
      )
    }
    renamingId = null
  }
  function cancelRename() {
    renamingId = null
  }

  // ── per-workspace 缓存:save / restore ──────────────────────

  $effect(() => {
    const currentWorkspaceKey = workspaceKeyFor(tab)

    // 离开旧 workspace:先 unsubscribe 所有 shell(PTY 保持存活),保存列表
    if (prevWorkspaceKey != null && prevWorkspaceKey !== currentWorkspaceKey) {
      shellStateCache.set(prevWorkspaceKey, {
        terminals: [...terminals],
        activeId: activeTerminalId,
      })
      // 断开所有 xterm 订阅(PTY 在 Rust 保持存活)
      for (const t of terminals) {
        disposeShellTerminal(t.id)
      }
    }

    if (!currentWorkspaceKey) {
      terminals = []
      activeTerminalId = null
      prevWorkspaceKey = currentWorkspaceKey
      return
    }

    // 恢复缓存
    if (currentWorkspaceKey !== prevWorkspaceKey) {
      const saved = shellStateCache.get(currentWorkspaceKey)
      if (saved) {
        terminals = saved.terminals
        activeTerminalId = saved.activeId
      } else {
        terminals = []
        activeTerminalId = null
      }
      terminalError = null
    }
    prevWorkspaceKey = currentWorkspaceKey
  })

  // isDark / appearance 变化时同步到所有 xterm 实例。
  $effect(() => {
    void isDark
    void appearance
    applyAppearance()
  })

  onDestroy(() => {
    destroyed = true
    tasks.dispose()
    if (prevWorkspaceKey != null) {
      shellStateCache.set(prevWorkspaceKey, {
        terminals: [...terminals],
        activeId: activeTerminalId,
      })
    }
    for (const id of termInstances.keys()) disposeShellTerminal(id)
    terminalSettingsUnsubscribe?.()
    termInstances.clear()
  })
</script>

<div class="shell-terminal-panel">
  <!-- 顶部 tab 栏 -->
  <div class="tab-bar">
    <div class="tabs-scroll">
      {#each terminals as t (t.id)}
        <div class="tab-item" class:active={t.id === activeTerminalId}>
          {#if renamingId === t.id}
            <input
              bind:this={renameInputEl}
              bind:value={renameValue}
              onkeydown={(e) => {
                if (e.key === 'Enter') { e.preventDefault(); commitRename() }
                else if (e.key === 'Escape') { e.preventDefault(); cancelRename() }
              }}
              onblur={commitRename}
              spellcheck="false"
            />
          {:else}
            <button
              class="tab-label"
              onclick={() => (activeTerminalId = t.id)}
              ondblclick={(e) => { e.stopPropagation(); startRename(t.id, t.title) }}
              title={t.title + ' (double-click to rename)'}
            >
              {t.title}
            </button>
          {/if}
          <button class="tab-close" onclick={() => closeTerminal(t)} title="Close">
            <Icon name="x" size={10} />
          </button>
        </div>
      {/each}
      <button class="tab-action-btn tab-add-btn" onclick={newTerminal} title="New terminal">
        <Icon name="plus" size={13} />
      </button>
    </div>
    <div class="tab-bar-actions">
      <button
        class="tab-action-btn"
        onclick={onTogglePosition}
        title={position === 'bottom' ? 'Move terminal to workspace inspector' : 'Move terminal below conversation'}
        aria-label={position === 'bottom' ? 'Move terminal to workspace inspector' : 'Move terminal below conversation'}
      >
        <Icon name={position === 'bottom' ? 'panel-right' : 'panel-bottom'} size={13} />
      </button>
      <button class="tab-action-btn" onclick={onClose} title="Hide terminal" aria-label="Hide terminal">
        <Icon name="x" size={13} />
      </button>
    </div>
  </div>

  <!-- 终端区域 -->
  <div class="terminal-area">
    {#each terminals as t (t.id)}
      <div
        class="term-container"
        class:active={t.id === activeTerminalId}
        use:registerContainer={t}
      ></div>
    {/each}
    {#if terminals.length === 0}
      <div class="empty-hint">
        {#if terminalError}
          <div class="terminal-error">{terminalError}</div>
        {/if}
      </div>
    {/if}
  </div>
</div>

<style>
  .shell-terminal-panel {
    display: flex;
    flex-direction: column;
    height: 100%;
    min-height: 0;
    background: var(--bg-base);
  }

  /* ── 顶部 tab 栏 ── */
  /* overflow: visible —— 水平裁剪由 .tabs-scroll 自己的 overflow-x:auto 负责。 */
  .tab-bar {
    flex: 0 0 auto;
    display: flex;
    align-items: center;
    gap: 0;
    height: 30px;
    padding: 0 4px 0 6px;
    border-bottom: 1px solid color-mix(in srgb, var(--fg-primary) 8%, transparent);
    background: var(--bg-sidebar);
    overflow: visible;
  }
  .tabs-scroll {
    flex: 1 1 auto;
    display: flex;
    align-items: center;
    gap: 2px;
    min-width: 0;
    overflow-x: auto;
    scrollbar-width: none;
  }
  .tabs-scroll::-webkit-scrollbar { display: none; }
  .tab-bar-actions {
    flex: 0 0 auto;
    display: flex;
    align-items: center;
    gap: 2px;
    margin-left: 4px;
  }
  .tab-item {
    flex: 0 0 auto;
    display: inline-flex;
    align-items: center;
    gap: 2px;
    height: 24px;
    padding: 0 4px 0 8px;
    border-radius: var(--rad-sm);
    background: transparent;
    border: 1px solid transparent;
    transition: background var(--t-fast), border-color var(--t-fast);
  }
  .tab-item:hover {
    background: var(--bg-tab-hover);
  }
  .tab-item.active {
    background: color-mix(in srgb, var(--acc) 12%, transparent);
    border-color: color-mix(in srgb, var(--acc) 24%, transparent);
  }
  .tab-label {
    border: none;
    background: transparent;
    color: var(--fg-secondary);
    font: inherit;
    font-size: var(--fs-xs);
    cursor: pointer;
    padding: 0;
    max-width: 120px;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .tab-item.active .tab-label {
    color: var(--fg-primary);
  }
  .tab-item input {
    width: 80px;
    border: 1px solid var(--acc);
    border-radius: 3px;
    background: var(--bg-input);
    color: var(--fg-primary);
    font: inherit;
    font-size: var(--fs-xs);
    padding: 0 4px;
    outline: none;
  }
  .tab-close {
    flex: 0 0 auto;
    width: 16px;
    height: 16px;
    display: inline-flex;
    align-items: center;
    justify-content: center;
    border: none;
    border-radius: 3px;
    background: transparent;
    color: var(--fg-tertiary);
    cursor: pointer;
    opacity: 0;
    transition: opacity var(--t-fast), background var(--t-fast), color var(--t-fast);
  }
  .tab-item:hover .tab-close { opacity: 1; }
  .tab-close:hover {
    background: var(--st-err);
    color: var(--fg-on-accent);
  }
  .tab-action-btn {
    flex: 0 0 auto;
    width: 24px;
    height: 24px;
    display: inline-flex;
    align-items: center;
    justify-content: center;
    border: 1px solid transparent;
    border-radius: var(--rad-sm);
    background: transparent;
    color: var(--fg-secondary);
    cursor: pointer;
    transition: background var(--t-fast), color var(--t-fast);
  }
  .tab-action-btn:hover {
    background: var(--bg-tab-hover);
    color: var(--fg-primary);
  }
  .tab-add-btn {
    margin-left: 2px;
  }

  /* ── 终端区域 ── */
  .terminal-area {
    flex: 1 1 auto;
    min-height: 0;
    position: relative;
    overflow: hidden;
  }
  .term-container {
    position: absolute;
    inset: 0;
    display: none;
  }
  .term-container.active {
    display: block;
  }
  /* xterm.css is lazy-loaded after component CSS and defaults the viewport to
     a platform scrollbar. Keep the shell consistent with the main terminal. */
  .shell-terminal-panel :global(.xterm .xterm-viewport) {
    background-color: transparent !important;
    scrollbar-width: thin;
    scrollbar-color: color-mix(in srgb, var(--fg-secondary) 38%, transparent) transparent;
  }
  .shell-terminal-panel :global(.xterm .xterm-viewport::-webkit-scrollbar) {
    width: 8px;
    height: 8px;
  }
  .shell-terminal-panel :global(.xterm .xterm-viewport::-webkit-scrollbar-track) {
    background: transparent;
  }
  .shell-terminal-panel :global(.xterm .xterm-viewport::-webkit-scrollbar-thumb) {
    min-height: 24px;
    border: 2px solid transparent;
    border-radius: 999px;
    background: color-mix(in srgb, var(--fg-secondary) 38%, transparent);
    background-clip: padding-box;
  }
  .shell-terminal-panel :global(.xterm .xterm-viewport::-webkit-scrollbar-thumb:hover) {
    background: color-mix(in srgb, var(--fg-secondary) 58%, transparent);
    background-clip: padding-box;
  }
  .shell-terminal-panel :global(.xterm .xterm-viewport::-webkit-scrollbar-thumb:active) {
    background: color-mix(in srgb, var(--fg-secondary) 78%, transparent);
    background-clip: padding-box;
  }
  .shell-terminal-panel :global(.xterm .xterm-viewport::-webkit-scrollbar-corner) {
    background: transparent;
  }
  @media (forced-colors: active) {
    .shell-terminal-panel :global(.xterm .xterm-viewport) { scrollbar-color: auto; }
    .shell-terminal-panel :global(.xterm .xterm-viewport::-webkit-scrollbar-thumb) { background: CanvasText; }
  }
  .empty-hint {
    position: absolute;
    inset: 0;
    display: flex;
    align-items: center;
    justify-content: center;
    padding: 16px;
  }
  .terminal-error {
    max-width: 360px;
    color: var(--st-err);
    font-size: var(--fs-xs);
    line-height: 1.45;
    text-align: center;
  }
</style>
