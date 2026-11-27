import { z } from 'zod';
import redis from '../../redis-client';
import { integerServiceId } from '../../util/service-id';

// The session of the AoP, read from Redis at each call: the current profile,
// set by aop-profile-manager or by the change of the current user
// (ABNT NBR 25608, C.6.14.4), and the current DTV service, set by
// aop-application-catalog.

// The current service with the fields of Table C.8 (C.6.3.1).
export type CurrentService = {
    serviceContextId: string;
    serviceName?: string;
    serviceId?: number;
};

const CURRENT_USER_KEY = 'session:current-user';
const CURRENT_SERVICE_ID_KEY = 'session:current-service-id';
const CURRENT_SERVICE_KEY = 'session:current-service';

const SessionServiceSchema = z.object({
    serviceContextId: z.string().min(1),
    serviceName: z.string(),
    serviceId: z.string(),
});

// The id of the current profile; '' without one.
export async function readCurrentUserId(): Promise<string> {
    const id = await redis.get(CURRENT_USER_KEY);
    return id ?? '';
}

// The serviceContextId of the current service; '' without one.
export async function readCurrentServiceId(): Promise<string> {
    const id = await redis.get(CURRENT_SERVICE_ID_KEY);
    return id ?? '';
}

// The current service, or undefined without one: the id decides, as for the
// edge; the hash gives the other fields when it is of that service. An empty
// serviceName and a serviceId without an integer value are omitted
// (C.3.2.2).
export async function readCurrentService(): Promise<CurrentService | undefined> {
    const [serviceContextId, hash] = await Promise.all([
        redis.get(CURRENT_SERVICE_ID_KEY),
        redis.hgetall(CURRENT_SERVICE_KEY),
    ]);
    if (!serviceContextId) {
        return undefined;
    }
    const service: CurrentService = { serviceContextId };
    if (hash.serviceContextId !== serviceContextId) {
        return service;
    }
    const stored = SessionServiceSchema.parse(hash);
    if (stored.serviceName !== '') {
        service.serviceName = stored.serviceName;
    }
    const serviceId = integerServiceId(stored.serviceId);
    if (serviceId !== undefined) {
        service.serviceId = serviceId;
    }
    return service;
}

// The serviceName field of the session record, whatever service it is of;
// null without one.
export function readCurrentServiceName(): Promise<string | null> {
    return redis.hget(CURRENT_SERVICE_KEY, 'serviceName');
}
