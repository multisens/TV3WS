import { WebSocket } from 'ws';
import { ClientType } from '../../util/client';

// Table C.X3: who holds the session; aop-sensory-effect-manager has a value
// of its own, outside the two of the table
export type SessionClientType = ClientType | 'sensoryEffectManager';

// C.6.15.4, Table C.X3: message to the device on each formation and end of
// a communication session
export type SessionNotice = {
    event: 'sessionOpened' | 'sessionResumed' | 'sessionClosed';
    sessionId: string;
    clientType: SessionClientType;
};

// C.6.15.5: messages to the local client refused or whose session ends
export type SessionRefused = {
    event: 'sessionRefused';
    reason: 'deviceUnavailable' | 'sessionLimitReached' | 'refusedByDevice';
};

export type SessionEnded = {
    event: 'sessionEnded';
    reason: 'deviceUnavailable' | 'closedByDevice' | 'blockedByDevice';
};

// C.6.15.5: messages to the local client whose session is suspended or
// resumed
export type SessionStateNotice = {
    event: 'sessionSuspended' | 'sessionResumed';
};

// C.6.15.4, Table C.X2: envelope of a message between TV 3.0 WebServices
// and the device
export type Envelope = {
    sessionId?: string;
    message: unknown;
};

// C.6.15.4, Table C.X4: request of the device to close a session; "block"
// is false when omitted
export type CloseSession = {
    sessionId: string;
    block: boolean;
};

// What a text message of the device is: an envelope, the control message
// of Table C.X4 or neither
export type DeviceMessage =
    | { kind: 'envelope'; envelope: Envelope }
    | { kind: 'closeSession'; closeSession: CloseSession }
    | { kind: 'invalid'; reason: string };

// Close codes of the local connections refused or whose session ends
export const CLOSE_SESSION_LIMIT_REACHED = 4001;
export const CLOSE_DEVICE_UNAVAILABLE = 4002;
export const CLOSE_REFUSED_BY_DEVICE = 4003;
export const CLOSE_CLOSED_BY_DEVICE = 4004;

// Sends the message as the last one on the connection and closes it with
// the code
export function sendAndClose(ws: WebSocket, message: SessionRefused | SessionEnded, code: number): void {
    ws.send(JSON.stringify(message));
    ws.close(code);
}

// Table C.X2: classifies a text message of the device. A JSON object with
// "event" and without "message" is a control message (Table C.X4); one
// with "message" is an envelope, whose "sessionId", if present, is a string
export function parseDeviceMessage(text: string): DeviceMessage {
    const parsed = parseJson(text);
    if (!isJsonObject(parsed)) {
        return { kind: 'invalid', reason: 'not a JSON object' };
    }
    const hasMessage = 'message' in parsed;
    if ('event' in parsed && !hasMessage) {
        return parseControl(parsed);
    }
    if (!hasMessage) {
        return { kind: 'invalid', reason: 'no "message" field' };
    }
    const sessionId = parsed.sessionId;
    if (sessionId !== undefined && typeof sessionId !== 'string') {
        return { kind: 'invalid', reason: '"sessionId" is not a string' };
    }
    return { kind: 'envelope', envelope: { sessionId, message: parsed.message } };
}

// Parses the text as JSON; undefined if it is not JSON
export function parseJson(text: string): unknown {
    try {
        return JSON.parse(text);
    } catch {
        return undefined;
    }
}

// Table C.X4: "closeSession" is the only control message; "sessionId" is a
// string and "block", if present, a boolean
function parseControl(parsed: Record<string, unknown>): DeviceMessage {
    if (parsed.event !== 'closeSession') {
        return { kind: 'invalid', reason: `unknown control event ${JSON.stringify(parsed.event)}` };
    }
    const sessionId = parsed.sessionId;
    if (typeof sessionId !== 'string') {
        return { kind: 'invalid', reason: 'closeSession without a "sessionId" string' };
    }
    const block = parsed.block ?? false;
    if (typeof block !== 'boolean') {
        return { kind: 'invalid', reason: 'closeSession with a "block" that is not a boolean' };
    }
    return { kind: 'closeSession', closeSession: { sessionId, block } };
}

function isJsonObject(value: unknown): value is Record<string, unknown> {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
}
