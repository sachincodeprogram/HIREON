import React, { useEffect, useRef, useState } from 'react';
import {
  View, Text, StyleSheet, ScrollView, Alert, TextInput, Animated, TouchableOpacity, Linking, Pressable, AppState,
} from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';
import { useRoute, RouteProp, useNavigation, useIsFocused } from '@react-navigation/native';
import MapView, { Marker, Polyline, PROVIDER_GOOGLE } from 'react-native-maps';
import Geolocation from '@react-native-community/geolocation';
import { RiderStackParamList } from '../../navigation/types';
import { COLORS } from '../../constants/api';
import { useAppDispatch } from '../../hooks/useAppDispatch';
import { setActiveOrder } from '../../store/slices/orderSlice';
import { connectSocket, getSocket, joinOrderRoom, leaveOrderRoom, emitRiderLocation, onSocketReconnect } from '../../services/socketService';
import { notifyOrderCancelled, clearCancelNotification } from '../../services/orderCancelNotification';
import { getOrderById, confirmPickup, confirmDelivery, deliverStop } from '../../services/orderService';
import { requestLocationPermission, getCurrentPosition } from '../../services/locationService';
import { fetchRoute } from '../../services/routeService';
import apiClient from '../../services/apiClient';
import { setDutyTripMode } from '../../services/dutyTrackingService';
import Button       from '../../components/common/Button';
import StatusBadge  from '../../components/common/StatusBadge';
import SwipeToConfirm from '../../components/common/SwipeToConfirm';
import ScreenHeader from '../../components/navigation/ScreenHeader';
import OrderCancelledOverlay from '../../components/common/OrderCancelledOverlay';
import { KeyboardAwareScrollView, useKeyboard, useKeyboardAware } from '../../components/common/KeyboardAware';

// OTP boxes ke saath unke neeche ka Confirm button bhi keyboard ke upar dikhe
const OTP_REVEAL_BELOW = 84;

// Pickup ke baad rider ka agla drop: pehla pending beech ka stop, warna final delivery
const currentDrop = (o: Order) => o.stops?.find(s => s.status !== 'delivered') ?? o.delivery;
import { Order, Coordinates, UserProfile } from '../../types';
import { formatCurrency, truncateAddress } from '../../utils/formatters';
import { translate, useTranslation } from '../../i18n';

type Route = RouteProp<RiderStackParamList, 'ActiveDelivery'>;

// Rider must be within this many metres of the target before OTP entry unlocks.
const OTP_RANGE_M = 100;

// Haversine distance in metres between two lat/lng points.
const distanceMeters = (a: Coordinates, b: Coordinates) => {
  const R = 6371000;
  const dLat = (b.lat - a.lat) * Math.PI / 180;
  const dLng = (b.lng - a.lng) * Math.PI / 180;
  const la1 = a.lat * Math.PI / 180;
  const la2 = b.lat * Math.PI / 180;
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(la1) * Math.cos(la2) * Math.sin(dLng / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(h));
};

// 4 alag digit-boxes wala OTP input — har dala hua digit bade size me saaf
// dikhta hai (pehle single TextInput tha jisme letterSpacing ke kaaran Android
// par digits clip ho jaate the). Peeche ek invisible TextInput input capture
// karta hai; boxes par tap karte hi keyboard khul jaata hai.
const OtpBoxes = ({
  value, onChange, color, disabled,
}: {
  value: string; onChange: (v: string) => void; color: string; disabled: boolean;
}) => {
  const inputRef = useRef<TextInput>(null);
  // Keyboard khulte hi boxes + Confirm button upar — rider ko har typed digit dikhe
  const keyboardAware = useKeyboardAware();
  return (
    <Pressable
      style={styles.otpBoxWrap}
      disabled={disabled}
      onPress={() => inputRef.current?.focus()}>
      <View style={styles.otpBoxRow} pointerEvents="none">
        {[0, 1, 2, 3].map(i => (
          <View
            key={i}
            style={[
              styles.otpBox,
              { borderColor: disabled ? COLORS.border : color },
              !disabled && value.length === i && styles.otpBoxActive,
              disabled && styles.otpBoxDisabled,
            ]}>
            <Text style={[styles.otpBoxDigit, { color: disabled ? COLORS.textLight : COLORS.text }]}>
              {value[i] ?? ''}
            </Text>
          </View>
        ))}
      </View>
      <TextInput
        ref={inputRef}
        style={styles.otpHiddenInput}
        value={value}
        onChangeText={v => onChange(v.replace(/[^0-9]/g, '').slice(0, 4))}
        onFocus={() => keyboardAware?.revealFocused(OTP_REVEAL_BELOW)}
        keyboardType="number-pad"
        maxLength={4}
        editable={!disabled}
        caretHidden
      />
    </Pressable>
  );
};

