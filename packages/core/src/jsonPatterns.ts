/**
 * Regular expressions for JSON Schema's `pattern`, which JSON Schema reads as JavaScript does (with the `u` flag) and
 * only ever applies to text.
 */

/** How each XML Schema datatype that JSON has no type for is written, as text. */
export const LEXICAL: Record<string, string> = {
  decimal: '^[+-]?([0-9]+(\\.[0-9]*)?|\\.[0-9]+)$',
  date: '^-?([1-9][0-9]{3,}|0[0-9]{3})-(0[1-9]|1[0-2])-(0[1-9]|[12][0-9]|3[01])$',
  dateTime: '^-?([1-9][0-9]{3,}|0[0-9]{3})-(0[1-9]|1[0-2])-(0[1-9]|[12][0-9]|3[01])T(([01][0-9]|2[0-3]):[0-5][0-9]:[0-5][0-9](\\.[0-9]+)?|24:00:00(\\.0+)?)(Z|[+-](0[0-9]|1[0-3]):[0-5][0-9]|[+-]14:00)?$',
  time: '^(([01][0-9]|2[0-3]):[0-5][0-9]:[0-5][0-9](\\.[0-9]+)?|24:00:00(\\.0+)?)(Z|[+-](0[0-9]|1[0-3]):[0-5][0-9]|[+-]14:00)?$',
  gYear: '^-?([1-9][0-9]{3,}|0[0-9]{3})(Z|[+-](0[0-9]|1[0-3]):[0-5][0-9]|[+-]14:00)?$',
  gYearMonth: '^-?([1-9][0-9]{3,}|0[0-9]{3})-(0[1-9]|1[0-2])(Z|[+-](0[0-9]|1[0-3]):[0-5][0-9]|[+-]14:00)?$',
  gMonth: '^--(0[1-9]|1[0-2])(Z|[+-](0[0-9]|1[0-3]):[0-5][0-9]|[+-]14:00)?$',
  gDay: '^---(0[1-9]|[12][0-9]|3[01])(Z|[+-](0[0-9]|1[0-3]):[0-5][0-9]|[+-]14:00)?$',
  gMonthDay: '^--(0[1-9]|1[0-2])-(0[1-9]|[12][0-9]|3[01])(Z|[+-](0[0-9]|1[0-3]):[0-5][0-9]|[+-]14:00)?$',
  // At least one part, and one after a T.
  duration: '^-?P([0-9]+Y([0-9]+M)?([0-9]+D)?|[0-9]+M([0-9]+D)?|[0-9]+D)(T([0-9]+H([0-9]+M)?([0-9]+(\\.[0-9]+)?S)?|[0-9]+M([0-9]+(\\.[0-9]+)?S)?|[0-9]+(\\.[0-9]+)?S))?$|^-?PT([0-9]+H([0-9]+M)?([0-9]+(\\.[0-9]+)?S)?|[0-9]+M([0-9]+(\\.[0-9]+)?S)?|[0-9]+(\\.[0-9]+)?S)$',
  hexBinary: '^([0-9A-Fa-f]{2})*$',
};
LEXICAL.dateTimeStamp = LEXICAL.dateTime.replace(/\)\?\$$/, ')$');

/**
 * A date and time on a day that the calendar has. JSON Schema has a format for one with a time zone only, so the pattern has to say
 * how long each month is, and which years have a 29 February.
 */
export const DATE_TIME_IN_CALENDAR = LEXICAL.dateTime.replace(
  '([1-9][0-9]{3,}|0[0-9]{3})-(0[1-9]|1[0-2])-(0[1-9]|[12][0-9]|3[01])',
  '(([1-9][0-9]{3,}|0[0-9]{3})-((0[1-9]|1[0-2])-(0[1-9]|1[0-9]|2[0-8])|(0[13-9]|1[0-2])-(29|30)|(0[13578]|1[02])-31)' +
    '|(([1-9][0-9]+|0[0-9])(0[48]|[2468][048]|[13579][26])|([1-9][0-9]*)?([02468][048]|[13579][26])00)-02-29)',
);

/** An address in full, and the same or a nameless record's `_:` label. */
export const WEB_ADDRESS = '^[A-Za-z][A-Za-z0-9+.-]*:[^\\s<>"{}|\\\\^`]*$';
export const ADDRESS = '^(_:\\S+|[A-Za-z][A-Za-z0-9+.-]*:[^\\s<>"{}|\\\\^`]*)$';

/**
 * A pattern from the shapes as a JavaScript one, or undefined when JavaScript has no way to say the same. Written by
 * XML Schema's rules (see xsdToXPathPattern), it can have `\-` outside a character class, which JavaScript refuses, `\w`
 * and `\d` for letters and digits of every script, which JavaScript keeps to a-z and 0-9, and `\i` or `\c`, which it
 * hasn't got. A `.` is anything but a line feed, where JavaScript leaves out three more characters.
 */
