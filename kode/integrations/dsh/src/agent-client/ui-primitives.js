  // Shared UI primitives built on top of upstream @deepseek-ai/dsh-client-ui-primitives
  // (`kodeDshPrimitives`: Tag, SegmentedControl, Pill, Button, Tooltip, Icon*).
  // Included before `agent-controls.js` so settings, partner workbench, and right-sidebar
  // panels can share one consistent, WCAG AA glass-safe foundation.
  const isRealDshComponent = comp => (
    typeof comp === 'function'
    || (Boolean(comp) && typeof comp === 'object' && ('$$typeof' in comp || typeof comp.render === 'function'))
  )
  const resolveDshPrimitive = (name, direct) => {
    if (typeof kodeDshPrimitives === 'object' && kodeDshPrimitives && kodeDshPrimitives[name] != null) {
      return kodeDshPrimitives[name]
    }
    return direct ?? null
  }
  const joinUniqueClasses = (...parts) => {
    const seen = new Set()
    const out = []
    for (const part of parts) {
      if (!part) continue
      for (const token of String(part).split(/\s+/)) {
        if (!token || seen.has(token)) continue
        seen.add(token)
        out.push(token)
      }
    }
    return out.join(' ')
  }
  const renderIconNode = (icon, size) => {
    if (icon == null || icon === false) return null
    if (isRealDshComponent(icon)) return h(icon, { size, 'aria-hidden': true })
    return icon
  }

  /** Tone mapping from Kode tag tones (SettingsTag / BotWorkbenchTag) to upstream DSH TagTone. */
  const KODE_TAG_DSH_TONES = Object.freeze({
    neutral: 'neutral',
    info: 'info',
    success: 'success',
    warning: 'warning',
    danger: 'danger',
    error: 'danger',
    bot: 'info',
    version: 'neutral',
    kind: 'outline',
    custom: 'info',
    update: 'info',
    outline: 'outline',
    solid: 'solid',
    quiet: 'quiet',
  })

  /**
   * Unified read-only badge wrapping upstream DSH `Tag`.
   * Preserves `.kode-settings-tag` and `data-tone` compatibility for legacy selectors & tests.
   */
  function KodeTag({ tone = 'neutral', size = 'sm', mono, title, className, children, ...props }) {
    const normalizedTone = tone || 'neutral'
    const normalizedSize = size === 'xs' ? 'xs' : 'sm'
    const isMono = typeof mono === 'boolean' ? mono : (normalizedTone === 'version' || normalizedTone === 'update')
    const mappedTone = KODE_TAG_DSH_TONES[normalizedTone] ?? 'outline'
    const tagClass = joinUniqueClasses(
      'kode-tag',
      'kode-settings-tag',
      normalizedSize === 'xs' ? 'is-xs' : 'is-sm',
      isMono ? 'is-mono' : '',
      `is-tone-${normalizedTone}`,
      className,
    )
    const TagPrim = resolveDshPrimitive('Tag', typeof Tag !== 'undefined' ? Tag : null)
    if (isRealDshComponent(TagPrim)) {
      const el = h(TagPrim, { tone: mappedTone, className: tagClass }, children)
      const hasExtraAttrs = title != null || Object.keys(props).length > 0
      if (hasExtraAttrs) {
        return h('span', {
          className: 'kode-tag-wrap',
          'data-tone': normalizedTone,
          'data-size': normalizedSize,
          title,
          ...props,
        }, el)
      }
      return el
    }
    return h('span', {
      className: tagClass,
      'data-tone': normalizedTone,
      'data-size': normalizedSize,
      title,
      ...props,
    }, children)
  }

  function encodeKodeSegmentedValue(value, index) {
    if (value === null) return 'null'
    if (value === undefined) return 'undef'
    if (value === true) return 'true'
    if (value === false) return 'false'
    if (typeof value === 'number') return `n-${String(value).replace(/[^a-zA-Z0-9_-]/g, '_')}`
    const slug = String(value).replace(/[^a-zA-Z0-9_-]/g, '_')
    return slug ? `s-${slug}` : `i-${index}`
  }
  function kodeSegmentedIdSlug(label) {
    const raw = String(label || 'choice')
    let hash = 0
    for (let i = 0; i < raw.length; i += 1) hash = ((hash * 31) + raw.charCodeAt(i)) >>> 0
    return `kode-seg-${hash.toString(36)}`
  }

  /**
   * Unified segmented selector built on upstream DSH `SegmentedControl`.
   * Encodes non-string values (`boolean`, `null`, `number`) cleanly and pairs an
   * `sr-only` `tabpanel` matching `SegmentedControl`'s `aria-controls` id contract.
   */
  function KodeSegmentedChoice({ id, label, options = [], value, size = 'md', disabled = false, className, onChange }) {
    const list = Array.isArray(options) ? options : []
    const normalizedSize = size === 'sm' ? 'sm' : 'md'
    const used = new Set()
    const entries = list.map((option, index) => {
      const base = encodeKodeSegmentedValue(option.value, index)
      let encoded = base
      if (used.has(encoded)) encoded = `${base}-${index}`
      used.add(encoded)
      return { option, encoded }
    })
    const activeEntry = entries.find(entry => Object.is(entry.option.value, value))
    const activeValue = activeEntry ? activeEntry.encoded : encodeKodeSegmentedValue(value, 0)
    const SegmentedPrim = resolveDshPrimitive('SegmentedControl', typeof SegmentedControl !== 'undefined' ? SegmentedControl : null)
    if (SegmentedPrim != null) {
      const segId = id || kodeSegmentedIdSlug(label)
      const segClass = joinUniqueClasses(
        'kode-segmented-choice',
        normalizedSize === 'sm' ? 'is-sm' : 'is-md',
        className,
      )
      return h('div', { className: `kode-segmented-wrap${normalizedSize === 'sm' ? ' is-sm' : ''}`, 'data-size': normalizedSize },
        h(SegmentedPrim, {
          id: segId,
          label,
          disabled: Boolean(disabled),
          className: segClass,
          value: activeValue,
          options: entries.map(({ option, encoded }) => ({
            value: encoded,
            label: option.icon != null
              ? h('span', { className: 'kode-seg-option' },
                h('span', { className: 'kode-seg-option-icon', 'aria-hidden': true }, renderIconNode(option.icon, normalizedSize === 'sm' ? 13 : 14)),
                h('span', null, option.label))
              : option.label,
            disabled: Boolean(option.disabled),
            title: option.title,
          })),
          onChange: next => {
            const matched = entries.find(entry => entry.encoded === next)
            if (matched) onChange?.(matched.option.value)
          },
        }),
        h('span', {
          role: 'tabpanel',
          className: 'kode-sr-only',
          id: `${segId}-${activeValue}-panel`,
          'aria-labelledby': `${segId}-${activeValue}`,
        }, activeEntry?.option?.label ?? ''))
    }
    return h('div', {
      className: joinUniqueClasses('kode-segmented', 'kode-segmented-choice', normalizedSize === 'sm' ? 'is-sm' : 'is-md', className),
      role: 'radiogroup',
      'aria-label': label,
      'data-size': normalizedSize,
    }, ...entries.map(({ option, encoded }) => {
      const selected = Object.is(option.value, value)
      return h('button', {
        key: encoded,
        type: 'button',
        role: 'radio',
        'aria-checked': selected,
        disabled: Boolean(disabled || option.disabled),
        title: option.title,
        onClick: () => { if (!disabled && !option.disabled) onChange?.(option.value) },
      },
      option.icon != null && h('span', { className: 'kode-seg-option-icon', 'aria-hidden': true }, renderIconNode(option.icon, normalizedSize === 'sm' ? 13 : 14)),
      option.label)
    }))
  }

  /**
   * Unified inline status/error message unifying `AccountError` and `Failure`.
   * Pairs a semantic upstream icon with glass-safe WCAG AA tone colors.
   */
  function KodeInlineAlert({ tone = 'error', text, standalone = false, action, role, className, ...props }) {
    if (!text && action == null) return null
    const normalizedTone = ['error', 'warning', 'info', 'success'].includes(tone) ? tone : 'error'
    const resolvedRole = role ?? ((normalizedTone === 'error' || normalizedTone === 'warning') ? 'alert' : 'status')
    const AlertIcon = normalizedTone === 'success'
      ? (typeof IconCheckCircleOutlineRegular !== 'undefined' ? IconCheckCircleOutlineRegular : (typeof IconCheckOutlineRegular !== 'undefined' ? IconCheckOutlineRegular : null))
      : normalizedTone === 'info'
        ? (typeof IconInfoOutlineRegular !== 'undefined' ? IconInfoOutlineRegular : null)
        : (typeof IconWarningOutlineRegular !== 'undefined' ? IconWarningOutlineRegular : null)
    const alertClass = joinUniqueClasses(
      'kode-inline-alert',
      `is-tone-${normalizedTone}`,
      standalone ? 'is-standalone' : '',
      className,
    )
    return h('div', {
      className: alertClass,
      'data-tone': normalizedTone,
      role: resolvedRole,
      ...props,
    },
    AlertIcon != null && h('span', { className: 'kode-inline-alert-icon', 'aria-hidden': true }, h(AlertIcon, { size: 14, 'aria-hidden': true })),
    text ? h('span', { className: 'kode-inline-alert-text' }, text) : null,
    action != null && h('span', { className: 'kode-inline-alert-action' }, action))
  }

  /**
   * Unified notice/warning/danger banner for settings cards, partner notices, and right-sidebar strips.
   */
  function KodeBanner({ tone = 'info', title, description, list, action, role, className, ...props }) {
    const items = Array.isArray(list) ? list.filter(item => item != null && item !== '') : []
    if (title == null && description == null && items.length === 0 && action == null) return null
    const normalizedTone = tone === 'error' ? 'danger' : (['info', 'warning', 'danger'].includes(tone) ? tone : 'info')
    const resolvedRole = role ?? (normalizedTone === 'danger' ? 'alert' : 'status')
    const BannerIcon = normalizedTone === 'info'
      ? (typeof IconInfoOutlineRegular !== 'undefined' ? IconInfoOutlineRegular : null)
      : (typeof IconWarningOutlineRegular !== 'undefined' ? IconWarningOutlineRegular : null)
    const bannerClass = joinUniqueClasses('kode-banner', `is-tone-${normalizedTone}`, className)
    return h('div', {
      className: bannerClass,
      'data-tone': normalizedTone,
      role: resolvedRole,
      ...props,
    },
    h('div', { className: 'kode-banner-body' },
      BannerIcon != null && h('span', { className: 'kode-banner-icon', 'aria-hidden': true }, h(BannerIcon, { size: 16, 'aria-hidden': true })),
      h('div', { className: 'kode-banner-copy' },
        title != null && h('strong', { className: 'kode-banner-title' }, title),
        description != null && h('p', { className: 'kode-banner-desc' }, description),
        items.length > 0 && h('ul', { className: 'kode-banner-list' }, ...items.map((item, idx) => h('li', { key: idx }, item))))),
    action != null && h('div', { className: 'kode-banner-action' }, action))
  }

  /**
   * Unified inline confirmation strip using upstream DSH `Button(size="sm")`.
   */
  function KodeInlineConfirm({ label, hint, confirmText, cancelText, danger = false, compact = false, busy = false, className, onConfirm, onCancel, ...props }) {
    const ButtonPrim = typeof Button !== 'undefined' ? Button : null
    const resolvedCancel = cancelText ?? (typeof kodeT === 'function' ? kodeT('取消') : '取消')
    const confirmClass = joinUniqueClasses(
      'kode-inline-confirm',
      danger ? 'is-danger' : '',
      compact ? 'is-compact' : '',
      className,
    )
    const cancelBtn = ButtonPrim != null
      ? h(ButtonPrim, {
        type: 'button',
        size: 'sm',
        variant: 'outline',
        disabled: Boolean(busy),
        className: 'kode-inline-confirm-cancel',
        onClick: onCancel,
      }, resolvedCancel)
      : h('button', { type: 'button', disabled: Boolean(busy), className: 'kode-inline-confirm-cancel', onClick: onCancel }, resolvedCancel)
    const okBtn = ButtonPrim != null
      ? h(ButtonPrim, {
        type: 'button',
        size: 'sm',
        variant: danger ? 'outline' : 'primary',
        disabled: Boolean(busy),
        className: joinUniqueClasses('kode-inline-confirm-ok', danger ? 'is-danger' : ''),
        onClick: onConfirm,
      }, confirmText)
      : h('button', { type: 'button', disabled: Boolean(busy), className: joinUniqueClasses('kode-inline-confirm-ok', danger ? 'is-danger' : ''), onClick: onConfirm }, confirmText)
    return h('div', {
      className: confirmClass,
      role: 'group',
      'aria-label': typeof label === 'string' ? label : undefined,
      'aria-busy': busy ? true : undefined,
      'data-danger': danger ? 'true' : undefined,
      'data-compact': compact ? 'true' : undefined,
      onKeyDown: event => {
        if (event.key === 'Escape' && !busy && typeof onCancel === 'function') {
          event.preventDefault()
          event.stopPropagation()
          onCancel()
        }
      },
      ...props,
    },
    h('div', { className: 'kode-inline-confirm-copy' },
      label != null && h('strong', { className: 'kode-inline-confirm-label' }, label),
      hint != null && h('span', { className: 'kode-inline-confirm-hint' }, hint)),
    h('div', { className: 'kode-inline-confirm-actions' }, cancelBtn, okBtn))
  }

  /**
   * Unified icon-only action button built on upstream DSH `Button` + `Tooltip`.
   */
  function KodeIconButton({ icon, label, shortcutKeys, size = 'sm', active, danger = false, disabled = false, tooltipSide = 'bottom', className, onClick, ...props }) {
    const normalizedSize = size === 'xs' ? 'xs' : 'sm'
    const iconPx = normalizedSize === 'xs' ? 14 : 16
    const ButtonPrim = typeof Button !== 'undefined' ? Button : null
    const TooltipPrim = typeof Tooltip !== 'undefined' ? Tooltip : null
    const hasTooltip = TooltipPrim != null && Boolean(label || (Array.isArray(shortcutKeys) && shortcutKeys.length))
    const btnClass = joinUniqueClasses(
      'kode-icon-btn',
      normalizedSize === 'xs' ? 'is-xs' : 'is-sm',
      active ? 'is-active' : '',
      danger ? 'is-danger' : '',
      className,
    )
    const btnProps = {
      type: 'button',
      disabled: Boolean(disabled),
      className: btnClass,
      'aria-label': label,
      'aria-pressed': active === undefined ? undefined : Boolean(active),
      'data-size': normalizedSize,
      'data-active': active ? 'true' : undefined,
      'data-danger': danger ? 'true' : undefined,
      title: hasTooltip ? undefined : label,
      onClick,
      ...props,
    }
    const glyph = h('span', { className: 'kode-icon-btn-glyph', 'aria-hidden': true }, renderIconNode(icon, iconPx))
    const buttonEl = ButtonPrim != null
      ? h(ButtonPrim, { variant: 'ghost', size: 'sm', ...btnProps }, glyph)
      : h('button', btnProps, glyph)
    if (!hasTooltip) return buttonEl
    return h(TooltipPrim, {
      label: label ?? '',
      shortcutKeys: Array.isArray(shortcutKeys) && shortcutKeys.length ? shortcutKeys : undefined,
      side: tooltipSide,
      portal: true,
      disabled: Boolean(disabled),
    }, buttonEl)
  }

  /**
   * Unified filter chip group built on upstream DSH `Pill` with `role="group"` + `aria-pressed`.
   */
  function KodeFilterChips({ label, options = [], value, className, onChange, ...props }) {
    const list = Array.isArray(options) ? options : []
    const PillPrim = resolveDshPrimitive('Pill', typeof Pill !== 'undefined' ? Pill : null)
    return h('div', {
      className: joinUniqueClasses('kode-filter-chips', className),
      role: 'group',
      'aria-label': label,
      ...props,
    }, ...list.map(option => {
      const active = Object.is(value, option.id)
      const chipClass = joinUniqueClasses(
        'kode-filter-chip',
        active ? 'is-active' : '',
        option.tone ? `is-tone-${option.tone}` : '',
      )
      const chipBody = [
        h('span', { key: 'label', className: 'kode-filter-chip-label' }, option.label),
        option.count != null ? h('span', { key: 'count', className: 'kode-filter-chip-count' }, option.count) : null,
      ].filter(Boolean)
      const sharedProps = {
        key: String(option.id),
        className: chipClass,
        disabled: Boolean(option.disabled),
        title: option.title,
        'aria-pressed': active,
        'data-chip-id': String(option.id),
        'data-tone': option.tone || undefined,
        onClick: () => { if (!option.disabled) onChange?.(option.id) },
      }
      if (PillPrim != null) {
        return h(PillPrim, { ...sharedProps, active }, ...chipBody)
      }
      return h('button', { type: 'button', ...sharedProps }, ...chipBody)
    }))
  }

  /**
   * Unified empty & loading state block for settings panels, lists, and compact right-sidebar tabs.
   */
  function KodeEmptyState({ icon, title, description, loading = false, action, compact = false, className, ...props }) {
    const iconPx = compact ? 18 : 22
    const iconNode = loading
      ? (typeof IconLoadingOutlineRegular !== 'undefined'
        ? h(IconLoadingOutlineRegular, { size: compact ? 16 : 20, className: 'kode-spin', 'aria-hidden': true })
        : renderIconNode(icon, iconPx))
      : renderIconNode(icon, iconPx)
    return h('div', {
      className: joinUniqueClasses(
        'kode-empty-state',
        compact ? 'is-compact' : '',
        loading ? 'is-loading' : '',
        className,
      ),
      role: loading ? 'status' : undefined,
      'aria-busy': loading ? true : undefined,
      'data-compact': compact ? 'true' : undefined,
      'data-loading': loading ? 'true' : undefined,
      ...props,
    },
    iconNode != null && h('span', { className: 'kode-empty-state-icon', 'aria-hidden': true }, iconNode),
    title != null && h('div', { className: 'kode-empty-state-title' }, title),
    description != null && h('p', { className: 'kode-empty-state-desc' }, description),
    action != null && h('div', { className: 'kode-empty-state-action' }, action))
  }

  // Centralized export registry mirroring `kodeDshPrimitives` so downstream panels & tests
  // can reference the full shared UI primitive surface from one stable object.
  const kodeSharedUiPrimitives = Object.freeze({
    KodeTag,
    KodeSegmentedChoice,
    KodeInlineAlert,
    KodeBanner,
    KodeInlineConfirm,
    KodeIconButton,
    KodeFilterChips,
    KodeEmptyState,
  })
  void kodeSharedUiPrimitives
