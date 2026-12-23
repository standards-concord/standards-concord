/**
 * Preloaded into the Concord server the walkthrough starts (via NODE_OPTIONS --import),
 * so each recording shows the same dates and ids:
 *
 *   WALKTHROUGH_EPOCH  the server's clock starts at this moment and runs normally from it
 *   WALKTHROUGH_SEED   crypto.randomUUID() returns a seeded sequence instead of random ids
 *
 * With the clock moved, a cookie's Expires date is the server's (moved) time plus its lifetime, which
 * the browser compares with the real time: once the epoch is more than a cookie's lifetime ago (30
 * days for the sign-in cookie), it arrives already expired and is dropped. So Set-Cookie headers that
 * also carry a relative Max-Age lose their Expires date (the browser then uses the Max-Age). A cookie
 * that is being cleared has no Max-Age and keeps its past Expires date.
 *
 * Only ever used for the throwaway local server a recording runs against. Tokens and
 * other secrets use randomBytes, which this leaves alone.
 */
import crypto from 'node:crypto';
import http from 'node:http';
import { syncBuiltinESMExports } from 'node:module';

const epoch = Date.parse(process.env.WALKTHROUGH_EPOCH ?? '');
if (Number.isFinite(epoch)) {
  const RealDate = Date;
  const shift = epoch - RealDate.now();
  class WalkthroughDate extends RealDate {
    constructor(...args) {
      if (args.length === 0) super(RealDate.now() + shift);
      else super(...args);
    }
    static now() {
      return RealDate.now() + shift;
    }
  }
  globalThis.Date = WalkthroughDate;

  const withoutExpires = (cookie) => (typeof cookie === 'string' && /;\s*max-age=/i.test(cookie) ? cookie.replace(/;\s*expires=[^;]*/i, '') : cookie);
  const setHeader = http.ServerResponse.prototype.setHeader;
  http.ServerResponse.prototype.setHeader = function (name, value) {
    if (String(name).toLowerCase() === 'set-cookie') value = Array.isArray(value) ? value.map(withoutExpires) : withoutExpires(value);
    return setHeader.call(this, name, value);
  };
}

const seed = process.env.WALKTHROUGH_SEED;
if (seed) {
  let n = 0;
  crypto.randomUUID = () => {
    const b = crypto.createHash('sha256').update(`${seed}:${n++}`).digest();
    b[6] = (b[6] & 0x0f) | 0x40;
    b[8] = (b[8] & 0x3f) | 0x80;
    const x = b.subarray(0, 16).toString('hex');
    return `${x.slice(0, 8)}-${x.slice(8, 12)}-${x.slice(12, 16)}-${x.slice(16, 20)}-${x.slice(20, 32)}`;
  };
  syncBuiltinESMExports();
}