export function ecmaPattern(p: string): string | undefined {
  let out = '';
  let inClass = false;
  for (let i = 0; i < p.length; i++) {
    const c = p[i];
    if (c === '\\') {
      const e = p[++i] ?? '';
      if (/[iIcCW]/.test(e)) return undefined;
      if (e === 'w') out += inClass ? '\\p{Alphabetic}\\p{M}\\p{Nd}\\p{Pc}' : '[\\p{Alphabetic}\\p{M}\\p{Nd}\\p{Pc}]';
      else if (e === 'd') out += '\\p{Nd}';
      else if (e === 'D') out += '\\P{Nd}';
      else out += e === '-' && !inClass ? '-' : c + e;
      continue;
    }
    if (c === '[') inClass = true;
    else if (c === ']') inClass = false;
    out += c === '.' && !inClass ? '[^\\n]' : c;
  }
  try {
    new RegExp(out, 'u');
    return out;
  } catch {
    return undefined;
  }
}

const range = (a: number, b: number) => (a === b ? String(a) : `[${a}-${b}]`);
/** Zero, however it is written. */
const ZERO = '0+(\\.0*)?|\\.0+';
const ANY = '[0-9]+(\\.[0-9]*)?|\\.[0-9]+';
const TAIL = '(\\.[0-9]*)?';

/** Longer bounds than this would make a pattern nobody can read, and no real one is. */
const MAX_DIGITS = 40;

/** The digits of a plain decimal without its sign: before the point with no zeros in front, and after it with none behind. */
function digits(v: string): { whole: string; fraction: string } {
  const [whole, fraction = ''] = v.replace(/^[+-]/, '').split('.');
  return { whole: whole.replace(/^0+/, ''), fraction: fraction.replace(/0+$/, '') };
}

/** Unsigned decimals above (`more`) or below the size of `v`, or as large when `inclusive`, as alternatives. */
function sized(v: string, more: boolean, inclusive: boolean): string {
  const { whole, fraction } = digits(v);
  const same = `0*${whole}`;
  const alternatives: string[] = [];
  if (more) alternatives.push(`0*[1-9][0-9]{${whole.length},}${TAIL}`);
  else if (whole) alternatives.push(`${whole.length > 1 ? `0*[0-9]{1,${whole.length - 1}}` : '0+'}${TAIL}`, '\\.[0-9]+');
  // The first digit that differs says which is larger.
  const differs = (d: string) => (more ? (d < '9' ? range(Number(d) + 1, 9) : undefined) : d > '0' ? range(0, Number(d) - 1) : undefined);
  [...whole].forEach((d, i) => {
    const r = differs(d);
    const rest = whole.length - i - 1;
    if (r) alternatives.push(`0*${whole.slice(0, i)}${r}${rest ? `[0-9]{${rest}}` : ''}${TAIL}`);
  });
  [...fraction].forEach((d, i) => {
    const r = differs(d);
    if (r) alternatives.push(`${same}\\.${fraction.slice(0, i)}${r}[0-9]*`);
    // One that stops here has less than what follows, which never ends in a zero.
    if (!more) alternatives.push(i ? `${same}\\.${fraction.slice(0, i)}` : `${whole ? same : '0+'}\\.?`);
  });
  if (more) alternatives.push(`${same}\\.${fraction}0*[1-9][0-9]*`);
  if (inclusive) alternatives.push(fraction ? `${same}\\.${fraction}0*` : whole ? `${same}(\\.0*)?` : ZERO);
  return alternatives.join('|');
}

/**
 * A pattern for the decimals at least (or at most) `value`, or above (below) it. JSON-LD reads a JSON number with a
 * fraction as a double, so a decimal is text, which JSON Schema's `minimum` says nothing about.
 */
export function decimalBound(value: string, side: 'min' | 'max', inclusive: boolean): string | undefined {
  const { whole, fraction } = digits(value);
  if (whole.length + fraction.length > MAX_DIGITS) return undefined;
  // At most v is at least -v with the signs the other way round.
  const [plus, minus] = side === 'min' ? ['\\+?', '-'] : ['-', '\\+?'];
  const zero = !whole && !fraction;
  const beyond = value.startsWith('-') === (side === 'max') || zero;
  const parts = beyond
    ? [zero && inclusive ? `${plus}(${ANY})` : `${plus}(${sized(value, true, inclusive)})`, ...(zero && inclusive ? [`${minus}(${ZERO})`] : [])]
    : [`${plus}(${ANY})`, `${minus}(${sized(value, false, inclusive)})`];
  return `^(${parts.join('|')})$`;
}
