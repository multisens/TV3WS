import { generateToken } from '../../util/token';
import { ClientType } from '../../util/client';
import { RawData, WebSocket } from 'ws';
import { positiveIntFromEnv } from '../../../util';
import logger from '../../../logger';
import {
    CLOSE_CLOSED_BY_DEVICE, CLOSE_DEVICE_UNAVAILABLE, CLOSE_REFUSED_BY_DEVICE, CLOSE_SESSION_LIMIT_REACHED,
    CloseSession, parseDeviceMessage, parseJson, sendAndClose, SessionClientType, SessionEnded, SessionRefused,
    SessionStateNotice,
} from './messages';
import { currentAssociatedId, onAssociatedEnded } from '../../../modules/associated-app';
import { onClientBlocked } from '../../../modules/client-revocation';
import { listeners } from '../notifications/listeners';
import { publishAvailability, relayFromDevice, SENSORY_EFFECT_CLASS } from '../../../modules/remote-device-relay';
import { API_VERSION, projectRegistry } from './projection';
import Registry, { SENSORY_EFFECT_MANAGER_ID, Session } from './registry';

// Who talks, in the logs, for the Ginga-NCL application
const REMOTE_DEVICE_MANAGER_ID = 'ginga-ncl-remote-device-manager';

// Entry point identified by a token in the URL path: the one of the device
// (C.6.15.2) or the local one of a local client for the device (C.6.15.5)
export type EntryPoint =
    | { kind: 'device'; registry: Registry }
    | { kind: 'local'; registry: Registry; clientId: string; clientType: ClientType };

export type LocalEntryPoint = Extract<EntryPoint, { kind: 'local' }>;

export enum EventType {
    AVAILABLE = 'available',
    UNAVAILABLE = 'unavailable'
}

export type RemoteDeviceEvent = {
    eventType: EventType;
    classId: string;
    deviceId: string;
    sequence: number;
};

// C.6.15.6, Table C.X5
export const REMOTE_DEVICE_EVENT_CLASS = 'remote-device';

// C.6.15.5: limit of simultaneous communication sessions of a device
const MAX_SESSIONS_PER_DEVICE = positiveIntFromEnv('MAX_SESSIONS_PER_DEVICE');

// C.6.15.5: duration of the suspension of the sessions of a device
const SESSION_SUSPENSION_MS = positiveIntFromEnv('SESSION_SUSPENSION_MS');

// C.6.15.5: messages to the peer of a suspended or resumed session
const SESSION_SUSPENDED: SessionStateNotice = { event: 'sessionSuspended' };
const SESSION_RESUMED: SessionStateNotice = { event: 'sessionResumed' };

// Close code of each refusal of a local connection (C.6.15.5)
const CLOSE_CODE_OF_REFUSAL: Record<SessionRefused['reason'], number> = {
    deviceUnavailable: CLOSE_DEVICE_UNAVAILABLE,
    sessionLimitReached: CLOSE_SESSION_LIMIT_REACHED,
    refusedByDevice: CLOSE_REFUSED_BY_DEVICE,
};

class RegistryManager {
    protected registryByHandle = new Map<string, Registry>();
    protected entryPointByToken = new Map<string, EntryPoint>();
    protected registryByClass = new Map<string, Set<Registry>>();
    protected sequenceByClass = new Map<string, number>();

    public addRegistry(deviceClass: string, supportedTypes: string[], registeredBy: string): Registry {
        const registry = new Registry(deviceClass, supportedTypes, registeredBy);
        this.registryByHandle.set(registry.handle, registry);
        this.entryPointByToken.set(registry.token, { kind: 'device', registry });
        this.addToClass(registry);
        this.project(registry.handle);
        return registry;
    }

