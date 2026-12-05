import {
    DeviceManagement,
    type ActionContext,
    type ConfigItemAny,
    type ControlState,
    type DeviceAction,
    type DeviceControl,
    type DeviceDetails,
    type DeviceInfo,
    type DeviceLoadContext,
    type DeviceRefreshResponse,
    type DeviceStatus,
    type ErrorResponse,
    type InstanceDetails,
    type InstanceRefreshResponse,
} from '@iobroker/dm-utils';

import type { RingAdapter } from '../main';
import type { RingApiClient } from './ringApiClient';
import { OwnRingCamera } from './ownRingCamera';
import { OwnRingIntercom } from './ownRingIntercom';
import type { OwnRingDevice } from './ownRingDevice';
import type { OwnRingLocation } from './ownRingLocation';
import {
    CHANNEL_NAME_HDSNAPSHOT,
    CHANNEL_NAME_HISTORY,
    CHANNEL_NAME_INFO,
    CHANNEL_NAME_LIGHT,
    CHANNEL_NAME_LIVESTREAM,
    CHANNEL_NAME_SIREN,
    CHANNEL_NAME_SNAPSHOT,
    STATE_ID_LIGHT_SWITCH,
    STATE_ID_LOCATIONMODE,
    STATE_ID_SIREN_SWITCH,
} from './constants';

/** Upper limit of the duration the user can enter for a recording from the device manager */
const MAX_LIVESTREAM_SECONDS = 600;
/** The modes a user may choose, see OwnRingLocation.performLocationModeChange() */
const SELECTABLE_LOCATION_MODES: readonly string[] = ['home', 'away', 'disarmed'];
const NO_REFRESH: DeviceRefreshResponse<string> = { refresh: 'none' };

/** dm-utils does not export the type of its progress dialog */
type ProgressDialog = Awaited<ReturnType<ActionContext['openProgress']>>;

function tr(en: string, de: string): ioBroker.Translated {
    return { en, de };
}

const TEXT = {
    snapshot: tr('Snapshot', 'Schnappschuss'),
    hdSnapshot: tr('HD snapshot', 'HD-Schnappschuss'),
    video: tr('Video', 'Video'),
    light: tr('Light', 'Licht'),
    siren: tr('Siren', 'Sirene'),
    offline: tr('The device is offline.', 'Das Gerät ist offline.'),
    unknownDevice: tr(
        'The device is not known (any more). Reload the list.',
        'Das Gerät ist (nicht mehr) bekannt. Bitte die Liste neu laden.',
    ),
    notReady: tr('The adapter is not connected to Ring yet.', 'Der Adapter ist noch nicht mit Ring verbunden.'),
    seeLog: tr(
        'It did not work, the log of the instance tells why.',
        'Das hat nicht funktioniert, der Grund steht im Log der Instanz.',
    ),
    noVis: tr(
        'Stored, but it cannot be shown here: the "web" adapter (web.0) is not installed.',
        'Gespeichert, kann hier aber nicht angezeigt werden: Der Adapter "web" (web.0) ist nicht installiert.',
    ),
};

/**
 * Lists the Ring locations, cameras and intercoms in the device manager of the admin.
 *
 * Status values and switches are bound to the existing states, so they follow them live. Switches and the
 * location mode are written as commands (ack=false) to those states: the adapter handles them exactly like a
 * change made by a script, see RingAdapter.onStateChange().
 */
export class RingDeviceManagement extends DeviceManagement<RingAdapter> {
    protected getInstanceInfo(): InstanceDetails {
        return {
            apiVersion: 'v3',
            identifierLabel: tr('Ring ID', 'Ring-ID'),
            actions: [
                {
                    id: 'reconnect',
                    icon: 'refresh',
                    description: tr(
                        'Reconnect to the Ring cloud and reload all devices',
                        'Neu mit der Ring-Cloud verbinden und alle Geräte neu laden',
                    ),
                    handler: (context: ActionContext): Promise<InstanceRefreshResponse> => this.reconnect(context),
                },
            ],
        };
    }

