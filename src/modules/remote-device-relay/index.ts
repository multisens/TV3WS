import logger from '../../logger';
import mqttClient from '../../mqtt-client';

// The registrations of every class (C.6.15.2), the availability of the
// devices (C.6.15.6) and the messages of their WebSockets (C.6.15.5),
// relayed through the broker, in both directions, to the platform
// components that talk to the devices: aop-sensory-effect-manager, for the
// sensory-effect class, and ginga-ncl-remote-device-manager, for the
// others. Each API version keeps its own registrations and calls this
// module after each change.

export type ApiVersion = '2.0' | '100.0';

// A registration as the relay needs it: send gives false when the WebSocket
// of the device is not connected.
export type RelayedRegistration = {
    deviceClass: string;
    connected: boolean;
    send: (message: string) => boolean;
};

// The payload of Table C.X5, with the handle and the API version of the
// registration, which address the relay of the device.
export type AvailabilityEvent = {
    eventType: 'available' | 'unavailable';
    classId: string;
    deviceId: string;
    sequence: number;
    handle: string;
    apiVersion: ApiVersion;
};

type RegistryEvent = 'registered' | 'updated' | 'cancelled';

type Relay = {
    handle: string;
    deviceClass: string;
    send: (message: string) => boolean;
    onToDevice: (message: string) => void;
};

export const SENSORY_EFFECT_CLASS = 'sensory-effect';

const TOPIC_ROOT = 'aop/remote-devices';
const CLEARED_TOPIC = `${TOPIC_ROOT}/cleared`;

// Characters a class cannot have to be a level of a topic.
const TOPIC_LEVEL_FORBIDDEN = /[/+#]/;

// The relayed registrations, by API version and handle.
const relays = new Map<string, Relay>();

// Called after the change of a registration is stored: current is the
// registration, or undefined once it is removed. A registration that enters
// a class is told there as registered; one that stays, as updated; one that
// leaves its class or is removed, as cancelled.
export function registrationChanged(apiVersion: ApiVersion, handle: string, current: RelayedRegistration | undefined): void {
    const key = relayKey(apiVersion, handle);
    const relay = relays.get(key);

    if (relay !== undefined && relay.deviceClass !== current?.deviceClass) {
        stopRelay(key, relay);
        publishRegistry(relay.deviceClass, 'cancelled', handle, apiVersion, false);
    }
    if (current === undefined) {
        return;
    }
    if (!isTopicLevel(current.deviceClass)) {
        logger.error(`[remote-device-relay] class of ${handle} cannot be a topic level; not relayed`);
        return;
    }
    const kept = relays.get(key);
    if (kept !== undefined) {
        kept.send = current.send;
        publishRegistry(current.deviceClass, 'updated', handle, apiVersion, current.connected);
        return;
    }
    startRelay(key, handle, current.deviceClass, current.send);
    publishRegistry(current.deviceClass, 'registered', handle, apiVersion, current.connected);
}

// Called after the boot cleanup of the registrations of the version: stops
// their relays and tells the components that none is left.
export function registrationsCleared(apiVersion: ApiVersion): void {
    for (const [key, relay] of relays) {
        if (key.startsWith(relayKey(apiVersion, ''))) {
            stopRelay(key, relay);
        }
    }
    mqttClient.publish(CLEARED_TOPIC, JSON.stringify({ event: 'cleared', apiVersion }), false);
}

// Publishes an event of the remote-device event class (C.6.15.6) on the
// topic of its class, if the class can be a topic level.
export function publishAvailability(event: AvailabilityEvent): void {
    if (!isTopicLevel(event.classId)) {
        return;
    }
    mqttClient.publish(eventsTopic(event.classId), JSON.stringify(event), false);
}

// Relays a text message of the WebSocket of the device, if the registration
// is relayed; one that is not a JSON object is logged and discarded.
export function relayFromDevice(apiVersion: ApiVersion, handle: string, message: string): void {
    const relay = relays.get(relayKey(apiVersion, handle));
    if (relay === undefined) {
        return;
    }
    if (!isJsonObject(message)) {
        logger.error(`[remote-device-relay] message of ${handle} is not a JSON object; discarded`);
        return;
    }
    mqttClient.publish(fromDeviceTopic(relay.deviceClass, handle), message, false);
}

function startRelay(key: string, handle: string, deviceClass: string, send: (message: string) => boolean): void {
    const relay: Relay = {
        handle,
        deviceClass,
        send,
        onToDevice: (message: string) => {
            if (!relay.send(message)) {
                logger.error(`[remote-device-relay] device ${handle} not connected; message discarded`);
            }
        },
    };
    relays.set(key, relay);
    mqttClient.addTopicHandler(toDeviceTopic(deviceClass, handle), relay.onToDevice);
}

function stopRelay(key: string, relay: Relay): void {
    mqttClient.removeTopicHandler(toDeviceTopic(relay.deviceClass, relay.handle), relay.onToDevice);
    relays.delete(key);
}

function publishRegistry(deviceClass: string, event: RegistryEvent, handle: string, apiVersion: ApiVersion, connected: boolean): void {
    const notice = { event, handle, apiVersion, connected };
    mqttClient.publish(registryTopic(deviceClass), JSON.stringify(notice), false);
}

function relayKey(apiVersion: ApiVersion, handle: string): string {
    return `${apiVersion} ${handle}`;
}

function registryTopic(deviceClass: string): string {
    return `${TOPIC_ROOT}/${deviceClass}/registry`;
}

function eventsTopic(deviceClass: string): string {
    return `${TOPIC_ROOT}/${deviceClass}/events`;
}

function fromDeviceTopic(deviceClass: string, handle: string): string {
    return `${TOPIC_ROOT}/${deviceClass}/${handle}/from-device`;
}

function toDeviceTopic(deviceClass: string, handle: string): string {
    return `${TOPIC_ROOT}/${deviceClass}/${handle}/to-device`;
}

function isTopicLevel(deviceClass: string): boolean {
    return deviceClass.length > 0 && !TOPIC_LEVEL_FORBIDDEN.test(deviceClass);
}

function isJsonObject(message: string): boolean {
    try {
        const parsed: unknown = JSON.parse(message);
        return typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed);
    } catch {
        return false;
    }
}