    // Returns false if there is no registry with the handle
    public updateRegistry(handle: string, deviceClass: string, supportedTypes: string[]): boolean {
        const registry = this.registryByHandle.get(handle);
        if (!registry) {
            return false;
        }
        if (registry.getDeviceClass() === deviceClass) {
            registry.updateSupportedTypes(supportedTypes);
            this.project(handle);
            return true;
        }
        this.changeClass(registry, deviceClass, supportedTypes);
        this.project(handle);
        return true;
    }

    // Removes the registry and its entry points, device and local, from every
    // map, ends its sessions, active or suspended, and closes the connection
    // of the device. Returns false if there is no registry with the handle
    public removeRegistry(handle: string): boolean {
        const registry = this.registryByHandle.get(handle);
        if (!registry) {
            return false;
        }
        registry.cancelSuspension();
        this.endSessionsByUnavailability(registry);
        if (registry.isConnected()) {
            this.notify(EventType.UNAVAILABLE, registry);
        }
        this.registryByHandle.delete(handle);
        this.entryPointByToken.delete(registry.token);
        for (const token of registry.getLocalTokens()) {
            this.entryPointByToken.delete(token);
        }
        this.removeFromClass(registry);
        registry.close();
        this.project(handle);
        return true;
    }

    // Figure C.X1: the device connects to its entry point and its suspended
    // sessions are resumed; a connection that replaces another keeps the
    // device available and its sessions as they are
    public connect(registry: Registry, ws: WebSocket): void {
        const becameAvailable = registry.connect(ws);
        if (becameAvailable) {
            this.resumeSessions(registry);
            this.notify(EventType.AVAILABLE, registry);
            this.project(registry.handle);
        }
    }

    // C.6.15.5: decides the connection of a local client to its local entry
    // point: replaces the connection of the session of the client, active or
    // suspended, refuses it or forms the session. Synchronous: no await
    // between the decision and the change of the sessions
    public connectClient(entryPoint: LocalEntryPoint, ws: WebSocket): void {
        const { registry, clientId, clientType } = entryPoint;

        const session = registry.getSession(clientId);
        if (session?.peer.kind === 'client') {
            const previous = session.peer.ws;
            session.peer.ws = ws;
            previous.close();
            if (session.state === 'suspended') {
                deliver(registry, session, SESSION_SUSPENDED);
            }
            return;
        }

        const refusal = refusalOf(registry, clientId);
        if (refusal) {
            sendAndClose(ws, refusal, CLOSE_CODE_OF_REFUSAL[refusal.reason]);
            return;
        }

        const opened = registry.addSession(ws, clientId, clientType);
        this.open(registry, opened);
    }

    // C.6.15.4 and C.6.15.5: a message for the device that comes through
    // the broker: of aop-sensory-effect-manager, for the sensory-effect
    // class, or, for the other classes, of the running Ginga-NCL
    // application, as an associated local client, for which
    // ginga-ncl-remote-device-manager talks. Returns false if the device is
    // not connected
    public sendFromBroker(registry: Registry, text: string): boolean {
        if (registry.getDeviceClass() === SENSORY_EFFECT_CLASS) {
            return this.sendAs(registry, text, SENSORY_EFFECT_MANAGER_ID, 'sensoryEffectManager');
        }
        void this.sendFromApplication(registry, text);
        return registry.isConnected();
    }

    // The running application, read at each message, is the client of the
    // session; without one, or once the registration is removed, the
    // message is discarded
    protected async sendFromApplication(registry: Registry, text: string): Promise<void> {
        let clientId: string | undefined;
        try {
            clientId = await currentAssociatedId();
        } catch (err) {
            discarded('client', REMOTE_DEVICE_MANAGER_ID, `running application not read: ${(err as Error).message}`);
            return;
        }
        if (clientId === undefined) {
            discarded('client', REMOTE_DEVICE_MANAGER_ID, 'no application running');
            return;
        }
        if (this.registryByHandle.get(registry.handle) !== registry) {
            return;
        }
        this.sendAs(registry, text, clientId, 'associated');
    }

