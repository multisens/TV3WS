import {
    controlRenderer as sendCommand,
    readRenderer,
    readRenderers,
    Renderer,
} from '../../modules/sensory-effect-manager';
import { ApiError } from '../../util';
import { ControlBody } from './schema';

function getRenderers(): Promise<Renderer[]> {
    return readRenderers();
}

function getRenderer(rendererId: string): Promise<Renderer | undefined> {
    return readRenderer(rendererId);
}

// C.6.16.3: a renderer-id without renderer and a type the renderer does not
// support give 101; a renderer the platform cannot actuate gives 200.
async function controlRenderer(rendererId: string, body: ControlBody): Promise<Renderer> {
    const renderer = await readRenderer(rendererId);
    if (!renderer) {
        throw new ApiError(101, `renderer-id ${rendererId}`);
    }
    if (!renderer.supportedTypes.includes(body.effectType)) {
        throw new ApiError(101, `effectType ${body.effectType} not supported by the renderer`);
    }
    const after = await sendCommand(rendererId, body);
    if (!after) {
        throw new ApiError(200, `renderer ${rendererId} not actuated`);
    }
    return after;
}

export default { getRenderers, getRenderer, controlRenderer };
