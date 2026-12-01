import Redis, { RedisOptions } from 'ioredis';
import * as dotenv from 'dotenv';
import logger from './logger';
import { positiveIntFromEnv, stringFromEnv } from './util';

// The Redis client of tv3ws, shared by its modules.

// Where the connection events go: ready to info, the rest to error.
export type RedisEventLog = {
    info: (message: string) => void;
    error: (message: string) => void;
};

// ioredis options so that a Redis failure fails fast: connection and command
// timeouts, one retry per request; the offline queue lets the commands of the
// boot and of a short reconnection wait for the connection.
const CONNECT_TIMEOUT_MS = 2000;
const COMMAND_TIMEOUT_MS = 1500;
const RETRY_STEP_MS = 200;
const RETRY_MAX_MS = 2000;
export const FAIL_FAST_OPTIONS = {
    connectTimeout: CONNECT_TIMEOUT_MS,
    commandTimeout: COMMAND_TIMEOUT_MS,
    maxRetriesPerRequest: 1,
    enableOfflineQueue: true,
    retryStrategy: (times: number) => Math.min(times * RETRY_STEP_MS, RETRY_MAX_MS),
} satisfies RedisOptions;

dotenv.config();

export function redisOptions(overrides: RedisOptions = {}): RedisOptions {
    return {
        host: stringFromEnv('REDIS_HOST'),
        port: positiveIntFromEnv('REDIS_PORT'),
        // The connection opens at boot (connectRedis) or on the first command:
        // importing the module opens no socket.
        lazyConnect: true,
        ...FAIL_FAST_OPTIONS,
        ...overrides,
    };
}

// Logs the connection events: ready, loss, failures (the first of each
// sequence, and the total on recovery) and end.
export function logRedisEvents(client: Redis, where: string, log: RedisEventLog = logger): void {
    let wasReady = false;
    let failures = 0;
    let lastError = '';
    client.on('ready', () => {
        const recovered = failures > 0 ? ` (restabelecido apos ${failures} falha(s))` : '';
        log.info(`[redis] pronto em ${where}${recovered}`);
        wasReady = true;
        failures = 0;
        lastError = '';
    });
    client.on('error', (err: Error) => {
        failures++;
        if (err.message !== lastError) {
            log.error(`[redis] ERRO em ${where}: ${err.message}`);
        }
        lastError = err.message;
    });
    client.on('close', () => {
        if (wasReady) {
            log.error(`[redis] conexao com ${where} perdida; comandos falham com erro ate reconectar`);
        }
        wasReady = false;
    });
    client.on('end', () => {
        log.error(`[redis] cliente de ${where} encerrado; sem novas tentativas`);
    });
}

// Opens the connection at boot. A failure of the first attempt is logged
// ('error') and ioredis keeps trying; the rejection is not logged again.
export function connectRedis(): void {
    if (redis.status === 'wait') {
        redis.connect().catch(() => undefined);
    }
}

// Runs a boot task that needs Redis once, on the first 'ready'. A failure is
// logged with the name of the task.
export function whenRedisReady(name: string, task: () => Promise<unknown>): void {
    const run = (): void => {
        task().catch((err: Error) => {
            logger.error(`[redis] FALHA na tarefa de boot "${name}": ${err?.message}`);
        });
    };
    if (redis.status === 'ready') {
        run();
        return;
    }
    redis.once('ready', run);
}

const options = redisOptions();
const redis = new Redis(options);
logRedisEvents(redis, `${options.host}:${options.port}`);

export default redis;
