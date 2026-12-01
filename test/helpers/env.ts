// Environment variables that the modules of tv3ws check when they load,
// set before any test file loads them (npm test, --require).
process.env.SERVER_URL = process.env.SERVER_URL ?? 'localhost';
process.env.MQTT_HOST = process.env.MQTT_HOST ?? 'localhost';
process.env.REDIS_HOST = process.env.REDIS_HOST ?? 'localhost';
process.env.REDIS_PORT = process.env.REDIS_PORT ?? '6379';
