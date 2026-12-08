import * as dotenv from 'dotenv';
import { assertEnv } from './util';

const REQUIRED_ENV = [
    'MQTT_HOST',
    'REDIS_HOST',
    'REDIS_PORT',
    'SERVER_URL',
    'JWT_SECRET',
    'JWT_ISSUER',
    'HTTP_PORT',
    'HTTPS_PORT',
    'WS_PORT_MIN',
    'WS_PORT_MAX',
    'LISTEN_ATTEMPTS',
    'MAX_REGISTRATIONS',
    'MAX_SESSIONS_PER_DEVICE',
    'SESSION_SUSPENSION_MS',
    'PING_INTERVAL_MS',
    'OBJECT_PROXY_URL',
    'APPS_DOMAIN',
];

// Loads .env and stops the process if a required variable is missing; runs
// when the module loads, before the modules that read the environment.
dotenv.config();
assertEnv(REQUIRED_ENV);
