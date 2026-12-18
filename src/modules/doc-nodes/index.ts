import { z } from 'zod';
import redis from '../../redis-client';

// The nodes of the document of each application, written by the Ginga-NCL
// formatter in app:doc-nodes:{serviceContextId}, by appId: the media,
// context and switch nodes; of a media node, its media type, its src and
// the value of its device property (ABNT NBR 25608, A.3.20.4). Read at each
// call.

const AppNodeSchema = z.object({
    id: z.string().min(1),
    type: z.enum(['media', 'context', 'switch']),
    mimeType: z.string().min(1).optional(),
    src: z.string().min(1).optional(),
    device: z.string().min(1).optional(),
});
const AppNodeListSchema = z.array(AppNodeSchema);

export type AppNode = z.infer<typeof AppNodeSchema>;

const DOC_NODES_KEY_PREFIX = 'app:doc-nodes:';

// The nodes of the document of the application; none when the service
// context has no entry for it.
export async function readDocNodes(serviceContextId: string, appId: string): Promise<AppNode[]> {
    const raw = await redis.hget(docNodesKey(serviceContextId), appId);
    if (raw === null) {
        return [];
    }
    return AppNodeListSchema.parse(JSON.parse(raw));
}

function docNodesKey(serviceContextId: string): string {
    return `${DOC_NODES_KEY_PREFIX}${serviceContextId}`;
}
