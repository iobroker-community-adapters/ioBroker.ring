/**
 * Remembers ids for a while and reports an id that shows up again within that time.
 *
 * Ring delivers the same push notification several times, sometimes over 20 minutes and more, and
 * ring-client-api passes every copy on (#548, #711, #632). All copies carry the same ding id.
 */
export class DuplicateFilter {
    private readonly _seen: Map<string, number> = new Map();
    private readonly _memoryMs: number;

    public constructor(memoryMs: number) {
        this._memoryMs = memoryMs;
    }

    /** @returns true, if the id was already seen within the memory time. An empty id is never a duplicate. */
    public isDuplicate(id: string | number | null | undefined): boolean {
        if (id === undefined || id === null || id === '') {
            return false;
        }
        const key = String(id);
        const now: number = Date.now();
        // A Map iterates in insertion order and an id is only inserted once, so the oldest come first
        for (const [seenId, seenAt] of this._seen) {
            if (now - seenAt < this._memoryMs) {
                break;
            }
            this._seen.delete(seenId);
        }
        if (this._seen.has(key)) {
            return true;
        }
        this._seen.set(key, now);
        return false;
    }
}

// PushNotificationAction is only available as an ESM import in ring-client-api.
const PUSH_CATEGORY_MOTION = 'com.ring.pn.live-event.motion';
const PUSH_CATEGORY_DING = 'com.ring.pn.live-event.ding';

/** Ring can reuse the motion event's ID when the visitor presses the doorbell. */
export class CameraNotificationFilter {
    private readonly _events: DuplicateFilter;
    private readonly _presses: DuplicateFilter;

    public constructor(memoryMs: number) {
        this._events = new DuplicateFilter(memoryMs);
        this._presses = new DuplicateFilter(memoryMs);
    }

    public check(
        id: string | undefined,
        category: string | undefined,
    ): { motion: boolean; doorbell: boolean; notify: boolean } {
        // Record media once per event. Only an actual button press consumes the press ID.
        const notify = !this._events.isDuplicate(id);
        const doorbell = category === PUSH_CATEGORY_DING && !this._presses.isDuplicate(id);
        return { motion: notify && category === PUSH_CATEGORY_MOTION, doorbell, notify };
    }
}
