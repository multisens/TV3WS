// Remote device communication APIs, version 100.0 (ABNT NBR 25608, C.6.15
// (proposal v2)),
// through the whole app.ts and the entry server, with redis-client and
// mqtt-client replaced by test doubles.
import { test, before, after, beforeEach } from 'node:test';

import assert from 'node:assert/strict';
import Module from 'module';
import path from 'path';
import { AddressInfo } from 'net';
import { Server } from 'http';
import { WebSocket } from 'ws';
import { createFakeRedis } from './helpers/fake-redis';
import type Registry from '../src/v100.0/modules/remote-device/registry';
import { createFakeMqtt, TOPICS } from './helpers/fake-mqtt';

// A device of the listing (Table C.80).
type ListedDevice = { deviceId: string; url: string; supportedTypes: string[] };

// The fields of the responses of C.6.15 the cases read; a field the response
// lacks reads as undefined and fails the assertion.
type ReplyBody = {
    error: number;
    description: string;
    handle: string;
    url: string;
    sequence: number;
    devices: ListedDevice[];
};

type Reply = { status: number; apiVersion: string | null; json: ReplyBody };

const PING_INTERVAL_MS = 100;
const STATE_TOPIC = 'aop/application-lifecycle-manager/application-state';
const APP_A = { serviceContextId: 'urn:tv30:service:a', appId: 'app-a', origin: 'http://app-a.apps.localhost:8080' };
const APP_B = { serviceContextId: 'urn:tv30:service:b', appId: 'app-b', origin: 'http://app-b.apps.localhost:8080' };

// Writes session:current-app and publishes the change of state of the
// application, as the Application Lifecycle Manager does
const CURRENT_APP_KEY = 'session:current-app';

const VALID_BODY = { deviceClass: 'c', supportedTypes: ['t'] };

// Class and identity of the client, as the edge writes them for the device
// that registers itself.
const DEVICE_CLIENT = { 'X-TV30-Client-Class': 'nonLocal', 'X-TV30-Client-Id': 'dispositivo-1' };

const STAND_ALONE = { 'X-TV30-Client-Class': 'standAlone', 'X-TV30-Client-Id': 'cliente-1' };
const OTHER_STAND_ALONE = { 'X-TV30-Client-Class': 'standAlone', 'X-TV30-Client-Id': 'cliente-2' };
const ASSOCIATED = { 'X-TV30-Client-Class': 'associated' };

// read when the modules load
process.env.TV3WS_WS_TLS = 'false';

process.env.SERVER_URL = 'localhost';
process.env.WS_PORT_MIN = '46800';
process.env.WS_PORT_MAX = '46899';
process.env.LISTEN_ATTEMPTS = '10';
process.env.MAX_REGISTRATIONS = '3';
process.env.MAX_SESSIONS_PER_DEVICE = '2';
process.env.SESSION_SUSPENSION_MS = '200';
process.env.PING_INTERVAL_MS = '100';
const fake = createFakeRedis();
const mqtt = createFakeMqtt();
stub('redis-client', { default: fake.redis });

stub('mqtt-client', { default: mqtt.mqttClient, TOPICS, client: mqtt.client });

/* eslint-disable @typescript-eslint/no-var-requires */

const app = require('../src/app').default;
const { startEntryServer, stopEntryServer, entryPointUrl, localEntryPointUrl } = require('../src/v100.0/modules/remote-device/entry-server');
const { registries } = require('../src/v100.0/modules/remote-device/manager');
const { startNotificationServer, stopNotificationServer } = require('../src/v100.0/modules/notifications/server');

const { startProjection } = require('../src/v100.0/modules/remote-device/projection');
/* eslint-enable @typescript-eslint/no-var-requires */

let server: Server;
let base = '';

before(async () => {
    server = await new Promise<Server>((resolve) => {
        const s = app.listen(0, '127.0.0.1', () => resolve(s));
    });
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    await startEntryServer();
    await startNotificationServer();
    await startProjection();
    await startApplication(APP_A);
});

after(async () => {
    await stopEntryServer();
    await stopNotificationServer();
    await new Promise<void>((resolve) => server.close(() => resolve()));
});

beforeEach(() => {
    registries.clear();
});

// Messages and close code of each socket, recorded from its creation, so
// that nothing sent right after the upgrade is missed
const received = new WeakMap<WebSocket, unknown[]>();

const closed = new WeakMap<WebSocket, Promise<number>>();

test('rotas fora da 100.0 dão 100, com API-Version 100.0 e sem o prefixo na descrição', async () => {
    expectError(await call('GET', v100('/device/x')), 100);
    expectError(await call('DELETE', v100('/device/x')), 100);
    const r = await call('GET', '/v100.0/tv3/nao-existe');
    expectError(r, 100);
    assert.equal(r.json.description.includes('/v100.0'), false, r.json.description);
});

test('JSON malformado: 101 com API-Version 100.0', async () => {
    expectError(await call('POST', v100(''), undefined, '{bad'), 101);
});

test('validação do corpo nas duas rotas POST (Seção 2.5)', async () => {
    const cases: [unknown, number, string][] = [
        [undefined, 101, 'message body'],
        [[], 101, 'message body'],
        [{}, 105, 'deviceClass, supportedTypes'],
        [{ deviceClass: 'a' }, 105, 'supportedTypes'],
        [{ deviceClass: 1 }, 105, 'supportedTypes'],
        [{ deviceClass: null, supportedTypes: [] }, 101, 'deviceClass'],
        [{ deviceClass: '', supportedTypes: [] }, 101, 'deviceClass'],
        [{ deviceClass: 'a', supportedTypes: 'x' }, 101, 'supportedTypes'],
        [{ deviceClass: 'a', supportedTypes: ['a', 1] }, 101, 'supportedTypes'],
    ];
    for (const route of [v100(''), v100('/h1')]) {
        for (const [body, code, detail] of cases) {
            const r = await call('POST', route, body);
            expectError(r, code);
            assert.ok(r.json.description.endsWith(detail), `${route} ${JSON.stringify(body)}: ${r.json.description}`);
        }
    }
    const accepted = await call('POST', v100(''), { deviceClass: 'a', supportedTypes: [] });
    assert.equal(accepted.status, 200, JSON.stringify(accepted.json));
});

test('sem o prefixo, a rota continua na 2.0', async () => {
    const r = await call('POST', '/tv3/remote-device', {});
    assert.equal(r.status, 404);
    assert.equal(r.json.error, 105);
    assert.equal(r.apiVersion, '2.0');
});

test('registro, atualização e cancelamento (C.6.15.2, C.6.15.3)', async () => {
    const reg = await register();
    assert.match(reg.url, /^ws:\/\/localhost:\d+\/rd\/[A-Za-z0-9_-]+$/);

    const updated = await call('POST', v100(`/${reg.handle}`), { deviceClass: 'd', supportedTypes: [] });
    assert.equal(updated.status, 200);
    assert.deepEqual(updated.json, { handle: reg.handle });
    expectError(await call('POST', v100('/nao-existe'), VALID_BODY), 305);

    const removed = await call('DELETE', v100(`/${reg.handle}`));
    assert.equal(removed.status, 200);
    assert.deepEqual(removed.json, {});
    expectError(await call('DELETE', v100(`/${reg.handle}`)), 305);
});

test('ponto de entrada: 404 para token inventado, outro caminho e registro removido', async () => {
    const reg = await register();
    assert.equal(await connect(reg.url.replace(/[^/]+$/, 'inventado')), 404);
    assert.equal(await connect(reg.url.replace('/rd/', '/xx/')), 404);
    await call('DELETE', v100(`/${reg.handle}`));
    assert.equal(await connect(reg.url), 404);
});

