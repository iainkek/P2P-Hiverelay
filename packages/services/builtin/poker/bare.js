/**
 * Bare entry for PokerApp.
 *
 * Poker's public index also exports optional VRF hand-seed helpers. Noble's
 * VRF implementation expects the WHATWG TextEncoder global during module
 * initialisation, while Bare intentionally does not install that browser
 * global. Provide the small UTF-8 surface Noble needs using b4a before the
 * public module is evaluated. Node continues to import index.js directly.
 */

import b4a from 'b4a'

if (typeof globalThis.TextEncoder === 'undefined') {
  globalThis.TextEncoder = class TextEncoder {
    get encoding () { return 'utf-8' }

    encode (input = '') {
      return b4a.from(String(input), 'utf8')
    }

    encodeInto (input, destination) {
      const value = String(input)
      let read = 0
      let written = 0
      for (const character of value) {
        const source = b4a.from(character, 'utf8')
        if (written + source.byteLength > destination.byteLength) break
        destination.set(source, written)
        read += character.length
        written += source.byteLength
      }
      return { read, written }
    }
  }
}

const poker = await import('./index.js')

export const PokerApp = poker.PokerApp
