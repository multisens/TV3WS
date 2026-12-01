import logger from '../../logger';
import mqttClient from '../../mqtt-client';

// The registrations of the sensory-effect class (C.6.15.2) told to
// aop-sensory-effect-manager, and the messages of their WebSockets
// (C.6.15.5) relayed through the broker, in both directions. Each API version
// keeps its own registrations and calls this module after each change.

export type ApiVersion = '2.0' | '100.0';

// A registration as the relay needs it: send gives false when the WebSocket
// of the device is not connected.
export type RelayedRegistration = {
    deviceClass: string;
    connected: boolean;
    send: (message: string) => boolean;
};

type RegistryEvent = 'registered' | 'updated' | 'cancelled';

type Relay = {
    handle: string;
    send: (message: string) => boolean;
    onToDevice: (message: string) => void;
};

export const SENSORY_EFFECT_CLASS = 'sensory-effect';

const TOPIC_ROOT = 'aop/remote-devices/sensory-effect';
const REGISTRY_TOPIC = `${TOPIC_ROOT}/registry`;

// The relayed registrations, by API version and handle.
const relays = new Map<string, Relay>();

// Called after the change of a registration is stored: current is the
// registration, or undefined once it is removed. A registration that enters
// the class is told as registered; one that stays, as updated; one that
// leaves it or is removed, as cancelled.
export function registrationChanged(apiVersion: ApiVersion, handle: string, current: RelayedRegistration | undefined): void {
    const key = relayKey(apiVersion, handle);
    const relay = relays.get(key);
    const isSensoryEffect = current?.deviceClass === SENSORY_EFFECT_CLASS;

    if (current === undefined || !isSensoryEffect) {
        if (relay !== undefined) {
            stopRelay(key, relay);
            publishRegistry({ event: 'cancelled', handle, apiVersion, connected: false });
        }
        return;
    }
    if (relay !== undefined) {
        relay.send = current.send;
        publishRegistry({ event: 'updated', handle, apiVersion, connected: current.connected });
        return;
    }
    startRelay(key, handle, current.send);
    publishRegistry({ event: 'registered', handle, apiVersion, connected: current.connected });
}

// Called after the boot cleanup of the registrations of the version: stops
// their relays and tells the manager that none is left.
export function registrationsCleared(apiVersion: ApiVersion): void {
    for (const [key, relay] of relays) {
        if (key.startsWith(relayKey(apiVersion, ''))) {
            stopRelay(key, relay);
        }
    }
    publishRegistry({ event: 'cleared', apiVersion });
}

// Relays a text message of the WebSocket of the device, if the registration
// is relayed; one that is not a JSON object is logged and discarded.
export function relayFromDevice(apiVersion: ApiVersion, handle: string, message: string): void {
    if (!relays.has(relayKey(apiVersion, handle))) {
        return;
    }
    if (!isJsonObject(message)) {
        logger.error(`[sensory-effect-relay] message of ${handle} is not a JSON object; discarded`);
        return;
    }
    mqttClient.publish(fromDeviceTopic(handle), message, false);
}

function startRelay(key: string, handle: string, send: (message: string) => boolean): void {
    const relay: Relay = {
        handle,
        send,
        onToDevice: (message: string) => {
            if (!relay.send(message)) {
                logger.error(`[sensory-effect-relay] device ${handle} not connected; message discarded`);
            }
        },
    };
    relays.set(key, relay);
    mqttClient.addTopicHandler(toDeviceTopic(handle), relay.onToDevice);
}

function stopRelay(key: string, relay: Relay): void {
    mqttClient.removeTopicHandler(toDeviceTopic(relay.handle), relay.onToDevice);
    relays.delete(key);
}

function publishRegistry(notice: Record<string, string | boolean>): void {
    mqttClient.publish(REGISTRY_TOPIC, JSON.stringify(notice), false);
}

function relayKey(apiVersion: ApiVersion, handle: string): string {
    return `${apiVersion} ${handle}`;
}

function fromDeviceTopic(handle: string): string {
    return `${TOPIC_ROOT}/${handle}/from-device`;
}

function toDeviceTopic(handle: string): string {
    return `${TOPIC_ROOT}/${handle}/to-device`;
}

function isJsonObject(message: string): boolean {
    try {
        const parsed: unknown = JSON.parse(message);
        return typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed);
    } catch {
        return false;
    }
}