    // The first message of the client forms its session, or gets the
    // refusal of C.6.15.5 on the topic of the messages of the device; a
    // message of a suspended session is discarded; the others go to the
    // device in the envelope of Table C.X2. Returns false if the device is
    // not connected
    protected sendAs(registry: Registry, text: string, clientId: string, clientType: SessionClientType): boolean {
        const message = parseJson(text);
        if (message === undefined) {
            discarded('client', clientId, 'not JSON');
            return registry.isConnected();
        }
        let session = registry.getSession(clientId);
        if (!session) {
            const refusal = refusalOf(registry, clientId);
            if (refusal) {
                relayFromDevice(API_VERSION, registry.handle, JSON.stringify(refusal));
                return registry.isConnected();
            }
            session = registry.addBrokerSession(clientId, clientType);
            this.open(registry, session);
        }
        if (session.state === 'suspended') {
            return false;
        }
        registry.sendText(JSON.stringify({ sessionId: session.sessionId, message }));
        return true;
    }

    // Figure C.X1: the connection of the device was lost and its sessions
    // are suspended. Ignores a replaced connection and a removed registry,
    // whose event removeRegistry emitted
    public disconnect(registry: Registry, ws: WebSocket): void {
        const wasCurrent = registry.disconnect(ws);
        const isRegistered = this.registryByHandle.get(registry.handle) === registry;
        if (wasCurrent && isRegistered) {
            this.suspendSessions(registry);
            this.notify(EventType.UNAVAILABLE, registry);
            this.project(registry.handle);
        }
    }

    // C.6.15.1: the connection of a local client closed. Ends its session if
    // the socket is the one of the session; a refused or replaced socket is
    // ignored
    public disconnectClient(registry: Registry, ws: WebSocket): void {
        const session = registry.getSessionByConnection(ws);
        if (!session) {
            return;
        }
        this.closeSession(registry, session);
    }

    // C.6.15.4, Table C.X2: forwards a message of the device, without the
    // envelope, to the peer of the session in "sessionId" or, without it, to
    // the peers of every session. A binary message, one that is not JSON,
    // one that is not an envelope and one with an unknown "sessionId" are
    // discarded; the control message of Table C.X4 is handled and not
    // forwarded. A message of a replaced connection of the device is dropped
    public forwardFromDevice(registry: Registry, ws: WebSocket, data: RawData, isBinary: boolean): void {
        if (!registry.isDeviceConnection(ws)) {
            return;
        }
        if (isBinary) {
            discarded('device', registry.handle, 'binary message');
            return;
        }
        const text = data.toString();
        const parsed = parseDeviceMessage(text);
        if (parsed.kind === 'invalid') {
            discarded('device', registry.handle, parsed.reason);
            return;
        }
        if (parsed.kind === 'closeSession') {
            this.closeSessionByDevice(registry, parsed.closeSession);
            return;
        }
        const { sessionId, message } = parsed.envelope;
        if (sessionId === undefined) {
            for (const session of registry.getSessions()) {
                deliver(registry, session, message);
            }
            return;
        }
        const session = registry.getSessionById(sessionId);
        if (!session) {
            discarded('device', registry.handle, `no session ${sessionId}`);
            return;
        }
        deliver(registry, session, message);
    }

    // C.6.15.4, Table C.X2: forwards a message of a local client to the
    // device, in the envelope with the "sessionId" of its session. A message
    // of a socket that is not the one of a session and one of a suspended
    // session (C.6.15.5) are dropped; a binary message and one that is not
    // JSON are discarded
    public forwardFromClient(registry: Registry, ws: WebSocket, data: RawData, isBinary: boolean): void {
        const session = registry.getSessionByConnection(ws);
        if (!session || session.state === 'suspended') {
            return;
        }
        if (isBinary) {
            discarded('client', session.clientId, 'binary message');
            return;
        }
        const message = parseJson(data.toString());
        if (message === undefined) {
            discarded('client', session.clientId, 'not JSON');
            return;
        }
        registry.sendText(JSON.stringify({ sessionId: session.sessionId, message }));
    }