test('ciclo de vida: conecta, cai e reconecta; a segunda conexão substitui a primeira (Figura C.X1)', async () => {
    const reg = await register();
    assert.equal(isConnected(reg.handle), false);

    const first = await open(reg.url);
    await waitFor(() => isConnected(reg.handle));
    first.close();
    await waitFor(() => !isConnected(reg.handle));

    const second = await open(reg.url);
    await waitFor(() => isConnected(reg.handle));
    const secondClosed = new Promise((resolve) => second.on('close', resolve));
    const third = await open(reg.url);
    await secondClosed;
    assert.equal(isConnected(reg.handle), true);

    const thirdClosed = new Promise((resolve) => third.on('close', resolve));
    await call('DELETE', v100(`/${reg.handle}`));
    await thirdClosed;
});

test('limite: descarta o registro desconectado há mais tempo; 200 com todos conectados (C.6.15.2)', async () => {
    const oldest = await register();
    const connected = await register();
    const ws = await open(connected.url);
    await waitFor(() => isConnected(connected.handle));
    const newest = await register();

    await register();
    assert.equal(registries.getRegistryByHandle(oldest.handle), undefined);
    assert.equal(await connect(oldest.url), 404);
    assert.notEqual(registries.getRegistryByHandle(newest.handle), undefined);

    registries.clear();
    const sockets: WebSocket[] = [];
    for (let i = 0; i < 3; i++) {
        const reg = await register();
        sockets.push(await open(reg.url));
        await waitFor(() => isConnected(reg.handle));
    }
    expectError(await call('POST', v100(''), VALID_BODY), 200);
    assert.equal(registries.size(), 3);
    ws.close();
});

test('keep-alive: a conexão que não responde ao ping é encerrada; a que responde continua (C.6.15.1)', async () => {
    const responsive = await register();
    const silent = await register();
    const ok = await open(responsive.url);
    await open(silent.url, { autoPong: false });
    await waitFor(() => isConnected(responsive.handle) && isConnected(silent.handle));

    await waitFor(() => !isConnected(silent.handle), PING_INTERVAL_MS * 5);
    assert.equal(isConnected(responsive.handle), true);
    assert.equal(ok.readyState, WebSocket.OPEN);
});

test('listagem: 107 sem a classe de cliente local repassada pela borda (C.6.15.5)', async () => {
    expectError(await call('GET', v100('/devices/c')), 107);
    const noId = await fetch(`${base}${v100('/devices/c')}`, { headers: { 'X-TV30-Client-Class': 'standAlone' } });
    assert.equal((await noId.json()).error, 107);
    const other = await fetch(`${base}${v100('/devices/c')}`, { headers: { 'X-TV30-Client-Class': 'nonLocal', 'X-TV30-Client-Id': 'x' } });
    assert.equal((await other.json()).error, 107);
});

test('sequence por classe: sobe a cada available e unavailable, não na troca de conexão (Tabela C.X5)', async () => {
    const sequence = (deviceClass: string) => registries.getSequence(deviceClass);
    const start = sequence('c');
    assert.equal(sequence('classe-sem-eventos'), 0);

    const reg = await register();
    assert.equal(sequence('c'), start);

    const first = await open(reg.url);
    await waitFor(() => isConnected(reg.handle));
    assert.equal(sequence('c'), start + 1);

    const firstClosed = new Promise((resolve) => first.on('close', resolve));
    const second = await open(reg.url);
    await firstClosed;
    assert.equal(sequence('c'), start + 1);

    const moved = await call('POST', v100(`/${reg.handle}`), { deviceClass: 'd', supportedTypes: [] });
    assert.equal(moved.status, 200);
    assert.equal(sequence('c'), start + 2);
    const startD = sequence('d');

    second.close();
    await waitFor(() => !isConnected(reg.handle));
    assert.equal(sequence('d'), startD + 1);

    const third = await open(reg.url);
    await waitFor(() => isConnected(reg.handle));
    const thirdClosed = new Promise((resolve) => third.on('close', resolve));
    await call('DELETE', v100(`/${reg.handle}`));
    await thirdClosed;
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.equal(sequence('d'), startD + 3);
});

test('servidores de entrada: cada um aceita só o seu tipo de token; local é ws:// em outra porta', async () => {
    const reg = await register();
    const registry = registries.getRegistryByHandle(reg.handle);
    const localUrl = localEntryPointUrl(registries.addLocalEntryPoint(registry, 'cli', 'standAlone'));
    assert.match(localUrl, /^ws:\/\/localhost:\d+\/rd\/[A-Za-z0-9_-]+$/);
    const devicePort = new URL(reg.url).port;
    const localPort = new URL(localUrl).port;
    assert.notEqual(devicePort, localPort);

    const deviceTokenOnLocal = reg.url.replace(`:${devicePort}/`, `:${localPort}/`);
    assert.equal(await connect(deviceTokenOnLocal), 404);
    const localTokenOnDevice = localUrl.replace(`:${localPort}/`, `:${devicePort}/`);
    assert.equal(await connect(localTokenOnDevice), 404);
});

test('sessão: forma na conexão local; o dispositivo recebe sessionOpened, sem evento (Tabela C.X3)', async () => {
    const { registry, deviceInbox } = await connectedDevice();
    const before = registries.getSequence('c');
    await open(localUrlOf(registry, 'sa', 'standAlone'));
    await waitFor(() => deviceInbox.length === 1);
    const sessionId = registry.getSession('sa')?.sessionId;
    assert.ok(sessionId);
    assert.deepEqual(deviceInbox, [{ event: 'sessionOpened', sessionId, clientType: 'standAlone' }]);
    assert.equal(registries.getSequence('c'), before);
});

test('sessão: associado e stand-alone ao mesmo tempo, cada um com o seu sessionId; acima do limite, sessionLimitReached (4001)', async () => {
    const { registry, deviceInbox } = await connectedDevice();
    await open(localUrlOf(registry, 'sa', 'standAlone'));
    await open(localUrlOf(registry, 'associated', 'associated'));
    await waitFor(() => deviceInbox.length === 2);
    const standAloneId = registry.getSession('sa')?.sessionId;
    const associatedId = registry.getSession('associated')?.sessionId;
    assert.ok(standAloneId && associatedId);
    assert.notEqual(standAloneId, associatedId);
    assert.deepEqual(deviceInbox, [
        { event: 'sessionOpened', sessionId: standAloneId, clientType: 'standAlone' },
        { event: 'sessionOpened', sessionId: associatedId, clientType: 'associated' },
    ]);

    const refused = await open(localUrlOf(registry, 'sa2', 'standAlone'));
    const messages = inbox(refused);
    assert.equal(await closeCode(refused), 4001);
    assert.deepEqual(messages, [{ event: 'sessionRefused', reason: 'sessionLimitReached' }]);
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.equal(deviceInbox.length, 2);
    assert.equal(registry.sessionCount(), 2);
});

test('sessão: dispositivo desconectado recusa com deviceUnavailable (4002)', async () => {
    const reg = await register();
    const registry = registries.getRegistryByHandle(reg.handle);
    const ws = await open(localUrlOf(registry, 'sa', 'standAlone'));
    const messages = inbox(ws);
    assert.equal(await closeCode(ws), 4002);
    assert.deepEqual(messages, [{ event: 'sessionRefused', reason: 'deviceUnavailable' }]);
    assert.equal(registry.hasSessions(), false);
});

test('sessão: nova conexão do mesmo cliente substitui a anterior, com o mesmo sessionId, fora do limite e sem mensagem ao dispositivo', async () => {
    const { registry, deviceInbox } = await connectedDevice();
    await open(localUrlOf(registry, 'other', 'associated'));
    const url = localUrlOf(registry, 'sa', 'standAlone');
    const first = await open(url);
    await waitFor(() => deviceInbox.length === 2);
    const sessionId = registry.getSession('sa')?.sessionId;
    const firstClosed = closeCode(first);
    const second = await open(url);
    await firstClosed;
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.equal(registry.getSession('sa')?.sessionId, sessionId);
    assert.equal(deviceInbox.length, 2);
    assert.equal(second.readyState, WebSocket.OPEN);
});