    protected async loadDevices(context: DeviceLoadContext<string>): Promise<void> {
        const client: RingApiClient | undefined = this.adapter.ringClient;
        if (!client) {
            context.setTotalDevices(0);
            return;
        }
        const locations: OwnRingLocation[] = Object.values(client.locations);
        const devices: OwnRingDevice[] = [...client.allCameras, ...client.allIntercoms];
        context.setTotalDevices(locations.length + devices.length);
        for (const location of locations) {
            context.addDevice(await this.getLocationInfo(location));
        }
        for (const device of devices) {
            context.addDevice(this.getRingDeviceInfo(device, client));
        }
    }

    protected async getDeviceInfo(deviceId: string): Promise<DeviceInfo<string>> {
        const client: RingApiClient | undefined = this.adapter.ringClient;
        const device: OwnRingDevice | undefined = client?.getDevice(deviceId);
        if (client && device) {
            return this.getRingDeviceInfo(device, client);
        }
        const location: OwnRingLocation | undefined = client?.getLocation(deviceId);
        if (location) {
            return this.getLocationInfo(location);
        }
        throw new Error(`Unknown device ${deviceId}`);
    }

    protected async getDeviceDetails(deviceId: string): Promise<DeviceDetails<string> | { error: string }> {
        const client: RingApiClient | undefined = this.adapter.ringClient;
        const device: OwnRingDevice | undefined = client?.getDevice(deviceId);
        let items: Record<string, ConfigItemAny>;
        if (device instanceof OwnRingCamera) {
            items = await this.getCameraDetails(device);
        } else if (device instanceof OwnRingIntercom) {
            items = await this.getIntercomDetails(device);
        } else {
            const location: OwnRingLocation | undefined = client?.getLocation(deviceId);
            if (!location) {
                return { error: `Unknown device ${deviceId}` };
            }
            items = await this.getLocationDetails(location);
        }
        return { id: deviceId, schema: { type: 'panel', items } };
    }

    private async reconnect(context: ActionContext): Promise<InstanceRefreshResponse> {
        const client: RingApiClient | undefined = this.adapter.ringClient;
        if (!client) {
            await context.showMessage(TEXT.notReady);
            return { refresh: false };
        }
        if (!client.refreshing) {
            await client.refreshAll();
        }
        return { refresh: true };
    }

    private getGroup(locationId: string, client: RingApiClient): DeviceInfo<string>['group'] {
        return { key: locationId, name: client.getLocation(locationId)?.name ?? locationId };
    }

    private async getLocationInfo(location: OwnRingLocation): Promise<DeviceInfo<string>> {
        const modeId = `${location.fullId}.${STATE_ID_LOCATIONMODE}`;
        const mode: ioBroker.StateValue | undefined = (await this.adapter.getStateAsync(modeId))?.val;
        const controls: DeviceControl<string>[] = [];
        // Accounts without modes report "disabled" or "unset", Ring rejects a mode change there
        if (typeof mode === 'string' && SELECTABLE_LOCATION_MODES.includes(mode)) {
            controls.push({
                id: 'locationMode',
                type: 'select',
                label: tr('Mode', 'Modus'),
                stateId: `${this.adapter.namespace}.${modeId}`,
                options: [
                    { label: tr('Home', 'Zuhause'), value: 'home' },
                    { label: tr('Away', 'Abwesend'), value: 'away' },
                    { label: tr('Disarmed', 'Unscharf'), value: 'disarmed' },
                ],
                handler: (
                    _deviceId: string,
                    _controlId: string,
                    value: ControlState,
                ): Promise<ioBroker.State | ErrorResponse> => this.sendCommand(modeId, value),
            });
        }
        return {
            id: location.fullId,
            identifier: location.id,
            name: location.name,
            icon: 'location',
            manufacturer: 'Ring',
            model: tr('Location', 'Standort'),
            group: { key: location.fullId, name: location.name },
            controls,
            hasDetails: true,
        };
    }

