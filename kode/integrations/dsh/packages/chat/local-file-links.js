// DSH delegates filesystem paths to the conversation and filters file: URLs.
// Convert only local Markdown destinations, leaving code examples untouched.
function localMarkdownFileLinks(text) {
  if (!/file:\/\//i.test(text)) return text
  let fence
  return text.split(/(?<=\n)/).map(line => {
    const marker = /^ {0,3}(`{3,}|~{3,})(.*)/.exec(line)
    if (fence) {
      if (marker && marker[1][0] === fence[0] && marker[1].length >= fence.length && !marker[2].trim()) fence = undefined
      return line
    }
    if (marker) { fence = marker[1]; return line }
    return line.replace(/(`+).*?\1|((?:\]\(\s*|^ {0,3}\[[^\]]+\]:\s*)<?)file:\/\/(?:localhost)?\/(?=[^/])/gi,
      (match, code, prefix) => code ? match : prefix + '/')
  }).join('')
}