test('sessão: nova conexão do dispositivo mantém as sessões, sem mensagem a ninguém', async () => {
    const reg = await register();
    const registry = registries.getRegistryByHandle(reg.handle);
    await open(reg.url);
    await waitFor(() => isConnected(reg.handle));
    const client = await open(localUrlOf(registry, 'sa', 'standAlone'));
    await waitFor(() => registry.hasSessions());
    const sessionId = registry.getSession('sa')?.sessionId;

    const replacement = await open(reg.url);
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.deepEqual(inbox(replacement), []);
    assert.deepEqual(inbox(client), []);
    assert.equal(registry.getSession('sa')?.sessionId, sessionId);

    client.send(JSON.stringify({ ping: 1 }));
    await waitFor(() => inbox(replacement).length === 1);
    assert.deepEqual(inbox(replacement), [{ sessionId, message: { ping: 1 } }]);
});

test('envelope: a mensagem do cliente chega ao dispositivo com o sessionId; a do dispositivo volta sem envelope (Tabela C.X2)', async () => {
    const { registry, device, deviceInbox } = await connectedDevice();
    const client = await open(localUrlOf(registry, 'sa', 'standAlone'));
    await waitFor(() => deviceInbox.length === 1);
    const sessionId = registry.getSession('sa')?.sessionId;

    client.send(JSON.stringify({ type: 'video', capabilities: [{ name: 'state' }] }));
    await waitFor(() => deviceInbox.length === 2);
    assert.deepEqual(deviceInbox[1], { sessionId, message: { type: 'video', capabilities: [{ name: 'state' }] } });

    device.send(JSON.stringify({ sessionId, message: { type: 'video', capabilities: [{ name: 'state', value: 'idle' }] } }));
    await waitFor(() => inbox(client).length === 1);
    assert.deepEqual(inbox(client)[0], { type: 'video', capabilities: [{ name: 'state', value: 'idle' }] });
});

test('envelope: com sessionId vai só àquela sessão; sem ele, a todas; sessionId desconhecido e mensagem de controle não vão a ninguém', async () => {
    const { registry, device, deviceInbox } = await connectedDevice();
    const first = await open(localUrlOf(registry, 'sa', 'standAlone'));
    const second = await open(localUrlOf(registry, 'associated', 'associated'));
    await waitFor(() => deviceInbox.length === 2);
    const firstId = registry.getSession('sa')?.sessionId;

    device.send(JSON.stringify({ sessionId: firstId, message: 'só o primeiro' }));
    device.send(JSON.stringify({ sessionId: 'inexistente', message: 'ninguém' }));
    device.send(JSON.stringify({ event: 'closeSession', sessionId: 'inexistente' }));
    device.send(JSON.stringify({ message: 'todos' }));
    await waitFor(() => inbox(second).length === 1);
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.deepEqual(inbox(first), ['só o primeiro', 'todos']);
    assert.deepEqual(inbox(second), ['todos']);
});

test('envelope: mensagem binária ou que não é JSON é descartada, do cliente e do dispositivo', async () => {
    const { registry, device, deviceInbox } = await connectedDevice();
    const client = await open(localUrlOf(registry, 'sa', 'standAlone'));
    await waitFor(() => deviceInbox.length === 1);

    client.send(Buffer.from([1, 2, 3]), { binary: true });
    client.send('não é JSON');
    device.send(Buffer.from([1, 2, 3]), { binary: true });
    device.send('não é JSON');
    device.send(JSON.stringify(['não é objeto']));
    device.send(JSON.stringify({ sessionId: 7, message: 'sessionId não é texto' }));
    device.send(JSON.stringify({ semMessage: true }));
    client.send(JSON.stringify({ last: true }));
    await waitFor(() => deviceInbox.length === 2);
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.deepEqual(deviceInbox[1], { sessionId: registry.getSession('sa')?.sessionId, message: { last: true } });
    assert.deepEqual(inbox(client), []);
});

test('fim da sessão: o cliente fecha; o dispositivo recebe sessionClosed, sem evento; a volta forma sessão nova', async () => {
    const { registry, deviceInbox } = await connectedDevice();
    const client = await open(localUrlOf(registry, 'sa', 'standAlone'));
    await waitFor(() => deviceInbox.length === 1);
    const sessionId = registry.getSession('sa')?.sessionId;
    const before = registries.getSequence('c');

    client.close();
    await waitFor(() => deviceInbox.length === 2);
    assert.deepEqual(deviceInbox[1], { event: 'sessionClosed', sessionId, clientType: 'standAlone' });
    assert.equal(registry.hasSessions(), false);
    assert.equal(registries.getSequence('c'), before);

    const again = await open(localUrlOf(registry, 'sa', 'standAlone'));
    await waitFor(() => deviceInbox.length === 3);
    assert.equal(again.readyState, WebSocket.OPEN);
    assert.notEqual(registry.getSession('sa')?.sessionId, sessionId);
});

test('suspensão: a queda suspende as sessões; o cliente é avisado e o que ele manda é descartado; um só evento', async () => {
    const { registry, device, deviceInbox } = await connectedDevice();
    const client = await open(localUrlOf(registry, 'sa', 'standAlone'));
    await waitFor(() => deviceInbox.length === 1);
    const before = registries.getSequence('c');

    device.close();
    await waitFor(() => inbox(client).length === 1);
    assert.deepEqual(inbox(client), [{ event: 'sessionSuspended' }]);
    assert.equal(client.readyState, WebSocket.OPEN);
    assert.equal(registry.getSession('sa')?.state, 'suspended');
    assert.equal(registries.getSequence('c'), before + 1);

    client.send(JSON.stringify({ perdida: true }));
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.equal(deviceInbox.length, 1);
});

test('suspensão: a volta dentro do prazo retoma com o mesmo sessionId; o dispositivo recebe sessionResumed antes de tudo', async () => {
    const { handle, registry, device, deviceInbox } = await connectedDevice();
    const client = await open(localUrlOf(registry, 'sa', 'standAlone'));
    await waitFor(() => deviceInbox.length === 1);
    const sessionId = registry.getSession('sa')?.sessionId;

    device.close();
    await waitFor(() => inbox(client).length === 1);
    const back = await open(reconnectUrl(handle));
    await waitFor(() => inbox(client).length === 2);
    assert.deepEqual(inbox(back), [{ event: 'sessionResumed', sessionId, clientType: 'standAlone' }]);
    assert.deepEqual(inbox(client)[1], { event: 'sessionResumed' });
    assert.equal(registry.getSession('sa')?.state, 'active');

    client.send(JSON.stringify({ depois: true }));
    await waitFor(() => inbox(back).length === 2);
    assert.deepEqual(inbox(back)[1], { sessionId, message: { depois: true } });

    await new Promise((resolve) => setTimeout(resolve, 300));
    assert.equal(client.readyState, WebSocket.OPEN, 'o prazo foi cancelado na volta');
});

test('suspensão: vencido o prazo, o cliente recebe sessionEnded (4002) e o dispositivo, na volta, sessionClosed', async () => {
    const { handle, registry, device, deviceInbox } = await connectedDevice();
    const client = await open(localUrlOf(registry, 'sa', 'standAlone'));
    await waitFor(() => deviceInbox.length === 1);
    const sessionId = registry.getSession('sa')?.sessionId;

    const clientClosed = closeCode(client);
    device.close();
    assert.equal(await clientClosed, 4002);
    assert.deepEqual(inbox(client), [{ event: 'sessionSuspended' }, { event: 'sessionEnded', reason: 'deviceUnavailable' }]);
    assert.equal(registry.hasSessions(), false);

    const back = await open(reconnectUrl(handle));
    await waitFor(() => inbox(back).length === 1);
    assert.deepEqual(inbox(back), [{ event: 'sessionClosed', sessionId, clientType: 'standAlone' }]);
});