    private getRingDeviceInfo(device: OwnRingDevice, client: RingApiClient): DeviceInfo<string> {
        const info: DeviceInfo<string> = {
            id: device.deviceId,
            identifier: device.ringId,
            name: device.name,
            manufacturer: 'Ring',
            model: device.model,
            group: this.getGroup(device.locationId, client),
            hasDetails: true,
        };
        if (device instanceof OwnRingCamera) {
            return { ...info, ...this.getCameraParts(device) };
        }
        if (device instanceof OwnRingIntercom) {
            return { ...info, ...this.getIntercomParts(device) };
        }
        return info;
    }

    private infoStateId(device: OwnRingDevice, state: string): string {
        return `${this.adapter.namespace}.${device.deviceId}.${CHANNEL_NAME_INFO}.${state}`;
    }

    private getCameraParts(camera: OwnRingCamera): Partial<DeviceInfo<string>> {
        const status: DeviceStatus = {
            connection: camera.isOffline ? 'disconnected' : 'connected',
            rssi: { stateId: this.infoStateId(camera, 'latest_signal_strength') },
        };
        if (camera.hasBattery) {
            status.battery = { stateId: this.infoStateId(camera, 'battery_percentage') };
        }

        const actions: DeviceAction<string>[] = [
            {
                id: 'snapshot',
                title: TEXT.snapshot,
                variant: 'outlined',
                description: tr('Take a snapshot', 'Schnappschuss aufnehmen'),
                timeout: 60_000,
                handler: (deviceId: string, context: ActionContext): Promise<DeviceRefreshResponse<string>> =>
                    this.takeSnapshot(deviceId, context, false),
            },
            {
                id: 'hdSnapshot',
                title: TEXT.hdSnapshot,
                variant: 'outlined',
                description: tr(
                    'Take a snapshot in full resolution from a short live stream',
                    'Schnappschuss in voller Auflösung aus einem kurzen Livestream aufnehmen',
                ),
                timeout: 120_000,
                handler: (deviceId: string, context: ActionContext): Promise<DeviceRefreshResponse<string>> =>
                    this.takeSnapshot(deviceId, context, true),
            },
            {
                id: 'livestream',
                title: TEXT.video,
                variant: 'outlined',
                description: tr('Record a video', 'Video aufnehmen'),
                inputBefore: {
                    label: tr('Duration in seconds', 'Dauer in Sekunden'),
                    type: 'number',
                    defaultValue: this.adapter.config.recordtime_livestream || 10,
                    min: 1,
                    max: MAX_LIVESTREAM_SECONDS,
                },
                // the GUI waits for the whole recording
                timeout: (MAX_LIVESTREAM_SECONDS + 120) * 1000,
                handler: (
                    deviceId: string,
                    context: ActionContext,
                    options?: Record<string, any>,
                ): Promise<DeviceRefreshResponse<string>> => this.recordVideo(deviceId, context, options?.value),
            },
        ];

        const controls: DeviceControl<string>[] = [];
        if (camera.hasLight) {
            const lightId = `${camera.deviceId}.${CHANNEL_NAME_LIGHT}.${STATE_ID_LIGHT_SWITCH}`;
            controls.push({
                id: 'light',
                type: 'switch',
                label: TEXT.light,
                icon: 'light',
                stateId: `${this.adapter.namespace}.${lightId}`,
                handler: (
                    _deviceId: string,
                    _controlId: string,
                    value: ControlState,
                ): Promise<ioBroker.State | ErrorResponse> => this.sendCommand(lightId, !!value),
            });
        }
        if (camera.hasSiren) {
            const sirenId = `${camera.deviceId}.${CHANNEL_NAME_SIREN}.${STATE_ID_SIREN_SWITCH}`;
            controls.push({
                id: 'siren',
                type: 'switch',
                label: TEXT.siren,
                stateId: `${this.adapter.namespace}.${sirenId}`,
                color: 'error',
                handler: (
                    _deviceId: string,
                    _controlId: string,
                    value: ControlState,
                ): Promise<ioBroker.State | ErrorResponse> => this.sendCommand(sirenId, !!value),
            });
        }

        return { icon: 'camera', status, actions, controls };
    }

