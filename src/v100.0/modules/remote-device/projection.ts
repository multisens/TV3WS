import logger from '../../../logger';
import { clearRemoteDevicesV100, removeRemoteDeviceV100, writeRemoteDeviceV100 } from '../../../redis-functions';
import { registrationChanged, registrationsCleared } from '../../../modules/sensory-effect-relay';
import Registry from './registry';

export const API_VERSION = '100.0';

// Sends a message of aop-sensory-effect-manager to the device of the
// registry; false if the device is not connected
export type ManagerSender = (registry: Registry, message: string) => boolean;

// Pending writes of each handle; a write starts after the previous one of
// the same handle
const queueByHandle = new Map<string, Promise<void>>();

// Resolved by startProjection, after the boot cleanup; the first write of
// each handle waits for it
let resolveCleared: () => void = () => undefined;
const cleared = new Promise<void>((resolve) => {
    resolveCleared = resolve;
});

// Boot: removes the projection left by a previous run, tells the sensory
// effect relay that no registration is left and lets the writes start
export async function startProjection(): Promise<void> {
    await clearRemoteDevicesV100();
    registrationsCleared(API_VERSION);
    resolveCleared();
}

// Enqueues the projection of the registry of the handle as it is when the
// write runs: current() gives the registry, or undefined once it is
// removed; after the write, the registry is told to the sensory effect
// relay, which sends to the device through sendFromManager. A failure is
// logged; the next write of the handle rewrites the whole record
export function projectRegistry(
    handle: string,
    current: () => Registry | undefined,
    sendFromManager: ManagerSender,
): void {
    const previous = queueByHandle.get(handle) ?? cleared;
    const next = writeAfter(previous, handle, current, sendFromManager);
    queueByHandle.set(handle, next);
    void forgetWhenDone(handle, next);
}

// Waits for the previous write of the handle and writes; never rejects
async function writeAfter(
    previous: Promise<void>,
    handle: string,
    current: () => Registry | undefined,
    sendFromManager: ManagerSender,
): Promise<void> {
    await previous;
    try {
        await writeAndAnnounce(handle, current(), sendFromManager);
    } catch (err) {
        logger.error(`[v100.0 remote-device] projection of ${handle} not written: ${(err as Error).message}`);
    }
}

// Drops the queue of the handle once its last write is done
async function forgetWhenDone(handle: string, next: Promise<void>): Promise<void> {
    await next;
    if (queueByHandle.get(handle) === next) {
        queueByHandle.delete(handle);
    }
}

async function writeAndAnnounce(
    handle: string,
    registry: Registry | undefined,
    sendFromManager: ManagerSender,
): Promise<void> {
    await writeProjection(handle, registry);
    registrationChanged(API_VERSION, handle, registry && {
        deviceClass: registry.getDeviceClass(),
        connected: registry.isConnected(),
        send: (message: string) => sendFromManager(registry, message),
    });
}

async function writeProjection(handle: string, registry: Registry | undefined): Promise<void> {
    if (registry === undefined) {
        await removeRemoteDeviceV100(handle);
        return;
    }
    await writeRemoteDeviceV100(handle, projectionOf(registry));
}

// Fields of v100.0:remote-device:{handle}; neither the token of the entry
// point nor the connections
function projectionOf(registry: Registry): Record<string, string> {
    return {
        deviceId: registry.deviceId,
        deviceClass: registry.getDeviceClass(),
        supportedTypes: JSON.stringify(registry.getSupportedTypes()),
        state: registry.isConnected() ? 'connected' : 'registered',
        disconnectedAt: String(registry.getDisconnectedAt()),
        registeredBy: registry.registeredBy,
    };
}
