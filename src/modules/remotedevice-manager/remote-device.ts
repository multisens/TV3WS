import { RawData, WebSocket, WebSocketServer } from 'ws';
import core from '../../core';
import logger from '../../logger';
import { deviceConnected, relayDeviceMessage, removeRemoteDevice } from './manager';
import { closeEntryPoint, entryPointUrl } from './entry-point';

export default class RemoteDevice {
    // Client that made the registration (ABNT NBR 25608, C.4.4)
    public readonly registeredBy: string;

    protected handle: string;
    protected deviceClass: string;
    protected supportedTypes: string[];

    protected ws?: WebSocket;
    protected wss: WebSocketServer;
    protected lws?: WebSocket;
    protected lwss?: WebSocketServer;

    protected bridge: boolean;

    constructor(deviceClass: string, supportedTypes: string[], handle: string, wss: WebSocketServer, registeredBy: string) {
        this.registeredBy = registeredBy;
        this.deviceClass = deviceClass;
        this.supportedTypes = supportedTypes;
        this.handle = handle;
        this.wss = wss;
        this.bridge = false;

        logger.info(`Remote device created with handle ${this.handle}`);
        wss.on('connection', (ws) => this.onWebSocketConnection(ws));
    }

    // C.6.15.2: replaces the class and the supported types; the handle and the
    // connections are kept.
    public update(deviceClass: string, supportedTypes: string[]): void {
        this.deviceClass = deviceClass;
        this.supportedTypes = supportedTypes;
    }

    public getClass(): string {
        return this.deviceClass;
    }

    public getHandle(): string {
        return this.handle;
    }

    public getSupportedTypes(): string[] {
        return this.supportedTypes;
    }

    // url of Table C.76: wss:// when the entry point of the device has TLS.
    public getUrl(): string {
        return entryPointUrl(this.wss, core.server.url);
    }

    // url of Table C.80: ws://; empty while there is no local entry point.
    public getLocalEntryPointUrl(): string {
        if (!this.lwss) {
            return '';
        }
        return entryPointUrl(this.lwss, core.server.url);
    }

    // Figure C.7: connected while the WebSocket of the device is open.
    public isConnected(): boolean {
        return this.ws !== undefined;
    }

    // Sends a text message to the device; false if it is not connected.
    public sendText(message: string): boolean {
        if (!this.ws) {
            return false;
        }
        this.ws.send(message);
        return true;
    }

    public addLocalEntryPoint(lwss: WebSocketServer): void {
        if (this.lwss && this.lwss !== lwss) {
            closeEntryPoint(this.lwss);
        }
        this.lwss = lwss;
        lwss.on('connection', (ws) => this.onLocalClientConnection(ws));
    }

    // Closes the local client and the local entry point; nothing else is
    // passed on to a local client.
    public removeLocalEntryPoint(): void {
        this.lws?.close();
        if (this.lwss) {
            closeEntryPoint(this.lwss);
        }
        this.lws = undefined;
        this.lwss = undefined;
        this.bridge = false;
    }

    public terminate(): void {
        this.ws?.close();
        closeEntryPoint(this.wss);
        this.removeLocalEntryPoint();
    }

    protected onWebSocketConnection(ws: WebSocket): void {
        logger.info(`${this.handle} connected.`);
        this.ws = ws;

        ws.on('close', () => {
            logger.info(`${this.handle} disconnected.`);
            // Without an API to answer, a storage failure goes to the log.
            removeRemoteDevice(this.handle).catch((err: Error) => {
                logger.error(`[remote-devices] removal of ${this.handle} after the disconnection failed: ${err?.message}`);
            });
        });

        ws.on('message', (message) => this.onWebSocketMessage(message));
        deviceConnected(this);
    }

    // Relays the message to the platform component of the class of the
    // device and, with a local client, passes it on to it.
    protected onWebSocketMessage(message: RawData): void {
        const msg = message.toString();
        logger.debug(`Device ${this.handle} sent message ${msg}`);
        relayDeviceMessage(this.handle, msg);
        if (this.bridge) {
            this.sendLocalClientMessage(msg);
        }
    }

    protected onLocalClientConnection(lws: WebSocket): void {
        logger.info(`Local client connected to device ${this.handle}.`);
        this.lws = lws;
        lws.on('close', () => {
            logger.info(`Local client disconnected from device ${this.handle}.`);
        });
        lws.on('message', (message) => this.onLocalClientMessage(message));
        this.bridge = true;
    }

    protected onLocalClientMessage(message: RawData): void {
        const msg = message.toString();
        logger.debug(`Local client sent message ${msg} to device ${this.handle}.`);
        this.ws?.send(msg);
    }

    protected sendLocalClientMessage(msg: string): void {
        this.lws?.send(msg);
    }
}