    private getIntercomParts(intercom: OwnRingIntercom): Partial<DeviceInfo<string>> {
        const status: DeviceStatus = { connection: intercom.isOffline ? 'disconnected' : 'connected' };
        if (intercom.batteryLevel !== null && intercom.batteryLevel !== undefined) {
            status.battery = { stateId: this.infoStateId(intercom, 'battery_percentage') };
        }
        return {
            icon: 'lock',
            status,
            actions: [
                {
                    id: 'unlock',
                    title: tr('Open door', 'Tür öffnen'),
                    variant: 'outlined',
                    confirmation: tr('Really open the door?', 'Tür wirklich öffnen?'),
                    handler: (deviceId: string, context: ActionContext): Promise<DeviceRefreshResponse<string>> =>
                        this.unlock(deviceId, context),
                },
            ],
        };
    }

    /**
     * Writes a command to one of the own states. The adapter reacts on it in onStateChange(), so the
     * device manager behaves exactly like a script or a VIS widget switching that state.
     */
    private async sendCommand(id: string, value: ControlState): Promise<ioBroker.State | ErrorResponse> {
        try {
            await this.adapter.setStateAsync(id, value, false);
            const state: ioBroker.State | null | undefined = await this.adapter.getStateAsync(id);
            if (state) {
                return state;
            }
        } catch (e: any) {
            return { error: { code: 500, message: `Cannot set ${id}: ${e?.message ?? e}` } };
        }
        return { error: { code: 404, message: `State ${id} does not exist` } };
    }

    private getCamera(deviceId: string): OwnRingCamera | undefined {
        const device: OwnRingDevice | undefined = this.adapter.ringClient?.getDevice(deviceId);
        return device instanceof OwnRingCamera ? device : undefined;
    }

    /** Checks the camera, shows the reason to the user if it cannot record */
    private async getRecordingCamera(deviceId: string, context: ActionContext): Promise<OwnRingCamera | undefined> {
        const camera: OwnRingCamera | undefined = this.getCamera(deviceId);
        if (!camera) {
            await context.showMessage(TEXT.unknownDevice);
            return undefined;
        }
        if (camera.isOffline) {
            await context.showMessage(TEXT.offline);
            return undefined;
        }
        return camera;
    }

    private async takeSnapshot(
        deviceId: string,
        context: ActionContext,
        hd: boolean,
    ): Promise<DeviceRefreshResponse<string>> {
        const camera: OwnRingCamera | undefined = await this.getRecordingCamera(deviceId, context);
        if (!camera) {
            return NO_REFRESH;
        }
        const title: ioBroker.Translated = hd ? TEXT.hdSnapshot : TEXT.snapshot;
        const last = (): { url: string; storedAt: number } => (hd ? camera.lastHDSnapshot : camera.lastSnapshot);
        const before: number = last().storedAt;

        const progress: ProgressDialog = await context.openProgress(title, { indeterminate: true });
        try {
            await (hd ? camera.takeHDSnapshot() : camera.takeSnapshot());
        } catch (e: any) {
            this.adapter.logCatch(`Device manager: snapshot of ${deviceId} failed`, e);
        } finally {
            await progress.close();
        }

        const { url, storedAt }: { url: string; storedAt: number } = last();
        if (storedAt === before) {
            await context.showMessage(TEXT.seeLog);
        } else if (!url) {
            await context.showMessage(TEXT.noVis);
        } else {
            await context.showForm(
                { type: 'panel', items: { image: this.getImageItem(url, storedAt) } },
                { title: `${camera.name}`, buttons: ['close'], maxWidth: 'lg' },
            );
        }
        return NO_REFRESH;
    }

