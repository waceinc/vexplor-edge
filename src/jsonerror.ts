/**
 * Where a JSON text breaks, as line and column — and nothing of its content (1.6.0).
 *
 * Important: the parser's own message quotes the text around the error ("Unexpected token 'S', ..."assword": Sup3r"...).
 *    The settings and credentials files hold passwords, and a start-up error goes to the service log, so a file that is
 *    not JSON is reported by position only. Node's message gives no position for an unexpected token; this scanner
 *    finds the first place the text stops being JSON.
 */

/** Index of the first character where `text` stops being JSON (text.length when it ends too early) */
export function jsonErrorIndex(text: string): number {
  let at = 0;
  const space = (): void => {
    while (at < text.length && ' \t\n\r'.includes(text[at]!)) at += 1;
  };
  const fail = (): never => {
    throw at;
  };
  const literal = (word: string): void => {
    for (const char of word) {
      if (text[at] !== char) fail();
      at += 1;
    }
  };
  const string = (): void => {
    at += 1;
    while (at < text.length) {
      const char = text[at]!;
      if (char === '"') return void (at += 1);
      if (char < ' ') fail();
      if (char === '\\') {
        at += 1;
        if (text[at] === 'u') {
          if (!/^[0-9a-fA-F]{4}$/.test(text.slice(at + 1, at + 5))) fail();
          at += 4;
        } else if (!'"\\/bfnrt'.includes(text[at] ?? 'x')) fail();
      }
      at += 1;
    }
    fail();
  };
  const number = (): void => {
    const match = /^-?(0|[1-9]\d*)(\.\d+)?([eE][+-]?\d+)?/.exec(text.slice(at));
    if (!match) fail();
    at += match![0].length;
  };
  const value = (): void => {
    space();
    const char = text[at];
    if (char === '{') {
      at += 1;
      space();
      if (text[at] === '}') return void (at += 1);
      for (;;) {
        space();
        if (text[at] !== '"') fail();
        string();
        space();
        if (text[at] !== ':') fail();
        at += 1;
        value();
        space();
        if (text[at] === ',') at += 1;
        else if (text[at] === '}') return void (at += 1);
        else fail();
      }
    }
    if (char === '[') {
      at += 1;
      space();
      if (text[at] === ']') return void (at += 1);
      for (;;) {
        value();
        space();
        if (text[at] === ',') at += 1;
        else if (text[at] === ']') return void (at += 1);
        else fail();
      }
    }
    if (char === '"') return string();
    if (char === 't') return literal('true');
    if (char === 'f') return literal('false');
    if (char === 'n') return literal('null');
    number();
  };
  try {
    value();
    space();
    return at < text.length ? at : -1;
  } catch (index) {
    return typeof index === 'number' ? Math.min(index, text.length) : 0;
  }
}

/** "line L, column C" (1-based) of the first error in a JSON text */
export function jsonErrorPlace(text: string): string {
  const index = Math.max(0, jsonErrorIndex(text));
  const before = text.slice(0, index).split('\n');
  return `line ${before.length}, column ${before[before.length - 1]!.length + 1}`;
}
