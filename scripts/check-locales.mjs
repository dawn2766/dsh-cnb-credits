/**
 * Check the two dictionaries in `client.js` for key parity.
 *
 * The page ships one `zh` and one `en` object literal. A key present in one and
 * missing from the other silently renders as its own name at runtime, which no
 * type checker catches in a plain-JavaScript bundle, so this reads both
 * literals out of the source and compares them.
 *
 * The literal is found by brace depth rather than by searching for a closing
 * `}` line: a translation may itself contain a brace, and a check that breaks on
 * one would either report a false failure or — worse — silently compare a
 * truncated dictionary. Quoted strings are skipped while counting, so a brace or
 * an escaped quote inside a sentence is just text.
 *
 * @module dsh-cnb-credits/scripts/check-locales
 */

import { readFileSync } from 'node:fs'

const source = readFileSync(new URL('../client.js', import.meta.url), 'utf8')

/**
 * The body of one object literal, from its opening brace to its matching close.
 * @param {number} openIndex - index of the opening `{`.
 * @returns {{ body: string, end: number }} the body between the braces, and the index of the closing brace.
 * @throws {Error} when the literal never closes.
 */
function braces(openIndex) {
  let depth = 0
  for (let index = openIndex; index < source.length; index += 1) {
    const char = source[index]
    if (char === '"' || char === "'" || char === '`') {
      // Skip the whole string, honouring backslash escapes.
      for (index += 1; index < source.length; index += 1) {
        if (source[index] === '\\') { index += 1; continue }
        if (source[index] === char) break
      }
      continue
    }
    if (char === '{') depth += 1
    else if (char === '}') {
      depth -= 1
      if (depth === 0) return { body: source.slice(openIndex + 1, index), end: index }
    }
  }
  throw new Error('dictionary literal never closes')
}

/**
 * Extract one dictionary literal's keys.
 * @param {string} name - binding name (`zh` or `en`).
 * @returns {string[]} the keys it defines, in source order.
 */
function keysOf(name) {
  const start = source.indexOf(`const ${name} = {`)
  if (start < 0) throw new Error(`dictionary ${name} not found`)
  const { body } = braces(source.indexOf('{', start))
  // Keys sit at one indent level inside the literal; `\s*` accepts any width, so
  // a reformat does not silently empty the check.
  const keys = []
  for (const match of body.matchAll(/(?:^|\n)\s*([A-Za-z0-9_]+):/g)) keys.push(match[1])
  return keys
}

const zh = keysOf('zh')
const en = keysOf('en')
if (zh.length === 0 || en.length === 0) {
  console.error('a dictionary parsed to zero keys; the check would pass vacuously')
  process.exit(1)
}

const zhSet = new Set(zh)
const enSet = new Set(en)
const missingInEn = zh.filter(key => !enSet.has(key))
const missingInZh = en.filter(key => !zhSet.has(key))
const dupZh = [...zhSet].filter(key => zh.filter(other => other === key).length > 1)
const dupEn = [...enSet].filter(key => en.filter(other => other === key).length > 1)

let failed = false
if (dupZh.length > 0) {
  failed = true
  console.error(`duplicate zh keys: ${dupZh.join(', ')}`)
}
if (dupEn.length > 0) {
  failed = true
  console.error(`duplicate en keys: ${dupEn.join(', ')}`)
}
if (missingInEn.length > 0) {
  failed = true
  console.error(`missing in en: ${missingInEn.join(', ')}`)
}
if (missingInZh.length > 0) {
  failed = true
  console.error(`missing in zh: ${missingInZh.join(', ')}`)
}
if (failed) process.exit(1)

console.log(`locale parity ok: ${zh.length} keys in both dictionaries`)