test('suspensão: o cliente que fecha durante a suspensão vira sessionClosed na volta, depois dos sessionResumed', async () => {
    const { handle, registry, device, deviceInbox } = await connectedDevice();
    const leaving = await open(localUrlOf(registry, 'sa', 'standAlone'));
    const staying = await open(localUrlOf(registry, 'associated', 'associated'));
    await waitFor(() => deviceInbox.length === 2);
    const leavingId = registry.getSession('sa')?.sessionId;
    const stayingId = registry.getSession('associated')?.sessionId;

    device.close();
    await waitFor(() => inbox(leaving).length === 1);
    leaving.close();
    await waitFor(() => registry.sessionCount() === 1);

    const back = await open(reconnectUrl(handle));
    await waitFor(() => inbox(back).length === 2);
    assert.deepEqual(inbox(back), [
        { event: 'sessionResumed', sessionId: stayingId, clientType: 'associated' },
        { event: 'sessionClosed', sessionId: leavingId, clientType: 'standAlone' },
    ]);
    await waitFor(() => inbox(staying).length === 2);
});

test('suspensão: o cliente que reconecta recebe sessionSuspended; a sessão suspensa conta no limite; cliente novo é recusado', async () => {
    const { handle, registry, device, deviceInbox } = await connectedDevice();
    await open(localUrlOf(registry, 'sa', 'standAlone'));
    const url = localUrlOf(registry, 'associated', 'associated');
    await open(url);
    await waitFor(() => deviceInbox.length === 2);
    const sessionId = registry.getSession('associated')?.sessionId;

    device.close();
    await waitFor(() => registry.getSession('associated')?.state === 'suspended');
    const again = await open(url);
    await waitFor(() => inbox(again).length === 1);
    assert.deepEqual(inbox(again), [{ event: 'sessionSuspended' }]);
    assert.equal(registry.getSession('associated')?.sessionId, sessionId);

    const newcomer = await open(localUrlOf(registry, 'sa2', 'standAlone'));
    assert.equal(await closeCode(newcomer), 4002);
    assert.deepEqual(inbox(newcomer), [{ event: 'sessionRefused', reason: 'deviceUnavailable' }]);

    await open(reconnectUrl(handle));
    await waitFor(() => inbox(again).length === 2);
    const full = await open(localUrlOf(registry, 'sa2', 'standAlone'));
    assert.equal(await closeCode(full), 4001);
    assert.deepEqual(inbox(full), [{ event: 'sessionRefused', reason: 'sessionLimitReached' }]);
});

test('suspensão: o DELETE do registro encerra as sessões suspensas com deviceUnavailable (4002)', async () => {
    const { handle, registry, device, deviceInbox } = await connectedDevice();
    const client = await open(localUrlOf(registry, 'sa', 'standAlone'));
    await waitFor(() => deviceInbox.length === 1);
    device.close();
    await waitFor(() => inbox(client).length === 1);

    const clientClosed = closeCode(client);
    assert.equal((await call('DELETE', v100(`/${handle}`))).status, 200);
    assert.equal(await clientClosed, 4002);
    assert.deepEqual(inbox(client), [{ event: 'sessionSuspended' }, { event: 'sessionEnded', reason: 'deviceUnavailable' }]);
});

test('fim da sessão: o DELETE do registro avisa o cliente com deviceUnavailable (4002) e o dispositivo com sessionClosed antes de fechar', async () => {
    const { handle, registry, device, deviceInbox } = await connectedDevice();
    const client = await open(localUrlOf(registry, 'sa', 'standAlone'));
    await waitFor(() => deviceInbox.length === 1);
    const sessionId = registry.getSession('sa')?.sessionId;
    const clientClosed = closeCode(client);
    const deviceClosed = closeCode(device);
    await call('DELETE', v100(`/${handle}`));
    assert.equal(await clientClosed, 4002);
    assert.deepEqual(inbox(client), [{ event: 'sessionEnded', reason: 'deviceUnavailable' }]);
    await deviceClosed;
    assert.deepEqual(deviceInbox[1], { event: 'sessionClosed', sessionId, clientType: 'standAlone' });
});

test('closeSession: o cliente recebe sessionEnded/closedByDevice (4004), depois o dispositivo sessionClosed; sem block, o cliente volta', async () => {
    const { registry, device, deviceInbox } = await connectedDevice();
    const url = localUrlOf(registry, 'sa', 'standAlone');
    const client = await open(url);
    await waitFor(() => deviceInbox.length === 1);
    const sessionId = registry.getSession('sa')?.sessionId;

    const clientClosed = closeCode(client);
    device.send(JSON.stringify({ event: 'closeSession', sessionId }));
    assert.equal(await clientClosed, 4004);
    assert.deepEqual(inbox(client), [{ event: 'sessionEnded', reason: 'closedByDevice' }]);
    await waitFor(() => deviceInbox.length === 2);
    assert.deepEqual(deviceInbox[1], { event: 'sessionClosed', sessionId, clientType: 'standAlone' });

    const again = await open(url);
    await waitFor(() => deviceInbox.length === 3);
    assert.equal(again.readyState, WebSocket.OPEN);
});

test('closeSession com block: o cliente recebe blockedByDevice (4004) e depois é recusado com refusedByDevice (4003) enquanto o registro existir; os outros não', async () => {
    const { registry, device, deviceInbox } = await connectedDevice();
    const url = localUrlOf(registry, 'sa', 'standAlone');
    const client = await open(url);
    await waitFor(() => deviceInbox.length === 1);
    const sessionId = registry.getSession('sa')?.sessionId;

    const clientClosed = closeCode(client);
    device.send(JSON.stringify({ event: 'closeSession', sessionId, block: true }));
    assert.equal(await clientClosed, 4004);
    assert.deepEqual(inbox(client), [{ event: 'sessionEnded', reason: 'blockedByDevice' }]);

    for (let attempt = 0; attempt < 2; attempt++) {
        const refused = await open(url);
        assert.equal(await closeCode(refused), 4003);
        assert.deepEqual(inbox(refused), [{ event: 'sessionRefused', reason: 'refusedByDevice' }]);
    }
    const other = await open(localUrlOf(registry, 'associated', 'associated'));
    await waitFor(() => deviceInbox.length === 3);
    assert.equal(other.readyState, WebSocket.OPEN);
    assert.equal(deviceInbox.length, 3, 'a recusa não gera mensagem ao dispositivo');
});

test('closeSession: sessionId desconhecido, block que não é booleano e evento de controle desconhecido são descartados', async () => {
    const { registry, device, deviceInbox } = await connectedDevice();
    const client = await open(localUrlOf(registry, 'sa', 'standAlone'));
    await waitFor(() => deviceInbox.length === 1);
    const sessionId = registry.getSession('sa')?.sessionId;

    device.send(JSON.stringify({ event: 'closeSession', sessionId: 'inexistente' }));
    device.send(JSON.stringify({ event: 'closeSession', sessionId, block: 'sim' }));
    device.send(JSON.stringify({ event: 'closeSession' }));
    device.send(JSON.stringify({ event: 'outroEvento', sessionId }));
    device.send(JSON.stringify({ sessionId, message: 'ainda aberta' }));
    await waitFor(() => inbox(client).length === 1);
    assert.deepEqual(inbox(client), ['ainda aberta']);
    assert.equal(registry.getSession('sa')?.sessionId, sessionId);
    assert.equal(deviceInbox.length, 1);
});

