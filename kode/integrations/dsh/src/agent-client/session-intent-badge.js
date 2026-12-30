  const intentPalette = {
    feat: ['#177249', '#78dca7'], bug: ['#b32e42', '#ff939e'], mr: ['#7142b4', '#c4a4ff'],
    ops: ['#935700', '#ffca77'], spec: ['#086d79', '#70d7df'], audit: ['#515f72', '#bbc6d6'],
  }
  function sessionIntentBadge(intent) {
    const [light, dark] = intentPalette[intent]
    return h('span', { key: intent, className: 'kode-intent-badge', style: { '--light-ink': light, '--dark-ink': dark } }, intent.toUpperCase())
  }
  function sessionIntentTitle(raw, explicit) {
    const { intent, cleanTitle } = parseSessionIntentTitle(raw, explicit)
    if (!intent) return raw
    return h('span', { className: 'kode-intent-title', title: raw },
      sessionIntentBadge(intent), h('span', { className: 'kode-intent-detail' }, cleanTitle))
  }
