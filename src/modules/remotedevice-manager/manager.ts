import { WebSocketServer } from 'ws';
import logger from '../../logger';
import * as redisFunctions from '../../redis-functions';
import { onAssociatedEnded } from '../associated-app';
import { onClientBlocked } from '../client-revocation';
import {
    publishAvailability, registrationChanged, registrationsCleared, relayFromDevice,
} from '../remote-device-relay';
import RemoteDevice from './remote-device';

// The registry lives in the memory of the process, with the WebSockets; each
// registration is projected whole in remote-device:{handle}, through
// redis-functions, and the projection is cleared on boot. After each stored
// change, the registration is told to the remote device relay, and each
// device that joins or leaves the connected devices of a class is published
// as an event of the remote-device event class, with the handle as its
// deviceId.

const API_VERSION = '2.0';

const devices = new Map<string, RemoteDevice>();
const handlesByClass = new Map<string, string[]>();
// Sequence number of each class, incremented at each event of the class.
const sequenceByClass = new Map<string, number>();

// Boot task (server.ts, on the first 'ready' of Redis).
export async function clearStoredRegistry(): Promise<void> {
    await redisFunctions.clearRemoteDevices();
    registrationsCleared(API_VERSION);
}

// Storage first: if the write fails, the device does not enter the memory,
// the WebSocketServer is closed and the error goes up.
export async function addRemoteDevice(deviceClass: string, supportedTypes: string[], handle: string, wss: WebSocketServer, registeredBy: string): Promise<RemoteDevice> {
    const device = new RemoteDevice(deviceClass, supportedTypes, handle, wss, registeredBy);
    try {
        await storeDevice(device);
    } catch (err) {
        device.terminate();
        throw err;
    }
    devices.set(handle, device);

    const handles = [...(handlesByClass.get(deviceClass) ?? []), handle];
    handlesByClass.set(deviceClass, handles);
    announceDevice(device);
    return device;
}

// ABNT NBR 25608, C.6.15.2: replaces the class and the supported types of
// the registry of the handle and moves it between the class indexes. The
// memory changes before the projection; false if there is no registry with
// the handle.
export async function updateRemoteDevice(handle: string, deviceClass: string, supportedTypes: string[]): Promise<boolean> {
    const device = devices.get(handle);
    if (!device) {
        return false;
    }
    const previousClass = device.getClass();
    device.update(deviceClass, supportedTypes);
    const currentClass = device.getClass();
    if (currentClass !== previousClass) {
        handlesByClass.set(previousClass, (handlesByClass.get(previousClass) ?? []).filter(h => h !== handle));
        handlesByClass.set(currentClass, [...(handlesByClass.get(currentClass) ?? []), handle]);
    }
    await storeDevice(device);
    announceDevice(device);
    if (currentClass !== previousClass && device.isConnected()) {
        notifyAvailability('unavailable', previousClass, handle);
        notifyAvailability('available', currentClass, handle);
    }
    return true;
}

// Storage first: if the removal fails, the device stays registered and
// connected, and the error goes up.
export async function removeRemoteDevice(handle: string): Promise<boolean> {
    const device = devices.get(handle);
    if (!device) {
        return false;
    }
    const deviceClass = device.getClass();

    await redisFunctions.removeRemoteDevice(handle);
    // Another removal of the same handle (API and closing of the socket) may
    // have finished during the wait.
    if (devices.get(handle) !== device) {
        return true;
    }

    devices.delete(handle);
    handlesByClass.set(deviceClass, (handlesByClass.get(deviceClass) ?? []).filter(h => h !== handle));
    if (device.isConnected()) {
        notifyAvailability('unavailable', deviceClass, handle);
    }
    device.terminate();
    logger.info(`Remote device ${handle} unregistered.`);
    registrationChanged(API_VERSION, handle, undefined);
    return true;
}

// C.4.4: removes the registrations made by the client.
async function releaseClient(clientId: string): Promise<void> {
    const handles = [...devices.values()]
        .filter(device => device.registeredBy === clientId)
        .map(device => device.getHandle());
    for (const handle of handles) {
        await removeRemoteDevice(handle);
    }
}

export function getDevicesByClass(classId: string): RemoteDevice[] {
    const handles = handlesByClass.get(classId) ?? [];
    const result: RemoteDevice[] = [];
    for (const handle of handles) {
        const device = devices.get(handle);
        if (device) {
            result.push(device);
        }
    }
    return result;
}

export function getDeviceByHandle(handle: string): RemoteDevice | undefined {
    return devices.get(handle);
}

// Rewrites the whole projection of the registry.
async function storeDevice(device: RemoteDevice): Promise<void> {
    await redisFunctions.writeRemoteDevice(device.getHandle(), deviceRecord(device));
}

// Called by the device when its WebSocket connects: the registration is
// told to the relay and the device joins the connected ones of its class.
export function deviceConnected(device: RemoteDevice): void {
    announceDevice(device);
    notifyAvailability('available', device.getClass(), device.getHandle());
}

// Tells the registration, as stored, to the remote device relay.
function announceDevice(device: RemoteDevice): void {
    registrationChanged(API_VERSION, device.getHandle(), {
        deviceClass: device.getClass(),
        connected: device.isConnected(),
        send: (message: string) => device.sendText(message),
    });
}

// Relays a message of the WebSocket of the device.
export function relayDeviceMessage(handle: string, message: string): void {
    relayFromDevice(API_VERSION, handle, message);
}

function deviceRecord(device: RemoteDevice): Record<string, string> {
    return {
        deviceClass: device.getClass(),
        supportedTypes: JSON.stringify(device.getSupportedTypes()),
        url: device.getUrl(),
        registeredBy: device.registeredBy,
    };
}

// Increments the sequence number of the class and publishes the event
// (C.6.15.6, Table C.X5).
function notifyAvailability(eventType: 'available' | 'unavailable', deviceClass: string, handle: string): void {
    const sequence = (sequenceByClass.get(deviceClass) ?? 0) + 1;
    sequenceByClass.set(deviceClass, sequence);
    publishAvailability({
        eventType, classId: deviceClass, deviceId: handle, sequence, handle, apiVersion: API_VERSION,
    });
}

// Without an API to answer, a storage failure of the release goes to the
// log.
function releaseClientLogged(clientId: string): void {
    releaseClient(clientId).catch((err: Error) => {
        logger.error(`[remote-devices] release of the client ${clientId} failed: ${err.message}`);
    });
}

onAssociatedEnded(releaseClientLogged);
onClientBlocked(releaseClientLogged);
