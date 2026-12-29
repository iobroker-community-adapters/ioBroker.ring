import { I18n } from '@iobroker/adapter-core';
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
    CHANNEL_NAME_AUDIO,
    CHANNEL_NAME_HDSNAPSHOT,
    CHANNEL_NAME_HISTORY,
    CHANNEL_NAME_INFO,
    CHANNEL_NAME_LIGHT,
    CHANNEL_NAME_LIVESTREAM,
    CHANNEL_NAME_SIREN,
    CHANNEL_NAME_SNAPSHOT,
    STATE_ID_INTERCOM_AUDIO_DEFAULT_FILE,
    STATE_ID_INTERCOM_AUDIO_PLAY,
    STATE_ID_INTERCOM_AUDIO_VOLUME,
    STATE_ID_LIGHT_SWITCH,
    STATE_ID_LOCATIONMODE,
    STATE_ID_SIREN_SWITCH,
} from './constants';

/** Upper limit of the duration the user can enter for a recording from the device manager */
const MAX_LIVESTREAM_SECONDS = 600;
/** The modes a user may choose (see OwnRingLocation.performLocationModeChange()) and the keys of their labels */
const LOCATION_MODES: Readonly<Record<string, string>> = {
    home: 'dm_modeHome',
    away: 'dm_modeAway',
    disarmed: 'dm_modeDisarmed',
};
const SELECTABLE_LOCATION_MODES: readonly string[] = Object.keys(LOCATION_MODES);
const NO_REFRESH: DeviceRefreshResponse<string> = { refresh: 'none' };

/** dm-utils does not export the type of its progress dialog */
type ProgressDialog = Awaited<ReturnType<ActionContext['openProgress']>>;

/**
 * A text of admin/i18n in every language; `%s` in it is replaced by `args`. The device manager's keys start
 * with `dm_`, RingAdapter.onReady() loads the files.
 */
function t(key: string, ...args: (string | number)[]): ioBroker.Translated {
    return I18n.getTranslatedObject(key, ...args);
}

