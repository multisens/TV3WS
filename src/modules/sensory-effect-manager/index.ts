import { v4 as uuidv4 } from 'uuid';
import { z } from 'zod';
import logger from '../../logger';
import mqttClient from '../../mqtt-client';
import redis from '../../redis-client';
import { execOrThrow } from '../../util';

// The registry of sensory effect renderers of aop-sensory-effect-manager
// (ABNT NBR 25608, 9.3), read from Redis at each call, and the commands of
// C.6.16.3 sent to it through the broker. tv3ws writes nothing of the
// registry.

export const EFFECT_TYPES = ['LightType', 'ScentType', 'WindType', 'TemperatureType', 'VibrationType',
    'SprayingEffect', 'FogEffect'] as const;

// Table C.81: a capability of a renderer.
const CapabilitySchema = z.object({
    effectType: z.enum(EFFECT_TYPES),
    location: z.string().optional(),
    preparationTime: z.number().int().optional(),
    state: z.enum(['preparing', 'prepared', 'playing', 'stopped', 'idle']),
});

// Table C.82: a renderer.
const RendererSchema = z.object({
    id: z.string(),
    supportedTypes: z.array(z.enum(EFFECT_TYPES)),
    capabilities: z.array(CapabilitySchema),
});
export type Renderer = z.infer<typeof RendererSchema>;
export type EffectType = (typeof EFFECT_TYPES)[number];

// The answer of the manager to a command: the renderer after the
// transition, or the renderer not actuated.
const ResultSchema = z.object({
    requestId: z.string(),
    renderer: RendererSchema.optional(),
    error: z.literal('not-actuated').optional(),
});

// A command of C.6.16.3, already validated.
export type RendererCommand = {
    effectType: EffectType;
    action: string;
    properties: { name: string; value: unknown }[];
};

const RENDERER_KEY_PREFIX = 'sensory-effect-renderer:';
const MANAGER_TOPIC_ROOT = 'aop/sensory-effect-manager/renderers';
const SCAN_COUNT = 500;

// Longer than the wait of the manager for the renderer.
const COMMAND_TIMEOUT_MS = 7000;

// The renderers of the registry, in the order of their ids.
export async function readRenderers(): Promise<Renderer[]> {
    const ids = await rendererIds();
    const pipeline = redis.pipeline();
    ids.forEach(id => pipeline.hgetall(rendererKey(id)));
    const records = await execOrThrow(pipeline);
    const renderers: Renderer[] = [];
    ids.forEach((id, i) => {
        const fields = records[i] as Record<string, string>;
        if (Object.keys(fields).length > 0) {
            renderers.push(rendererOf(id, fields));
        }
    });
    return renderers;
}

// The renderer of the id; undefined when there is none.
export async function readRenderer(id: string): Promise<Renderer | undefined> {
    const fields = await redis.hgetall(rendererKey(id));
    if (Object.keys(fields).length === 0) {
        return undefined;
    }
    return rendererOf(id, fields);
}

// Sends the command to the manager and waits for its answer: the renderer
// after the transition, or undefined when it was not actuated or the
// answer did not come in time.
export function controlRenderer(id: string, command: RendererCommand): Promise<Renderer | undefined> {
    const requestId = uuidv4();
    const resultTopic = `${MANAGER_TOPIC_ROOT}/${id}/result`;
    return new Promise((resolve) => {
        const finish = (renderer: Renderer | undefined) => {
            clearTimeout(timer);
            mqttClient.removeTopicHandler(resultTopic, onResult);
            resolve(renderer);
        };
        const onResult = (message: string) => {
            const result = parseResult(message);
            if (result?.requestId === requestId) {
                finish(result.renderer);
            }
        };
        const timer = setTimeout(() => {
            logger.error(`[sensory-effect-manager] no answer to the command of ${id} in ${COMMAND_TIMEOUT_MS} ms`);
            finish(undefined);
        }, COMMAND_TIMEOUT_MS);
        mqttClient.addTopicHandler(resultTopic, onResult);
        mqttClient.publish(`${MANAGER_TOPIC_ROOT}/${id}/command`, JSON.stringify({ requestId, ...command }), false);
    });
}

// A stored renderer that does not satisfy Table C.82 throws, and the API
// answers error 200.
function rendererOf(id: string, fields: Record<string, string>): Renderer {
    return RendererSchema.parse({
        id,
        supportedTypes: JSON.parse(fields.supportedTypes),
        capabilities: JSON.parse(fields.capabilities),
    });
}

// The result, or undefined for a message that is not one.
function parseResult(message: string): z.infer<typeof ResultSchema> | undefined {
    try {
        const parsed = ResultSchema.safeParse(JSON.parse(message));
        return parsed.success ? parsed.data : undefined;
    } catch {
        return undefined;
    }
}

async function rendererIds(): Promise<string[]> {
    const ids: string[] = [];
    let cursor = '0';
    do {
        const [next, keys] = await redis.scan(cursor, 'MATCH', `${RENDERER_KEY_PREFIX}*`, 'COUNT', SCAN_COUNT);
        cursor = next;
        keys.forEach(key => ids.push(key.substring(RENDERER_KEY_PREFIX.length)));
    } while (cursor !== '0');
    return ids.sort();
}

function rendererKey(id: string): string {
    return `${RENDERER_KEY_PREFIX}${id}`;
}
