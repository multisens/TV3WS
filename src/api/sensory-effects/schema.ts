import { z } from 'zod';
import { EFFECT_TYPES } from '../../modules/sensory-effect-manager';

// ABNT NBR 25608, C.6.16.3, Table C.83: the names of the properties of the
// effect, of Table A.30 and of the position of the effect of A.3.19.
const EFFECT_PROPERTIES = [
    // Table A.30
    'intensityValue', 'color', 'scent', 'frequency',
    // A.3.19, position of the effect
    'azimuthal', 'polar', 'width', 'height', 'direction', 'location',
] as const;

const PropertySchema = z.object({
    name: z.enum(EFFECT_PROPERTIES),
    value: z.unknown(),
});

// Table C.83: the body of the control of a renderer.
export const ControlBodySchema = z.object({
    effectType: z.enum(EFFECT_TYPES),
    action: z.enum(['prepare', 'start', 'pause', 'resume', 'stop', 'set']),
    properties: z.array(PropertySchema).default([]),
});
export type ControlBody = z.infer<typeof ControlBodySchema>;
