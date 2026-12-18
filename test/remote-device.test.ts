// Registration and removal of a remote device (ABNT NBR 25608, C.6.15.2 and
// C.6.15.3) with Redis, core and MQTT by doubles. With Redis down, 404
// {error:200} with no port open and no half registration; deregistration
// closes the ports; a drawn port in use draws another. Scheme of the entry
// points: wss:// for the remote device, with the receiver certificate; ws://
// for the local one.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import Module from 'module';
import net, { AddressInfo } from 'net';
import path from 'path';
import fs from 'fs';
import os from 'os';
import { execFileSync } from 'child_process';
import { Server } from 'http';
import express from 'express';
import { WebSocket } from 'ws';
import { createFakeRedis } from './helpers/fake-redis';

// Registration on ws:// here, whatever the certificate of the machine (the
// TLS test turns it on).
process.env.TV3WS_WS_TLS = 'false';

const fake = createFakeRedis();
const store = fake.store;
const published: [string, string][] = [];
const RELAY_ROOT = 'aop/remote-devices/sensory-effect';

function stub(rel: string, exports: object): void {
    const file = require.resolve(path.join(__dirname, '..', 'src', rel));
    const m = new Module(file);
    m.filename = file;
    m.loaded = true;
    m.exports = { __esModule: true, ...exports };
    require.cache[file] = m;
}
const fakeCore = { server: { url: 'localhost' } };
stub('redis-client', { default: fake.redis });
stub('core', { default: fakeCore });
const topicHandlers = new Map<string, ((m: string, t?: string) => void)[]>();
// Delivers a message to the handlers of the topic, as the arrival from the
// broker.
const deliver = (topic: string, message: string) => (topicHandlers.get(topic) ?? []).forEach(h => h(message, topic));
stub('mqtt-client', {
    default: {
        publish(t: string, m: string): void {
            published.push([t, m]);
        },
        addTopicHandler(t: string, f: (m: string, t?: string) => void): void {
            topicHandlers.set(t, [...(topicHandlers.get(t) ?? []), f]);
        },
        removeTopicHandler(t: string, f: (m: string, t?: string) => void): void {
            const remaining = (topicHandlers.get(t) ?? []).filter(h => h !== f);
            if (remaining.length > 0) {
                topicHandlers.set(t, remaining);
            } else {
                topicHandlers.delete(t);
            }
        },
        parseTopic(t: string, params: Record<string, string>): string {
            return t.split('/').map(level => params[level.slice(1)] ?? level).join('/');
        },
    },
    TOPICS: { app_doc: 'aop/:serviceId/:appId/doc' },
});

// eslint-disable-next-line @typescript-eslint/no-var-requires
const { default: remoteDeviceAPI } = require('../src/api/remotedevice');
// eslint-disable-next-line @typescript-eslint/no-var-requires
const basic = require('../src/middleware/basic').default;
// eslint-disable-next-line @typescript-eslint/no-var-requires
const manager = require('../src/modules/remotedevice-manager/manager') as typeof import('../src/modules/remotedevice-manager/manager');
// eslint-disable-next-line @typescript-eslint/no-var-requires
const { LISTEN_ATTEMPTS } = require('../src/modules/remotedevice-manager/entry-point') as typeof import('../src/modules/remotedevice-manager/entry-point');
// eslint-disable-next-line @typescript-eslint/no-var-requires
const { apiNotFound, errorHandler } = require('../src/util') as typeof import('../src/util');
// eslint-disable-next-line @typescript-eslint/no-var-requires
const tls = require('../src/tls') as typeof import('../src/tls');

