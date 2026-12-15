// DSH delegates filesystem paths to the conversation and filters file: URLs.
// Convert only local Markdown destinations, leaving code examples untouched.
function localMarkdownFileLinks(text) {
  if (typeof text !== 'string' || !/file:\/\/|\.html?\?/i.test(text)) return text
  const rewriteDestination = (raw, angle) => {
    let dest = raw.replace(/^file:\/\/(?:localhost)?\/(?=[^/])/i, '/')
    const local = !dest.startsWith('//') && (/^[a-z]:[\\/]/i.test(dest) || !/^[a-z][a-z\d+.-]*:/i.test(dest))
    if (local) {
      const q = dest.indexOf('?')
      if (q > 0) {
        const hash = dest.indexOf('#', q)
        const base = dest.slice(0, q)
        if (/\.html?$/i.test(base)) dest = base + (hash >= 0 ? dest.slice(hash) : '')
      }
    }
    return angle ? `<${dest}>` : dest
  }
  let fence
  return text.split(/(?<=\n)/).map(line => {
    const marker = /^ {0,3}(`{3,}|~{3,})(.*)/.exec(line)
    if (fence) {
      if (marker && marker[1][0] === fence[0] && marker[1].length >= fence.length && !marker[2].trim()) fence = undefined
      return line
    }
    if (marker) { fence = marker[1]; return line }
    return line.replace(
      /(`+).*?\1|(\]\(\s*|^ {0,3}\[[^\]]+\]:\s*)(?:<([^<>\r\n]+)>|([^\s()<>]+(?:\([^\s()<>]*\)[^\s()<>]*)*))/g,
      (match, code, prefix, angleDest, bareDest) => {
        if (code) return match
        const raw = angleDest ?? bareDest
        const next = rewriteDestination(raw, angleDest !== undefined)
        return next === (angleDest !== undefined ? `<${raw}>` : raw) ? match : prefix + next
      }
    )
  }).join('')
}
