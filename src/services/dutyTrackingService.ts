/**
 * Duty Foreground Location Service — Ola/Uber/Rapido driver app jaisa.
 *
 * Rider duty ON karta hai to native Android foreground service
 * (android/app/src/main/java/com/hireon/duty/DutyLocationService.kt) chalu hoti
 * hai — permanent notification "You're online · 00:12:34" ke saath:
 *   • screen off / phone lock / app background / recents se swipe — phir bhi har
 *     ~30s location seedha native code se backend ko (POST /rider/location)
 *   • ghar ke andar WiFi/tower fix (Google Fused Location)
 *   • GPS band → notification laal, kuch POST nahi → backend 2 min me "No GPS"
 *
 * Kyun native (JS nahi): device test me dekha — screen off par CPU deep sleep
 * me jaata hai aur JS timers / geolocation library ka timeout ruk jaate hain,
 * heartbeat atak jaata tha. Android ke periodic location updates CPU khud
 * jagate hain, isliye native service bharosemand hai.
 *
 * Force stop / phone band / internet band me app kuch bhej hi nahi sakti —
 * backend ka freshness rule (adminController attachPresence) offline dikhata hai.
 *
 * Yeh file JS ka chhota wrapper hai: start/stop, dashboard map ke liye location
 * events, socket ko zinda rakhna, aur battery-settings prompt.
 */
import { Alert, NativeEventEmitter, NativeModules, Platform } from 'react-native';
import AsyncStorage from '@react-native-async-storage/async-storage';
import { BASE_URL } from '../constants/api';
import { getDevPhone } from './apiClient';
import { connectSocket } from './socketService';
import { translate } from '../i18n';
import { Coordinates } from '../types';

type DutyNative = {
  start(config: Record<string, string | null>): Promise<boolean>;
  stop(): Promise<boolean>;
  setTripMode?(on: boolean): Promise<boolean>;
  isRunning(): Promise<boolean>;
  isIgnoringBatteryOptimizations(): Promise<boolean>;
  openAppSettings(): Promise<boolean>;
};

const Native: DutyNative | undefined = Platform.OS === 'android' ? NativeModules.HireonDuty : undefined;
const emitter = Native ? new NativeEventEmitter(NativeModules.HireonDuty) : null;

const BATTERY_ASKED_KEY = '@hireon/dutyBatteryAsked';

type Listener = (c: Coordinates) => void;
const listeners = new Set<Listener>();
let active = false;
let lastFix: Coordinates | null = null;
// Har stop par badhta hai — start ke await ke beech duty OFF ho gayi to start
// ruk jaye (warna OFF ke baad bhi service chalti reh jaati).
let generation = 0;

// Native service ke events (JS jaga ho tab) — map update + socket zinda rakho.
emitter?.addListener('dutyLocation', (e: { lat: number; lng: number }) => {
  lastFix = { lat: e.lat, lng: e.lng };
  listeners.forEach(fn => { try { fn({ lat: e.lat, lng: e.lng }); } catch { /* listener error ignore */ } });
  // Socket kabhi gir gaya ho (network switch / app swipe) to wapas jodo
  if (active) connectSocket().catch(() => {});
});
emitter?.addListener('dutyState', (e: { running: boolean }) => {
  if (!e.running) active = false;
});

/** Dashboard map ke liye — har naye fix par rider ki position. */
export const onDutyLocation = (fn: Listener): (() => void) => {
  listeners.add(fn);
  if (lastFix) fn(lastFix);
  return () => { listeners.delete(fn); };
};

export const isDutyTrackingActive = () => active;

/**
 * Duty ON — foreground service + tracking shuru. Location permission pehle se
 * honi chahiye (caller maangta hai). false = service nahi chali (iOS /
 * Android ne mana kiya) — caller purana in-app tracking chalaye.
 */
export const startDutyTracking = async (): Promise<boolean> => {
  if (!Native) return false;
  const gen = generation;
  try {
    const devPhone = __DEV__ ? getDevPhone() : null;
    await Native.start({
      apiBase: BASE_URL,
      devToken: devPhone ? `dev:${devPhone}` : null,
      title: translate('duty.notifTitle'),
      body: translate('duty.notifBody'),
      gpsOffTitle: translate('duty.gpsOffTitle'),
      gpsOffBody: translate('duty.gpsOffBody'),
      channelName: translate('duty.channelName'),
      channelDesc: translate('duty.channelDesc'),
    });
    if (gen !== generation) { // beech me duty OFF / logout
      Native.stop().catch(() => {});
      return false;
    }
    active = true;
    connectSocket().catch(() => {});
    return true;
  } catch (e) {
    console.warn('[DUTY] foreground service start failed:', (e as Error)?.message);
    return false;
  }
};

/**
 * Active order (pickup/delivery ke raaste me) — service har ~5s location bheje
 * taaki customer ke live map par rider smooth chale, screen lock par bhi
 * (Uber/Porter jaisa). Order khatam/cancel par wapas 30s. Safe to call anytime.
 */
export const setDutyTripMode = (on: boolean): void => {
  Native?.setTripMode?.(on).catch(() => {});
};

/** Duty OFF / logout / account block — service aur tracking band. Safe to call anytime. */
export const stopDutyTracking = async (): Promise<void> => {
  generation += 1;
  active = false;
  lastFix = null;
  if (!Native) return;
  await Native.stop().catch(() => {});
};

/**
 * Realme/Oppo/Vivo/Xiaomi jaise phones battery saver se foreground service ko
 * bhi freeze kar dete hain (device test: Realme ne screen off ke ~25s baad app
 * freeze ki). Pehli baar duty ON par ek baar rider ko App info → Battery dikhao.
 */
export const promptBatteryOptimizationOnce = async (): Promise<void> => {
  if (!Native) return;
  try {
    if (await AsyncStorage.getItem(BATTERY_ASKED_KEY)) return;
    if (await Native.isIgnoringBatteryOptimizations()) return;
    await AsyncStorage.setItem(BATTERY_ASKED_KEY, '1');
    Alert.alert(
      translate('duty.batteryTitle'),
      translate('duty.batteryMsg'),
      [
        { text: translate('duty.batteryLater'), style: 'cancel' },
        { text: translate('duty.batteryAllow'), onPress: () => { Native.openAppSettings().catch(() => {}); } },
      ],
    );
  } catch { /* settings na khule to bhi duty chalti rahe */ }
};
