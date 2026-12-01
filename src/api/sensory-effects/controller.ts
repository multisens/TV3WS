import { Request, Response } from 'express';
import { returnError } from '../../util';
import { ControlBody } from './schema';
import service from './service';

// C.6.16.1, Table C.81.
async function GETRenderers(req: Request, res: Response): Promise<void> {
    const renderers = await service.getRenderers();
    res.status(200).json({ renderers });
}

// C.6.16.2, Table C.82: the renderer is the root of the response; an id
// without renderer gives 101.
async function GETRenderer(req: Request, res: Response): Promise<void> {
    const rendererId = req.params.rendererId;
    const renderer = await service.getRenderer(rendererId);
    if (!renderer) {
        returnError(res, 101, `renderer-id ${rendererId}`);
        return;
    }
    res.status(200).json(renderer);
}

// C.6.16.3, Table C.83: the object of Table C.82 after the operation.
async function POSTControlRenderer(req: Request, res: Response): Promise<void> {
    const rendererId = req.params.rendererId;
    const renderer = await service.controlRenderer(rendererId, req.body as ControlBody);
    res.status(200).json(renderer);
}

export default { GETRenderers, GETRenderer, POSTControlRenderer };