    private async recordVideo(
        deviceId: string,
        context: ActionContext,
        value: unknown,
    ): Promise<DeviceRefreshResponse<string>> {
        const camera: OwnRingCamera | undefined = await this.getRecordingCamera(deviceId, context);
        if (!camera) {
            return NO_REFRESH;
        }
        let duration: number = Math.round(Number(value));
        if (isNaN(duration) || duration < 1) {
            duration = this.adapter.config.recordtime_livestream || 10;
        }
        duration = Math.min(duration, MAX_LIVESTREAM_SECONDS);
        const before: number = camera.lastLivestream.storedAt;

        const progress: ProgressDialog = await context.openProgress(TEXT.video, {
            indeterminate: true,
            label: tr(`Recording ${duration} s ...`, `Aufnahme ${duration} s ...`),
        });
        try {
            await camera.startLivestream(duration);
        } catch (e: any) {
            this.adapter.logCatch(`Device manager: recording of ${deviceId} failed`, e);
        } finally {
            await progress.close();
        }

        const { url, storedAt }: { url: string; storedAt: number } = camera.lastLivestream;
        if (storedAt === before) {
            await context.showMessage(TEXT.seeLog);
        } else if (!url) {
            await context.showMessage(TEXT.noVis);
        } else {
            await context.showForm(
                {
                    type: 'panel',
                    items: {
                        link: { type: 'staticText', text: tr('Open the video', 'Video öffnen'), href: url, xs: 12 },
                    },
                },
                { title: `${camera.name}`, buttons: ['close'] },
            );
        }
        return NO_REFRESH;
    }

    private async unlock(deviceId: string, context: ActionContext): Promise<DeviceRefreshResponse<string>> {
        const device: OwnRingDevice | undefined = this.adapter.ringClient?.getDevice(deviceId);
        if (!(device instanceof OwnRingIntercom)) {
            await context.showMessage(TEXT.unknownDevice);
            return NO_REFRESH;
        }
        const success: boolean = await device.unlock();
        await context.showMessage(success ? tr('The door was opened.', 'Die Tür wurde geöffnet.') : TEXT.seeLog);
        return NO_REFRESH;
    }

    private getImageItem(url: string, timestamp: number): ConfigItemAny {
        // the file name stays the same for every snapshot, the parameter keeps the browser from showing the old one
        return { type: 'staticImage', src: `${url}?t=${timestamp}`, href: url, xs: 12 };
    }

    private async readState(id: string): Promise<ioBroker.StateValue | undefined> {
        return (await this.adapter.getStateAsync(id))?.val ?? undefined;
    }

    private formatTime(value: ioBroker.StateValue | undefined): string {
        if (value === undefined || value === null || value === '' || value === 0) {
            return '';
        }
        const date = new Date(typeof value === 'number' ? value : `${value}`);
        return isNaN(date.getTime()) ? `${value}` : date.toLocaleString(this.adapter.language);
    }

    /** Adds a line "label: value", but only if there is a value */
    private addInfo(
        items: Record<string, ConfigItemAny>,
        key: string,
        label: ioBroker.StringOrTranslated,
        value: ioBroker.StateValue | undefined,
        unit?: string,
    ): void {
        if (value === undefined || value === null || value === '') {
            return;
        }
        items[key] = {
            type: 'staticInfo',
            label,
            data: typeof value === 'object' ? JSON.stringify(value) : value,
            unit,
            xs: 12,
            sm: 6,
        };
    }