const ActiveDeliveryScreen = () => {
  const route      = useRoute<Route>();
  const navigation = useNavigation();
  const dispatch   = useAppDispatch();
  const { t }      = useTranslation();
  const isFocused  = useIsFocused();
  const { orderId } = route.params;

  const mapRef              = useRef<MapView>(null);
  const scrollRef           = useRef<ScrollView>(null);
  const bannerAnim          = useRef(new Animated.Value(0)).current;
  const [order,   setOrder]  = useState<Order | null>(null);
  const [otp,     setOtp]    = useState('');
  const [loading, setLoading] = useState(false);
  const [riderPos, setRiderPos] = useState<Coordinates | null>(null);
  const [routeDistance, setRouteDistance] = useState<number | null>(null);
  const [routeDuration, setRouteDuration] = useState<number | null>(null);
  const [routeCoords, setRouteCoords] = useState<{ latitude: number; longitude: number }[]>([]);
  const [showPickupBanner, setShowPickupBanner] = useState(false);
  // COD order: OTP verify hone ke baad seedha delivered mark nahi karte —
  // pehle "cash received" swipe card dikhao (commission usi swipe se cut hoti hai).
  const [showCashCard, setShowCashCard] = useState(false);
  const locationWatchId = useRef<number | null>(null);
  const [cancelDismissed, setCancelDismissed] = useState(false);
  const cancelledRef = useRef(false);
  const lastRouteOrigin = useRef<Coordinates | null>(null);
  const lastRouteTarget = useRef<Coordinates | null>(null);

  // OTP type karte waqt map chhota — neeche ki sheet ko keyboard ke upar jagah mile
  const keyboard = useKeyboard();

  // Multi-stop: abhi kis drop par jaana hai (stop ya final) — map, route, OTP sab isi par
  const stops          = order?.stops ?? [];
  const nextStopIdx    = stops.findIndex(s => s.status !== 'delivered');
  const activeDrop     = order ? currentDrop(order) : null;
  const dropLat        = activeDrop?.coordinates.lat;
  const dropLng        = activeDrop?.coordinates.lng;

  // Animate pickup→delivery transition banner
  const showTransitionBanner = () => {
    setShowPickupBanner(true);
    Animated.sequence([
      Animated.timing(bannerAnim, { toValue: 1, duration: 400, useNativeDriver: true }),
      Animated.delay(2800),
      Animated.timing(bannerAnim, { toValue: 0, duration: 400, useNativeDriver: true }),
    ]).start(() => setShowPickupBanner(false));
  };

  useEffect(() => {
    let mounted = true;
    let orderUpdateHandler: ((u: any) => void) | null = null;

    // Socket toota tha (network switch / background) to beech ke updates —
    // jaise customer ka address change — miss ho jaate hain. Reconnect aur
    // app wapas foreground aane par order fresh laao.
    const refetchOrder = () => {
      getOrderById(orderId)
        .then(o => { if (mounted) { setOrder(o); dispatch(setActiveOrder(o)); } })
        .catch(() => {});
    };
    const offReconnect = onSocketReconnect(refetchOrder);
    const appStateSub = AppState.addEventListener('change', s => {
      if (s === 'active') refetchOrder();
    });

    const init = async () => {
      let initialStatus: Order['status'] | null = null;
      try {
        const o = await getOrderById(orderId);
        initialStatus = o.status;
        if (mounted) { setOrder(o); dispatch(setActiveOrder(o)); }
      } catch { /* silent */ }

      const socket = await connectSocket();
      joinOrderRoom(orderId);
      orderUpdateHandler = (update: Partial<Order> & { status: Order['status']; addressChanged?: boolean }) => {
        if (!mounted) return;
        // Customer delivery address badal sakta hai — delivery/fare bhi merge karo
        // taaki naya target + naya earning turant dikhe.
        setOrder(prev => prev ? { ...prev, ...update } : prev);
        if (update.addressChanged) {
          Alert.alert(
            '📍 ' + translate('active.addrChanged'),
            translate('active.addrChangedMsg'),
          );
        }
        // Cancel event me sirf status aata hai — kisne/kyun cancel kiya wo
        // order fresh laake dikhao.
        if (update.status === 'cancelled') refetchOrder();
      };
      socket.on('order_update', orderUpdateHandler);

      // Cancelled order par GPS/location stream shuru hi mat karo.
      if (cancelledRef.current || initialStatus === 'cancelled') return;

      // Request location permission before starting GPS
      const permStatus = await requestLocationPermission();
      if (permStatus !== 'granted') {
        Alert.alert(translate('active.locationNeeded'), translate('active.locationNeededMsg'));
        return;
      }

      // Get one immediate fix so the rider marker + route line appear right away.
      // watchPosition can take several seconds (or silently fail) for its first
      // callback, which would leave the map without a current location.
      if (cancelledRef.current) return;
      getCurrentPosition()
        .then(c => { if (mounted) setRiderPos(c); })
        .catch(() => { /* watchPosition below may still deliver */ });

      locationWatchId.current = Geolocation.watchPosition(
        pos => {
          const { latitude: lat, longitude: lng, heading } = pos.coords;
          if (mounted) setRiderPos({ lat, lng });
          apiClient.post('/rider/location', { lat, lng, heading: heading || 0 }).catch(() => {});
          emitRiderLocation(orderId, lat, lng, heading || 0);
        },
        err => { console.warn('[ActiveDelivery] watchPosition error', err?.message); },
        { enableHighAccuracy: true, distanceFilter: 15, interval: 4000, fastestInterval: 2000 },
      );
    };
    init();
    return () => {
      mounted = false;
      offReconnect();
      appStateSub.remove();
      if (orderUpdateHandler) getSocket()?.off('order_update', orderUpdateHandler);
      if (locationWatchId.current !== null) Geolocation.clearWatch(locationWatchId.current);
    };
  }, [orderId, dispatch]);

  // Order chal raha hai (accept → deliver) to duty service 5s wali location
  // bheje — screen lock ho tab bhi customer ke map par rider smooth chale.
  // Delivered / cancelled / screen band → wapas 30s (battery bachao).
  const tripLive = !!order && ['accepted', 'picked_up', 'in_transit'].includes(order.status);
  useEffect(() => {
    if (!tripLive) return;
    setDutyTripMode(true);
    return () => setDutyTripMode(false);
  }, [tripLive]);

  // Customer ne cancel kar diya (live socket event, reconnect refetch ya screen
  // khulte waqt) — GPS band karo, route hatao, rider ko alert do. Ab is order
  // par location bhejne ka koi matlab nahi.
  useEffect(() => {
    if (order?.status !== 'cancelled' || cancelledRef.current) return;
    cancelledRef.current = true;
    if (locationWatchId.current !== null) {
      Geolocation.clearWatch(locationWatchId.current);
      locationWatchId.current = null;
    }
    setRouteCoords([]);
    setRouteDistance(null);
    setRouteDuration(null);
    setOtp('');
    setShowCashCard(false);
    leaveOrderRoom(orderId);
    dispatch(setActiveOrder(null));
    notifyOrderCancelled(orderId, order.orderId);
  }, [order?.status, order?.orderId, orderId, dispatch]);

  const goToDashboard = () => {
    setCancelDismissed(true);
    clearCancelNotification(orderId);
    (navigation as any).popToTop();
  };

  // Center / fit the map on the active target as soon as the order loads
  // and on every pickup → delivery transition. Runs even without GPS or the
  // Directions API (both can be unavailable), so the pickup is always visible.
  useEffect(() => {
    if (!order || !mapRef.current) return;
    const targetCoords = order.status === 'accepted'
      ? order.pickup.coordinates
      : currentDrop(order).coordinates;
    if (!targetCoords) return;
    if (riderPos) {
      // GPS available — frame both the rider and the target
      mapRef.current.fitToCoordinates([
        { latitude: riderPos.lat, longitude: riderPos.lng },
        { latitude: targetCoords.lat, longitude: targetCoords.lng },
      ], { edgePadding: { top: 70, right: 50, bottom: 50, left: 50 }, animated: true });
    } else {
      // No GPS yet — still center on the target so the pickup pin is on screen
      mapRef.current.animateToRegion({
        latitude:  targetCoords.lat,
        longitude: targetCoords.lng,
        latitudeDelta:  0.02,
        longitudeDelta: 0.02,
      }, 600);
    }
  // Route sirf order/drop/status badalne par — poore order object par nahi
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [order?._id, order?.status, dropLat, dropLng, riderPos]);

  // Fetch a road-following route (rider → current target) and draw it as a blue
  // Polyline. Uses the shared routeService (Google Directions → OSRM fallback),
  // so it works whether or not the Google Directions API is enabled on the key.
  // Falls back to a straight line if both providers fail.
  useEffect(() => {
    if (!riderPos || !order || order.status === 'cancelled') return;
    const target = order.status === 'accepted'
      ? order.pickup.coordinates
      : currentDrop(order).coordinates;
    if (!target) return;

    // Avoid spamming the routing API: only refetch when the target changed or the
    // rider moved a meaningful distance (~150m).
    const targetChanged = !lastRouteTarget.current
      || lastRouteTarget.current.lat !== target.lat
      || lastRouteTarget.current.lng !== target.lng;
    const moved = !lastRouteOrigin.current
      || Math.hypot(lastRouteOrigin.current.lat - riderPos.lat, lastRouteOrigin.current.lng - riderPos.lng) > 0.0015;
    if (!targetChanged && !moved) return;
    lastRouteOrigin.current = riderPos;
    lastRouteTarget.current = target;

    let cancelled = false;
    (async () => {
      const r = await fetchRoute(riderPos, target);
      if (cancelled) return;
      if (r?.coords?.length) {
        setRouteCoords(r.coords);
        setRouteDistance(r.distance / 1000); // metres → km
        setRouteDuration(r.duration / 60);    // seconds → min
        mapRef.current?.fitToCoordinates(r.coords, {
          edgePadding: { top: 60, right: 50, bottom: 50, left: 50 },
          animated: true,
        });
      } else {
        // Routing unavailable — show a straight blue line so the route is still drawn
        const straight = [
          { latitude: riderPos.lat, longitude: riderPos.lng },
          { latitude: target.lat,   longitude: target.lng },
        ];
        setRouteCoords(straight);
        mapRef.current?.fitToCoordinates(straight, {
          edgePadding: { top: 60, right: 50, bottom: 50, left: 50 },
          animated: true,
        });
      }
    })();
    return () => { cancelled = true; };
    // delivery coords bhi deps me — customer address badle to route turant redraw ho
  // Sirf rider ke coordinates aur drop badalne par chalo
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [riderPos?.lat, riderPos?.lng, order?.status, dropLat, dropLng]);

  const handlePickupConfirm = async () => {
    if (!withinRange) {
      return Alert.alert(t('active.farPickup'), t('active.farPickupMsg'));
    }
    if (!otp || otp.length !== 4) {
      return Alert.alert(t('active.wrongOtp'), t('active.wrongOtpMsg'));
    }
    try {
      setLoading(true);
      const updated = await confirmPickup(orderId, otp);
      setOrder(updated);
      setOtp('');
      setRouteDistance(null);
      setRouteDuration(null);
      showTransitionBanner();
    } catch (e: any) {
      Alert.alert(t('common.error'), e.message);
    } finally {
      setLoading(false);
    }
  };

  // Asli deliver-otp API call — dono raaste (ONLINE direct button, COD swipe
  // card) yahin se guzarte hain. Error par rethrow karta hai taaki SwipeToConfirm
  // thumb wapas 0 par spring ho jaaye (galat OTP par retry ka mauka mile).
  const doConfirmDelivery = async () => {
    try {
      setLoading(true);
      const updated = await confirmDelivery(orderId, otp);
      setOrder(updated);
      setOtp('');
      setShowCashCard(false);
      if (locationWatchId.current !== null) {
        Geolocation.clearWatch(locationWatchId.current);
        locationWatchId.current = null;
      }
    } catch (e: any) {
      Alert.alert(t('common.error'), e.message);
      throw e;
    } finally {
      setLoading(false);
    }
  };

  // Beech ka stop — OTP se deliver; cash/commission sirf final drop par
  const handleStopConfirm = async () => {
    if (!withinRange) {
      return Alert.alert(t('active.farDelivery'), t('active.farDeliveryMsg'));
    }
    if (!otp || otp.length !== 4) {
      return Alert.alert(t('active.wrongOtp'), t('active.wrongOtpMsg'));
    }
    const n = nextStopIdx + 1;
    try {
      setLoading(true);
      const updated = await deliverStop(orderId, nextStopIdx, otp);
      setOrder(updated);
      dispatch(setActiveOrder(updated));
      setOtp('');
      setRouteDistance(null);
      setRouteDuration(null);
      Alert.alert(t('active.stopDelivered', { n }), t('active.stopDeliveredMsg'));
    } catch (e: any) {
      Alert.alert(t('common.error'), e.message);
    } finally {
      setLoading(false);
    }
  };

  const handleDeliveryConfirm = () => {
    if (!withinRange) {
      return Alert.alert(t('active.farDelivery'), t('active.farDeliveryMsg'));
    }
    if (!otp || otp.length !== 4) {
      return Alert.alert(t('active.wrongOtp'), t('active.wrongOtpMsg'));
    }
    if (order?.paymentMethod === 'COD') {
      // COD: OTP already verify ho chuka (range + length) — ab cash-received
      // card dikhao, actual delivered-mark + commission cut swipe par hoga.
      setShowCashCard(true);
    } else {
      // ONLINE: fare pehle hi collect ho chuka — seedha complete karo, koi cash lena nahi.
      doConfirmDelivery().catch(() => {});
    }
  };

  const pickupCoords   = order?.pickup.coordinates;
  const deliveryCoords = activeDrop?.coordinates;
  const finalCoords    = order?.delivery.coordinates;
  const onStop         = order?.status === 'picked_up' && nextStopIdx >= 0;
  const isPickup   = order?.status === 'accepted';
  const isDelivery = order?.status === 'picked_up';
  const isDone     = order?.status === 'delivered';
  const isCancelled = order?.status === 'cancelled';

  // Order owner (customer) details for the contact card + call button.
  const customer = order && typeof order.customer === 'object' && order.customer
    ? (order.customer as UserProfile)
    : null;

  const startNavigation = () => {
    if (!order) return;
    const target = isPickup ? order.pickup : currentDrop(order);
    (navigation as any).navigate('Navigation', {
      orderId,
      destination:        target.coordinates,
      label:              isPickup ? 'Pickup' : onStop ? `Stop ${nextStopIdx + 1}` : 'Delivery',
      destinationAddress: target.address,
    });
  };

  const targetCoords = isPickup ? pickupCoords : deliveryCoords;

  // Distance from the rider to the active target — OTP only unlocks within 100m.
  const distToTarget = riderPos && targetCoords ? distanceMeters(riderPos, targetCoords) : null;
  const withinRange  = distToTarget !== null && distToTarget <= OTP_RANGE_M;
  const rangeMsg = !riderPos
    ? { text: `📍 ${t('active.gettingLocation')}`, ok: false }
    : withinRange
      ? { text: `✅ ${t('active.arrived')}`, ok: true }
      : { text: `📍 ${t('active.metersAway', { m: Math.round(distToTarget!) })}`, ok: false };

  const initialRegion = targetCoords
    ? { latitude: targetCoords.lat, longitude: targetCoords.lng, latitudeDelta: 0.02, longitudeDelta: 0.02 }
    : { latitude: 28.6139, longitude: 77.2090, latitudeDelta: 0.05, longitudeDelta: 0.05 };

  const riderLatLng  = riderPos
    ? { latitude: riderPos.lat, longitude: riderPos.lng }
    : null;
  const pickupLatLng   = pickupCoords
    ? { latitude: pickupCoords.lat, longitude: pickupCoords.lng }
    : null;
  const deliveryLatLng = finalCoords
    ? { latitude: finalCoords.lat, longitude: finalCoords.lng }
    : null;

  const stepTitle = isCancelled ? t('cancel.title')
    : isPickup ? t('rider.goPickup') : isDelivery ? t('rider.goDelivery') : t('active.deliveryDone');
  const stepSub   = isCancelled ? t('cancel.byOther')
    : isPickup ? t('active.pickupSub')
    : onStop ? t('active.dropsProgress', { done: nextStopIdx, total: stops.length + 1 })
    : isDelivery ? t('active.deliverySub') : t('active.allDone');

  const formatDuration = (min: number) =>
    min < 60 ? `${Math.round(min)} min` : `${Math.floor(min / 60)}h ${Math.round(min % 60)}min`;

  return (
    <SafeAreaView style={styles.container} edges={['bottom']}>
      <ScreenHeader
        title={stepTitle}
        subtitle={stepSub}
        canGoBack
        onBack={() => (isCancelled ? goToDashboard() : navigation.goBack())}
      />

      {/* Map */}
      <View style={[styles.mapWrapper, keyboard.visible && styles.mapWrapperCompact]}>
        <MapView
          ref={mapRef}
          style={styles.map}
          provider={PROVIDER_GOOGLE}
          initialRegion={initialRegion}
          showsUserLocation={false}
          showsMyLocationButton={false}>

          {/* Route: rider → current target (blue Polyline) */}
          {routeCoords.length > 0 && (
            <Polyline
              coordinates={routeCoords}
              strokeColor="#1A73E8"
              strokeWidth={5}
              lineCap="round"
              lineJoin="round"
            />
          )}

          {/* Rider marker */}
          {riderLatLng && (
            <Marker coordinate={riderLatLng} title={t('map.you')}>
              <View style={styles.riderDot}>
                <Text style={{ fontSize: 18 }}>🏍️</Text>
              </View>
            </Marker>
          )}

          {/* Pickup marker */}
          {pickupLatLng && (
            <Marker coordinate={pickupLatLng} title={t('map.pickup')} pinColor="green" />
          )}

          {/* Beech ke stops — delivered wale halke */}
          {stops.map((s, i) => (
            <Marker
              key={'stop-' + i}
              coordinate={{ latitude: s.coordinates.lat, longitude: s.coordinates.lng }}
              title={t('map.stopN', { n: i + 1 })}
              pinColor={s.status === 'delivered' ? 'gray' : 'orange'}
            />
          ))}

          {/* Delivery marker */}
          {deliveryLatLng && (
            <Marker coordinate={deliveryLatLng} title={t('map.delivery')} pinColor={COLORS.primary} />
          )}
        </MapView>

        {/* Route info overlay */}
        {(routeDistance !== null || routeDuration !== null) && (
          <View style={styles.mapOverlay}>
            {routeDistance !== null && (
              <View style={styles.mapChip}>
                <Text style={styles.mapChipText}>📏 {routeDistance.toFixed(1)} km</Text>
              </View>
            )}
            {routeDuration !== null && (
              <View style={[styles.mapChip, { backgroundColor: COLORS.secondaryBg }]}>
                <Text style={[styles.mapChipText, { color: COLORS.secondary }]}>
                  🕐 {formatDuration(routeDuration)}
                </Text>
              </View>
            )}
          </View>
        )}

        {/* Step indicator on map */}
        <View style={[styles.stepBadgeOnMap, { backgroundColor: isCancelled ? COLORS.error : isPickup ? COLORS.success : COLORS.primary }]}>
          <Text style={styles.stepBadgeText}>
            {isCancelled ? `✕ ${t('status.cancelled')}` : isPickup ? '● Pickup' : isDone ? '✓ Done' : '● Delivery'}
          </Text>
        </View>

      </View>

      {/* Pickup → Delivery transition banner */}
      {showPickupBanner && (
        <Animated.View style={[styles.transitionBanner, { opacity: bannerAnim, transform: [{ translateY: bannerAnim.interpolate({ inputRange: [0, 1], outputRange: [-20, 0] }) }] }]}>
          <Text style={styles.transitionIcon}>📦✅</Text>
          <View>
            <Text style={styles.transitionTitle}>{t('active.pickedUp')}</Text>
            <Text style={styles.transitionSub}>Ab delivery location pe jao 🚀</Text>
          </View>
        </Animated.View>
      )}

      <KeyboardAwareScrollView
        ref={scrollRef}
        style={styles.sheet}
        extraOffset={OTP_REVEAL_BELOW}
        showsVerticalScrollIndicator={false}>
        {order && (
          <>
            {/* Order header */}
            <View style={styles.sheetHeader}>
              <View>
                <Text style={styles.orderId}># {order.orderId}</Text>
                <Text style={styles.step}>
                  {isCancelled ? t('cancel.title') : isPickup ? `${t('active.step', { n: 1 })} — ${t('map.pickup')}` : isDelivery ? `${t('active.step', { n: 2 })} — ${t('map.delivery')}` : `${t('active.completed')} ✓`}
                </Text>
              </View>
              <StatusBadge status={order.status} />
            </View>

            {/* Earnings banner */}
            <View style={styles.earningBanner}>
              <Text style={styles.earningLabel}>{t('active.yourEarning')}</Text>
              <Text style={styles.earningValue}>{formatCurrency(order.riderEarning)}</Text>
            </View>

            {/* Customer contact card + call */}
            {customer && !isDone && !isCancelled && (
              <View style={styles.customerCard}>
                <View style={styles.customerAvatar}>
                  <Text style={styles.customerAvatarText}>
                    {customer.name ? customer.name.charAt(0).toUpperCase() : '👤'}
                  </Text>
                </View>
                <View style={{ flex: 1 }}>
                  <Text style={styles.customerLabel}>{t('role.customer')}</Text>
                  <Text style={styles.customerName} numberOfLines={1}>{customer.name || 'Customer'}</Text>
                  {customer.phone ? (
                    <Text style={styles.customerPhone} numberOfLines={1}>{customer.phone}</Text>
                  ) : null}
                </View>
                {customer.phone ? (
                  <TouchableOpacity
                    style={styles.callBtn}
                    onPress={() => Linking.openURL(`tel:${customer.phone}`)}
                    activeOpacity={0.85}>
                    <Text style={styles.callBtnIcon}>📞</Text>
                  </TouchableOpacity>
                ) : null}
              </View>
            )}

            {/* Route summary */}
            <View style={styles.routeSummary}>
              <View style={styles.routeRow}>
                <View style={[styles.routeDot, { backgroundColor: COLORS.success }]} />
                <View style={{ flex: 1 }}>
                  <Text style={styles.routeLabel}>{t('map.pickup')}</Text>
                  <Text style={styles.routeAddr} numberOfLines={2}>{truncateAddress(order.pickup.address, 80)}</Text>
                  {order.pickup.contactName ? (
                    <Text style={styles.contactText}>👤 {order.pickup.contactName} · {order.pickup.contactPhone}</Text>
                  ) : null}
                </View>
                {isPickup && <View style={styles.activePill}><Text style={styles.activePillText}>{t('active.go')}</Text></View>}
              </View>
              <View style={styles.routeConnector} />
              {stops.map((s, i) => {
                const done = s.status === 'delivered';
                const active = isDelivery && i === nextStopIdx;
                return (
                  <React.Fragment key={'stop-' + i}>
                    <View style={[styles.routeRow, done && styles.routeRowDone]}>
                      <View style={[styles.routeDot, { backgroundColor: done ? COLORS.textLight : COLORS.warning }]} />
                      <View style={{ flex: 1 }}>
                        <Text style={styles.routeLabel}>{t('map.stopN', { n: i + 1 })}{done ? ' ✓' : ''}</Text>
                        <Text style={styles.routeAddr} numberOfLines={2}>{truncateAddress(s.address, 80)}</Text>
                        {s.contactName ? (
                          <Text style={styles.contactText}>👤 {s.contactName} · {s.contactPhone}</Text>
                        ) : null}
                      </View>
                      {active && <View style={[styles.activePill, { backgroundColor: COLORS.warning }]}><Text style={styles.activePillText}>{t('active.go')}</Text></View>}
                    </View>
                    <View style={styles.routeConnector} />
                  </React.Fragment>
                );
              })}
              <View style={styles.routeRow}>
                <View style={[styles.routeDot, { backgroundColor: COLORS.primary }]} />
                <View style={{ flex: 1 }}>
                  <Text style={styles.routeLabel}>{stops.length ? t('active.finalDrop') : t('map.delivery')}</Text>
                  <Text style={styles.routeAddr} numberOfLines={2}>{truncateAddress(order.delivery.address, 80)}</Text>
                  {order.delivery.contactName ? (
                    <Text style={styles.contactText}>👤 {order.delivery.contactName} · {order.delivery.contactPhone}</Text>
                  ) : null}
                </View>
                {isDelivery && !onStop && <View style={[styles.activePill, { backgroundColor: COLORS.primary }]}><Text style={styles.activePillText}>{t('active.go')}</Text></View>}
              </View>
            </View>

            {/* Start turn-by-turn navigation */}
            {!isDone && !isCancelled && (
              <TouchableOpacity style={styles.navCta} onPress={startNavigation} activeOpacity={0.88}>
                <Text style={styles.navCtaIcon}>🧭</Text>
                <View style={{ flex: 1 }}>
                  <Text style={styles.navCtaText}>{t('active.startNav')}</Text>
                  <Text style={styles.navCtaSub}>{t('active.navSub', { target: isPickup ? t('map.pickup') : onStop ? t('map.stopN', { n: nextStopIdx + 1 }) : t('map.delivery') })}</Text>
                </View>
                <Text style={styles.navCtaArrow}>›</Text>
              </TouchableOpacity>
            )}

            {/* OTP Section - Pickup */}
            {isPickup && (
              <View style={[styles.otpSection, { borderColor: COLORS.success + '60' }]}>
                <View style={styles.otpHeader}>
                  <Text style={styles.otpIcon}>🔑</Text>
                  <View>
                    <Text style={styles.otpTitle}>{t('active.enterPickupOtp')}</Text>
                    <Text style={styles.otpHint}>{t('active.otpHint')}</Text>
                  </View>
                </View>
                <View style={[styles.rangeBanner, rangeMsg.ok ? styles.rangeBannerOk : styles.rangeBannerWarn]}>
                  <Text style={[styles.rangeText, { color: rangeMsg.ok ? COLORS.success : COLORS.warning }]}>
                    {rangeMsg.text}
                  </Text>
                </View>
                <OtpBoxes value={otp} onChange={setOtp} color={COLORS.success} disabled={!withinRange} />
                <Button
                  title={withinRange ? t('active.confirmPickup') : t('active.goNearPickup')}
                  onPress={handlePickupConfirm}
                  loading={loading}
                  disabled={!withinRange}
                  variant="success"
                  style={{ marginTop: 4 }}
                />
              </View>
            )}

            {/* OTP Section - beech ka stop (receiver se OTP) */}
            {onStop && (
              <View style={[styles.otpSection, { borderColor: COLORS.warning + '80' }]}>
                <View style={styles.otpHeader}>
                  <Text style={styles.otpIcon}>📌</Text>
                  <View style={{ flex: 1 }}>
                    <Text style={styles.otpTitle}>{t('active.enterStopOtp', { n: nextStopIdx + 1 })}</Text>
                    <Text style={styles.otpHint}>{t('active.otpHint')}</Text>
                  </View>
                </View>
                <View style={[styles.rangeBanner, rangeMsg.ok ? styles.rangeBannerOk : styles.rangeBannerWarn]}>
                  <Text style={[styles.rangeText, { color: rangeMsg.ok ? COLORS.success : COLORS.warning }]}>
                    {rangeMsg.text}
                  </Text>
                </View>
                <OtpBoxes value={otp} onChange={setOtp} color={COLORS.warning} disabled={!withinRange} />
                <Button
                  title={withinRange ? t('active.confirmStop', { n: nextStopIdx + 1 }) : t('active.goNearStop', { n: nextStopIdx + 1 })}
                  onPress={handleStopConfirm}
                  loading={loading}
                  disabled={!withinRange}
                  variant="primary"
                  style={{ marginTop: 4 }}
                />
              </View>
            )}

            {/* OTP Section - Delivery */}
            {isDelivery && !onStop && !showCashCard && (
              <View style={[styles.otpSection, { borderColor: COLORS.primary + '60' }]}>
                <View style={styles.otpHeader}>
                  <Text style={styles.otpIcon}>🔑</Text>
                  <View>
                    <Text style={styles.otpTitle}>{t('active.enterDeliveryOtp')}</Text>
                    <Text style={styles.otpHint}>{t('active.otpHint')}</Text>
                  </View>
                </View>
                <View style={[styles.rangeBanner, rangeMsg.ok ? styles.rangeBannerOk : styles.rangeBannerWarn]}>
                  <Text style={[styles.rangeText, { color: rangeMsg.ok ? COLORS.success : COLORS.warning }]}>
                    {rangeMsg.text}
                  </Text>
                </View>
                <OtpBoxes value={otp} onChange={setOtp} color={COLORS.primary} disabled={!withinRange} />
                <Button
                  title={withinRange ? t('active.confirmDelivery') : t('active.goNearDelivery')}
                  onPress={handleDeliveryConfirm}
                  loading={loading}
                  disabled={!withinRange}
                  variant="primary"
                  style={{ marginTop: 4 }}
                />
              </View>
            )}

            {/* COD: OTP verify ho gaya — ab cash-received card, delivered-mark
                aur commission cut isi swipe se hote hain. */}
            {isDelivery && showCashCard && order && (
              <View style={[styles.otpSection, { borderColor: COLORS.success + '60' }]}>
                <View style={styles.otpHeader}>
                  <Text style={styles.otpIcon}>💵</Text>
                  <View style={{ flex: 1 }}>
                    <Text style={styles.otpTitle}>{t('active.collectCash')}</Text>
                    <Text style={styles.otpHint}>{t('active.collectCashHint')}</Text>
                  </View>
                  <TouchableOpacity onPress={() => setShowCashCard(false)} hitSlop={10} disabled={loading}>
                    <Text style={styles.cashCardBack}>✕</Text>
                  </TouchableOpacity>
                </View>
                <View style={styles.cashAmountBox}>
                  <Text style={styles.cashAmountLabel}>{t('active.toCollect')}</Text>
                  <Text style={styles.cashAmountValue}>
                    {formatCurrency(order.fare.final || order.fare.estimated)}
                  </Text>
                </View>
                <SwipeToConfirm
                  label={t('active.swipeCash')}
                  confirmingLabel={t('active.confirming')}
                  color={COLORS.success}
                  onConfirm={doConfirmDelivery}
                />
              </View>
            )}

            {/* Order cancelled — sheet me bhi saaf dikhe */}
            {isCancelled && (
              <View style={styles.cancelBanner}>
                <Text style={styles.cancelIcon}>✕</Text>
                <View style={{ flex: 1 }}>
                  <Text style={styles.cancelTitle}>{t('cancel.title')}</Text>
                  <Text style={styles.cancelSub}>
                    {order.cancelledBy === 'customer' ? t('cancel.byCustomer')
                      : order.cancelledBy === 'admin' ? t('cancel.byAdmin') : t('cancel.byOther')}
                  </Text>
                </View>
              </View>
            )}
            {isCancelled && (
              <Button title={t('active.goDashboard')} onPress={goToDashboard} variant="danger" style={{ marginBottom: 12 }} />
            )}

            {/* Delivery Complete */}
            {isDone && (
              <View style={styles.doneBanner}>
                <Text style={styles.doneIcon}>🎉</Text>
                <Text style={styles.doneTitle}>{t('active.complete')}</Text>
                <Text style={styles.doneSub}>{t('active.completeSub')}</Text>
                <View style={styles.doneEarning}>
                  <Text style={styles.doneEarningLabel}>{t('active.totalEarning')}</Text>
                  <Text style={styles.doneEarningValue}>{formatCurrency(order.riderEarning)}</Text>
                </View>
                {/* Customer rating dete hi socket order_update se yahan live aa jaati hai */}
                {order.rating ? (
                  <View style={styles.doneRating}>
                    <Text style={styles.doneRatingStars}>
                      {'★'.repeat(order.rating)}
                      <Text style={styles.doneRatingStarsOff}>{'★'.repeat(5 - order.rating)}</Text>
                    </Text>
                    <Text style={styles.doneRatingText}>{t('active.ratedBy', { n: order.rating })} 🙏</Text>
                  </View>
                ) : (
                  <Text style={styles.doneRatingWait}>{t('active.ratingWait')}</Text>
                )}
                <Button
                  title={t('active.goDashboard')}
                  onPress={() => navigation.goBack()}
                  style={{ marginTop: 16 }}
                />
              </View>
            )}
          </>
        )}
        <View style={{ height: 32 }} />
      </KeyboardAwareScrollView>

      <OrderCancelledOverlay
        // Navigation screen upar khuli ho to wahi card dikhati hai — double na ho
        visible={isCancelled && !cancelDismissed && isFocused}
        order={order}
        onClose={goToDashboard}
      />
    </SafeAreaView>
  );
};

const styles = StyleSheet.create({
  container: { flex: 1, backgroundColor: COLORS.background },

  mapWrapper: { height: 280, position: 'relative' },
  mapWrapperCompact: { height: 110 },
  map:        { flex: 1 },
  mapOverlay: {
    position: 'absolute', bottom: 10, left: 10,
    flexDirection: 'row', gap: 8,
  },
  mapChip: {
    backgroundColor: COLORS.primaryBg, borderRadius: 20,
    paddingHorizontal: 10, paddingVertical: 5,
    borderWidth: 1, borderColor: COLORS.primary + '40',
  },
  mapChipText: { fontSize: 12, fontWeight: '700', color: COLORS.primary },

  stepBadgeOnMap: {
    position: 'absolute', top: 10, right: 10,
    paddingHorizontal: 12, paddingVertical: 5, borderRadius: 20,
  },
  stepBadgeText: { fontSize: 12, fontWeight: '800', color: '#fff' },

  navCta: {
    flexDirection: 'row', alignItems: 'center', gap: 12,
    backgroundColor: '#1A73E8', borderRadius: 14, padding: 16, marginBottom: 12,
    shadowColor: '#1A73E8', shadowOffset: { width: 0, height: 4 }, shadowOpacity: 0.3, shadowRadius: 8, elevation: 5,
  },
  navCtaIcon:  { fontSize: 26 },
  navCtaText:  { color: '#fff', fontSize: 16, fontWeight: '800' },
  navCtaSub:   { color: 'rgba(255,255,255,0.85)', fontSize: 12, fontWeight: '600', marginTop: 1 },
  navCtaArrow: { color: '#fff', fontSize: 28, fontWeight: '300' },

  riderDot: {
    backgroundColor: '#fff', borderRadius: 20, padding: 4,
    elevation: 4, shadowColor: '#000',
    shadowOffset: { width: 0, height: 2 }, shadowOpacity: 0.2, shadowRadius: 4,
  },

  // Pickup→Delivery transition banner
  transitionBanner: {
    backgroundColor: COLORS.success, paddingVertical: 14, paddingHorizontal: 20,
    alignItems: 'center', flexDirection: 'row', gap: 12,
  },
  transitionIcon:  { fontSize: 22 },
  transitionTitle: { fontSize: 15, fontWeight: '800', color: '#fff' },
  transitionSub:   { fontSize: 12, color: 'rgba(255,255,255,0.8)', marginTop: 1 },

  sheet: { flex: 1, paddingHorizontal: 16, paddingTop: 14 },

  cancelBanner: {
    flexDirection: 'row', alignItems: 'center', gap: 12,
    backgroundColor: COLORS.error + '12', borderRadius: 14, padding: 14, marginBottom: 12,
    borderWidth: 1, borderColor: COLORS.error + '40',
  },
  cancelIcon:  { fontSize: 22, fontWeight: '900', color: COLORS.error },
  cancelTitle: { fontSize: 15, fontWeight: '800', color: COLORS.error },
  cancelSub:   { fontSize: 12, color: COLORS.textMuted, marginTop: 2, lineHeight: 17 },

  sheetHeader: {
    flexDirection: 'row', justifyContent: 'space-between',
    alignItems: 'flex-start', marginBottom: 12,
  },
  orderId: { fontSize: 12, fontWeight: '700', color: COLORS.textMuted, letterSpacing: 0.5, marginBottom: 4 },
  step:    { fontSize: 13, fontWeight: '700', color: COLORS.text },

  earningBanner: {
    backgroundColor: COLORS.successBg, borderRadius: 14, padding: 14, marginBottom: 12,
    borderWidth: 1, borderColor: COLORS.success + '30',
    flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center',
  },
  earningLabel: { fontSize: 13, color: COLORS.success, fontWeight: '600' },
  earningValue: { fontSize: 26, fontWeight: '900', color: COLORS.success },

  // Customer contact card
  customerCard: {
    flexDirection: 'row', alignItems: 'center', gap: 12,
    backgroundColor: COLORS.surface, borderRadius: 14, padding: 12, marginBottom: 12,
    borderWidth: 1, borderColor: COLORS.border,
  },
  customerAvatar: {
    width: 44, height: 44, borderRadius: 22, backgroundColor: COLORS.secondary,
    alignItems: 'center', justifyContent: 'center',
  },
  customerAvatarText: { color: '#fff', fontSize: 18, fontWeight: '900' },
  customerLabel: { fontSize: 10, fontWeight: '700', color: COLORS.textMuted, letterSpacing: 0.3 },
  customerName:  { fontSize: 15, fontWeight: '800', color: COLORS.text, marginTop: 1 },
  customerPhone: { fontSize: 12, fontWeight: '600', color: COLORS.secondary, marginTop: 1 },
  callBtn: {
    width: 44, height: 44, borderRadius: 22, backgroundColor: COLORS.successBg,
    borderWidth: 1, borderColor: COLORS.success + '55',
    alignItems: 'center', justifyContent: 'center',
  },
  callBtnIcon: { fontSize: 20 },

  routeSummary: {
    backgroundColor: COLORS.surface, borderRadius: 14, padding: 14, marginBottom: 12,
    borderWidth: 1, borderColor: COLORS.border,
    shadowColor: '#000', shadowOffset: { width: 0, height: 2 }, shadowOpacity: 0.04, shadowRadius: 6, elevation: 2,
  },
  routeRow:       { flexDirection: 'row', alignItems: 'flex-start', gap: 10 },
  routeDot:       { width: 10, height: 10, borderRadius: 5, marginTop: 4, flexShrink: 0 },
  routeRowDone: { opacity: 0.55 },
  routeConnector: { width: 1, height: 18, backgroundColor: COLORS.border, marginLeft: 4.5, marginVertical: 4 },
  routeLabel:     { fontSize: 10, fontWeight: '700', color: COLORS.textMuted, letterSpacing: 0.3, marginBottom: 2 },
  routeAddr:      { fontSize: 13, color: COLORS.text, fontWeight: '500', lineHeight: 18 },
  contactText:    { fontSize: 12, color: COLORS.secondary, fontWeight: '600', marginTop: 4 },
  activePill: {
    backgroundColor: COLORS.success, borderRadius: 20,
    paddingHorizontal: 10, paddingVertical: 3, alignSelf: 'center', marginLeft: 6,
  },
  activePillText: { fontSize: 10, fontWeight: '900', color: '#fff', letterSpacing: 0.5 },

  otpSection: {
    backgroundColor: COLORS.surface, borderRadius: 14, padding: 16, marginBottom: 12,
    borderWidth: 2, borderColor: COLORS.success + '40',
  },
  otpHeader: { flexDirection: 'row', alignItems: 'center', gap: 10, marginBottom: 14 },
  cashCardBack: { fontSize: 18, color: COLORS.textMuted, fontWeight: '700', padding: 4 },
  cashAmountBox: {
    backgroundColor: COLORS.successBg, borderRadius: 14, padding: 16, marginBottom: 16,
    alignItems: 'center', borderWidth: 1, borderColor: COLORS.success + '30',
  },
  cashAmountLabel: { fontSize: 12, color: COLORS.success, fontWeight: '700', marginBottom: 4 },
  cashAmountValue: { fontSize: 32, fontWeight: '900', color: COLORS.success },
  otpIcon:   { fontSize: 28 },
  otpTitle:  { fontSize: 16, fontWeight: '800', color: COLORS.text },
  otpHint:   { fontSize: 12, color: COLORS.textMuted, marginTop: 2 },
  // OTP digit boxes — har digit apne box me, hamesha saaf dikhta hai.
  otpBoxWrap: { marginBottom: 8 },
  otpBoxRow:  { flexDirection: 'row', gap: 12, justifyContent: 'center' },
  otpBox: {
    width: 58, height: 64, borderRadius: 14, borderWidth: 2,
    backgroundColor: COLORS.surface2,
    alignItems: 'center', justifyContent: 'center',
  },
  otpBoxActive: {
    backgroundColor: COLORS.surface,
    transform: [{ scale: 1.05 }],
    elevation: 2, shadowColor: '#000', shadowOffset: { width: 0, height: 1 },
    shadowOpacity: 0.12, shadowRadius: 3,
  },
  otpBoxDisabled: { opacity: 0.45 },
  otpBoxDigit:    { fontSize: 30, fontWeight: '900' },
  otpHiddenInput: {
    position: 'absolute', top: 0, left: 0, right: 0, bottom: 0,
    opacity: 0.02, color: 'transparent', fontSize: 1,
  },

  rangeBanner: {
    borderRadius: 10, paddingVertical: 9, paddingHorizontal: 12, marginBottom: 12,
    borderWidth: 1,
  },
  rangeBannerOk:   { backgroundColor: COLORS.successBg, borderColor: COLORS.success + '40' },
  rangeBannerWarn: { backgroundColor: COLORS.warningBg, borderColor: COLORS.warning + '40' },
  rangeText: { fontSize: 12.5, fontWeight: '700', textAlign: 'center' },

  doneBanner: {
    backgroundColor: COLORS.successBg, borderRadius: 16, padding: 24,
    alignItems: 'center', marginBottom: 8,
    borderWidth: 1, borderColor: COLORS.success + '30',
  },
  doneIcon:  { fontSize: 52, marginBottom: 10 },
  doneTitle: { fontSize: 22, fontWeight: '900', color: COLORS.success, marginBottom: 6 },
  doneSub:   { fontSize: 13, color: COLORS.success + 'CC', textAlign: 'center', lineHeight: 19 },
  doneEarning: {
    backgroundColor: COLORS.surface, borderRadius: 12, padding: 16,
    marginTop: 16, width: '100%', alignItems: 'center',
    borderWidth: 1, borderColor: COLORS.success + '40',
  },
  doneEarningLabel: { fontSize: 12, color: COLORS.textMuted, fontWeight: '600', marginBottom: 4 },
  doneEarningValue: { fontSize: 36, fontWeight: '900', color: COLORS.success },
  doneRating:         { alignItems: 'center', marginTop: 12 },
  doneRatingStars:    { fontSize: 26, color: '#F5A623', letterSpacing: 3 },
  doneRatingStarsOff: { color: COLORS.border },
  doneRatingText:     { fontSize: 13, fontWeight: '700', color: COLORS.text, marginTop: 4 },
  doneRatingWait:     { fontSize: 12, fontWeight: '600', color: COLORS.textMuted, marginTop: 12 },
});

export default ActiveDeliveryScreen;