// A free port, listening as the entry point (no host: every interface), so
// that EADDRINUSE happens the same way on Windows and Linux.
async function occupy(port = 0): Promise<net.Server> {
    const s = net.createServer();
    await new Promise<void>((resolve, reject) => {
        s.once('error', reject);
        s.listen(port, () => resolve());
    });
    return s;
}
const portOf = (s: net.Server) => (s.address() as AddressInfo).port;
const release = (s: net.Server) => new Promise<void>(r => s.close(() => r()));
async function freePort(): Promise<number> {
    const s = await occupy();
    const p = portOf(s);
    await release(s);
    return p;
}
// Two free consecutive ports (P, P+1), for the draw test.
async function freePortPair(): Promise<number> {
    for (let i = 0; i < 20; i++) {
        const p = await freePort();
        // P+1 in use: try another.
        try {
            await release(await occupy(p + 1));
            return p;
        } catch {
            continue;
        }
    }
    throw new Error('sem par de portas livres');
}
function listening(port: number): Promise<boolean> {
    return new Promise(resolve => {
        const c = net.connect(port, '127.0.0.1');
        c.once('connect', () => {
            c.destroy();
            resolve(true);
        });
        c.once('error', () => resolve(false));
    });
}
// Waits until the condition holds, for what arrives through a socket.
async function waitFor(condition: () => boolean, timeoutMs = 2000): Promise<void> {
    const start = Date.now();
    while (!condition()) {
        if (Date.now() - start > timeoutMs) {
            throw new Error('tempo esgotado esperando a condicao');
        }
        await new Promise(res => setTimeout(res, 10));
    }
}
// Range of the draw (WS_PORT_MIN..WS_PORT_MAX, read on every opening).
function portRange(min: number, max = min): void {
    process.env.WS_PORT_MIN = String(min);
    process.env.WS_PORT_MAX = String(max);
}
const portOfUrl = (url: string) => Number(new URL(url).port);

