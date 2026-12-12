/**
 * Check that every `t(...)` in the browser half names a dictionary key, and
 * that every dictionary key is reached by one.
 *
 * The page has no type checker: a mistyped key renders as the key itself at
 * runtime, and a key no call site reaches is dead copy nobody notices. This
 * parses the two dictionary literals and the call sites out of the source.
 *
 * @module dsh-cnb-credits/scripts/check-keys
 */

import { readFileSync } from 'node:fs'

const source = readFileSync(new URL('../client.js', import.meta.url), 'utf8')

/**
 * Extract one dictionary literal's keys.
 * @param {string} name - binding name.
 * @returns {string[]} the keys it defines.
 */
function keysOf(name) {
  const start = source.indexOf(`const ${name} = {`)
  const end = source.indexOf('\n    }', start)
  const body = source.slice(source.indexOf('{', start) + 1, end)
  const keys = []
  for (const match of body.matchAll(/(?:^|\n)\s{6}([A-Za-z0-9_]+):/g)) keys.push(match[1])
  return keys
}

/**
 * Read the balanced parentheses of one call, starting at its `(`.
 * @param {number} openIndex - index of the opening parenthesis.
 * @returns {string} the argument text.
 */
function callArguments(openIndex) {
  let depth = 0
  for (let index = openIndex; index < source.length; index += 1) {
    const char = source[index]
    if (char === '(') depth += 1
    else if (char === ')') {
      depth -= 1
      if (depth === 0) return source.slice(openIndex + 1, index)
    }
  }
  return ''
}

const defined = new Set(keysOf('zh'))

/** Every literal `t(...)` call argument, including ternary arms inside it. */
const used = new Set()
for (const match of source.matchAll(/\bt\(/g)) {
  const args = callArguments(match.index + match[0].length - 1).trim()
  // Direct literal call: t('key') or t("key"). Record unconditionally so typos
  // are reported in `missing` instead of silently ignored.
  const direct = /^(['"])([^'"]+)\1$/.exec(args)
  if (direct !== null) {
    used.add(direct[2])
    continue
  }
  // Dynamic form: t(key === 'x' ? 'a' : 'b'), where each arm is a key.
  for (const literal of args.matchAll(/(['"])([a-z][A-Za-z0-9_]*)\1/g)) {
    const candidate = literal[2]
    if (defined.has(candidate)) used.add(candidate)
  }
}

// Keys reached through a lookup table rather than a literal at the call site.
for (const name of ['ERROR_KEYS']) {
  const start = source.indexOf(`const ${name} = {`)
  const end = source.indexOf('\n    }', start)
  for (const match of source.slice(start, end).matchAll(/:\s*'([A-Za-z0-9_]+)'/g)) used.add(match[1])
}

const missing = [...used].filter(key => !defined.has(key)).sort()
const unused = [...defined].filter(key => !used.has(key)).sort()

let failed = false
if (missing.length > 0) {
  failed = true
  console.error(`t() names an undefined key: ${missing.join(', ')}`)
}
if (unused.length > 0) {
  failed = true
  console.error(`defined but no call site reaches it: ${unused.join(', ')}`)
}
if (failed) process.exit(1)
console.log(`keys ok: ${defined.size} defined, all reached`)
