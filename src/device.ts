import type { DeviceInfo, EvenAppBridge } from '@evenrealities/even_hub_sdk';
import { withTimeout } from './async';
const identities = new WeakMap<EvenAppBridge, Promise<DeviceInfo | null>>();
export function resetDeviceIdentity(bridge: EvenAppBridge): void { identities.delete(bridge); }
export function deviceIdentity(bridge: EvenAppBridge): Promise<DeviceInfo | null> {
  let value = identities.get(bridge);
  if (!value) {
    value = bridge.getDeviceInfo ? withTimeout(bridge.getDeviceInfo(), 3000, 'デバイス情報待ち').catch(() => null) : Promise.resolve(null);
    identities.set(bridge, value);
  }
  return value;
}
