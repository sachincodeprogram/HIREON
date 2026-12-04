import React, { useEffect, useState } from 'react';
import { ActivityIndicator, View } from 'react-native';
import { NavigationContainer } from '@react-navigation/native';
import { createNativeStackNavigator } from '@react-navigation/native-stack';
import auth, { FirebaseAuthTypes } from '@react-native-firebase/auth';
import { useSelector } from 'react-redux';

import { RootStackParamList } from './types';
import { COLORS } from '../constants/api';
import SplashScreen      from '../screens/SplashScreen';
import AuthNavigator     from './AuthNavigator';
import CustomerNavigator from './CustomerNavigator';
import RiderNavigator    from './RiderNavigator';
import AccountBlockedScreen from '../screens/AccountBlockedScreen';

import { useAppDispatch } from '../hooks/useAppDispatch';
import { setProfile, clearAuth } from '../store/slices/authSlice';
import { getMyProfile } from '../services/authService';
import { getDevPhone, onAccountBlocked } from '../services/apiClient';
import { disconnectSocket } from '../services/socketService';
import { stopDutyTracking } from '../services/dutyTrackingService';
import { saveSessionRole, registerCustomerPush } from '../services/pushService';
import type { RootState } from '../store';

const Stack = createNativeStackNavigator<RootStackParamList>();

const RootNavigator = () => {
  const dispatch = useAppDispatch();
  const profile  = useSelector((state: RootState) => state.auth.profile);
  const role     = profile?.role ?? null;
  const blocked  = !!profile?.isBlocked;

  const [showSplash,   setShowSplash]   = useState(true);
  const [initializing, setInitializing] = useState(true);
  const [firebaseUser, setFirebaseUser] = useState<FirebaseAuthTypes.User | null>(null);

  useEffect(() => {
    const unsub = auth().onAuthStateChanged(async (u) => {
      setFirebaseUser(u);
      if (u) {
        try {
          const p = await getMyProfile();
          dispatch(setProfile(p));
        } catch {
          // Firebase user exists but no DB profile yet — stay on Auth to complete signup
          dispatch(clearAuth());
        }
      } else {
        // Dev mode test login: devPhone set hai to clearAuth mat karo
        if (!(__DEV__ && getDevPhone())) {
          dispatch(clearAuth());
        }
      }
      setInitializing(false);
    });
    return unsub;
  }, [dispatch]);

  // Logged-in user badla (logout / doosre account se login) — purana socket band karo.
  // Pehle logout par socket chalta rehta tha: ek hi phone par customer se logout karke
  // rider se login karne par app purane customer ke socket par hi rehta — rider ko na
  // naye order ki ring milti, na uski live location jaati (app restart tak).
  // Profile edit par _id wahi rehta hai, isliye tab reconnect nahi hota.
  const profileId = profile?._id;
  useEffect(() => () => disconnectSocket(), [profileId]);

  // Rider ki duty foreground service (GPS notification) logout / account block
  // par band karo. Unmount cleanup me NAHI — app swipe par React tree unmount
  // hota hai, tab bhi duty chalti rehni chahiye.
  useEffect(() => {
    if (role !== 'rider' || blocked) stopDutyTracking();
  }, [role, blocked]);

  // Kaun logged in hai — headless push handler (index.js) isi se tay karta hai
  // ki naye order ki ring bajani hai. Customer login par isi phone ka FCM
  // token customer ke naam karo taaki purane rider account se hat jaaye.
  useEffect(() => {
    // role null par kuch nahi likhte — network fail se profile na aaye to rider
    // ki ring band na ho. 'none' sirf logout (releasePushOnLogout) likhta hai.
    if (initializing || !role) return;
    saveSessionRole(blocked ? 'blocked' : role);
    if (role === 'customer' && !blocked) registerCustomerPush();
  }, [role, blocked, initializing]);

  // App chalte-chalte admin ne block kiya (API 403 / socket reject) — profile dobara
  // lao; isBlocked true aate hi "Account blocked" screen khul jaati hai.
  useEffect(() => onAccountBlocked(() => {
    getMyProfile().then(p => dispatch(setProfile(p))).catch(() => { /* network — agli baar */ });
  }), [dispatch]);

  if (showSplash) {
    return <SplashScreen onDone={() => setShowSplash(false)} />;
  }

  if (initializing) {
    return (
      <View style={{ flex: 1, justifyContent: 'center', alignItems: 'center', backgroundColor: '#fff' }}>
        <ActivityIndicator size="large" color={COLORS.primary} />
      </View>
    );
  }

  return (
    <NavigationContainer>
      <Stack.Navigator screenOptions={{ headerShown: false, animation: 'fade' }}>
        {(!firebaseUser && !profile) ? (
          <Stack.Screen name="Auth"     component={AuthNavigator} />
        ) : blocked ? (
          <Stack.Screen name="Blocked"  component={AccountBlockedScreen} />
        ) : role === 'customer' ? (
          <Stack.Screen name="Customer" component={CustomerNavigator} />
        ) : role === 'rider' ? (
          <Stack.Screen name="Rider"    component={RiderNavigator} />
        ) : (
          // Firebase user exists but no DB profile — go to Auth to complete signup
          <Stack.Screen name="Auth"     component={AuthNavigator} />
        )}
      </Stack.Navigator>
    </NavigationContainer>
  );
};

export default RootNavigator;
