import redis from '../../redis-client';
import { execOrThrow } from '../../util';

// The viewer profiles of aop-profile-manager (ABNT NBR 25608, 8.7), read
// from Redis at each call: the index of the profiles, the basic attributes
// of Table 7, the services to which each profile is visible, the
// broadcaster attributes by service context (C.6.14.5) and the fixed set of
// avatar images. tv3ws writes only the broadcaster attributes, through
// redis-functions.

// The avatar of a profile and whether the profile is visible to a service.
export type ProfileAvatar = {
    avatar: string | null;
    visible: boolean;
};

// An image of the avatar set, with its media type.
export type AvatarImage = {
    body: string;
    type: string;
};

const PROFILE_INDEX_KEY = 'users:index';
const PROFILE_KEY_PREFIX = 'user:';
const AVATAR_KEY_PREFIX = 'avatar:';

// The ids of every profile.
export function listProfileIds(): Promise<string[]> {
    return redis.smembers(PROFILE_INDEX_KEY);
}

// Whether a profile with the id exists.
export async function profileExists(id: string): Promise<boolean> {
    const member = await redis.sismember(PROFILE_INDEX_KEY, id);
    return member === 1;
}

// Whether the profile is visible to the service.
export async function isProfileVisible(id: string, serviceContextId: string): Promise<boolean> {
    const member = await redis.sismember(visibilityKey(id), serviceContextId);
    return member === 1;
}

// The ids of the profiles visible to the service.
export async function visibleProfileIds(serviceContextId: string): Promise<string[]> {
    const ids = await listProfileIds();
    const pipeline = redis.pipeline();
    ids.forEach(id => pipeline.sismember(visibilityKey(id), serviceContextId));
    const results = await execOrThrow(pipeline);
    return ids.filter((_, i) => results[i] === 1);
}

// The basic attributes of each profile, in the order of the ids.
export async function readBasicAttributesOf(ids: string[]): Promise<Record<string, string>[]> {
    const pipeline = redis.pipeline();
    ids.forEach(id => pipeline.hgetall(profileKey(id)));
    const results = await execOrThrow(pipeline);
    return results as Record<string, string>[];
}

// The basic attributes of the profile.
export function readBasicAttributes(id: string): Promise<Record<string, string>> {
    return redis.hgetall(profileKey(id));
}

// A basic attribute of the profile; null when it does not exist.
export function readBasicAttribute(id: string, name: string): Promise<string | null> {
    return redis.hget(profileKey(id), name);
}

// The broadcaster attributes of the profile in the service context.
export function readBroadcasterAttributes(id: string, serviceContextId: string): Promise<Record<string, string>> {
    return redis.hgetall(broadcasterAttributesKey(id, serviceContextId));
}

// A broadcaster attribute of the profile in the service context; null when
// it does not exist.
export function readBroadcasterAttribute(id: string, serviceContextId: string, name: string): Promise<string | null> {
    return redis.hget(broadcasterAttributesKey(id, serviceContextId), name);
}

// The avatar of every profile and whether the profile is visible to the
// service.
export async function readProfileAvatars(serviceContextId: string): Promise<ProfileAvatar[]> {
    const ids = await listProfileIds();
    const pipeline = redis.pipeline();
    ids.forEach(id => {
        pipeline.hget(profileKey(id), 'avatar');
        pipeline.sismember(visibilityKey(id), serviceContextId);
    });
    const results = await execOrThrow(pipeline);
    return ids.map((_, i) => ({
        avatar: results[i * 2] as string | null,
        visible: results[i * 2 + 1] === 1,
    }));
}

// The image of the avatar set with the name; undefined when the set has
// none.
export async function readAvatarImage(name: string): Promise<AvatarImage | undefined> {
    const image = await redis.hgetall(AVATAR_KEY_PREFIX + name);
    if (image.body === undefined || image.type === undefined) {
        return undefined;
    }
    return { body: image.body, type: image.type };
}

function profileKey(id: string): string {
    return PROFILE_KEY_PREFIX + id;
}

function visibilityKey(id: string): string {
    return `${PROFILE_KEY_PREFIX}${id}:consent`;
}

function broadcasterAttributesKey(id: string, serviceContextId: string): string {
    return `${PROFILE_KEY_PREFIX}${id}:broadcaster-attrs:${serviceContextId}`;
}