    // Removes every registration, as removeRegistry does for each one
    public clear(): void {
        for (const handle of [...this.registryByHandle.keys()]) {
            this.removeRegistry(handle);
        }
    }

    public size(): number {
        return this.registryByHandle.size;
    }

    public getRegistryByClass(deviceClass: string): Set<Registry> {
        return this.registryByClass.get(deviceClass) ?? new Set<Registry>();
    }

    public getRegistryByHandle(handle: string): Registry | undefined {
        return this.registryByHandle.get(handle);
    }

    public getEntryPoint(token: string): EntryPoint | undefined {
        return this.entryPointByToken.get(token);
    }

    // Table C.X5: sequence number of the class; 0 for a class without events
    public getSequence(deviceClass: string): number {
        return this.sequenceByClass.get(deviceClass) ?? 0;
    }

    public getConnected(deviceClass: string): Set<Registry> {
        const result = new Set<Registry>();
        for (const registry of this.getRegistryByClass(deviceClass)) {
            if (registry.isConnected()) {
                result.add(registry);
            }
        }
        return result;
    }

    // C.6.15.2, Table C.76: removes the registration disconnected for the
    // longest time. Returns false if every registration is connected
    public discardOldestDisconnected(): boolean {
        let oldest: Registry | undefined;
        for (const registry of this.registryByHandle.values()) {
            if (registry.isConnected()) {
                continue;
            }
            if (!oldest || registry.getDisconnectedAt() < oldest.getDisconnectedAt()) {
                oldest = registry;
            }
        }
        if (!oldest) {
            return false;
        }
        this.removeRegistry(oldest.handle);
        return true;
    }

    // C.4.4: releases the resources of the client: removes the registrations
    // it made, ends its communication sessions, also the ones through the
    // broker, closing its connections without a message, and removes its
    // local entry points and its notification listeners
    public releaseClient(clientId: string): void {
        for (const registry of [...this.registryByHandle.values()]) {
            if (registry.registeredBy === clientId) {
                this.removeRegistry(registry.handle);
            }
        }
        for (const registry of this.registryByHandle.values()) {
            const session = registry.getSession(clientId);
            if (!session) {
                continue;
            }
            this.closeSession(registry, session);
            if (session.peer.kind === 'client') {
                session.peer.ws.close();
            }
        }
        this.removeClientEntryPoints(clientId);
        listeners.removeClientListeners(clientId);
    }

    // Returns the token of the local entry point of the client for the
    // registry, creating it on the first call
    public addLocalEntryPoint(registry: Registry, clientId: string, clientType: ClientType): string {
        const existing = registry.getLocalToken(clientId);
        if (existing) {
            return existing;
        }
        const token = generateToken();
        registry.setLocalToken(clientId, token);
        this.entryPointByToken.set(token, { kind: 'local', registry, clientId, clientType });
        return token;
    }

    // Removes the local entry points of the client for every registry
    public removeClientEntryPoints(clientId: string): void {
        for (const registry of this.registryByHandle.values()) {
            const token = registry.getLocalToken(clientId);
            if (token) {
                registry.deleteLocalToken(clientId);
                this.entryPointByToken.delete(token);
            }
        }
    }

    // Table C.X5: increments the sequence number of the class of the
    // registry and delivers the event to the listeners of the remote-device
    // event class, unfiltered or filtered by that class, and to the broker
    protected notify(eventType: EventType, registry: Registry): void {
        const deviceClass = registry.getDeviceClass();
        const sequence = this.getSequence(deviceClass) + 1;
        this.sequenceByClass.set(deviceClass, sequence);

        const event: RemoteDeviceEvent = { eventType, classId: deviceClass, deviceId: registry.deviceId, sequence };
        listeners.publish(REMOTE_DEVICE_EVENT_CLASS, event, (params) => {
            return params.classId === undefined || params.classId === deviceClass;
        });
        publishAvailability({ ...event, handle: registry.handle, apiVersion: API_VERSION });
    }

