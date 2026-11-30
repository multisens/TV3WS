// The running broadcaster application read from session:current-app; Redis
// and MQTT by doubles.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import Module from 'module';
import path from 'path';
import { createFakeRedis } from './helpers/fake-redis';
import { createFakeMqtt, TOPICS } from './helpers/fake-mqtt';

const fake = createFakeRedis();
const mqtt = createFakeMqtt();

function stub(rel: string, exports: object): void {
    const file = require.resolve(path.join(__dirname, '..', 'src', rel));
    const m = new Module(file);
    m.filename = file;
    m.loaded = true;
    m.exports = { __esModule: true, ...exports };
    require.cache[file] = m;
}
stub('redis-client', { default: fake.redis });
stub('mqtt-client', { default: mqtt.mqttClient, TOPICS, client: mqtt.client });

/* eslint-disable @typescript-eslint/no-var-requires */
const { currentAssociatedId } = require('../src/modules/associated-app');
/* eslint-enable @typescript-eslint/no-var-requires */

const APP = { serviceContextId: 'urn:tv30:service:1002', appId: 'urn:tv30:app:x', origin: 'http://ctx-1.apps.localhost:8081' };

test('the associated identity comes from session:current-app, without any event', async () => {
    assert.equal(await currentAssociatedId(), undefined);
    fake.store.set('session:current-app', { ...APP });
    assert.equal(await currentAssociatedId(), `${APP.serviceContextId}/${APP.appId}`);
    fake.store.delete('session:current-app');
    assert.equal(await currentAssociatedId(), undefined);
});