let server: Server;
let root = '';
let wsPort = 0;
before(async () => {
    wsPort = await freePort();
    portRange(wsPort);
    // The mounting of app.ts.
    const app = express();
    app.use(express.json());
    app.use('/tv3', basic);
    app.use('/tv3/remote-device', remoteDeviceAPI);
    app.use('/tv3', apiNotFound);
    app.use(errorHandler);
    server = await new Promise<Server>((resolve) => {
        const s = app.listen(0, '127.0.0.1', () => resolve(s));
    });
    root = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
after(() => new Promise<void>(resolve => server.close(() => resolve())));

const BASE = '/tv3/remote-device';
// Class and identity of the client, as the edge writes them for the device
// that registers itself.
const DEVICE_CLIENT = { 'X-TV30-Client-Class': 'nonLocal', 'X-TV30-Client-Id': 'dispositivo-1' };
async function call(method: string, route: string, body?: unknown, headers: Record<string, string> = DEVICE_CLIENT) {
    const res = await fetch(`${root}${BASE}${route}`, {
        method,
        headers: body === undefined ? headers : { 'Content-Type': 'application/json', ...headers },
        body: body === undefined ? undefined : JSON.stringify(body),
    });
    const text = await res.text();
    return { status: res.status, json: text ? JSON.parse(text) : undefined };
}
const expectError = (r: { status: number; json?: { error?: number } }, code: number): void => {
    assert.equal(r.status, 404);
    assert.equal(r.json?.error, code, JSON.stringify(r.json));
};
const BODY = { deviceClass: 'teste', supportedTypes: ['light'] };
// The application of the nodes of the tests of node association, and the
// prefix of the topics of its document.
const NODE_APP = { serviceContextId: 'urn:tv30:service:n', appId: 'app-n' };
const NODE_APP_DOC = `aop/${NODE_APP.serviceContextId}/${NODE_APP.appId}/doc`;
// The negotiated version, as the edge passes it on.
const V100 = { 'X-TV30-API-Version': '100.0' };

test('Redis fora do ar no registro: 404 {error:200}, sem porta aberta, sem registro nem publicacao', async () => {
    portRange(wsPort);
    const before = published.length;
    fake.setDown(true);
    try {
        expectError(await call('POST', '/', BODY), 200);
    } finally {
        fake.setDown(false);
    }
    assert.equal(await listening(wsPort), false, 'porta do WebSocket nao deve ficar aberta');
    assert.equal(manager.getDevicesByClass('teste').length, 0);
    assert.equal([...store.keys()].some(k => k.startsWith('remote-device:')), false);
    assert.equal(published.length, before);
});

test('registro com Redis normal; remocao que falha mantem o dispositivo; depois remove e a porta deixa de escutar', async () => {
    portRange(wsPort);
    const r = await call('POST', '/', BODY);
    assert.equal(r.status, 200, JSON.stringify(r.json));
    const handle: string = r.json.handle;
    assert.equal(r.json.url, `ws://localhost:${wsPort}`);
    assert.equal(await listening(wsPort), true);
    assert.deepEqual(store.get(`remote-device:${handle}`), {
        deviceClass: 'teste',
        registeredBy: 'dispositivo-1',
        supportedTypes: '["light"]',
        url: `ws://localhost:${wsPort}`,
    });

    fake.setDown(true);
    try {
        expectError(await call('DELETE', `/${handle}`), 200);
    } finally {
        fake.setDown(false);
    }
    assert.ok(manager.getDeviceByHandle(handle), 'dispositivo continua registrado');
    assert.ok(store.has(`remote-device:${handle}`));
    assert.equal(await listening(wsPort), true, 'remocao que falhou nao fecha a porta');

    const d = await call('DELETE', `/${handle}`);
    assert.equal(d.status, 200);
    assert.equal(manager.getDeviceByHandle(handle), undefined);
    assert.equal(store.has(`remote-device:${handle}`), false);
    assert.equal(published.filter(([t]) => t.startsWith(RELAY_ROOT)).length, 0, 'classe fora de sensory-effect nao vai ao gestor');
    assert.equal(await listening(wsPort), false, 'a porta do dispositivo removido nao fica escutando');
    expectError(await call('DELETE', `/${handle}`), 305);
});

test('EADDRINUSE na porta sorteada: sorteia outra, sem derrubar o processo', async (t) => {
    const p = await freePortPair();
    const busy = await occupy(p);
    try {
        // Draw in [P, P+1]: P or P+1.
        portRange(p, p + 1);
        let calls = 0;
        // The first draw falls on the port in use (P), the next ones on P+1.
        t.mock.method(Math, 'random', () => (calls++ === 0 ? 0 : 0.99));
        const r = await call('POST', '/', BODY);
        t.mock.restoreAll();
        assert.equal(r.status, 200, JSON.stringify(r.json));
        assert.equal(r.json.url, `ws://localhost:${p + 1}`);
        assert.ok(calls >= 2, `esperado novo sorteio depois do EADDRINUSE (sorteios: ${calls})`);
        assert.equal((store.get(`remote-device:${r.json.handle}`) as Record<string, string>).url, `ws://localhost:${p + 1}`);
        assert.equal(await listening(p + 1), true);

        assert.equal((await call('DELETE', `/${r.json.handle}`)).status, 200);
        assert.equal(await listening(p + 1), false);
    } finally {
        await release(busy);
    }
});

test(`todas as ${LISTEN_ATTEMPTS} tentativas em porta ocupada: 404 {error:200}, nada registrado, processo vivo`, async () => {
    const busy = await occupy();
    const p = portOf(busy);
    try {
        portRange(p);
        const before = published.length;
        const devicesBefore = manager.getDevicesByClass('teste').length;
        expectError(await call('POST', '/', BODY), 200);
        assert.equal(manager.getDevicesByClass('teste').length, devicesBefore);
        assert.equal(published.length, before);
    } finally {
        await release(busy);
    }
    // The process stayed up: the next registration on a free port works.
    portRange(wsPort);
    const r = await call('POST', '/', BODY);
    assert.equal(r.status, 200, JSON.stringify(r.json));
    assert.equal((await call('DELETE', `/${r.json.handle}`)).status, 200);
    assert.equal(await listening(wsPort), false);
});

test('ponto de entrada local: a listagem 2.0 abre; o descadastro fecha as duas portas', async () => {
    const devPort = await freePort();
    const localPort = await freePort();
    portRange(devPort);
    const r = await call('POST', '/', BODY);
    assert.equal(r.status, 200, JSON.stringify(r.json));
    const handle: string = r.json.handle;

    portRange(localPort);
    const list = await call('GET', '/devices/teste');
    assert.equal(list.status, 200, JSON.stringify(list.json));
    const mine = list.json.devices.find((d: { handle: string }) => d.handle === handle);
    assert.equal(mine.url, `ws://localhost:${localPort}`);
    assert.equal(await listening(localPort), true);
    // A repeated listing reuses the same entry point.
    const again = await call('GET', '/devices/teste');
    assert.equal(again.json.devices.find((d: { handle: string }) => d.handle === handle).url, mine.url);

    assert.equal((await call('DELETE', `/${handle}`)).status, 200);
    assert.equal(await listening(devPort), false, 'porta do dispositivo');
    assert.equal(await listening(localPort), false, 'porta do ponto de entrada local');
});

test('listagens simultaneas abrem um ponto de entrada local so', async () => {
    const devPort = await freePort();
    portRange(devPort);
    const r = await call('POST', '/', BODY);
    assert.equal(r.status, 200, JSON.stringify(r.json));
    const handle: string = r.json.handle;

    const p = await freePortPair();
    // Without the lock, the second request would open the other port.
    portRange(p, p + 1);
    const [a, b] = await Promise.all([
        call('GET', '/devices/teste'),
        call('GET', '/devices/teste'),
    ]);
    assert.equal(a.status, 200, JSON.stringify(a.json));
    assert.equal(b.status, 200, JSON.stringify(b.json));
    const urlA: string = a.json.devices.find((d: { handle: string }) => d.handle === handle).url;
    const urlB: string = b.json.devices.find((d: { handle: string }) => d.handle === handle).url;
    assert.equal(urlA, urlB);
    const other = portOfUrl(urlA) === p ? p + 1 : p;
    assert.equal(await listening(other), false, 'nenhum segundo servidor escutando');

    assert.equal((await call('DELETE', `/${handle}`)).status, 200);
    assert.equal(await listening(portOfUrl(urlA)), false);
});

test('a rota escolhe o codigo, nao o X-TV30-API-Version: /tv3 lista com url tambem com 100.0', async () => {
    const devPort = await freePort();
    const localPort = await freePort();
    portRange(devPort);
    const r = await call('POST', '/', BODY);
    assert.equal(r.status, 200, JSON.stringify(r.json));
    const handle: string = r.json.handle;
    portRange(localPort);

    // Public path with the header of 100.0: the code of 2.0 (C.6.15.5, with
    // url).
    const withUrl = await call('GET', '/devices/teste', undefined, V100);
    assert.equal(withUrl.status, 200, JSON.stringify(withUrl.json));
    assert.equal(withUrl.json.devices.find((d: { handle: string }) => d.handle === handle).url, `ws://localhost:${localPort}`);

    // There are no routes by handle.
    for (const m of ['GET', 'DELETE']) expectError(await call(m, `/device/${handle}`, undefined, V100), 100);

    assert.equal((await call('DELETE', `/${handle}`)).status, 200);
    assert.equal(await listening(localPort), false);
});

// Self-signed certificate like the one the edge generates
// (infra/edgegateway/tls-init.sh); without openssl, undefined.
function selfSignedCert(): string | undefined {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tv30-ws-tls-'));
    try {
        execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1', '-subj', '/CN=localhost',
            '-addext', 'subjectAltName=DNS:localhost,IP:127.0.0.1', '-keyout', path.join(dir, 'key.pem'),
            '-out', path.join(dir, 'cert.pem')], { stdio: 'ignore' });
        return dir;
    } catch {
        fs.rmSync(dir, { recursive: true, force: true });
        return undefined;
    }
}
function connects(url: string, ca?: Buffer): Promise<WebSocket> {
    return new Promise((resolve, reject) => {
        const ws = new WebSocket(url, ca ? { ca } : {});
        ws.once('open', () => resolve(ws));
        ws.once('error', reject);
    });
}
const closed = (ws: WebSocket) => new Promise<void>(resolve => {
    if (ws.readyState === WebSocket.CLOSED) {
        resolve();
    } else {
        ws.once('close', () => resolve());
    }
});