    // Enqueues the projection in Redis of the registry of the handle, after
    // the change in memory
    protected project(handle: string): void {
        const current = () => this.registryByHandle.get(handle);
        const sendFromBroker = (registry: Registry, message: string) => this.sendFromBroker(registry, message);
        projectRegistry(handle, current, sendFromBroker);
    }

    // Tells the device the new session (Table C.X3) and projects the registry
    protected open(registry: Registry, session: Session): void {
        registry.notifyDevice({ event: 'sessionOpened', sessionId: session.sessionId, clientType: session.clientType });
        this.project(registry.handle);
    }

    // Ends the session and tells the device
    protected closeSession(registry: Registry, session: Session): void {
        registry.removeSession(session);
        this.tellDeviceEnded(registry, session);
        this.project(registry.handle);
    }

    // Table C.X4: ends the session in "sessionId", telling its local client,
    // with blockedByDevice if "block" is true, and then the device, and
    // blocks the client if "block" is true; an unknown "sessionId" is
    // discarded
    protected closeSessionByDevice(registry: Registry, request: CloseSession): void {
        const session = registry.getSessionById(request.sessionId);
        if (!session) {
            discarded('device', registry.handle, `closeSession of no session ${request.sessionId}`);
            return;
        }
        if (request.block) {
            registry.block(session.clientId);
        }
        registry.removeSession(session);
        const reason = request.block ? 'blockedByDevice' : 'closedByDevice';
        end(registry, session, { event: 'sessionEnded', reason }, CLOSE_CLOSED_BY_DEVICE);
        this.tellDeviceEnded(registry, session);
        this.project(registry.handle);
    }

    // The registration that changes class starts over: its sessions end,
    // its local entry points and blocks are dropped and it gets a new
    // deviceId; the device leaves the old class and enters the new one
    protected changeClass(registry: Registry, deviceClass: string, supportedTypes: string[]): void {
        registry.cancelSuspension();
        this.endSessionsByUnavailability(registry);
        if (registry.isConnected()) {
            this.notify(EventType.UNAVAILABLE, registry);
        }
        this.removeFromClass(registry);
        for (const token of registry.changeClass(deviceClass, supportedTypes)) {
            this.entryPointByToken.delete(token);
        }
        this.addToClass(registry);
        if (registry.isConnected()) {
            this.notify(EventType.AVAILABLE, registry);
        }
    }

    // Table C.X3: tells the device the end of the session or, while its
    // connection is lost, keeps the end to tell it when it connects again
    protected tellDeviceEnded(registry: Registry, session: Session): void {
        if (registry.isConnected()) {
            registry.notifyDevice({ event: 'sessionClosed', sessionId: session.sessionId, clientType: session.clientType });
            return;
        }
        registry.recordEndedWhileDisconnected(session);
    }

    // C.6.15.5: suspends the sessions of the device, tells each local client
    // and starts the suspension
    protected suspendSessions(registry: Registry): void {
        if (!registry.hasSessions()) {
            return;
        }
        for (const session of registry.getSessions()) {
            session.state = 'suspended';
            deliver(registry, session, SESSION_SUSPENDED);
        }
        registry.startSuspension(SESSION_SUSPENSION_MS, () => this.expireSuspension(registry));
    }

    // C.6.15.5: the suspension expired; each session ends, its local client is
    // told so and the end is kept to tell the device
    protected expireSuspension(registry: Registry): void {
        for (const session of registry.getSessions()) {
            registry.removeSession(session);
            registry.recordEndedWhileDisconnected(session);
            end(registry, session, { event: 'sessionEnded', reason: 'deviceUnavailable' }, CLOSE_DEVICE_UNAVAILABLE);
        }
        this.project(registry.handle);
    }

