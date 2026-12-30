// SPDX-License-Identifier: Apache-2.0
// Google Authenticator for the admin user of a local store: a new secret, and its codes.
import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { file } from './client.ts';

const bytes = randomBytes(20);
const bits = [...bytes].map((b) => b.toString(2).padStart(8, '0')).join('');
const secret = (bits.match(/.{5}/g) ?? [])
  .map((b) => 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567'[Number.parseInt(b, 2)])
  .join('');
export async function oneTimeCode(): Promise<string> {
  const counter = new DataView(new ArrayBuffer(8));
  counter.setUint32(4, Math.floor(Date.now() / 30_000));
  const key = await crypto.subtle.importKey('raw', bytes, { name: 'HMAC', hash: 'SHA-1' }, false, ['sign']);
  const mac = new DataView(await crypto.subtle.sign('HMAC', key, counter.buffer));
  return String((mac.getUint32(mac.getUint8(19) & 15) & 0x7fffffff) % 1_000_000).padStart(6, '0');
}

export function setAdminSecret(): void {
  const cwd = fileURLToPath(new URL('.', import.meta.url));
  execFileSync(
    'docker',
    [
      'compose',
      '--env-file',
      file,
      'exec',
      '-T',
      'php',
      'sh',
      '-c',
      'read -r s; php bin/magento security:tfa:google:set-secret admin "$s"',
    ],
    { cwd, input: `${secret}\n`, stdio: ['pipe', 'ignore', 'inherit'] },
  );
}
