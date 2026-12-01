import * as dotenv from 'dotenv';

// The log of tv3ws: ERROR always, INFO and DEBUG by LOG_LEVEL.

type LogLevel = 'ERROR' | 'INFO' | 'DEBUG';

// Each level also prints the levels before it.
const LOG_LEVELS: readonly LogLevel[] = ['ERROR', 'INFO', 'DEBUG'];
const DEFAULT_LOG_LEVEL: LogLevel = 'ERROR';

dotenv.config();

const LOG_LEVEL: LogLevel = (process.env.LOG_LEVEL as LogLevel) || DEFAULT_LOG_LEVEL;

function debug(...args: unknown[]): void {
    printLog('DEBUG', args);
}

function info(...args: unknown[]): void {
    printLog('INFO', args);
}

function error(...args: unknown[]): void {
    console.error(...args);
}

function printLog(level: LogLevel, args: unknown[]): void {
    if (LOG_LEVELS.indexOf(level) > LOG_LEVELS.indexOf(LOG_LEVEL)) {
        return;
    }
    const timestamp = new Date().toISOString();
    console.log(`[${timestamp}] [${LOG_LEVEL}]`, ...args);
}

export default {
    debug,
    info,
    error,
};