test('troca de classe: as sessões terminam, deviceId novo, pontos de entrada locais e bloqueios caem, eventos nas duas classes', async () => {
    const events = await listen();
    const { handle, registry, device, deviceInbox } = await connectedDevice();
    const oldDeviceId = registry.deviceId;
    const blockedUrl = localUrlOf(registry, 'blocked', 'standAlone');
    const blockedWs = await open(blockedUrl);
    await waitFor(() => deviceInbox.length === 1);
    const blockedClosed = closeCode(blockedWs);
    device.send(JSON.stringify({ event: 'closeSession', sessionId: registry.getSession('blocked')?.sessionId, block: true }));
    await blockedClosed;

    const client = await open(localUrlOf(registry, 'sa', 'standAlone'));
    await waitFor(() => deviceInbox.length === 3);
    const sessionId = registry.getSession('sa')?.sessionId;
    const oldUrl = localUrlOf(registry, 'sa', 'standAlone');
    const clientClosed = closeCode(client);
    const before = deviceInbox.length;

    const updated = await call('POST', v100(`/${handle}`), { deviceClass: 'nova', supportedTypes: ['t'] });
    assert.equal(updated.status, 200, JSON.stringify(updated.json));
    assert.equal(await clientClosed, 4002);
    assert.deepEqual(inbox(client), [{ event: 'sessionEnded', reason: 'deviceUnavailable' }]);
    await waitFor(() => deviceInbox.length === before + 1);
    assert.deepEqual(deviceInbox[before], { event: 'sessionClosed', sessionId, clientType: 'standAlone' });
    assert.equal(device.readyState, WebSocket.OPEN);

    assert.notEqual(registry.deviceId, oldDeviceId);
    assert.equal(await connect(oldUrl), 404, 'ponto de entrada local da classe antiga removido');
    const unblocked = await open(localUrlOf(registry, 'blocked', 'standAlone'));
    await waitFor(() => registry.getSession('blocked') !== undefined);
    assert.equal(unblocked.readyState, WebSocket.OPEN, 'o bloqueio caiu');

    const changes = events.filter((e) => (e as { deviceId?: string }).deviceId !== undefined).slice(-2);
    assert.deepEqual(changes.map((e) => {
        const { eventType, classId, deviceId } = e as { eventType: string; classId: string; deviceId: string };
        return { eventType, classId, deviceId };
    }), [
        { eventType: 'unavailable', classId: 'c', deviceId: oldDeviceId },
        { eventType: 'available', classId: 'nova', deviceId: registry.deviceId },
    ]);
});

test('troca de classe com o dispositivo fora: as sessões suspensas terminam e, na volta, o dispositivo recebe sessionClosed', async () => {
    const { handle, registry, device, deviceInbox } = await connectedDevice();
    const client = await open(localUrlOf(registry, 'sa', 'standAlone'));
    await waitFor(() => deviceInbox.length === 1);
    const sessionId = registry.getSession('sa')?.sessionId;
    device.close();
    await waitFor(() => inbox(client).length === 1);

    const clientClosed = closeCode(client);
    assert.equal((await call('POST', v100(`/${handle}`), { deviceClass: 'outra', supportedTypes: [] })).status, 200);
    assert.equal(await clientClosed, 4002);
    assert.deepEqual(inbox(client), [{ event: 'sessionSuspended' }, { event: 'sessionEnded', reason: 'deviceUnavailable' }]);

    const back = await open(reconnectUrl(handle));
    await waitFor(() => inbox(back).length === 1);
    assert.deepEqual(inbox(back), [{ event: 'sessionClosed', sessionId, clientType: 'standAlone' }]);
});

test('bloqueado pelo dispositivo e liberado pela C.4.4: o ponto de entrada local deixa de existir', async () => {
    const { registry, device, deviceInbox } = await connectedDevice();
    const url = localUrlOf(registry, 'cliente-1', 'standAlone');
    const client = await open(url);
    await waitFor(() => deviceInbox.length === 1);
    const clientClosed = closeCode(client);
    device.send(JSON.stringify({ event: 'closeSession', sessionId: registry.getSession('cliente-1')?.sessionId, block: true }));
    await clientClosed;

    await mqtt.deliver('aop/access-panel/client-blocked', 'cliente-1');
    assert.equal(await connect(url), 404);
});

test('listagem: classe sem dispositivo disponível responde só o sequence (Tabela C.80)', async () => {
    const r = await list('classe-vazia', STAND_ALONE);
    assert.equal(r.status, 200);
    assert.equal(r.apiVersion, '100.0');
    assert.deepEqual(r.json, { sequence: 0 });
});

test('listagem: só os conectados, com deviceId distinto do handle, supportedTypes e url', async () => {
    const idle = await registerIn('lista-a');
    const active = await registerIn('lista-a');
    await open(active.url);
    await waitFor(() => isConnected(active.handle));

    const r = await list('lista-a', STAND_ALONE);
    assert.equal(r.status, 200);
    assert.equal(r.json.sequence, registries.getSequence('lista-a'));
    assert.equal(r.json.devices.length, 1);
    const [item] = r.json.devices;
    assert.deepEqual(Object.keys(item).sort(), ['deviceId', 'supportedTypes', 'url']);
    assert.equal(item.deviceId, registries.getRegistryByHandle(active.handle).deviceId);
    assert.notEqual(item.deviceId, active.handle);
    assert.notEqual(item.deviceId, idle.handle);
    assert.deepEqual(item.supportedTypes, ['application/x-ncl360']);
});

test('listagem: url local estável por cliente, distinta entre clientes, ws:// na porta local', async () => {
    const reg = await registerIn('lista-b');
    await open(reg.url);
    await waitFor(() => isConnected(reg.handle));

    const first = (await list('lista-b', STAND_ALONE)).json.devices[0].url;
    const again = (await list('lista-b', STAND_ALONE)).json.devices[0].url;
    const other = (await list('lista-b', OTHER_STAND_ALONE)).json.devices[0].url;
    const associated = (await list('lista-b', ASSOCIATED)).json.devices[0].url;

    assert.equal(first, again);
    assert.notEqual(first, other);
    assert.notEqual(first, associated);
    assert.notEqual(other, associated);
    assert.match(first, /^ws:\/\/localhost:\d+\/rd\/[A-Za-z0-9_-]+$/);
    assert.notEqual(new URL(first).port, new URL(reg.url).port);
});

test('eventos remote-device: available e unavailable, em ordem; a sessão não gera evento (C.6.15.6)', async () => {
    const events = await listen();
    const reg = await registerIn('eventos-a');
    const device = await open(reg.url);
    await waitFor(() => isConnected(reg.handle));
    const listed = (await list('eventos-a', STAND_ALONE)).json;
    const deviceId = listed.devices[0].deviceId;

    const client = await open(listed.devices[0].url);
    const registry = registries.getRegistryByHandle(reg.handle);
    await waitFor(() => registry.hasSessions());
    client.close();
    await waitFor(() => !registry.hasSessions());
    device.close();
    await waitFor(() => events.length === 2);

    const first = listed.sequence;
    assert.deepEqual(events, [
        { eventType: 'available', classId: 'eventos-a', deviceId, sequence: first },
        { eventType: 'unavailable', classId: 'eventos-a', deviceId, sequence: first + 1 },
    ]);
    assert.equal(registries.getSequence('eventos-a'), first + 1);
});

test('eventos remote-device: filtro classId; sessão e recusa não geram evento', async () => {
    const filtered = await listen('?classId=eventos-b');
    const elsewhere = await listen('?classId=outra');
    const reg = await registerIn('eventos-b');
    await open(reg.url);
    await waitFor(() => filtered.length === 1);
    const registry = registries.getRegistryByHandle(reg.handle);

    await open(localUrlOf(registry, 'sa1', 'standAlone'));
    await open(localUrlOf(registry, 'sa2', 'standAlone'));
    await waitFor(() => registry.sessionCount() === 2);
    const refused = await open(localUrlOf(registry, 'sa3', 'standAlone'));
    await closeCode(refused);
    await new Promise((resolve) => setTimeout(resolve, 30));

    assert.deepEqual(filtered.map((e) => (e as { eventType?: string }).eventType), ['available']);
    assert.equal(elsewhere.length, 0);
});