    // Table C.X3 and C.6.15.5: the device connected again. Before any other
    // message, it gets sessionResumed for each suspended session and
    // sessionClosed for each session that ended meanwhile; then each local
    // client of a resumed session is told so
    protected resumeSessions(registry: Registry): void {
        registry.cancelSuspension();
        const resumed = registry.getSessions();
        for (const session of resumed) {
            registry.notifyDevice({ event: 'sessionResumed', sessionId: session.sessionId, clientType: session.clientType });
        }
        for (const ended of registry.takeEndedWhileDisconnected()) {
            registry.notifyDevice({ event: 'sessionClosed', sessionId: ended.sessionId, clientType: ended.clientType });
        }
        for (const session of resumed) {
            session.state = 'active';
            deliver(registry, session, SESSION_RESUMED);
        }
    }

    // C.6.15.5: the registration is removed or changes class; each local
    // client in a session, active or suspended, is told so and its
    // connection closed, and the device is told each end
    protected endSessionsByUnavailability(registry: Registry): void {
        for (const session of registry.getSessions()) {
            registry.removeSession(session);
            end(registry, session, { event: 'sessionEnded', reason: 'deviceUnavailable' }, CLOSE_DEVICE_UNAVAILABLE);
            this.tellDeviceEnded(registry, session);
        }
    }

    protected addToClass(registry: Registry): void {
        const deviceClass = registry.getDeviceClass();
        let classSet = this.registryByClass.get(deviceClass);
        if (!classSet) {
            classSet = new Set<Registry>();
            this.registryByClass.set(deviceClass, classSet);
        }
        classSet.add(registry);
    }

    // Deletes the class entry when its last registry leaves
    protected removeFromClass(registry: Registry): void {
        const deviceClass = registry.getDeviceClass();
        const classSet = this.registryByClass.get(deviceClass);
        if (!classSet) {
            return;
        }
        classSet.delete(registry);
        if (classSet.size === 0) {
            this.registryByClass.delete(deviceClass);
        }
    }
}

// C.6.15.5: the refusal of a new session of the client with the device:
// blocked, device not available or limit of sessions reached; undefined if
// the session can be formed
function refusalOf(registry: Registry, clientId: string): SessionRefused | undefined {
    if (registry.isBlocked(clientId)) {
        return { event: 'sessionRefused', reason: 'refusedByDevice' };
    }
    if (!registry.isConnected()) {
        return { event: 'sessionRefused', reason: 'deviceUnavailable' };
    }
    if (registry.sessionCount() >= MAX_SESSIONS_PER_DEVICE) {
        return { event: 'sessionRefused', reason: 'sessionLimitReached' };
    }
    return undefined;
}

// Delivers to the peer of the session a message of the device or of
// TV 3.0 WebServices: to the local client on its connection, to the peer
// through the broker on the topic of the messages of the device
function deliver(registry: Registry, session: Session, message: unknown): void {
    const text = JSON.stringify(message);
    if (session.peer.kind === 'client') {
        session.peer.ws.send(text);
        return;
    }
    relayFromDevice(API_VERSION, registry.handle, text);
}

// Tells the peer of the session its end and, for a local client, closes
// its connection with the code
function end(registry: Registry, session: Session, ended: SessionEnded, code: number): void {
    if (session.peer.kind === 'client') {
        sendAndClose(session.peer.ws, ended, code);
        return;
    }
    deliver(registry, session, ended);
}

// Logs a message discarded by the forwarding: from the device of the handle
// or from the local client of the clientid
function discarded(from: 'device' | 'client', id: string, reason: string): void {
    logger.error(`[v100.0 remote-device] message of ${from} ${id} discarded: ${reason}`);
}

// Single instance shared by the API and the entry server
export const registries = new RegistryManager();

listeners.defineEventClass(REMOTE_DEVICE_EVENT_CLASS);
onAssociatedEnded((associatedId) => registries.releaseClient(associatedId));
onClientBlocked((clientId) => registries.releaseClient(clientId));

