import * as dotenv from 'dotenv';
import logger from './logger';
import { client } from './mqtt-client';
import { stringFromEnv } from './util';

// Before the globals, which read the environment.
dotenv.config();

// The host of the WebSocket entry points, shared by the modules of tv3ws,
// and the pop-ups of the platform.

type CoreData = {
    server: {
        url: string;
    };
};

type PopUpResponseHandler = (message: string) => void;

const POPUP_TOPICS = {
    yesNo: 'aop/display/layers/popup/yesno',
    qrCode: 'aop/display/layers/popup/qrcode',
    pin: 'aop/display/layers/popup/pin',
};
const YES_NO_RESPONSE_TOPIC = `${POPUP_TOPICS.yesNo}/response`;
const YES_NO_MESSAGE_TOPIC = `${POPUP_TOPICS.yesNo}/message`;
const DEFAULT_YES_NO_TIMEOUT_MS = 1000;

// End of the pairing (ABNT NBR 25608, C.4.3.2 and C.4.3.3): {"close":true}
// on the topic of the pop-up. Same client, topic and QoS as the opening, so
// MQTT keeps the order.
const CLOSE_POPUP_MESSAGE = JSON.stringify({ close: true });

const SUBSCRIBE_OPTIONS = { qos: 1, nl: true } as const;

const data: CoreData = {
    server: {
        url: stringFromEnv('SERVER_URL'),
    },
};

// Response handlers of the pop-ups, by topic.
const popUpHandlers = new Map<string, PopUpResponseHandler>();

// Asks the yes or no pop-up; resolves false when the time runs out.
export function showYesNoPopUpAsync(message: string, timeout: number = DEFAULT_YES_NO_TIMEOUT_MS): Promise<boolean> {
    logger.info(`Calling Yes/No popup with message:\n${message}\nTimeout in ${timeout}ms`);
    return new Promise((resolve) => {
        const finish = (answer: boolean): void => {
            unsubscribePopUp(YES_NO_RESPONSE_TOPIC);
            resolve(answer);
        };
        const timeoutId = setTimeout(() => {
            logger.debug('Timeout for popup');
            finish(false);
        }, timeout);
        subscribePopUp(YES_NO_RESPONSE_TOPIC, (response) => {
            logger.debug(`Received response ${response} for Yes/No popup`);
            clearTimeout(timeoutId);
            // Only "true" authorizes (Boolean("false") is true).
            finish(response.trim() === 'true');
        });
        client.publish(YES_NO_MESSAGE_TOPIC, JSON.stringify({ value: message, timeout }));
    });
}

// The code is the pairing key: it does not go to the log.
export function showQRCodePopUp(code: string, timeout: number): void {
    logger.info(`Calling QRCode popup; timeout in ${timeout}ms`);
    client.publish(POPUP_TOPICS.qrCode, JSON.stringify({ value: code, timeout }));
}

// The PIN confirms the pairing key: it does not go to the log.
export function showPINPopUp(pin: string, timeout: number): void {
    logger.info(`Calling PIN popup; timeout in ${timeout}ms`);
    client.publish(POPUP_TOPICS.pin, JSON.stringify({ value: pin, timeout }));
}

export function closeQRCodePopUp(): void {
    logger.info('Closing QRCode popup');
    client.publish(POPUP_TOPICS.qrCode, CLOSE_POPUP_MESSAGE);
}

export function closePINPopUp(): void {
    logger.info('Closing PIN popup');
    client.publish(POPUP_TOPICS.pin, CLOSE_POPUP_MESSAGE);
}

function onPopUpMessage(topic: string, message: Buffer): void {
    const handler = popUpHandlers.get(topic);
    if (handler === undefined) {
        logger.debug(`No handler for topic ${topic}`);
        return;
    }
    handler(message.toString());
}

function subscribePopUp(topic: string, handler: PopUpResponseHandler): void {
    popUpHandlers.set(topic, handler);
    client.subscribe(topic, SUBSCRIBE_OPTIONS);
    logger.debug(`Subscribed to topic ${topic}`);
}

function unsubscribePopUp(topic: string): void {
    popUpHandlers.delete(topic);
    client.unsubscribe(topic);
    logger.debug(`Unsubscribed from topic ${topic}`);
}

client.on('message', onPopUpMessage);

export default data;
