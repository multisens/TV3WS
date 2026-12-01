import * as dotenv from 'dotenv';

// The log of tv3ws: ERROR always, INFO and DEBUG by LOG_LEVEL.

type LogLevel = 'ERROR' | 'INFO' | 'DEBUG';

// Each level also prints the levels before it.
const LOG_LEVELS: readonly LogLevel[] = ['ERROR', 'INFO', 'DEBUG'];
const DEFAULT_LOG_LEVEL: LogLevel = 'ERROR';

dotenv.config();

const LOG_LEVEL = logLevelFromEnv(process.env.LOG_LEVEL);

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

// Unset or empty gives the default; another value stops the process.
function logLevelFromEnv(raw: string | undefined): LogLevel {
    if (raw === undefined || raw.trim() === '') {
        return DEFAULT_LOG_LEVEL;
    }
    const level = LOG_LEVELS.find((candidate) => candidate === raw.trim());
    if (level === undefined) {
        throw new Error(`LOG_LEVEL must be one of ${LOG_LEVELS.join(', ')}, got '${raw}'`);
    }
    return level;
}

export default {
    debug,
    info,
    error,
};