/** Applies `change` to the text of every language */
function mapText(text: ioBroker.Translated, change: (value: string) => string): ioBroker.Translated {
    const result: ioBroker.Translated = { en: change(text.en) };
    for (const [lang, value] of Object.entries(text) as [ioBroker.Languages, string | undefined][]) {
        if (value !== undefined) {
            result[lang] = change(value);
        }
    }
    return result;
}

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
            identifierLabel: t('dm_ringId'),
            actions: [
                {
                    id: 'reconnect',
                    icon: 'refresh',
                    description: t('dm_reconnect'),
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
            await context.showMessage(t('dm_notReady'));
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
                label: t('dm_mode'),
                stateId: `${this.adapter.namespace}.${modeId}`,
                options: SELECTABLE_LOCATION_MODES.map(
                    (value: string): { label: ioBroker.Translated; value: string } => ({
                        label: t(LOCATION_MODES[value]),
                        value,
                    }),
                ),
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
            model: t('dm_location'),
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
                title: t('dm_snapshot'),
                variant: 'outlined',
                description: t('dm_takeSnapshot'),
                timeout: 60_000,
                handler: (deviceId: string, context: ActionContext): Promise<DeviceRefreshResponse<string>> =>
                    this.takeSnapshot(deviceId, context, false),
            },
            {
                id: 'hdSnapshot',
                title: t('dm_hdSnapshot'),
                variant: 'outlined',
                description: t('dm_takeHdSnapshot'),
                timeout: 120_000,
                handler: (deviceId: string, context: ActionContext): Promise<DeviceRefreshResponse<string>> =>
                    this.takeSnapshot(deviceId, context, true),
            },
            {
                id: 'livestream',
                title: t('dm_video'),
                variant: 'outlined',
                description: t('dm_recordVideo'),
                inputBefore: {
                    label: t('dm_duration'),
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
                label: t('dm_light'),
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
                label: t('dm_siren'),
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
                    title: t('dm_openDoor'),
                    variant: 'outlined',
                    confirmation: t('dm_confirmOpenDoor'),
                    handler: (deviceId: string, context: ActionContext): Promise<DeviceRefreshResponse<string>> =>
                        this.unlock(deviceId, context),
                },
                {
                    id: 'announcementPlay',
                    icon: 'play',
                    description: t('dm_announcementPlay'),
                    handler: (deviceId: string, context: ActionContext): Promise<DeviceRefreshResponse<string>> =>
                        this.playAnnouncement(deviceId, context),
                },
                {
                    id: 'announcementSettings',
                    icon: 'settings',
                    description: t('dm_announcementSettings'),
                    handler: (deviceId: string, context: ActionContext): Promise<DeviceRefreshResponse<string>> =>
                        this.editAnnouncementSettings(deviceId, context),
                },
            ],
        };
    }

    private async playAnnouncement(deviceId: string, context: ActionContext): Promise<DeviceRefreshResponse<string>> {
        await this.sendCommands(
            { [`${deviceId}.${CHANNEL_NAME_AUDIO}.${STATE_ID_INTERCOM_AUDIO_PLAY}`]: true },
            context,
        );
        return NO_REFRESH;
    }

    /** The settings of the announcements are the states of the channel "Audio", there is no second copy of them */
    private async editAnnouncementSettings(
        deviceId: string,
        context: ActionContext,
    ): Promise<DeviceRefreshResponse<string>> {
        const channel = `${deviceId}.${CHANNEL_NAME_AUDIO}`;
        const volumeId = `${channel}.${STATE_ID_INTERCOM_AUDIO_VOLUME}`;
        const fileId = `${channel}.${STATE_ID_INTERCOM_AUDIO_DEFAULT_FILE}`;
        const volume = Number((await this.readState(volumeId)) ?? 100);
        const file = `${(await this.readState(fileId)) ?? ''}`;

        const data = await context.showForm(
            {
                type: 'panel',
                items: {
                    volume: {
                        type: 'slider',
                        label: t('dm_announcementVolume'),
                        min: 0,
                        max: 200,
                        step: 5,
                        unit: '%',
                        xs: 12,
                    },
                    file: {
                        type: 'file',
                        label: t('dm_announcementFile'),
                        allowUpload: true,
                        newLine: true,
                        xs: 12,
                    },
                },
            },
            { title: t('dm_announcementSettings'), data: { volume, file }, maxWidth: 'sm' },
        );
        if (!data) {
            return NO_REFRESH;
        }

        const changes: Record<string, ControlState> = {};
        if (Number(data.volume) !== volume) {
            changes[volumeId] = Number(data.volume);
        }
        if (`${data.file ?? ''}` !== file) {
            changes[fileId] = `${data.file ?? ''}`;
        }
        await this.sendCommands(changes, context);
        return NO_REFRESH;
    }

    /** Writes the commands, tells the user if one of them failed */
    private async sendCommands(commands: Record<string, ControlState>, context: ActionContext): Promise<void> {
        for (const [id, value] of Object.entries(commands)) {
            const result: ioBroker.State | ErrorResponse = await this.sendCommand(id, value);
            if ('error' in result) {
                this.adapter.log.warn(`Device manager: ${result.error.message}`);
                await context.showMessage(t('dm_seeLog'));
                return;
            }
        }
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
            await context.showMessage(t('dm_unknownDevice'));
            return undefined;
        }
        if (camera.isOffline) {
            await context.showMessage(t('dm_offline'));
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
        const title: ioBroker.Translated = hd ? t('dm_hdSnapshot') : t('dm_snapshot');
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
            await context.showMessage(t('dm_seeLog'));
        } else if (!url) {
            await context.showMessage(t('dm_noVis'));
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

        const progress: ProgressDialog = await context.openProgress(t('dm_video'), {
            indeterminate: true,
            label: t('dm_recording', duration),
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
            await context.showMessage(t('dm_seeLog'));
        } else if (!url) {
            await context.showMessage(t('dm_noVis'));
        } else {
            await context.showForm(
                {
                    type: 'panel',
                    items: {
                        link: { type: 'staticText', text: t('dm_openVideo'), href: url, xs: 12 },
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
            await context.showMessage(t('dm_unknownDevice'));
            return NO_REFRESH;
        }
        const success: boolean = await device.unlock();
        await context.showMessage(success ? t('dm_doorOpened') : t('dm_seeLog'));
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
        value: ioBroker.StateValue | ioBroker.Translated | undefined,
        unit?: string,
    ): void {
        if (value === undefined || value === null || value === '') {
            return;
        }
        items[key] = {
            type: 'staticInfo',
            label,
            data: value,
            unit,
            narrow: true,
            addColon: true,
            xs: 12,
        };
    }

    private async getCameraDetails(camera: OwnRingCamera): Promise<Record<string, ConfigItemAny>> {
        const info = `${camera.deviceId}.${CHANNEL_NAME_INFO}`;
        const items: Record<string, ConfigItemAny> = {};
        this.addInfo(items, 'model', t('dm_model'), camera.model);
        this.addInfo(items, 'firmware', t('dm_firmware'), await this.readState(`${info}.firmware`));
        this.addInfo(items, 'wifi', t('dm_wifi'), await this.readState(`${info}.wifi_name`));
        this.addInfo(items, 'signal', t('dm_signal'), await this.readState(`${info}.latest_signal_strength`), 'dBm');
        if (camera.hasBattery) {
            const battery: ioBroker.StateValue | undefined = await this.readState(`${info}.battery_percentage`);
            this.addInfo(items, 'battery', t('dm_battery'), battery === -1 ? undefined : battery, '%');
            const second: ioBroker.StateValue | undefined = await this.readState(`${info}.second_battery_percentage`);
            this.addInfo(items, 'battery2', t('dm_secondBattery'), second === -1 ? undefined : second, '%');
        }
        const history = `${camera.deviceId}.${CHANNEL_NAME_HISTORY}`;
        const lastEvent: ioBroker.StateValue | undefined = await this.readState(`${history}.kind`);
        if (lastEvent) {
            const at: string = this.formatTime(await this.readState(`${history}.created_at`));
            this.addInfo(items, 'lastEvent', t('dm_lastEvent'), at ? `${lastEvent}, ${at}` : lastEvent);
        }

        await this.addRecording(
            items,
            'snapshot',
            t('dm_snapshot'),
            `${camera.deviceId}.${CHANNEL_NAME_SNAPSHOT}`,
            true,
        );
        await this.addRecording(
            items,
            'hdSnapshot',
            t('dm_hdSnapshot'),
            `${camera.deviceId}.${CHANNEL_NAME_HDSNAPSHOT}`,
            true,
        );
        await this.addRecording(items, 'video', t('dm_video'), `${camera.deviceId}.${CHANNEL_NAME_LIVESTREAM}`, false);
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
        const title: ioBroker.Translated = at ? mapText(label, (text: string): string => `${text}, ${at}`) : label;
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
        this.addInfo(items, 'model', t('dm_model'), intercom.model);
        this.addInfo(items, 'firmware', t('dm_firmware'), await this.readState(`${info}.firmware`));
        const battery: ioBroker.StateValue | undefined = await this.readState(`${info}.battery_percentage`);
        this.addInfo(items, 'battery', t('dm_battery'), battery === -1 ? undefined : battery, '%');
        return items;
    }

    private async getLocationDetails(location: OwnRingLocation): Promise<Record<string, ConfigItemAny>> {
        const items: Record<string, ConfigItemAny> = {};
        this.addInfo(items, 'id', 'ID', location.id);
        const mode: ioBroker.StateValue | undefined = await this.readState(
            `${location.fullId}.${STATE_ID_LOCATIONMODE}`,
        );
        this.addInfo(
            items,
            'mode',
            t('dm_mode'),
            // "disabled" and "unset" only say that the location has no modes
            typeof mode === 'string' && SELECTABLE_LOCATION_MODES.includes(mode) ? t(LOCATION_MODES[mode]) : undefined,
        );
        const client: RingApiClient | undefined = this.adapter.ringClient;
        if (client) {
            const count: number = [...client.allCameras, ...client.allIntercoms].filter(
                (device: OwnRingDevice): boolean => device.locationId === location.fullId,
            ).length;
            this.addInfo(items, 'devices', t('dm_devices'), count);
        }
        return items;
    }
}
