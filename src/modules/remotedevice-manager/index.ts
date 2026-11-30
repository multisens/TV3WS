export {
    addRemoteDevice,
    clearStoredRegistry,
    getDeviceByHandle,
    getDevicesByClass,
    removeRemoteDevice,
    updateRemoteDevice,
} from './manager';
export { closeEntryPoint, openLocalEntryPoint, openRemoteDeviceEntryPoint } from './entry-point';
export { default as RemoteDevice } from './remote-device';
