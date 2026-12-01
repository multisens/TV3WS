// Sensory effects APIs (ABNT NBR 25608, C.6.16) through the router, with
// redis-client and mqtt-client replaced by test doubles: the renderers come
// from the registry of aop-sensory-effect-manager, and the control goes to
// it through the broker.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import Module from 'module';
import path from 'path';
import { AddressInfo } from 'net';
import { Server } from 'http';
import express from 'express';
import { createFakeRedis } from './helpers/fake-redis';
import { createFakeMqtt, TOPICS } from './helpers/fake-mqtt';
import type { ApiJson } from './helpers/api-json';

type Reply = { status: number; json: ApiJson };

const RENDERER_ID = '5d2e8f1a-3b4c-4d5e-9f6a-7b8c9d0e1f2a';
const OTHER_ID = '6e3f9a2b-4c5d-4e6f-8a7b-8c9d0e1f2a3b';
const STORED = {
    path: 'local',
    driverId: 'simulated-1',
    supportedTypes: '["LightType","WindType"]',
    capabilities: JSON.stringify([
        { effectType: 'LightType', location: 'center', preparationTime: 500, state: 'stopped' },
        { effectType: 'WindType', state: 'stopped' },
    ]),
};
const RENDERER = {
    id: RENDERER_ID,
    supportedTypes: ['LightType', 'WindType'],
    capabilities: [
        { effectType: 'LightType', location: 'center', preparationTime: 500, state: 'stopped' },
        { effectType: 'WindType', state: 'stopped' },
    ],
};
const COMMAND_TOPIC = `aop/sensory-effect-manager/renderers/${RENDERER_ID}/command`;
const RESULT_TOPIC = `aop/sensory-effect-manager/renderers/${RENDERER_ID}/result`;
const WAIT_LIMIT_MS = 2000;

const fake = createFakeRedis();
const mqtt = createFakeMqtt();
stub('redis-client', { default: fake.redis });
stub('mqtt-client', { default: mqtt.mqttClient, TOPICS, client: mqtt.client });

/* eslint-disable @typescript-eslint/no-var-requires */
const sensoryEffectsAPI = require('../src/api/sensory-effects').default;
const { errorHandler } = require('../src/util') as typeof import('../src/util');
/* eslint-enable @typescript-eslint/no-var-requires */

let server: Server;
let base = '';

