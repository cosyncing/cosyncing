import { createConnection } from 'node:net';
import { join } from 'node:path';

// Ask the password store of a Linux desktop itself. Its command-line tool is
// missing on most installations. This is only as much D-Bus as one lookup needs.
const alignment = (type: string) => '({'.includes(type) ? 8 : 'uboas'.includes(type) ? 4 : 1;
function end(signature: string, at: number): number {
  if (signature[at] === 'a') return end(signature, at + 1);
  if ('({'.includes(signature[at]!)) for (at++; !')}'.includes(signature[at]!);) at = end(signature, at);
  return at + 1;
}
function types(signature: string) {
  const list: string[] = [];
  for (let at = 0; at < signature.length; at += list.at(-1)!.length) list.push(signature.slice(at, end(signature, at)));
  return list;
}

function write(signature: string, values: unknown[]) {
  const bytes: number[] = [];
  const pad = (size: number) => { while (bytes.length % size) bytes.push(0); };
  const number = (value: number) => [value & 255, value >> 8 & 255, value >> 16 & 255, value >>> 24];
  function put(type: string, value: any) {
    pad(alignment(type[0]!));
    if (type === 'y') bytes.push(value);
    else if (type === 'u') bytes.push(...number(value));
    else if (type === 's' || type === 'o') { const text = Buffer.from(value); bytes.push(...number(text.length), ...text, 0); }
    else if (type === 'g') bytes.push(value.length, ...Buffer.from(value), 0);
    else if (type === 'v') { put('g', value[0]); put(value[0], value[1]); }
    else if (type[0] === 'a') {
      const length = bytes.length;
      bytes.push(0, 0, 0, 0);
      pad(alignment(type[1]!));
      const start = bytes.length;
      for (const item of value) put(type.slice(1), item);
      bytes.splice(length, 4, ...number(bytes.length - start));
    } else types(type.slice(1, -1)).forEach((inner, i) => put(inner, value[i]));
  }
  types(signature).forEach((type, i) => put(type, values[i]));
  return Buffer.from(bytes);
}

function read(data: Buffer, signature: string): any[] {
  let at = 0;
  const pad = (size: number) => { at = Math.ceil(at / size) * size; };
  const take = (length: number) => {
    if (at + length > data.length) throw Error('Incomplete answer.');
    return data.subarray(at, at += length);
  };
  function get(type: string): any {
    pad(alignment(type[0]!));
    switch (type[0]) {
      case 'y': return take(1)[0];
      case 'u': case 'b': return take(4).readUInt32LE();
      case 's': case 'o': { const text = take(take(4).readUInt32LE()).toString(); take(1); return text; }
      case 'g': { const text = take(take(1)[0]!).toString(); take(1); return text; }
      case 'v': return get(get('g'));
      case 'a': {
        const length = take(4).readUInt32LE();
        pad(alignment(type[1]!));
        if (type === 'ay') return take(length);
        const list = [], stop = at + length;
        while (at < stop) list.push(get(type.slice(1)));
        return list;
      }
      case '(': case '{': return types(type.slice(1, -1)).map(get);
      default: throw Error('Unexpected answer.');
    }
  }
  return types(signature).map(get);
}

function address() {
  const listed = process.env.DBUS_SESSION_BUS_ADDRESS || 'unix:path=' + join(process.env.XDG_RUNTIME_DIR || '/run/user/' + process.getuid!(), 'bus');
  for (const item of listed.split(';')) {
    const [, kind, name] = /^unix:(?:.*,)?(path|abstract)=([^,]+)/.exec(item) ?? [];
    if (name) return (kind === 'abstract' ? '\0' : '') + decodeURIComponent(name);
  }
  throw Error('No session bus.');
}

// Nothing here asks to unlock: a locked store has no answer.
export async function secret(attributes: Record<string, string>) {
  const socket = createConnection(address());
  const waiting = new Map<number, { resolve(body: any[]): void; reject(error: Error): void }>();
  const failed = () => { for (const { reject } of waiting.values()) reject(Error('The password store did not answer.')); waiting.clear(); };
  const timer = setTimeout(() => socket.destroy(), 20000);
  let pending = Buffer.alloc(0), greeted = false, serial = 0;
  const answered = (id: number) => new Promise<any[]>((resolve, reject) => waiting.set(id, { resolve, reject }));
  socket.on('error', failed).on('close', failed).on('data', (chunk: Buffer) => {
    pending = Buffer.concat([pending, chunk]);
    try {
      if (!greeted) {
        const line = pending.indexOf('\r\n');
        if (line < 0) return;
        if (!pending.toString('latin1', 0, line).startsWith('OK ')) throw Error('Refused.');
        pending = pending.subarray(line + 2);
        greeted = true;
        waiting.get(0)?.resolve([]);
      }
      while (pending.length >= 16) {
        const body = Math.ceil((16 + pending.readUInt32LE(12)) / 8) * 8, length = body + pending.readUInt32LE(4);
        if (pending[0] !== 0x6c || length > 4 * 1024 * 1024) throw Error('Unexpected message.');
        if (pending.length < length) return;
        const fields = new Map<number, any>(read(pending.subarray(0, body), 'yyyyuua(yv)')[6]);
        const reply = waiting.get(fields.get(5));
        // 2 is an answer, 3 an error. Signals are none of our business.
        if (reply && pending[1] === 2) reply.resolve(read(pending.subarray(body, length), fields.get(8) ?? ''));
        else if (reply && pending[1] === 3) reply.reject(Error('The password store refused.'));
        pending = pending.subarray(length);
      }
    } catch { socket.destroy(); }
  });
  function call(destination: string, path: string, name: string, signature = '', ...values: unknown[]) {
    const at = name.lastIndexOf('.'), body = write(signature, values);
    const fields = [[1, ['o', path]], [2, ['s', name.slice(0, at)]], [3, ['s', name.slice(at + 1)]], [6, ['s', destination]]];
    if (signature) fields.push([8, ['g', signature]]);
    const head = write('yyyyuua(yv)', [0x6c, 1, 0, 1, body.length, ++serial, fields]);
    const answer = answered(serial);
    socket.write(Buffer.concat([head, Buffer.alloc(-head.length & 7), body]));
    return answer;
  }
  const store = 'org.freedesktop.secrets', root = '/org/freedesktop/secrets';
  try {
    const greeting = answered(0);
    socket.write('\0AUTH EXTERNAL ' + Buffer.from(String(process.getuid!())).toString('hex') + '\r\n');
    await greeting;
    socket.write('BEGIN\r\n');
    await call('org.freedesktop.DBus', '/org/freedesktop/DBus', 'org.freedesktop.DBus.Hello');
    const [, session] = await call(store, root, 'org.freedesktop.Secret.Service.OpenSession', 'sv', 'plain', ['s', '']);
    const [[item]] = await call(store, root, 'org.freedesktop.Secret.Service.SearchItems', 'a{ss}', Object.entries(attributes));
    if (!item) throw Error('Nothing is saved, or the store is locked.');
    const [[, , value]] = await call(store, item, 'org.freedesktop.Secret.Item.GetSecret', 'o', session);
    return (value as Buffer).toString();
  } finally { clearTimeout(timer); socket.destroy(); }
}
