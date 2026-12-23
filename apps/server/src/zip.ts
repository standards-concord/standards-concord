import { crc32, deflateRaw } from 'node:zlib';
import { promisify } from 'node:util';

const deflate = promisify(deflateRaw);

/** One file for a zip; `body` is asked for only when its turn comes, so a large archive is never held whole. */
export interface ZipEntry {
  name: string;
  body: string | Buffer | (() => Promise<string | Buffer>);
}

const UTF8_NAMES = 0x0800;
const VERSION = 20;

/** MS-DOS date and time (UTC), as zip headers record them. */
const dosTime = (d: Date) => ({
  time: (d.getUTCHours() << 11) | (d.getUTCMinutes() << 5) | (d.getUTCSeconds() >> 1),
  date: ((Math.max(d.getUTCFullYear(), 1980) - 1980) << 9) | ((d.getUTCMonth() + 1) << 5) | d.getUTCDate(),
});

/**
 * A zip archive, in chunks: each file deflated (or stored, where that is smaller), then the directory that lists
 * them. Plain zip, so at most 65,535 files and 4 GB: it throws rather than write an archive that can't be opened.
 */
export async function* zip(entries: AsyncIterable<ZipEntry> | Iterable<ZipEntry>, at = new Date()): AsyncGenerator<Buffer> {
  const { time, date } = dosTime(at);
  const directory: Buffer[] = [];
  const names = new Set<string>();
  let offset = 0;
  for await (const e of entries) {
    if (names.has(e.name)) throw new Error(`Two files called ${e.name}`);
    if (!e.name || e.name.startsWith('/') || e.name.includes('\\') || e.name.split('/').some((p) => !p || p === '.' || p === '..')) throw new Error(`Not a file name for a zip: ${e.name}`);
    names.add(e.name);
    const given = typeof e.body === 'function' ? await e.body() : e.body;
    const raw = typeof given === 'string' ? Buffer.from(given) : given;
    const packed = await deflate(raw);
    const stored = packed.length >= raw.length;
    const data = stored ? raw : packed;
    const name = Buffer.from(e.name);
    // The fields both headers share, from "version needed" to "extra field length".
    const common = Buffer.alloc(26);
    common.writeUInt16LE(VERSION, 0);
    common.writeUInt16LE(UTF8_NAMES, 2);
    common.writeUInt16LE(stored ? 0 : 8, 4);
    common.writeUInt16LE(time, 6);
    common.writeUInt16LE(date, 8);
    common.writeUInt32LE(crc32(raw), 10);
    common.writeUInt32LE(data.length, 14);
    common.writeUInt32LE(raw.length, 18);
    common.writeUInt16LE(name.length, 22);
    const local = Buffer.concat([Buffer.from('PK\x03\x04', 'latin1'), common, name]);
    const rest = Buffer.alloc(14); // comment length, disk, attributes, offset
    rest.writeUInt32LE(offset, 10);
    directory.push(Buffer.concat([Buffer.from('PK\x01\x02', 'latin1'), Buffer.from([VERSION, 0]), common, rest, name]));
    offset += local.length + data.length;
    if (offset > 0xffffffff || names.size > 0xffff) throw new Error('Too much for one zip');
    yield local;
    yield data;
  }
  const listing = Buffer.concat(directory);
  if (offset + listing.length > 0xffffffff) throw new Error('Too much for one zip');
  const end = Buffer.alloc(22);
  end.write('PK\x05\x06', 0, 'latin1');
  end.writeUInt16LE(names.size, 8);
  end.writeUInt16LE(names.size, 10);
  end.writeUInt32LE(listing.length, 12);
  end.writeUInt32LE(offset, 16);
  yield listing;
  yield end;
}
