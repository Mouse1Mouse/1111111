// Bounded callers must cap bytes before invoking this parser. JSON.parse alone
// accepts duplicate keys, including escaped spellings of the same key.
export function parseUniqueJson(text) {
  let pos = 0;
  let nodes = 0;
  const invalid = () => new Error('invalid_json');
  const ws = () => { while (/[\t\n\r ]/.test(text[pos] || '\0')) pos += 1; };
  function string() {
    const start = pos++;
    while (pos < text.length) {
      const ch = text[pos++];
      if (ch === '\\') { if (pos >= text.length) throw invalid(); pos += 1; continue; }
      if (ch === '"') return JSON.parse(text.slice(start, pos));
      if (ch.charCodeAt(0) < 32) throw invalid();
    }
    throw invalid();
  }
  function value(depth) {
    if (++nodes > 50000 || depth > 30) throw invalid();
    ws();
    const ch = text[pos];
    if (ch === '"') { string(); return; }
    if (ch === '{') {
      pos += 1; ws(); const keys = new Set();
      if (text[pos] === '}') { pos += 1; return; }
      while (true) {
        ws(); if (text[pos] !== '"') throw invalid();
        const key = string();
        if (keys.has(key) || ['__proto__', 'constructor', 'prototype'].includes(key)) throw invalid();
        keys.add(key); ws(); if (text[pos++] !== ':') throw invalid();
        value(depth + 1); ws(); const sep = text[pos++];
        if (sep === '}') return;
        if (sep !== ',') throw invalid();
      }
    }
    if (ch === '[') {
      pos += 1; ws();
      if (text[pos] === ']') { pos += 1; return; }
      while (true) { value(depth + 1); ws(); const sep = text[pos++]; if (sep === ']') return; if (sep !== ',') throw invalid(); }
    }
    for (const literal of ['true', 'false', 'null']) {
      if (text.startsWith(literal, pos)) { pos += literal.length; return; }
    }
    const number = text.slice(pos).match(/^-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?/);
    if (!number) throw invalid();
    pos += number[0].length;
  }
  if (typeof text !== 'string') throw invalid();
  value(0); ws(); if (pos !== text.length) throw invalid();
  return JSON.parse(text);
}