test('projeção no Redis: registro, conexão, queda e cancelamento, sem o token do ponto de entrada', async () => {
    const { handle, registry, device } = await connectedDevice();
    await waitFor(() => projected(handle)?.state === 'connected');
    assert.deepEqual(projected(handle), {
        deviceId: registry.deviceId,
        deviceClass: 'c',
        supportedTypes: '["t"]',
        state: 'connected',
        disconnectedAt: String(registry.getDisconnectedAt()),
        registeredBy: 'dispositivo-1',
    });

    device.close();
    await waitFor(() => projected(handle)?.state === 'registered');
    assert.equal(projected(handle)?.disconnectedAt, String(registry.getDisconnectedAt()));

    const updated = await call('POST', v100(`/${handle}`), { deviceClass: 'd', supportedTypes: [] });
    assert.equal(updated.status, 200, JSON.stringify(updated.json));
    await waitFor(() => projected(handle)?.deviceClass === 'd');
    assert.equal(projected(handle)?.supportedTypes, '[]');

    assert.equal((await call('DELETE', v100(`/${handle}`))).status, 200);
    await waitFor(() => projected(handle) === undefined);
});

test('projeção no Redis: recusa da função não muda a resposta da API; a gravação seguinte regrava tudo', async () => {
    fake.refuse('tv30_v100_remote_device_write', 'TV30SCHEMA tv30_v100_remote_device_write: test refusal');
    try {
        const reg = await register();
        await new Promise((resolve) => setTimeout(resolve, 30));
        assert.equal(projected(reg.handle), undefined);
        fake.refuse('tv30_v100_remote_device_write');

        await open(reg.url);
        await waitFor(() => projected(reg.handle)?.state === 'connected');
        assert.equal(projected(reg.handle)?.deviceClass, 'c');
    } finally {
        fake.refuse('tv30_v100_remote_device_write');
    }
});

test('projeção no Redis: a partida limpa o que sobrou de outra execução', async () => {
    fake.store.set('v100.0:remote-device:3c8a7d2f-5e4b-4a9c-8d1e-2f3a4b5c6d7e', { deviceClass: 'antigo' });
    await startProjection();
    assert.equal(fake.store.has('v100.0:remote-device:3c8a7d2f-5e4b-4a9c-8d1e-2f3a4b5c6d7e'), false);
});

test('associado: identidade da aplicacao em execucao; sem aplicacao, 107', async () => {
    await endApplication(APP_A);
    const none = await list('ciclo-a', ASSOCIATED);
    expectError(none, 107);
    await startApplication(APP_A);
    assert.equal((await list('ciclo-a', ASSOCIATED)).status, 200);
});

test('fim da aplicacao associada (C.4.4): sessão encerrada sem mensagem ao cliente e com sessionClosed ao dispositivo; pontos de entrada locais e ouvintes removidos', async () => {
    const reg = await registerIn('ciclo-b');
    const device = await open(reg.url);
    const deviceInbox = inbox(device);
    await waitFor(() => isConnected(reg.handle));
    const url = (await list('ciclo-b', ASSOCIATED)).json.devices[0].url;
    const client = await open(url);
    const clientInbox = inbox(client);
    const registry = registries.getRegistryByHandle(reg.handle);
    await waitFor(() => registry.hasSessions());

    const res = await fetch(`${base}/v100.0/tv3/notifications/remote-device`, { headers: ASSOCIATED });
    const listener = await res.json();
    const listenerWs = await open(listener.url);

    await endApplication(APP_A);
    assert.equal(registry.hasSessions(), false);
    await closeCode(client);
    assert.deepEqual(clientInbox, []);
    await waitFor(() => deviceInbox.some((m) => (m as { event?: string }).event === 'sessionClosed'));
    assert.equal(await connect(url), 404, 'ponto de entrada local removido');
    await closeCode(listenerWs);
    assert.equal(await connect(listener.url), 404, 'ouvinte removido');

    // The next application has its own identity: a new local entry point.
    await startApplication(APP_B);
    const next = (await list('ciclo-b', ASSOCIATED)).json.devices[0].url;
    assert.notEqual(next, url);
    await endApplication(APP_B);
    await startApplication(APP_A);
});

test('registro (C.6.15.2): sem identidade do cliente, 107; com ela, guardada em registeredBy', async () => {
    const res = await fetch(`${base}${v100('')}`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(VALID_BODY) });
    assert.equal(res.status, 404);
    assert.equal((await res.json()).error, 107);
    const reg = await register();
    assert.equal(registries.getRegistryByHandle(reg.handle).registeredBy, 'dispositivo-1');
    await waitFor(() => projected(reg.handle)?.registeredBy === 'dispositivo-1');
});

test('bloqueio do cliente (C.4.2.2, C.4.4): registros que ele fez removidos; sessões, pontos de entrada locais e ouvintes do bloqueado liberados', async () => {
    const { handle, registry, deviceInbox } = await connectedDevice();
    const url = localUrlOf(registry, 'cliente-1', 'standAlone');
    const client = await open(url);
    await waitFor(() => registry.hasSessions());

    await mqtt.deliver('aop/access-panel/client-blocked', 'cliente-1');
    assert.equal(registry.hasSessions(), false);
    await closeCode(client);
    assert.deepEqual(inbox(client), []);
    await waitFor(() => deviceInbox.some((m) => (m as { event?: string }).event === 'sessionClosed'));
    assert.equal(await connect(url), 404, 'ponto de entrada local do bloqueado removido');
    assert.ok(registries.getRegistryByHandle(handle), 'o registro de outro cliente continua');

    await mqtt.deliver('aop/access-panel/client-blocked', 'dispositivo-1');
    assert.equal(registries.getRegistryByHandle(handle), undefined, 'registro do bloqueado removido');
    await waitFor(() => projected(handle) === undefined);
});

test('fim da aplicacao associada: registros que ela fez sao removidos', async () => {
    const res = await fetch(`${base}${v100('')}`, { method: 'POST', headers: { 'Content-Type': 'application/json', ...ASSOCIATED }, body: JSON.stringify(VALID_BODY) });
    const reg = await res.json();
    assert.equal(registries.getRegistryByHandle(reg.handle).registeredBy, `${APP_A.serviceContextId}/${APP_A.appId}`);
    await endApplication(APP_A);
    assert.equal(registries.getRegistryByHandle(reg.handle), undefined);
    await startApplication(APP_A);
});

const SE_ROOT = 'aop/remote-devices/sensory-effect';

// Messages of the device published to aop-sensory-effect-manager
const fromDevice = (handle: string) => mqtt.published
    .filter(([t]) => t === `${SE_ROOT}/${handle}/from-device`)
    .map(([, m]) => JSON.parse(m));

// A message of aop-sensory-effect-manager for the device
const toDevice = (handle: string, message: unknown) =>
    mqtt.deliver(`${SE_ROOT}/${handle}/to-device`, JSON.stringify(message));

// Registers and connects a device of the sensory-effect class, relayed to
// aop-sensory-effect-manager
async function sensoryDevice(): Promise<{ handle: string; registry: Registry; device: WebSocket; deviceInbox: unknown[] }> {
    const reg = await registerIn('sensory-effect');
    const device = await open(reg.url);
    await waitFor(() => isConnected(reg.handle));
    await waitFor(() => mqtt.handlers.has(`${SE_ROOT}/${reg.handle}/to-device`));
    await waitFor(() => projected(reg.handle)?.state === 'connected');
    const registry = registries.getRegistryByHandle(reg.handle);
    return { handle: reg.handle, registry, device, deviceInbox: inbox(device) };
}

