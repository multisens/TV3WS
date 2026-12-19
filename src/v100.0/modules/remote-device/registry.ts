import { v4 as uuidv4 } from 'uuid';
import { WebSocket } from 'ws';
import { generateToken } from '../../util/token';
import { ClientType } from '../../util/client';
import { SessionClientType, SessionNotice } from './messages';

// C.6.15.1: communication session with the device, suspended while the
// connection of the device is lost: of a local client, on its connection
// to the local entry point or, through the broker, of
// aop-sensory-effect-manager or of the Ginga-NCL application, for which
// ginga-ncl-remote-device-manager talks
export type Session = {
    sessionId: string;
    clientId: string;
    clientType: SessionClientType;
    state: 'active' | 'suspended';
    peer: { kind: 'client'; ws: WebSocket } | { kind: 'broker' };
};

// Table C.X3: a session that ended while the connection of the device was
// lost, told to the device when it connects again
export type EndedSession = {
    sessionId: string;
    clientType: SessionClientType;
};

// clientId of the session of aop-sensory-effect-manager
export const SENSORY_EFFECT_MANAGER_ID = 'aop-sensory-effect-manager';

export default class Registry {
    public readonly handle = uuidv4();
    // Renewed when the registration changes class (C.6.15.2)
    public deviceId = uuidv4();
    public readonly token = generateToken();

    // Client that made the registration (C.4.4)
    public readonly registeredBy: string;

    protected deviceClass: string;
    protected supportedTypes: string[];

    // Token of the local entry point of each local client, by clientId
    protected localTokens = new Map<string, string>();
    protected ws?: WebSocket;
    protected disconnectedAt: number;

    // Communication sessions, by clientId: a local client has at most one
    // session with the device
    protected sessions = new Map<string, Session>();
    protected endedWhileDisconnected: EndedSession[] = [];

    // Table C.X4: local clients blocked by the device, by clientId
    protected blockedClients = new Set<string>();
    protected suspensionTimer?: NodeJS.Timeout;

    constructor(deviceClass: string, supportedTypes: string[], registeredBy: string) {
        this.registeredBy = registeredBy;
        this.deviceClass = deviceClass;
        this.supportedTypes = supportedTypes;
        this.disconnectedAt = Date.now();
    }

    public getDeviceClass(): string {
        return this.deviceClass;
    }

    public getSupportedTypes(): string[] {
        return this.supportedTypes;
    }

    public getLocalToken(clientId: string): string | undefined {
        return this.localTokens.get(clientId);
    }

    public getLocalTokens(): string[] {
        return [...this.localTokens.values()];
    }

    public getDisconnectedAt(): number {
        return this.disconnectedAt;
    }

    public setLocalToken(clientId: string, token: string): void {
        this.localTokens.set(clientId, token);
    }

    public deleteLocalToken(clientId: string): void {
        this.localTokens.delete(clientId);
    }

    public updateSupportedTypes(supportedTypes: string[]): void {
        this.supportedTypes = supportedTypes;
    }

    // The registration takes another class as a new one: a new deviceId, no
    // block and no local entry point, whose tokens are returned; handle,
    // token and connection of the device are kept
    public changeClass(deviceClass: string, supportedTypes: string[]): string[] {
        const localTokens = this.getLocalTokens();
        this.deviceClass = deviceClass;
        this.supportedTypes = supportedTypes;
        this.deviceId = uuidv4();
        this.blockedClients.clear();
        this.localTokens.clear();
        return localTokens;
    }

    // Figure C.X1: Connected while there is a connection of the device
    public isConnected(): boolean {
        return this.ws !== undefined;
    }

    public hasSessions(): boolean {
        return this.sessions.size > 0;
    }

    public sessionCount(): number {
        return this.sessions.size;
    }

    public getSessions(): Session[] {
        return [...this.sessions.values()];
    }

    public getSession(clientId: string): Session | undefined {
        return this.sessions.get(clientId);
    }

    public getSessionById(sessionId: string): Session | undefined {
        for (const session of this.sessions.values()) {
            if (session.sessionId === sessionId) {
                return session;
            }
        }
        return undefined;
    }

    public getSessionByConnection(ws: WebSocket): Session | undefined {
        for (const session of this.sessions.values()) {
            if (session.peer.kind === 'client' && session.peer.ws === ws) {
                return session;
            }
        }
        return undefined;
    }

    // Forms the session of the client, with a sessionId unique among the
    // sessions of the device
    public addSession(ws: WebSocket, clientId: string, clientType: ClientType): Session {
        return this.add({
            sessionId: uuidv4(), clientId, clientType, state: 'active', peer: { kind: 'client', ws },
        });
    }

    // Forms the session of a client whose messages come through the broker
    public addBrokerSession(clientId: string, clientType: SessionClientType): Session {
        return this.add({ sessionId: uuidv4(), clientId, clientType, state: 'active', peer: { kind: 'broker' } });
    }

    public removeSession(session: Session): void {
        this.sessions.delete(session.clientId);
    }

    public isBlocked(clientId: string): boolean {
        return this.blockedClients.has(clientId);
    }

    public block(clientId: string): void {
        this.blockedClients.add(clientId);
    }

    public recordEndedWhileDisconnected(session: Session): void {
        this.endedWhileDisconnected.push({ sessionId: session.sessionId, clientType: session.clientType });
    }

    // Returns the sessions that ended while the connection of the device was
    // lost and forgets them
    public takeEndedWhileDisconnected(): EndedSession[] {
        const ended = this.endedWhileDisconnected;
        this.endedWhileDisconnected = [];
        return ended;
    }

    // C.6.15.5: runs onExpire when the suspension of the sessions expires
    public startSuspension(durationMs: number, onExpire: () => void): void {
        this.cancelSuspension();
        this.suspensionTimer = setTimeout(onExpire, durationMs);
    }

    public cancelSuspension(): void {
        clearTimeout(this.suspensionTimer);
        this.suspensionTimer = undefined;
    }

    protected add(session: Session): Session {
        this.sessions.set(session.clientId, session);
        return session;
    }

    // Sends the Table C.X3 message to the device, if it is connected
    public notifyDevice(notice: SessionNotice): void {
        this.ws?.send(JSON.stringify(notice));
    }

    // Sends a text message to the device; false if it is not connected
    public sendText(message: string): boolean {
        if (!this.ws) {
            return false;
        }
        this.ws.send(message);
        return true;
    }

    public isDeviceConnection(ws: WebSocket): boolean {
        return this.ws === ws;
    }

    // Takes the new connection and closes the previous one, if any. Returns
    // true if the registry was disconnected
    public connect(ws: WebSocket): boolean {
        const previous = this.ws;
        this.ws = ws;
        previous?.close();
        return previous === undefined;
    }

    // Called when the socket has closed; ignores a socket that is no longer
    // the current one. Returns true if the socket was the current one
    public disconnect(ws: WebSocket): boolean {
        if (this.ws !== ws) {
            return false;
        }
        this.ws = undefined;
        this.disconnectedAt = Date.now();
        return true;
    }

    // Closes the connection of the device, if any; disconnect() runs when
    // the socket closes
    public close(): void {
        this.ws?.close();
    }
}
