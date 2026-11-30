import { z } from 'zod';
import redis from '../../redis-client';

// What aop-transport-layer-metadata-sls, in aop-cc, derives from the SLS of
// each service for the files of its applications, read from Redis at each
// call: the appContextId of each appId of the BALD, in
// app:contexts:{serviceContextId}, and the files of each appContextId in the
// S-TSID, in app:files:{serviceContextId}.

const SignaledFileSchema = z.object({
    location: z.string().min(1),
    contentType: z.string().min(1),
    transferLength: z.int().nonnegative(),
});
const SignaledFileListSchema = z.array(SignaledFileSchema);

export type SignaledFile = z.infer<typeof SignaledFileSchema>;

const CONTEXTS_KEY_PREFIX = 'app:contexts:';
const FILES_KEY_PREFIX = 'app:files:';

// The appContextId of the application in the BALD of the service; undefined
// when the BALD has no such appId.
export async function readAppContextId(serviceContextId: string, appId: string): Promise<string | undefined> {
    const appContextId = await redis.hget(contextsKey(serviceContextId), appId);
    return appContextId ?? undefined;
}

// The files of the appContextId in the S-TSID of the service; none when the
// S-TSID has none.
export async function readAppFiles(serviceContextId: string, appContextId: string): Promise<SignaledFile[]> {
    const raw = await redis.hget(filesKey(serviceContextId), appContextId);
    if (raw === null) {
        return [];
    }
    return SignaledFileListSchema.parse(JSON.parse(raw));
}

function contextsKey(serviceContextId: string): string {
    return `${CONTEXTS_KEY_PREFIX}${serviceContextId}`;
}

function filesKey(serviceContextId: string): string {
    return `${FILES_KEY_PREFIX}${serviceContextId}`;
}