test('classe sensory-effect: aviso ao gestor depois da projecao, cancelamento e a partida avisa que nada sobrou', async () => {
    const notices = () => mqtt.published.filter(([t]) => t === `${SE_ROOT}/registry`).map(([, m]) => JSON.parse(m));
    mqtt.published.length = 0;
    const reg = await registerIn('sensory-effect');
    await waitFor(() => notices().length === 1);
    assert.deepEqual(notices(), [{ event: 'registered', handle: reg.handle, apiVersion: '100.0', connected: false }]);
    assert.ok(projected(reg.handle), 'o aviso vem depois da projecao');

    await open(reg.url);
    await waitFor(() => notices().length === 2);
    assert.deepEqual(notices()[1], { event: 'updated', handle: reg.handle, apiVersion: '100.0', connected: true });

    // Another class is not told to the manager nor relayed.
    const other = await registerIn('c');
    await waitFor(() => projected(other.handle) !== undefined);
    assert.equal(notices().some((n) => n.handle === other.handle), false);

    assert.equal((await call('DELETE', v100(`/${reg.handle}`))).status, 200);
    await waitFor(() => notices().some((n) => n.event === 'cancelled'));
    assert.deepEqual(notices()[notices().length - 1], { event: 'cancelled', handle: reg.handle, apiVersion: '100.0', connected: false });
    assert.equal(mqtt.handlers.has(`${SE_ROOT}/${reg.handle}/to-device`), false);

    await startProjection();
    const cleared = mqtt.published.filter(([t]) => t === 'aop/remote-devices/cleared').map(([, m]) => JSON.parse(m));
    assert.deepEqual(cleared[cleared.length - 1], { event: 'cleared', apiVersion: '100.0' });
});

test('gestor: o primeiro comando forma a sessão (sensoryEffectManager) e vai no envelope; a resposta volta sem envelope', async () => {
    const { handle, registry, device, deviceInbox } = await sensoryDevice();
    const command = { nodeId: 'n2', effectType: 'WindType', action: 'start', properties: [] };
    await toDevice(handle, command);
    await waitFor(() => deviceInbox.length === 2);
    const sessionId = registry.getSession('aop-sensory-effect-manager')?.sessionId;
    assert.ok(sessionId);
    assert.deepEqual(deviceInbox, [
        { event: 'sessionOpened', sessionId, clientType: 'sensoryEffectManager' },
        { sessionId, message: command },
    ]);

    const transition = { nodeId: 'n2', eventType: 'presentation', transition: 'starts' };
    device.send(JSON.stringify({ sessionId, message: transition }));
    device.send(JSON.stringify({ message: { type: 'WindType', capabilities: [] } }));
    await waitFor(() => fromDevice(handle).length === 2);
    assert.deepEqual(fromDevice(handle), [transition, { type: 'WindType', capabilities: [] }]);

    await toDevice(handle, { nodeId: 'n2', effectType: 'WindType', action: 'stop', properties: [] });
    await waitFor(() => deviceInbox.length === 3);
    assert.equal(registry.sessionCount(), 1, 'a sessão do gestor é uma só');
});

test('gestor: a mensagem da sessão de um cliente não vai ao gestor', async () => {
    const { handle, registry, device, deviceInbox } = await sensoryDevice();
    await toDevice(handle, { type: 'WindType', capabilities: [{ name: 'location' }] });
    const client = await open(localUrlOf(registry, 'sa', 'standAlone'));
    await waitFor(() => deviceInbox.length === 3);
    const clientSessionId = registry.getSession('sa')?.sessionId;

    device.send(JSON.stringify({ sessionId: clientSessionId, message: 'só do cliente' }));
    await waitFor(() => inbox(client).length === 1);
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.deepEqual(fromDevice(handle), []);
});

test('gestor: sem vaga, o comando recebe sessionRefused/sessionLimitReached no tópico do dispositivo', async () => {
    const { handle, registry, deviceInbox } = await sensoryDevice();
    await open(localUrlOf(registry, 'sa1', 'standAlone'));
    await open(localUrlOf(registry, 'sa2', 'standAlone'));
    await waitFor(() => deviceInbox.length === 2);

    await toDevice(handle, { nodeId: 'n1', effectType: 'WindType', action: 'start', properties: [] });
    await waitFor(() => fromDevice(handle).length === 1);
    assert.deepEqual(fromDevice(handle), [{ event: 'sessionRefused', reason: 'sessionLimitReached' }]);
    assert.equal(deviceInbox.length, 2);
});

test('gestor: closeSession com block dá blockedByDevice; o comando seguinte, refusedByDevice', async () => {
    const { handle, registry, device, deviceInbox } = await sensoryDevice();
    await toDevice(handle, { type: 'WindType', capabilities: [{ name: 'location' }] });
    await waitFor(() => deviceInbox.length === 2);
    const sessionId = registry.getSession('aop-sensory-effect-manager')?.sessionId;

    device.send(JSON.stringify({ event: 'closeSession', sessionId, block: true }));
    await waitFor(() => fromDevice(handle).length === 1);
    assert.deepEqual(fromDevice(handle), [{ event: 'sessionEnded', reason: 'blockedByDevice' }]);
    await waitFor(() => deviceInbox.length === 3);
    assert.deepEqual(deviceInbox[2], { event: 'sessionClosed', sessionId, clientType: 'sensoryEffectManager' });

    await toDevice(handle, { nodeId: 'n1', effectType: 'WindType', action: 'start', properties: [] });
    await waitFor(() => fromDevice(handle).length === 2);
    assert.deepEqual(fromDevice(handle)[1], { event: 'sessionRefused', reason: 'refusedByDevice' });
    assert.equal(deviceInbox.length, 3);
});

test('gestor: a queda suspende a sessão e descarta os comandos; a volta a retoma', async () => {
    const { handle, registry, device, deviceInbox } = await sensoryDevice();
    await toDevice(handle, { type: 'WindType', capabilities: [{ name: 'location' }] });
    await waitFor(() => deviceInbox.length === 2);
    const sessionId = registry.getSession('aop-sensory-effect-manager')?.sessionId;

    device.close();
    await waitFor(() => fromDevice(handle).length === 1);
    assert.deepEqual(fromDevice(handle), [{ event: 'sessionSuspended' }]);
    await toDevice(handle, { nodeId: 'n1', effectType: 'WindType', action: 'start', properties: [] });

    const back = await open(reconnectUrl(handle));
    await waitFor(() => fromDevice(handle).length === 2);
    assert.deepEqual(fromDevice(handle)[1], { event: 'sessionResumed' });
    assert.deepEqual(inbox(back), [{ event: 'sessionResumed', sessionId, clientType: 'sensoryEffectManager' }]);
});

const NCL_ROOT = 'aop/remote-devices/ncl-360-vr';

// Messages of the device published to ginga-ncl-remote-device-manager
const fromNclDevice = (handle: string) => mqtt.published
    .filter(([t]) => t === `${NCL_ROOT}/${handle}/from-device`)
    .map(([, m]) => JSON.parse(m));

// A message of ginga-ncl-remote-device-manager for the device
const toNclDevice = (handle: string, message: unknown) =>
    mqtt.deliver(`${NCL_ROOT}/${handle}/to-device`, JSON.stringify(message));

// Registers and connects a device of the ncl-360-vr class, relayed to
// ginga-ncl-remote-device-manager
async function nclDevice(): Promise<{ handle: string; registry: Registry; device: WebSocket; deviceInbox: unknown[] }> {
    const reg = await registerIn('ncl-360-vr');
    const device = await open(reg.url);
    await waitFor(() => isConnected(reg.handle));
    await waitFor(() => mqtt.handlers.has(`${NCL_ROOT}/${reg.handle}/to-device`));
    const registry = registries.getRegistryByHandle(reg.handle);
    return { handle: reg.handle, registry, device, deviceInbox: inbox(device) };
}

