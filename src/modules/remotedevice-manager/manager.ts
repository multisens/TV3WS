import { WebSocketServer } from 'ws';
import logger from '../../logger';
import mqttClient, { TOPICS } from '../../mqtt-client';
import * as redisFunctions from '../../redis-functions';
import { Application, associatedIdOf, onAssociatedEnded, onAssociatedStarted } from '../associated-app';
import { onClientBlocked } from '../client-revocation';
import { readDocNodes } from '../doc-nodes';
import RemoteDevice from './remote-device';

// The registry lives in the memory of the process, with the WebSockets; each
// registration is projected whole in remote-device:{handle}, through
// redis-functions, and the projection is cleared on boot.

const devices = new Map<string, RemoteDevice>();
const handlesByClass = new Map<string, string[]>();

// Boot task (server.ts, on the first 'ready' of Redis).
export async function clearStoredRegistry(): Promise<void> {
    await redisFunctions.clearRemoteDevices();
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
    publishClass(deviceClass);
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
        publishClass(previousClass);
        publishClass(currentClass);
    }
    await storeDevice(device);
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
    device.terminate();
    logger.info(`Remote device ${handle} unregistered.`);
    publishClass(deviceClass);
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

// Retained list of the handles of the class; empty when there is none.
function publishClass(deviceClass: string): void {
    const handles = handlesByClass.get(deviceClass) ?? [];
    const payload = handles.length > 0 ? JSON.stringify(handles) : '';
    mqttClient.publish(`${TOPICS.devices}/${deviceClass}`, payload, true);
}

function deviceRecord(device: RemoteDevice): Record<string, string> {
    return {
        deviceClass: device.getClass(),
        supportedTypes: JSON.stringify(device.getSupportedTypes()),
        url: device.getUrl(),
        registeredBy: device.registeredBy,
    };
}

// The nodes of the document of the application that starts, read from
// app:doc-nodes, each one associated to the device it names, if the device
// supports its type; the nodes of a previous application are released.
async function onApplicationStarted(application: Application): Promise<void> {
    const nodes = await readDocNodes(application.serviceContextId, application.appId);
    for (const device of devices.values()) {
        if (device.getNodeApplication() !== undefined) {
            device.removeNode();
        }
    }
    for (const node of nodes) {
        const device = devices.get(node.device);
        if (device?.support(node.mimeType)) {
            device.setNode(node, application);
        }
    }
}

// Releases the nodes of the application that ends.
function onApplicationEnded(associatedId: string): void {
    for (const device of devices.values()) {
        const application = device.getNodeApplication();
        if (application !== undefined && associatedIdOf(application) === associatedId) {
            device.removeNode();
        }
    }
}

// Without an API to answer, a storage failure of the release goes to the
// log.
function releaseClientLogged(clientId: string): void {
    releaseClient(clientId).catch((err: Error) => {
        logger.error(`[remote-devices] release of the client ${clientId} failed: ${err.message}`);
    });
}

onAssociatedStarted(onApplicationStarted);
onAssociatedEnded(onApplicationEnded);
onAssociatedEnded(releaseClientLogged);
onClientBlocked(releaseClientLogged);