test('com o certificado do receptor: registro em wss:// (C.6.15.2); ponto de entrada local em ws:// (C.6.15.5)', async (t) => {
    const dir = selfSignedCert();
    if (!dir) {
        t.skip('openssl indisponivel para gerar o certificado de teste');
        return;
    }
    const saved = { dir: process.env.TV30_TLS_DIR, flag: process.env.TV3WS_WS_TLS };
    process.env.TV30_TLS_DIR = dir;
    delete process.env.TV3WS_WS_TLS;
    tls._resetTlsCache();
    const cert = fs.readFileSync(path.join(dir, 'cert.pem'));
    try {
        const devPort = await freePort();
        portRange(devPort);
        const r = await call('POST', '/', BODY);
        assert.equal(r.status, 200, JSON.stringify(r.json));
        const handle: string = r.json.handle;
        assert.equal(r.json.url, `wss://localhost:${devPort}`);

        const localPort = await freePort();
        portRange(localPort);
        const list = await call('GET', '/devices/teste');
        assert.equal(list.json.devices.find((d: { handle: string }) => d.handle === handle).url, `ws://localhost:${localPort}`);
        (await connects(`ws://localhost:${localPort}`)).close();

        // The device that trusts the serverCert connects to the wss:// of the
        // registration.
        const device = await connects(r.json.url, cert);
        assert.equal((await call('DELETE', `/${handle}`)).status, 200);
        await closed(device);

        // TV3WS_WS_TLS=false applies only to the entry point of the remote
        // device.
        process.env.TV3WS_WS_TLS = 'false';
        portRange(devPort);
        const plain = await call('POST', '/', BODY);
        assert.equal(plain.json.url, `ws://localhost:${devPort}`);
        assert.equal((await call('DELETE', `/${plain.json.handle}`)).status, 200);
    } finally {
        if (saved.dir === undefined) {
            delete process.env.TV30_TLS_DIR;
        } else {
            process.env.TV30_TLS_DIR = saved.dir;
        }
        process.env.TV3WS_WS_TLS = saved.flag ?? 'false';
        tls._resetTlsCache();
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

after(async () => {
    // Devices left by a failed test: deregistration closes the ports and the
    // process can exit.
    for (const d of manager.getDevicesByClass('teste')) {
        await manager.removeRemoteDevice(d.getHandle());
    }
});

test('C.6.15.2 (2.0): corpo que nao e objeto JSON da 101; campo ausente 105; valor invalido 101; supportedTypes vazio aceito', async () => {
    for (const route of ['/', '/handle-qualquer']) {
        expectError(await call('POST', route, []), 101);
        expectError(await call('POST', route, {}), 105);
        expectError(await call('POST', route, { deviceClass: 'a' }), 105);
        expectError(await call('POST', route, { deviceClass: '', supportedTypes: [] }), 101);
        expectError(await call('POST', route, { deviceClass: 'a', supportedTypes: 'x' }), 101);
        expectError(await call('POST', route, { deviceClass: 'a', supportedTypes: ['a', 1] }), 101);
    }
    const r = await call('POST', '/', { deviceClass: 'qualquer-classe', supportedTypes: [] });
    assert.equal(r.status, 200, JSON.stringify(r.json));
    assert.equal((await call('DELETE', `/${r.json.handle}`)).status, 200);
});

test('C.6.15.2 (2.0): atualizacao troca classe e tipos e move o registro de classe; handle inexistente da 305', async () => {
    const devPort = await freePort();
    portRange(devPort);
    const r = await call('POST', '/', BODY);
    assert.equal(r.status, 200, JSON.stringify(r.json));
    const handle: string = r.json.handle;

    const u = await call('POST', `/${handle}`, { deviceClass: 'outra', supportedTypes: ['wind'] });
    assert.equal(u.status, 200, JSON.stringify(u.json));
    assert.deepEqual(u.json, { handle });
    const device = manager.getDeviceByHandle(handle)!;
    assert.equal(device.getClass(), 'outra');
    assert.deepEqual(device.getSupportedTypes(), ['wind']);
    assert.deepEqual(manager.getDevicesByClass('teste').map(d => d.getHandle()), []);
    assert.deepEqual(manager.getDevicesByClass('outra').map(d => d.getHandle()), [handle]);
    assert.equal((store.get(`remote-device:${handle}`) as Record<string, string>).deviceClass, 'outra');
    assert.equal(await listening(devPort), true, 'a porta do dispositivo continua');

    expectError(await call('POST', '/nao-existe', BODY), 305);
    assert.equal((await call('DELETE', `/${handle}`)).status, 200);
});

test('C.6.15.2 (2.0): sem identidade do cliente, 107; com ela, guardada em registeredBy no dispositivo e na projecao', async () => {
    expectError(await call('POST', '/', BODY, {}), 107);
    const devPort = await freePort();
    portRange(devPort);
    const r = await call('POST', '/', BODY);
    assert.equal(r.status, 200, JSON.stringify(r.json));
    assert.equal(manager.getDeviceByHandle(r.json.handle)!.registeredBy, 'dispositivo-1');
    assert.equal((store.get(`remote-device:${r.json.handle}`) as Record<string, string>).registeredBy, 'dispositivo-1');
    assert.equal((await call('DELETE', `/${r.json.handle}`)).status, 200);
});

test('2.0 (C.4.4): bloqueio do cliente e fim da aplicacao associada removem os registros que eles fizeram', async () => {
    const devPort = await freePort();
    portRange(devPort);
    const blocked = await call('POST', '/', BODY);
    const otherPort = await freePort();
    portRange(otherPort);
    const other = await call('POST', '/', BODY, { 'X-TV30-Client-Class': 'nonLocal', 'X-TV30-Client-Id': 'dispositivo-2' });
    assert.equal(other.status, 200, JSON.stringify(other.json));

    deliver('aop/access-panel/client-blocked', 'dispositivo-1');
    await waitForCondition(() => manager.getDeviceByHandle(blocked.json.handle) === undefined);
    assert.equal(await listening(devPort), false, 'porta do registro removido fechada');
    assert.ok(manager.getDeviceByHandle(other.json.handle), 'registro de outro cliente continua');

    deliver('aop/application-lifecycle-manager/application-state',
        JSON.stringify({ serviceContextId: 's', appId: 'a', origin: 'http://a', state: 'ended' }));
    assert.ok(manager.getDeviceByHandle(other.json.handle), 'fim de aplicacao nao remove registro de cliente nao local');
    assert.equal((await call('DELETE', `/${other.json.handle}`)).status, 200);
});

test('2.0 (C.4.4): registro do associado tem a identidade da aplicacao em execucao e sai no fim dela', async () => {
    const app = { serviceContextId: 'urn:tv30:service:a', appId: 'app-a', origin: 'http://app-a' };
    const STATE = 'aop/application-lifecycle-manager/application-state';
    // The lifecycle manager writes session:current-app before announcing.
    store.set('session:current-app', { ...app });
    deliver(STATE, JSON.stringify({ ...app, state: 'started' }));
    const devPort = await freePort();
    portRange(devPort);
    const r = await call('POST', '/', BODY, { 'X-TV30-Client-Class': 'associated' });
    assert.equal(r.status, 200, JSON.stringify(r.json));
    assert.equal(manager.getDeviceByHandle(r.json.handle)!.registeredBy, 'urn:tv30:service:a/app-a');
    store.delete('session:current-app');
    deliver(STATE, JSON.stringify({ ...app, state: 'ended' }));
    await waitForCondition(() => manager.getDeviceByHandle(r.json.handle) === undefined);
    expectError(await call('POST', '/', BODY, { 'X-TV30-Client-Class': 'associated' }), 107);
});

test('mensagem do dispositivo que nao e JSON ou nao tem a forma esperada e descartada, sem derrubar o processo; a seguinte e tratada', async () => {
    const devPort = await freePort();
    portRange(devPort);
    const r = await call('POST', '/', BODY);
    assert.equal(r.status, 200, JSON.stringify(r.json));
    const handle = r.json.handle;
    const device = manager.getDeviceByHandle(handle)!;
    device.setNode({ id: 'n', type: 'media', mimeType: 'light', device: handle }, NODE_APP);
    const ws = await connects(r.json.url);
    ws.send('{"transition": ');
    ws.send('{"outra": 1}');
    ws.send('nao e json');
    const transition = { nodeId: 'n', appId: NODE_APP.appId, eventType: 'presentation', transition: 'starts' };
    ws.send(JSON.stringify(transition));
    const notified = () => published.some(([t, m]) => t === `${NODE_APP_DOC}/n/presentationEvent/eventNotification` && m === 'starts');
    await waitForCondition(notified);
    ws.close();
    await waitForCondition(() => manager.getDeviceByHandle(handle) === undefined);
});

test('interfaces do no que nao sao JSON ou nao sao lista: descartadas, sem derrubar o processo', async () => {
    const devPort = await freePort();
    portRange(devPort);
    const r = await call('POST', '/', BODY);
    assert.equal(r.status, 200, JSON.stringify(r.json));
    const device = manager.getDeviceByHandle(r.json.handle)!;
    device.setNode({ id: 'n', type: 'media', mimeType: 'light', device: r.json.handle }, NODE_APP);
    assert.doesNotThrow(() => deliver(`${NODE_APP_DOC}/n/interfaces`, '[{"id": '));
    assert.doesNotThrow(() => deliver(`${NODE_APP_DOC}/n/interfaces`, '{}'));
    assert.equal((await call('DELETE', `/${r.json.handle}`)).status, 200);
});

test('no desassociado do dispositivo: os tratadores dos topicos do no sao removidos, tambem o de propriedade cujo valor nao chegou', async () => {
    const devPort = await freePort();
    portRange(devPort);
    const r = await call('POST', '/', BODY);
    assert.equal(r.status, 200, JSON.stringify(r.json));
    const device = manager.getDeviceByHandle(r.json.handle)!;
    const prefix = `${NODE_APP_DOC}/m`;
    device.setNode({ id: 'm', type: 'media', mimeType: 'light', device: r.json.handle }, NODE_APP);
    const interfaces = [{ id: 'p', type: 'property' }, { id: 'q', type: 'property' }];
    deliver(`${prefix}/interfaces`, JSON.stringify(interfaces));
    assert.ok(topicHandlers.has(`${prefix}/p/attributionEvent/value`));
    deliver(`${prefix}/p/attributionEvent/value`, '1');
    assert.equal(topicHandlers.has(`${prefix}/p/attributionEvent/value`), false, 'valor recebido: tratador removido');
    device.removeNode();
    const left = [...topicHandlers.keys()].filter(t => t.startsWith(`${prefix}/`));
    assert.deepEqual(left, []);
    assert.equal((await call('DELETE', `/${r.json.handle}`)).status, 200);
});

test('nos do documento lidos de app:doc-nodes no inicio da aplicacao, ligados ao dispositivo que nomeiam, sem os do dispositivo base; liberados no fim dela, nao no de outra', async () => {
    const devPort = await freePort();
    portRange(devPort);
    const r = await call('POST', '/', BODY);
    assert.equal(r.status, 200, JSON.stringify(r.json));
    const handle = r.json.handle;
    const nodes = [
        { id: 'ctx', type: 'context' },
        { id: 'ctx.painel', type: 'media', mimeType: 'light', src: 'media/painel.svg' },
        { id: 'ctx.efeito', type: 'media', mimeType: 'light', device: handle },
        { id: 'ctx.video', type: 'media', mimeType: 'video/mp4', device: handle },
    ];
    store.set(`app:doc-nodes:${NODE_APP.serviceContextId}`, { [NODE_APP.appId]: JSON.stringify(nodes) });
    const STATE = 'aop/application-lifecycle-manager/application-state';
    deliver(STATE, JSON.stringify({ ...NODE_APP, origin: 'http://app-n', state: 'started' }));
    const prefix = `${NODE_APP_DOC}/ctx/efeito`;
    await waitForCondition(() => topicHandlers.has(`${prefix}/preparationEvent/actionNotification`));
    assert.equal(topicHandlers.has(`${NODE_APP_DOC}/ctx/video/interfaces`), false, 'tipo nao suportado: no nao ligado');
    assert.equal(topicHandlers.has(`${NODE_APP_DOC}/ctx/painel/interfaces`), false, 'no do dispositivo base: nao ligado');
    assert.deepEqual(manager.getDeviceByHandle(handle)!.getNodeApplication(), NODE_APP);

    const ws = await connects(r.json.url);
    const received = new Promise<string>(resolve => ws.once('message', data => resolve(data.toString())));
    deliver(`${prefix}/preparationEvent/actionNotification`, 'start');
    assert.deepEqual(JSON.parse(await received), { nodeId: 'ctx.efeito', appId: NODE_APP.appId, type: 'light' });

    deliver(STATE, JSON.stringify({ serviceContextId: 'urn:tv30:service:outro', appId: 'outra', origin: 'http://outra', state: 'ended' }));
    assert.ok(topicHandlers.has(`${prefix}/preparationEvent/actionNotification`), 'fim de outra aplicacao nao libera o no');
    deliver(STATE, JSON.stringify({ ...NODE_APP, origin: 'http://app-n', state: 'ended' }));
    await waitForCondition(() => manager.getDeviceByHandle(handle)!.getNodeApplication() === undefined);
    assert.equal([...topicHandlers.keys()].some(t => t.startsWith(`${prefix}/`)), false);
    store.delete(`app:doc-nodes:${NODE_APP.serviceContextId}`);
    ws.close();
    await waitForCondition(() => manager.getDeviceByHandle(handle) === undefined);
});

async function waitForCondition(condition: () => boolean, timeoutMs = 2000): Promise<void> {
    const start = Date.now();
    while (!condition()) {
        assert.ok(Date.now() - start < timeoutMs, 'condition not reached in time');
        await new Promise((resolve) => setTimeout(resolve, 10));
    }
}

test('classe sensory-effect: aviso ao gestor no registro, na conexao e no descadastro; repasse nos dois sentidos', async () => {
    const devPort = await freePort();
    portRange(devPort);
    published.length = 0;
    const r = await call('POST', '/', { deviceClass: 'sensory-effect', supportedTypes: ['WindType'] });
    assert.equal(r.status, 200, JSON.stringify(r.json));
    const handle: string = r.json.handle;
    const notice = (event: string, connected: boolean) => [`${RELAY_ROOT}/registry`, JSON.stringify({ event, handle, apiVersion: '2.0', connected })];
    assert.deepEqual(published, [notice('registered', false)]);

    const ws = new WebSocket(r.json.url);
    const received: string[] = [];
    ws.on('message', (m) => received.push(m.toString()));
    await new Promise<void>((resolve, reject) => {
        ws.once('open', () => resolve());
        ws.once('error', reject);
    });
    await waitFor(() => published.length === 2);
    assert.deepEqual(published[1], notice('updated', true));

    // Table A.44 goes to the manager; what is not a JSON object does not.
    const capabilities = JSON.stringify({ type: 'WindType', capabilities: [{ name: 'location', value: 'center' }] });
    ws.send(capabilities);
    ws.send('[1]');
    ws.send('nao e json');
    await waitFor(() => published.some(([t]) => t.endsWith('/from-device')));
    await new Promise(res => setTimeout(res, 50));
    assert.deepEqual(published.filter(([t]) => t.endsWith('/from-device')), [[`${RELAY_ROOT}/${handle}/from-device`, capabilities]]);

    // Table A.43, from the manager to the device.
    const request = JSON.stringify({ type: 'WindType', capabilities: [{ name: 'location' }] });
    deliver(`${RELAY_ROOT}/${handle}/to-device`, request);
    await waitFor(() => received.length === 1);
    assert.deepEqual(received, [request]);

    assert.equal((await call('DELETE', `/${handle}`)).status, 200);
    assert.deepEqual(published[published.length - 1], notice('cancelled', false));
    assert.equal(topicHandlers.has(`${RELAY_ROOT}/${handle}/to-device`), false, 'o repasse ao dispositivo termina com o registro');
    ws.close();

    await manager.clearStoredRegistry();
    assert.deepEqual(published[published.length - 1], [`${RELAY_ROOT}/registry`, JSON.stringify({ event: 'cleared', apiVersion: '2.0' })]);
});