test('RDM: o primeiro comando forma a sessão da aplicação em execução (associated) e vai no envelope; a resposta volta sem envelope', async () => {
    const { handle, registry, device, deviceInbox } = await nclDevice();
    const request = { type: 'application/x-ncl360', capabilities: [{ name: 'screenSize' }] };
    await toNclDevice(handle, request);
    await waitFor(() => deviceInbox.length === 2);
    const clientId = `${APP_A.serviceContextId}/${APP_A.appId}`;
    const sessionId = registry.getSession(clientId)?.sessionId;
    assert.ok(sessionId);
    assert.deepEqual(deviceInbox, [
        { event: 'sessionOpened', sessionId, clientType: 'associated' },
        { sessionId, message: request },
    ]);

    const report = { type: 'application/x-ncl360', capabilities: [{ name: 'screenSize', value: '1920,1080' }] };
    device.send(JSON.stringify({ sessionId, message: report }));
    await waitFor(() => fromNclDevice(handle).length === 1);
    assert.deepEqual(fromNclDevice(handle), [report]);
});

test('RDM: o fim da aplicação encerra a sessão dela, com sessionClosed ao dispositivo; sem aplicação, o comando é descartado', async () => {
    const { handle, registry, deviceInbox } = await nclDevice();
    await toNclDevice(handle, { type: 'application/x-ncl360', capabilities: [{ name: 'screenSize' }] });
    await waitFor(() => deviceInbox.length === 2);
    const sessionId = registry.getSession(`${APP_A.serviceContextId}/${APP_A.appId}`)?.sessionId;

    await endApplication(APP_A);
    assert.equal(registry.hasSessions(), false);
    await waitFor(() => deviceInbox.length === 3);
    assert.deepEqual(deviceInbox[2], { event: 'sessionClosed', sessionId, clientType: 'associated' });

    await toNclDevice(handle, { type: 'application/x-ncl360', capabilities: [{ name: 'screenSize' }] });
    await new Promise((resolve) => setTimeout(resolve, 50));
    assert.equal(registry.hasSessions(), false);
    assert.equal(deviceInbox.length, 3);
    await startApplication(APP_A);
});

test('eventos remote-device também na mensageria, no tópico da classe, com handle e apiVersion', async () => {
    mqtt.published.length = 0;
    const { handle, registry, device } = await nclDevice();
    const events = () => mqtt.published.filter(([t]) => t === `${NCL_ROOT}/events`).map(([, m]) => JSON.parse(m));
    await waitFor(() => events().length === 1);
    const first = events()[0];
    assert.deepEqual(first, {
        eventType: 'available', classId: 'ncl-360-vr', deviceId: registry.deviceId,
        sequence: first.sequence, handle, apiVersion: '100.0',
    });
    device.close();
    await waitFor(() => events().length === 2);
    assert.deepEqual(events()[1], { ...first, eventType: 'unavailable', sequence: first.sequence + 1 });
});

function stub(rel: string, exports: object): void {
    const file = require.resolve(path.join(__dirname, '..', 'src', rel));
    const m = new Module(file);
    m.filename = file;
    m.loaded = true;
    m.exports = { __esModule: true, ...exports };
    require.cache[file] = m;
}

const startApplication = (app: typeof APP_A) => {
    fake.store.set(CURRENT_APP_KEY, { ...app });
    return mqtt.deliver(STATE_TOPIC, JSON.stringify({ ...app, state: 'started' }));
};

const endApplication = (app: typeof APP_A) => {
    fake.store.delete(CURRENT_APP_KEY);
    return mqtt.deliver(STATE_TOPIC, JSON.stringify({ ...app, state: 'ended' }));
};

async function call(method: string, route: string, body?: unknown, raw?: string): Promise<Reply> {
    const init: RequestInit = { method, headers: DEVICE_CLIENT };
    if (body !== undefined || raw !== undefined) {
        init.headers = { 'Content-Type': 'application/json', ...DEVICE_CLIENT };
        init.body = raw ?? JSON.stringify(body);
    }
    const res = await fetch(`${base}${route}`, init);
    const text = await res.text();
    const json: ReplyBody = text ? JSON.parse(text) : undefined;
    return { status: res.status, apiVersion: res.headers.get('api-version'), json };
}

const v100 = (route: string) => `/v100.0/tv3/remote-device${route}`;

function expectError(r: Reply, code: number): void {
    assert.equal(r.status, 404);
    assert.equal(r.json?.error, code, JSON.stringify(r.json));
    assert.equal(r.apiVersion, '100.0');
}

async function register(): Promise<{ handle: string; url: string }> {
    const r = await call('POST', v100(''), VALID_BODY);
    assert.equal(r.status, 200, JSON.stringify(r.json));
    return r.json;
}

// Resolves with the open socket, or with the HTTP status of a refused upgrade
function connect(url: string, options: { autoPong?: boolean } = {}): Promise<WebSocket | number> {
    return new Promise((resolve, reject) => {
        const ws = new WebSocket(url, options);
        const messages: unknown[] = [];
        received.set(ws, messages);
        ws.on('message', (data) => messages.push(JSON.parse(data.toString())));
        closed.set(ws, new Promise((done) => ws.on('close', (code) => done(code))));
        ws.on('open', () => resolve(ws));
        ws.on('unexpected-response', (_req, res) => resolve(res.statusCode ?? 0));
        ws.on('error', reject);
    });
}

async function open(url: string, options: { autoPong?: boolean } = {}): Promise<WebSocket> {
    const result = await connect(url, options);
    assert.ok(result instanceof WebSocket, `upgrade refused with HTTP ${result}`);
    return result;
}

async function waitFor(condition: () => boolean, timeoutMs = 2000): Promise<void> {
    const start = Date.now();
    while (!condition()) {
        assert.ok(Date.now() - start < timeoutMs, 'condition not reached in time');
        await new Promise((resolve) => setTimeout(resolve, 10));
    }
}

const isConnected = (handle: string) => registries.getRegistryByHandle(handle)?.isConnected() === true;

// Messages received by the socket, in order
function inbox(ws: WebSocket): unknown[] {
    return received.get(ws) ?? [];
}

function closeCode(ws: WebSocket): Promise<number> {
    return closed.get(ws) ?? Promise.resolve(0);
}

// Registers and connects a device; returns its registry and socket
async function connectedDevice(): Promise<{ handle: string; registry: Registry; device: WebSocket; deviceInbox: unknown[] }> {
    const reg = await register();
    const device = await open(reg.url);
    const deviceInbox = inbox(device);
    await waitFor(() => isConnected(reg.handle));
    const registry = registries.getRegistryByHandle(reg.handle);
    assert.ok(registry, `registry of ${reg.handle}`);
    return { handle: reg.handle, registry, device, deviceInbox };
}

// URL of the entry point of the device of the handle, for it to connect
// again
const reconnectUrl = (handle: string) => {
    const registry = registries.getRegistryByHandle(handle);
    assert.ok(registry, `registry of ${handle}`);
    return entryPointUrl(registry.token);
};

const localUrlOf = (registry: Registry, clientId: string, clientType: string) =>
    localEntryPointUrl(registries.addLocalEntryPoint(registry, clientId, clientType));

async function list(deviceClass: string, headers: Record<string, string>): Promise<Reply> {
    const res = await fetch(`${base}${v100(`/devices/${deviceClass}`)}`, { headers });
    return { status: res.status, apiVersion: res.headers.get('api-version'), json: await res.json() };
}

async function registerIn(deviceClass: string): Promise<{ handle: string; url: string }> {
    const r = await call('POST', v100(''), { deviceClass, supportedTypes: ['application/x-ncl360'] });
    assert.equal(r.status, 200, JSON.stringify(r.json));
    return r.json;
}

// Registers a listener of the remote-device event class and opens its
// WebSocket; returns the events it receives
async function listen(query = ''): Promise<unknown[]> {
    const res = await fetch(`${base}/v100.0/tv3/notifications/remote-device${query}`, { headers: STAND_ALONE });
    const reg = await res.json();
    assert.equal(res.status, 200, JSON.stringify(reg));
    const ws = await open(reg.url);
    return inbox(ws);
}

// Projection of the registry in Redis (v100.0:remote-device:{handle})
const projected = (handle: string) => fake.store.get(`v100.0:remote-device:${handle}`) as Record<string, string> | undefined;
