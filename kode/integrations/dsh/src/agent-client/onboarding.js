  const shouldShowSetup = /* @shouldShowSetup */ null
  const setupEngines = /* @setupEngines */ null
  async function setupRequest(input) {
    const response = await fetchHost('/api/kode/onboarding/apply-team', {
      credentials: 'same-origin', cache: 'no-store',
      ...(input && { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(input) }),
    }, 'local')
    const value = await parseHostJson(response)
    if (!response.ok) throw new Error(value.error || kodeT('操作失败，请重试。'))
    return value
  }
  function OnboardingRoot() {
    const [state, setState] = useState(null)
    const host = useCliCurrentHost()
    useEffect(() => {
      if (host !== 'local') return
      let disposed = false
      const load = async manual => {
        for (let attempt = 0; !disposed; attempt++) {
          try {
            const data = await setupRequest()
            if (!disposed && (manual || shouldShowSetup(data))) setState({ ...data, manual })
            return
          } catch (error) {
            if (manual || attempt >= startupRetryDelays.length) throw error
            await new Promise(resolve => setTimeout(resolve, startupRetryDelays[attempt]))
          }
        }
      }
      const reopen = () => void load(true).catch(error => console.warn(error.message))
      window.addEventListener('kode-open-setup', reopen)
      void load(false).catch(() => {})
      return () => { disposed = true; window.removeEventListener('kode-open-setup', reopen) }
    }, [host])
    return state && host === 'local' ? createPortal(h(SetupAssistant, { ...state, close: () => setState(null) }), document.body) : null
  }
  function setupIcon(kind) {
    const paths = {
      office: 'M3 4h18v16H3z M3 10h18M9 10v10', code: 'M16 18l6-6-6-6M8 6l-6 6 6 6',
      game: 'M7 6h10q5 0 5 5v2q0 5-5 5H7q-5 0-5-5v-2q0-5 5-5M6 12h4M8 10v4M15 11h.5M17 13h.5',
      video: 'M3 4h18v16H3zM10 9l5 3-5 3z',
      hero: 'M12 2v4M12 18v4M5 5l3 3M16 16l3 3M2 12h4M18 12h4M5 19l3-3M16 8l3-3',
    }
    const size = kind === 'hero' ? 30 : 20
    return h('svg', { width: size, height: size, viewBox: '0 0 24 24', stroke: 'currentColor', strokeWidth: 2, strokeLinecap: 'round', strokeLinejoin: 'round', fill: 'none' },
      h('path', { d: paths[kind] }), kind === 'hero' && h('circle', { cx: 12, cy: 12, r: 2, fill: 'currentColor' }))
  }
  function SetupAssistant({ profiles, close, manual }) {
    const { states, update, refresh } = useCliAccessStates(profiles, 'local')
    const engines = setupEngines(profiles, states), ready = engines.filter(p => p.rank === 0)
    const [step, setStep] = useState(0), [expanded, expand] = useState(false)
    const [target, authorize] = useState(null), [keyId, setKeyId] = useState(null)
    const [name, setName] = useState(DEFAULT_PA_AVATAR.slice(8)), [avatar, setAvatar] = useState(DEFAULT_PA_AVATAR)
    const [chosen, choose] = useState(''), [models, setModels] = useState([]), [model, setModel] = useState('')
    const [mode, setMode] = useState('office'), [prompt, setPrompt] = useState('')
    const [busy, setBusy] = useState(false), [error, setError] = useState('')
    const [config, setConfig] = useState(null), [loading, setLoading] = useState(false)
    const engine = ready.find(p => p.id === chosen) || ready[0]
    const keyEngines = engines.filter(p => p.info?.installed && ['gemini','opencode','kimi','claude'].includes(p.type))
    const messageId = useRef(null)
    const panel = useRef(null)
    useEffect(() => {
      if (!target) panel.current?.focus()
    }, [target, step])
    useEffect(() => {
      if (step !== 1 || !engine) return
      let active = true
      setLoading(true); setModels([]); setModel('')
      void call(undefined, undefined, false, 'local', true, engine.id).then(value => {
        if (!active) return
        const catalog = resolvePaModelOptions(value, '')
        setModels(catalog.options); setModel(catalog.defaultModel)
      }).catch(() => {}).finally(() => { if (active) setLoading(false) })
      return () => { active = false }
    }, [step, engine?.id])
    const perform = async fn => {
      if (busy) return
      setBusy(true); setError('')
      try { await fn() } catch (e) { setError(e.message) } finally { setBusy(false) }
    }
    const next = () => perform(async () => {
      if (step === 0) {
        const { data } = await paRequest('/config')
        setConfig(data); choose(engine.id)
        if (manual) { setName(data.name || DEFAULT_PA_AVATAR.slice(8)); setAvatar(data.avatar || DEFAULT_PA_AVATAR) }
        setStep(1)
      } else if (step === 1) {
        const identity = buildPaIdentityUpdate(config, { name, avatar })
        if (!manual) Object.assign(identity, { proxy_enabled: false, default_autonomy_cap: 'observe' })
        const { data } = await paRequest('/config', { method: 'PUT', body: identity })
        setConfig(data)
        await paRequest('/runtime', { method: 'PUT', body: buildPaRuntimeUpdateRequest({ backendKey: 'dsh:' + engine.id, model }) })
        setStep(2)
      } else {
        // Never invent a model identifier for an engine with a limited catalog.
        const fastModel = models.find(m => /(?:^|[-_ /])(flash|haiku|mini|lite|fast)(?:$|[-_ ./:])/i.test(m.id))?.id
        await setupRequest({ mode, profileId: engine.id, model, fastModel })
        openPaPage?.()
        if (prompt.trim()) {
          messageId.current ??= crypto.randomUUID()
          await paRequest('/messages', { method: 'POST', body: buildPaMessageRequest({ text: prompt, clientMsgId: messageId.current, backendKey: 'dsh:' + engine.id, model }) })
        }
        close()
      }
    })
    const skip = () => perform(async () => { await setupRequest({ mode: 'skip' }); close() })
    const photo = id => h('img', { alt: id.slice(8), src: '/api/kode/avatars/media?avatar=' + encodeURIComponent(id) + '&state=idle' })
    const title = (text, note) => h(React.Fragment, null, h('h1', { className: 'win-title' }, text), h('p', { className: 'win-sub' }, note))
    const installed = engines.filter(p => p.rank < 2).length
    const hidden = engines.slice(Math.max(4, installed))
    const compact = expanded || installed > 4
    const modes = [
      ['office', kodeT('日常办公'), kodeT('微信 · 飞书 · Word / Excel / PPT')],
      ['code', kodeT('软件编码'), kodeT('架构设计 · 代码开发 · 审查发布')],
      ['game', kodeT('游戏制作'), kodeT('玩法策划 · 引擎脚本 · 数值测试')],
      ['video', kodeT('视频创作'), kodeT('热点选题 · 分镜文案 · 剪辑分发')],
    ]
    const showKeys = id => { setError(''); setKeyId(id || keyEngines[0]?.id || '') }
    const row = p => h('div', { key: p.id, className: 'cli-card' + (!p.rank ? ' is-ready' : '') },
      h('div', { className: 'cli-left' }, h('div', { className: 'cli-logo ' + p.type + '-bg' },
        ({ gemini: '✦', opencode: '◩', kimi: 'K' })[p.type] || h('img', { alt: '', src: '/api/kode/avatars/media?type=' + p.type + '&state=idle' })),
      h('span', { className: 'cli-name' }, p.name)),
      p.rank === 0 ? h('span', { className: 'status-ready' }, '✓ ', kodeT('已就绪'))
        : h('button', { className: p.rank === 1 ? 'pill-bind' : 'pill-install', disabled: !p.info,
          onClick: () => p.info.error ? refresh(p) : p.rank === 1 && !p.info.canLogin ? showKeys(p.id) : authorize(p) },
        !p.info ? '…' : p.info.error ? kodeT('重试') : p.rank === 1 ? kodeT('一键绑定') : kodeT('一键安装')))
    const first = () => h(React.Fragment, null,
      h('div', { className: 'hero-emblem', style: { color: 'white' } }, setupIcon('hero')),
      title(kodeT('连接你的 AI 引擎'), kodeT('检测到即可开始，未安装可一键配置')),
      h('div', { className: 'cli-stack' + (compact ? ' expanded' : '') }, engines.slice(0, expanded ? engines.length : engines.length - hidden.length).map(row)),
      hidden.length > 0 && h('button', { className: 'more', 'aria-expanded': expanded, onClick: () => expand(!expanded) },
        expanded ? kodeT('收起') + ' ▴' : kodeT('更多 AI 引擎') + ' (' + hidden.slice(0, 3).map(p => p.name).join(' · ') + (hidden.length > 3 ? '…' : '') + ') ▾'))
    const field = (label, control) => h('label', { className: 'form-row' }, h('span', { className: 'form-label' }, label), control)
    const second = () => h(React.Fragment, null,
      h('div', { className: 'avatar-hero-wrap' }, photo(avatar)),
      // i18n-allow-next-line: immutable gallery resource IDs, shared with the desktop PA.
      h('div', { className: 'avatar-dots' }, [DEFAULT_PA_AVATAR, 'gallery/Claude娘', 'gallery/GPT娘', 'gallery/Gemini娘'].map(id =>
        h('button', { key: id, className: 'av-dot' + (id === avatar ? ' selected' : ''), 'aria-pressed': id === avatar, onClick: () => setAvatar(id) }, photo(id)))),
      title(kodeT('你的专属助理'), kodeT('平时直接对她说话，她会帮你协调一切')),
      h('div', { className: 'mac-form' },
        field(kodeT('名称'), h('input', { className: 'form-value', maxLength: 80, value: name, onChange: e => setName(e.target.value) })),
        field(kodeT('AI 引擎'), h('select', { className: 'form-pill', value: engine?.id, onChange: e => choose(e.target.value) }, ready.map(p => h('option', { key: p.id, value: p.id }, p.name)))),
        field(kodeT('模型'), h('select', { className: 'form-pill', value: model, disabled: loading, onChange: e => setModel(e.target.value) },
          models.length ? models.map(m => h('option', { key: m.id, value: m.id }, m.label)) : h('option', { value: '' }, loading ? '…' : kodeT('默认模型'))))))
    const third = () => h(React.Fragment, null,
      h('div', { className: 'mini-kode-head' }, photo(avatar)),
      title(kodeT('你平时主要做什么？'), kodeT('{name} 会为你一键配好专属伙伴团队', { name: name.trim() })),
      h('div', { className: 'mode-grid' }, modes.map(([id, label, note]) => h('button', { key: id, className: 'mode-card' + (mode === id ? ' selected' : ''), 'aria-pressed': mode === id, onClick: () => setMode(id) },
        mode === id && h('span', { className: 'check-badge' }, '✓'),
        h('span', { className: 'mode-ico ico-' + id }, setupIcon(id)), h('div', null, h('h3', null, label), h('p', null, note))))),
      h('input', { className: 'quick-input', maxLength: 1000, placeholder: kodeT('或者用一句话告诉 {name} 你的工作内容…', { name: name.trim() }), value: prompt, onChange: e => { setPrompt(e.target.value); messageId.current = null } }))
    const keys = () => h('form', { className: 'key-sheet', onSubmit: e => {
      e.preventDefault()
      const key = e.currentTarget.elements.secret.value.trim()
      void perform(async () => {
        await setupRequest({ action: 'key', profileId: keyId, key })
        await refresh(keyEngines.find(p => p.id === keyId)); setKeyId(null)
      })
    } }, title('API Key', keyEngines.length ? kodeT('仅在本次运行中使用') : kodeT('请先安装支持 API Key 的引擎')),
    keyEngines.length > 0 && h(React.Fragment, null,
      h('select', { className: 'form-pill', value: keyId, onChange: e => setKeyId(e.target.value) }, keyEngines.map(p => h('option', { key: p.id, value: p.id }, p.name))),
      h('input', { className: 'quick-input', type: 'password', name: 'secret', required: true, autoComplete: 'off', placeholder: 'API Key' }),
      h('button', { className: 'btn-primary', disabled: busy }, kodeT('一键绑定'))))
    const trapFocus = event => {
      event.stopPropagation()
      if (event.key !== 'Tab' || target) return
      const controls = panel.current.querySelectorAll('button:enabled,input:enabled,select:enabled')
      const first = controls[0], last = controls[controls.length - 1]
      if (!first) return
      if (event.shiftKey ? [panel.current, first].includes(event.target) : event.target === last) {
        event.preventDefault()
        ;(event.shiftKey ? last : first).focus()
      }
    }
    const back = () => { setError(''); if (keyId !== null) setKeyId(null); else if (step) setStep(step - 1); else showKeys() }
    return h('div', { className: 'kode-setup', onKeyDown: trapFocus },
      h('style', null, SETUP_STYLE),
      h('section', { ref: panel, tabIndex: -1, className: 'mac-window', role: 'dialog', 'aria-modal': true, inert: target ? true : undefined },
        h('header', { className: 'mac-topbar' },
          h('div', { className: 'traffic' }, h('button', { disabled: busy, onClick: manual ? close : skip, 'aria-label': kodeT('关闭') }, h('i', { className: 'r' })), h('i', { className: 'y' }), h('i', { className: 'g' })),
          h('div', { className: 'dots' }, [0,1,2].map(i => h('b', { key: i, className: i === step ? 'active' : i < step ? 'done' : '' }))), h('div', { className: 'topbar-spacer' })),
        h('div', { className: 'mac-body' }, keyId !== null ? keys() : [first,second,third][step](), error && h('p', { className: 'error', role: 'alert' }, error)),
        h('footer', { className: 'mac-footer' },
          h('button', { className: 'link-quiet', disabled: busy, onClick: step === 2 ? skip : back }, step === 2 ? kodeT('跳过，直接开始') : step || keyId !== null ? kodeT('返回') : kodeT('使用 API Key…')),
          keyId === null && h('button', { className: 'btn-primary', disabled: busy || loading || !engine || (step === 1 && !name.trim()), onClick: next }, busy ? '…' : step === 2 ? kodeT('一键开启 Kode') : kodeT('继续')))),
      target && h(CliAuthorizationDialog, { profile: target, target: { host: 'local', intent: cliAccessIntent(target.info) }, onUpdate: update, onAuthenticated: () => authorize(null), onClose: () => { void refresh(target); authorize(null) } }))
  }