    private async getCameraDetails(camera: OwnRingCamera): Promise<Record<string, ConfigItemAny>> {
        const info = `${camera.deviceId}.${CHANNEL_NAME_INFO}`;
        const items: Record<string, ConfigItemAny> = {};
        this.addInfo(items, 'model', tr('Model', 'Modell'), camera.model);
        this.addInfo(items, 'firmware', 'Firmware', await this.readState(`${info}.firmware`));
        this.addInfo(items, 'wifi', tr('WiFi', 'WLAN'), await this.readState(`${info}.wifi_name`));
        this.addInfo(
            items,
            'signal',
            tr('Signal strength', 'Signalstärke'),
            await this.readState(`${info}.latest_signal_strength`),
            'dBm',
        );
        if (camera.hasBattery) {
            const battery: ioBroker.StateValue | undefined = await this.readState(`${info}.battery_percentage`);
            this.addInfo(items, 'battery', tr('Battery', 'Akku'), battery === -1 ? undefined : battery, '%');
            const second: ioBroker.StateValue | undefined = await this.readState(`${info}.second_battery_percentage`);
            this.addInfo(
                items,
                'battery2',
                tr('Second battery', 'Zweiter Akku'),
                second === -1 ? undefined : second,
                '%',
            );
        }
        const history = `${camera.deviceId}.${CHANNEL_NAME_HISTORY}`;
        const lastEvent: ioBroker.StateValue | undefined = await this.readState(`${history}.kind`);
        if (lastEvent) {
            const at: string = this.formatTime(await this.readState(`${history}.created_at`));
            this.addInfo(
                items,
                'lastEvent',
                tr('Last event', 'Letztes Ereignis'),
                at ? `${lastEvent}, ${at}` : lastEvent,
            );
        }

        await this.addRecording(items, 'snapshot', TEXT.snapshot, `${camera.deviceId}.${CHANNEL_NAME_SNAPSHOT}`, true);
        await this.addRecording(
            items,
            'hdSnapshot',
            TEXT.hdSnapshot,
            `${camera.deviceId}.${CHANNEL_NAME_HDSNAPSHOT}`,
            true,
        );
        await this.addRecording(items, 'video', TEXT.video, `${camera.deviceId}.${CHANNEL_NAME_LIVESTREAM}`, false);
        return items;
    }

    /** The last snapshot as an image, the last video as a link - taken from the states, so they survive a restart */
    private async addRecording(
        items: Record<string, ConfigItemAny>,
        key: string,
        label: ioBroker.Translated,
        channel: string,
        isImage: boolean,
    ): Promise<void> {
        const url: ioBroker.StateValue | undefined = await this.readState(`${channel}.url`);
        if (typeof url !== 'string' || !url) {
            return;
        }
        const moment: ioBroker.StateValue | undefined = await this.readState(`${channel}.moment`);
        const at: string = this.formatTime(moment);
        const title: ioBroker.Translated = at ? tr(`${label.en}, ${at}`, `${label.de}, ${at}`) : label;
        if (isImage) {
            items[`${key}Header`] = { type: 'header', text: title, size: 5, newLine: true, xs: 12 };
            items[key] = this.getImageItem(url, typeof moment === 'number' ? moment : Date.now());
        } else {
            items[key] = { type: 'staticText', text: title, href: url, newLine: true, xs: 12 };
        }
    }

    private async getIntercomDetails(intercom: OwnRingIntercom): Promise<Record<string, ConfigItemAny>> {
        const info = `${intercom.deviceId}.${CHANNEL_NAME_INFO}`;
        const items: Record<string, ConfigItemAny> = {};
        this.addInfo(items, 'model', tr('Model', 'Modell'), intercom.model);
        this.addInfo(items, 'firmware', 'Firmware', await this.readState(`${info}.firmware`));
        const battery: ioBroker.StateValue | undefined = await this.readState(`${info}.battery_percentage`);
        this.addInfo(items, 'battery', tr('Battery', 'Akku'), battery === -1 ? undefined : battery, '%');
        return items;
    }

    private async getLocationDetails(location: OwnRingLocation): Promise<Record<string, ConfigItemAny>> {
        const items: Record<string, ConfigItemAny> = {};
        this.addInfo(items, 'id', 'ID', location.id);
        this.addInfo(
            items,
            'mode',
            tr('Mode', 'Modus'),
            await this.readState(`${location.fullId}.${STATE_ID_LOCATIONMODE}`),
        );
        const client: RingApiClient | undefined = this.adapter.ringClient;
        if (client) {
            const count: number = [...client.allCameras, ...client.allIntercoms].filter(
                (device: OwnRingDevice): boolean => device.locationId === location.fullId,
            ).length;
            this.addInfo(items, 'devices', tr('Devices', 'Geräte'), count);
        }
        return items;
    }
}