before(async () => {
    const app = express();
    app.use(express.json());
    app.use('/tv3/sensory-effect-renderers', sensoryEffectsAPI);
    app.use(errorHandler);
    server = await new Promise<Server>((resolve) => {
        const s = app.listen(0, '127.0.0.1', () => resolve(s));
    });
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/tv3/sensory-effect-renderers`;
});

after(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
});

beforeEach(() => {
    fake.store.clear();
    mqtt.published.length = 0;
});

test('C.6.16.1: sem renderizador, lista vazia; com renderizador, o objeto da Tabela C.81', async () => {
    assert.deepEqual((await call('GET', '')).json, { renderers: [] });
    fake.store.set(`sensory-effect-renderer:${RENDERER_ID}`, { ...STORED });
    const r = await call('GET', '');
    assert.equal(r.status, 200);
    assert.deepEqual(r.json, { renderers: [RENDERER] });
});

test('C.6.16.2: o renderizador na raiz da resposta; renderer-id sem renderizador da 101', async () => {
    fake.store.set(`sensory-effect-renderer:${RENDERER_ID}`, { ...STORED });
    const r = await call('GET', `/${RENDERER_ID}`);
    assert.equal(r.status, 200);
    assert.deepEqual(r.json, RENDERER);
    expectError(await call('GET', `/${OTHER_ID}`), 101);
});

test('C.6.16.2: registro fora da Tabela C.82 no armazenamento da 200', async () => {
    fake.store.set(`sensory-effect-renderer:${RENDERER_ID}`, { ...STORED, supportedTypes: '["SprayingType"]' });
    expectError(await call('GET', `/${RENDERER_ID}`), 200);
});

test('C.6.16.3: corpo que nao e objeto da 101; sem os campos da 105; valor fora da Tabela C.83 da 101; nada vai ao gestor', async () => {
    fake.store.set(`sensory-effect-renderer:${RENDERER_ID}`, { ...STORED });
    expectError(await call('POST', `/${RENDERER_ID}`, [1]), 101);
    expectError(await call('POST', `/${RENDERER_ID}`, {}), 105);
    expectError(await call('POST', `/${RENDERER_ID}`, { effectType: 'LightType' }), 105);
    expectError(await call('POST', `/${RENDERER_ID}`, { effectType: 'LightType', action: 'abort' }), 101);
    expectError(await call('POST', `/${RENDERER_ID}`, { effectType: 'SprayingType', action: 'start' }), 101);
    const badProperty = { effectType: 'LightType', action: 'set', properties: [{ name: 'intensity', value: 1 }] };
    expectError(await call('POST', `/${RENDERER_ID}`, badProperty), 101);
    expectError(await call('POST', `/${RENDERER_ID}`, { effectType: 'FogEffect', action: 'start' }), 101);
    expectError(await call('POST', `/${OTHER_ID}`, { effectType: 'LightType', action: 'start' }), 101);
    assert.equal(mqtt.published.length, 0);
});

test('C.6.16.3: o comando vai ao gestor com requestId e a resposta e o renderizador depois da operacao', async () => {
    fake.store.set(`sensory-effect-renderer:${RENDERER_ID}`, { ...STORED });
    const properties = [{ name: 'intensityValue', value: 0.5 }, { name: 'location', value: 'center' }];
    const pending = call('POST', `/${RENDERER_ID}`, { effectType: 'LightType', action: 'start', properties });
    const command = await commandSent();
    assert.ok(command.requestId);
    assert.deepEqual({ ...command, requestId: '' }, { requestId: '', effectType: 'LightType', action: 'start', properties });

    // An answer to another request is ignored.
    await mqtt.deliver(RESULT_TOPIC, JSON.stringify({ requestId: 'outro', error: 'not-actuated' }));
    const playing = { ...RENDERER, capabilities: [{ ...RENDERER.capabilities[0], state: 'playing' }, RENDERER.capabilities[1]] };
    await mqtt.deliver(RESULT_TOPIC, JSON.stringify({ requestId: command.requestId, renderer: playing }));
    const r = await pending;
    assert.equal(r.status, 200);
    assert.deepEqual(r.json, playing);
    assert.equal(mqtt.handlers.has(RESULT_TOPIC), false, 'a espera do resultado termina com a resposta');
});

test('C.6.16.3: renderizador nao acionado pelo gestor da 200', async () => {
    fake.store.set(`sensory-effect-renderer:${RENDERER_ID}`, { ...STORED });
    const pending = call('POST', `/${RENDERER_ID}`, { effectType: 'WindType', action: 'stop' });
    const command = await commandSent();
    assert.deepEqual(command.properties, []);
    await mqtt.deliver(RESULT_TOPIC, JSON.stringify({ requestId: command.requestId, error: 'not-actuated' }));
    expectError(await pending, 200);
});

function stub(rel: string, exports: object): void {
    const file = require.resolve(path.join(__dirname, '..', 'src', rel));
    const m = new Module(file);
    m.filename = file;
    m.loaded = true;
    m.exports = { __esModule: true, ...exports };
    require.cache[file] = m;
}

async function call(method: string, route: string, body?: unknown): Promise<Reply> {
    const res = await fetch(`${base}${route}`, {
        method,
        headers: { 'Content-Type': 'application/json' },
        body: body === undefined ? undefined : JSON.stringify(body),
    });
    return { status: res.status, json: await res.json() };
}

function expectError(r: Reply, code: number): void {
    assert.equal(r.status, 404, JSON.stringify(r.json));
    assert.equal(r.json.error, code, JSON.stringify(r.json));
}

// The command published to the manager, once it comes.
async function commandSent(): Promise<{ requestId: string; effectType: string; action: string; properties: unknown[] }> {
    const start = Date.now();
    while (!mqtt.published.some(([t]) => t === COMMAND_TOPIC)) {
        assert.ok(Date.now() - start < WAIT_LIMIT_MS, 'comando nao publicado');
        await new Promise((resolve) => setTimeout(resolve, 5));
    }
    const [, message] = mqtt.published.find(([t]) => t === COMMAND_TOPIC)!;
    return JSON.parse(message);
}
