import fs from 'fs';
import path from 'path';

// Self-signed certificate of the receiver: HTTPS, serverCert of the pairing
// (Table C.4) and wss:// of the entry point of the remote device (Table
// C.76). Source: TV30_TLS_DIR (key.pem, cert.pem), otherwise HTTPS_KEY and
// HTTPS_CERT in base64; without any, only HTTP and ws://. A TV30_TLS_DIR
// whose files cannot be read is an error.
export type TlsMaterial = { key: Buffer; cert: Buffer; source: string };

let cached: TlsMaterial | undefined | null = null;

export function loadTls(env: NodeJS.ProcessEnv = process.env): TlsMaterial | undefined {
    const dir = env.TV30_TLS_DIR?.trim();
    if (dir) {
        return {
            key: readTlsDirFile(dir, 'key.pem'),
            cert: readTlsDirFile(dir, 'cert.pem'),
            source: `TV30_TLS_DIR (${dir})`,
        };
    }
    const key = env.HTTPS_KEY?.trim();
    const cert = env.HTTPS_CERT?.trim();
    if (key && cert) {
        return {
            key: Buffer.from(key, 'base64'),
            cert: Buffer.from(cert, 'base64'),
            source: 'HTTPS_KEY/HTTPS_CERT',
        };
    }
    return undefined;
}

export function tlsMaterial(): TlsMaterial | undefined {
    if (cached === null) {
        cached = loadTls();
    }
    return cached;
}

// PEM in base64 (Table C.4: "<X.509 cert>").
export function serverCert(): string | undefined {
    const material = tlsMaterial();
    if (!material) {
        return undefined;
    }
    return material.cert.toString('base64');
}

// TLS of the entry point of the remote device. TV3WS_WS_TLS=false opens it
// as ws://. The local entry point is always ws://.
export function wsTls(env: NodeJS.ProcessEnv = process.env): boolean {
    const off = ['false', '0'].includes((env.TV3WS_WS_TLS ?? '').trim().toLowerCase());
    return !off && tlsMaterial() !== undefined;
}

export function _resetTlsCache(): void {
    cached = null;
}

// Reads a file of TV30_TLS_DIR; an error names the variable and the file.
function readTlsDirFile(dir: string, name: string): Buffer {
    const file = path.join(dir, name);
    try {
        return fs.readFileSync(file);
    } catch (err) {
        const reason = err instanceof Error ? err.message : String(err);
        throw new Error(`TV30_TLS_DIR: cannot read ${file}: ${reason}`);
    }
}
