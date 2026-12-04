import { Platform, PermissionsAndroid } from 'react-native';
import messaging from '@react-native-firebase/messaging';
import notifee from '@notifee/react-native';
import AsyncStorage from '@react-native-async-storage/async-storage';
import apiClient from './apiClient';

// Is phone par abhi kaun logged in hai — index.js ka headless background
// handler (Redux/React ke bina chalta hai) isi se tay karta hai ki naye order
// ki ring bajani hai ya nahi. 'none' = logout. Key hi na ho (purane version se
// update, app abhi khuli nahi) to ring rok-te nahi — rider ka order miss na ho.
const SESSION_ROLE_KEY = '@hireon/session_role';

export async function saveSessionRole(role: string | null): Promise<void> {
  try { await AsyncStorage.setItem(SESSION_ROLE_KEY, role || 'none'); } catch { /* ignore */ }
}

export async function getSessionRole(): Promise<string | null> {
  try { return await AsyncStorage.getItem(SESSION_ROLE_KEY); } catch { return null; }
}

// Rider ke device ka FCM token backend ko bhejo — isi se screen lock/off,
// app background ya app band hone par bhi naya-order push notification aata
// hai. Push optional luxury nahi, rider ke liye core hai; par fail ho jaye to
// app crash nahi karti (socket wala live ring to hai hi).
export async function registerRiderPush(): Promise<void> {
  try {
    if (Platform.OS === 'android' && Number(Platform.Version) >= 33) {
      await PermissionsAndroid.request(
        PermissionsAndroid.PERMISSIONS.POST_NOTIFICATIONS,
      );
    }
    await messaging().requestPermission();
    const token = await messaging().getToken();
    if (token) {
      await apiClient.post('/rider/fcm-token', { fcmToken: token });
    }
  } catch {
    // Push register na ho paya — socket wala flow phir bhi chalega.
  }
}

// Customer login par isi phone ka token customer ke naam karo. Backend yahi
// token kisi aur account (jaise isi phone par pehle login hua rider) se hata
// deta hai — warna customer ke phone par naye order ki ring bajti thi.
// Permission yahan nahi maangte; token bina permission ke bhi milta hai.
export async function registerCustomerPush(): Promise<void> {
  try {
    const token = await messaging().getToken();
    if (token) await apiClient.post('/auth/fcm-token', { fcmToken: token });
  } catch {
    // Purana backend (route nahi) / network — logout cleanup + role check bacha lenge.
  }
}

// FCM kabhi-kabhi token rotate karta hai — naya token chupchaap backend bhejo.
export function subscribePushTokenRefresh(): () => void {
  return messaging().onTokenRefresh(token => {
    apiClient.post('/rider/fcm-token', { fcmToken: token }).catch(() => {});
  });
}

// Logout / account delete se PEHLE (auth token abhi valid hai) bulao:
// backend se is account ka token hatao + rider duty OFF, phir device ka FCM
// token hi mita do — purane backend par bhi is phone par purane account ke
// push aana band. Baj rahi ring/notifications bhi saaf. Kabhi throw nahi karta.
export async function releasePushOnLogout(): Promise<void> {
  await saveSessionRole(null);
  await Promise.race([
    apiClient.post('/auth/logout').catch(() => {}),
    new Promise<void>(r => setTimeout(() => r(), 4000)), // network slow ho to logout na atke
  ]);
  try { await messaging().deleteToken(); } catch { /* ignore */ }
  // Sirf order-ring hatao (duty service ki notification stopDutyTracking sambhalta hai)
  try {
    const shown = await notifee.getDisplayedNotifications();
    await Promise.all(shown
      .filter(n => n.notification?.data?.type === 'new_order_request' && n.id)
      .map(n => notifee.cancelNotification(n.id as string)));
  } catch { /* ignore */ }
}
