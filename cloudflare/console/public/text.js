'use strict'
// Loaded before every page's own script: the only rule for a text of several sentences, and for Khmer digits.
const plainDigits = (text) => text.replace(/[០-៩]/g, (digit) => String(digit.charCodeAt(0) - 0x17e0))

// One sentence is plain text; two or more are a numbered row each. `before` and `after` are names and the
// like: they are never split. The spaces stay between the rows, so the node reads as the whole text.
function writeText(node, text, before = '', after = '') {
  const sentences = String(text).replace(/([.?!។]) /g, '$1\n').split('\n')
  sentences[0] = before + sentences[0]
  sentences[sentences.length - 1] += after
  if (sentences.length < 2) {
    node.textContent = sentences[0]
    return node
  }
  const list = document.createElement('ol')
  list.className = 'lines'
  for (const [at, sentence] of sentences.entries()) {
    const row = document.createElement('li')
    row.textContent = sentence
    list.append(...(at ? [' ', row] : [row]))
  }
  node.replaceChildren(list)
  return node
}
