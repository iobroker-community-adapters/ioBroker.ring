/*
 * Example for the ioBroker javascript adapter: a parcel dialog at the door with a Ring Intercom.
 *
 * Somebody rings while a parcel is expected
 *   -> announcement: "If you are delivering a parcel, please ring once more."
 *   -> second ring: open the door and say thank you
 *   -> no second ring: "Please come back later.", the door stays closed
 *
 * WARNING: Whoever rings twice while a parcel is expected gets in. Keep that time as short as possible.
 * With DRY_RUN = true the door is not opened, the script only writes to the log.
 */
const DRY_RUN = true;
const RING_AGAIN_MS = 5000; // how long to wait for the second ring after the question

// Adapt these IDs to your system
const INTERCOM = 'ring.0.intercom_123456789';
const DOORBELL = '0_userdata.0.door.bell'; // becomes true on every ring, e.g. from a sensor at the door bell
const PARCEL_EXPECTED = '0_userdata.0.door.parcelExpected'; // boolean, e.g. set from the delivery time window

// Upload your own recordings to the ioBroker files
const FILE_QUESTION = '0_userdata.0/question.mp3';
const FILE_THANKS = '0_userdata.0/thanks.mp3';
const FILE_LATER = '0_userdata.0/later.mp3';

const AUDIO = `${INTERCOM}.Audio`;
let dialogRunning = false;
let questionStarted = false;
let rangAgain = false;

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

async function waitUntil(condition, timeout) {
    const end = Date.now() + timeout;
    while (!condition() && Date.now() < end) {
        await sleep(100);
    }
    return condition();
}

// "call" is confirmed (ack) with true as soon as the line is open, or with false if that failed
async function openLine() {
    const start = Date.now();
    setState(`${AUDIO}.call`, true);
    await waitUntil(() => getState(`${AUDIO}.call`).ack && getState(`${AUDIO}.call`).ts >= start, 30000);
    const call = getState(`${AUDIO}.call`);
    return call.ack && call.val === true;
}

async function hangUp() {
    setState(`${AUDIO}.call`, false);
    await waitUntil(() => getState(`${AUDIO}.call`).ack && !getState(`${AUDIO}.playing`).val, 5000);
}

// Plays a file and returns when it is over, or earlier if stop() returns true
async function play(file, stop = () => false) {
    setState(`${AUDIO}.play_file`, file);
    if (await waitUntil(() => getState(`${AUDIO}.playing`).val === true, 5000)) {
        await waitUntil(() => getState(`${AUDIO}.playing`).val === false || stop(), 60000);
    }
    const error = getState(`${AUDIO}.last_error`).val;
    if (error && !stop()) {
        log(`Announcement ${file} failed: ${error}`, 'warn');
    }
}

function openDoor() {
    if (DRY_RUN) {
        log('Dry run: the door would be opened now');
    } else {
        setState(`${INTERCOM}.intercom_unlock_request`, true);
    }
}

async function parcelDialog() {
    dialogRunning = true;
    questionStarted = false;
    rangAgain = false;
    try {
        if (!(await openLine())) {
            log(`Cannot call the intercom: ${getState(`${AUDIO}.last_error`).val}`, 'warn');
            return;
        }
        questionStarted = true;
        await play(FILE_QUESTION, () => rangAgain);
        await waitUntil(() => rangAgain, RING_AGAIN_MS);

        if (rangAgain) {
            // The door was opened by the ring already. Some door systems cut the speech path when
            // somebody rings, so hang up. Without an open line, "play_file" makes a new call.
            await hangUp();
            await play(FILE_THANKS);
        } else {
            questionStarted = false; // from now on a ring does not open the door any more
            await play(FILE_LATER);
        }
    } finally {
        await hangUp();
        dialogRunning = false;
    }
}

on({ id: DOORBELL, val: true, change: 'any' }, () => {
    if (dialogRunning) {
        // Rings before the question do not count: nobody has heard it yet
        if (questionStarted && !rangAgain) {
            rangAgain = true;
            openDoor();
        }
    } else if (getState(PARCEL_EXPECTED).val === true) {
        parcelDialog().catch(e => log(`Parcel dialog failed: ${e}`, 'error'));
    }
});
