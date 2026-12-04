import React, { useState } from 'react';
import { View, Text, StyleSheet, Alert, TouchableOpacity } from 'react-native';
import { KeyboardAwareScrollView } from '../../components/common/KeyboardAware';
import { SafeAreaView } from 'react-native-safe-area-context';
import { useNavigation } from '@react-navigation/native';
import { releasePushOnLogout } from '../../services/pushService';
import auth from '@react-native-firebase/auth';
import { COLORS } from '../../constants/api';
import useAppSelector from '../../hooks/useAppSelector';
import { useAppDispatch } from '../../hooks/useAppDispatch';
import { clearAuth } from '../../store/slices/authSlice';
import { clearDevPhone } from '../../services/apiClient';
import Card   from '../../components/common/Card';
import Input  from '../../components/common/Input';
import Button from '../../components/common/Button';
import { updateProfile, deleteAccount } from '../../services/authService';
import { setProfile } from '../../store/slices/authSlice';
import { LanguageSettingRow } from '../../components/common/LanguagePicker';
import { SupportSettingRow } from '../../components/common/SupportButton';
import { useTranslation } from '../../i18n';

const CustomerProfileScreen = () => {
  const dispatch = useAppDispatch();
  const navigation = useNavigation();
  const { t }    = useTranslation();
  const profile  = useAppSelector(s => s.auth.profile);
  const orders   = useAppSelector(s => s.order.orders);

  const [editing, setEditing] = useState(false);
  const [name,    setName]    = useState(profile?.name || '');
  const [phone,   setPhone]   = useState(profile?.phone || '');
  const [loading, setLoading] = useState(false);

  const delivered = orders.filter(o => o.status === 'delivered').length;
  const initial   = (profile?.name || 'U')[0].toUpperCase();

  const handleSave = async () => {
    try {
      setLoading(true);
      const updated = await updateProfile({ name, phone });
      dispatch(setProfile(updated));
      setEditing(false);
    } catch (e: any) {
      Alert.alert(t('common.error'), e.message);
    } finally {
      setLoading(false);
    }
  };

  const handleLogout = async () => {
    Alert.alert(t('profile.logout'), t('profile.logoutConfirm'), [
      { text: t('common.cancel'), style: 'cancel' },
      {
        text: t('profile.logout'), style: 'destructive', onPress: async () => {
          await releasePushOnLogout();
          clearDevPhone();
          try { await auth().signOut(); } catch {}
          dispatch(clearAuth());
        },
      },
    ]);
  };

  const handleDeleteAccount = () => {
    Alert.alert(
      t('profile.deleteAccount'),
      t('profile.deleteMsgCustomer'),
      [
        { text: t('common.cancel'), style: 'cancel' },
        {
          text: t('common.delete'), style: 'destructive', onPress: () => {
            Alert.alert(t('profile.confirmDeletion'), t('profile.confirmDeletionMsg'), [
              { text: t('common.cancel'), style: 'cancel' },
              {
                text: t('profile.deleteForever'), style: 'destructive', onPress: async () => {
                  try {
                    setLoading(true);
                    await deleteAccount();
                    await releasePushOnLogout();
                    clearDevPhone();
                    try { await auth().signOut(); } catch {}
                    dispatch(clearAuth());
                  } catch (e: any) {
                    Alert.alert(t('profile.deleteFailed'), e.message);
                  } finally {
                    setLoading(false);
                  }
                },
              },
            ]);
          },
        },
      ],
    );
  };

  return (
    <SafeAreaView style={styles.container} edges={['bottom']}>
      <KeyboardAwareScrollView extraOffset={80} showsVerticalScrollIndicator={false}>

        {/* Hero */}
        <View style={styles.hero}>
          {/* Profile ab alag screen hai (tab nahi) — wapas jaane ka button */}
          <TouchableOpacity style={styles.backBtn} onPress={() => navigation.goBack()} activeOpacity={0.8} hitSlop={8} accessibilityRole="button" accessibilityLabel="Back">
            <Text style={styles.backArrow}>‹</Text>
          </TouchableOpacity>
          <View style={styles.avatarRing}>
            <View style={styles.avatarCircle}>
              <Text style={styles.avatarText}>{initial}</Text>
            </View>
          </View>
          <Text style={styles.heroName}>{profile?.name}</Text>
          {profile?.email ? <Text style={styles.heroEmail}>{profile.email}</Text> : null}
          <View style={styles.rolePill}>
            <Text style={styles.rolePillText}>{t('role.customer')}</Text>
          </View>
        </View>

        {/* Stats */}
        <View style={styles.statsRow}>
          <View style={styles.statItem}>
            <Text style={styles.statValue}>{orders.length}</Text>
            <Text style={styles.statLabel}>{t('profile.totalOrders')}</Text>
          </View>
          <View style={styles.statDivider} />
          <View style={styles.statItem}>
            <Text style={[styles.statValue, { color: COLORS.success }]}>{delivered}</Text>
            <Text style={styles.statLabel}>{t('status.delivered')}</Text>
          </View>
          <View style={styles.statDivider} />
          <View style={styles.statItem}>
            <Text style={[styles.statValue, { color: COLORS.warning }]}>{orders.length - delivered}</Text>
            <Text style={styles.statLabel}>{t('profile.active')}</Text>
          </View>
        </View>

        {/* Profile Info */}
        <View style={styles.section}>
          <View style={styles.sectionRow}>
            <Text style={styles.sectionTitle}>{t('profile.info')}</Text>
            {!editing && (
              <TouchableOpacity onPress={() => setEditing(true)} style={styles.editBtn}>
                <Text style={styles.editBtnText}>{t('common.edit')}</Text>
              </TouchableOpacity>
            )}
          </View>

          <Card>
            {editing ? (
              <>
                <Input label={t('profile.fullName')} value={name}  onChangeText={setName}  placeholder={t('profile.yourName')} leftIcon="👤" />
                <Input label={t('profile.phoneNumber')} value={phone} onChangeText={setPhone} placeholder={t('profile.tenDigit')} keyboardType="phone-pad" leftIcon="📞" />
                <View style={styles.editActions}>
                  <Button title={t('profile.saveChanges')} onPress={handleSave} loading={loading} style={{ flex: 1 }} />
                  <Button title={t('common.cancel')} onPress={() => setEditing(false)} variant="ghost" style={{ flex: 1 }} />
                </View>
              </>
            ) : (
              <>
                {[
                  { label: t('profile.fullName'), value: profile?.name },
                  { label: t('profile.email'),    value: profile?.email },
                  { label: t('profile.phone'),    value: profile?.phone || t('profile.notSet') },
                ].map((item, i, arr) => (
                  <View key={item.label} style={[styles.infoRow, i === arr.length - 1 && { borderBottomWidth: 0 }]}>
                    <Text style={styles.infoLabel}>{item.label}</Text>
                    <Text style={styles.infoValue}>{item.value}</Text>
                  </View>
                ))}
              </>
            )}
          </Card>
        </View>

        {/* App Language */}
        <View style={styles.section}>
          <Text style={[styles.sectionTitle, { marginBottom: 10 }]}>{t('profile.preferences')}</Text>
          <Card>
            <LanguageSettingRow accent={COLORS.primary} bg={COLORS.primaryBg} />
          </Card>
        </View>

        {/* Help & Support */}
        <View style={styles.section}>
          <Text style={[styles.sectionTitle, { marginBottom: 10 }]}>{t('support.title')}</Text>
          <Card>
            <SupportSettingRow accent={COLORS.primary} bg={COLORS.primaryBg} />
          </Card>
        </View>

        {/* Logout */}
        <View style={styles.section}>
          <Button title={t('profile.logout')} onPress={handleLogout} variant="danger" />
        </View>

        {/* Delete Account */}
        <View style={styles.section}>
          <TouchableOpacity onPress={handleDeleteAccount} style={styles.deleteAccountBtn}>
            <Text style={styles.deleteAccountText}>{t('profile.deleteAccount')}</Text>
          </TouchableOpacity>
        </View>

        <View style={{ height: 32 }} />
      </KeyboardAwareScrollView>
    </SafeAreaView>
  );
};

const styles = StyleSheet.create({
  container: { flex: 1, backgroundColor: COLORS.background },

  backBtn: {
    position: 'absolute', top: 30, left: 16, width: 40, height: 40, borderRadius: 20,
    backgroundColor: 'rgba(255,255,255,0.18)', alignItems: 'center', justifyContent: 'center',
  },
  backArrow: { color: '#fff', fontSize: 30, fontWeight: '300', marginTop: -3 },
  hero: {
    backgroundColor: COLORS.primary,
    alignItems: 'center',
    paddingTop: 32, paddingBottom: 40,
  },
  avatarRing: {
    width: 92, height: 92, borderRadius: 46,
    borderWidth: 3, borderColor: 'rgba(255,255,255,0.3)',
    alignItems: 'center', justifyContent: 'center', marginBottom: 14,
  },
  avatarCircle: {
    width: 80, height: 80, borderRadius: 40,
    backgroundColor: 'rgba(255,255,255,0.2)',
    alignItems: 'center', justifyContent: 'center',
  },
  avatarText: { color: '#fff', fontSize: 34, fontWeight: '900' },
  heroName:   { fontSize: 20, fontWeight: '800', color: '#fff', marginBottom: 4 },
  heroEmail:  { fontSize: 13, color: 'rgba(255,255,255,0.7)', marginBottom: 10 },
  rolePill: {
    backgroundColor: 'rgba(255,255,255,0.2)',
    borderRadius: 20, paddingHorizontal: 14, paddingVertical: 4,
  },
  rolePillText: { fontSize: 12, fontWeight: '700', color: '#fff' },

  statsRow: {
    flexDirection: 'row',
    backgroundColor: COLORS.surface,
    marginHorizontal: 16, marginTop: -20,
    borderRadius: 16, paddingVertical: 18,
    shadowColor: '#000', shadowOffset: { width: 0, height: 4 },
    shadowOpacity: 0.08, shadowRadius: 12, elevation: 4,
    borderWidth: 1, borderColor: COLORS.border,
  },
  statItem:    { flex: 1, alignItems: 'center' },
  statValue:   { fontSize: 24, fontWeight: '900', color: COLORS.primary },
  statLabel:   { fontSize: 11, color: COLORS.textMuted, marginTop: 3 },
  statDivider: { width: 1, backgroundColor: COLORS.border },

  section:     { paddingHorizontal: 16, marginTop: 20 },
  sectionRow:  { flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center', marginBottom: 10 },
  sectionTitle:{ fontSize: 15, fontWeight: '800', color: COLORS.text },
  editBtn:     { backgroundColor: COLORS.primaryBg, borderRadius: 8, paddingHorizontal: 12, paddingVertical: 5 },
  editBtnText: { fontSize: 13, fontWeight: '700', color: COLORS.primary },

  editActions: { flexDirection: 'row', gap: 10, marginTop: 8 },

  infoRow: {
    flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center',
    paddingVertical: 13, borderBottomWidth: 1, borderBottomColor: COLORS.border,
  },
  infoLabel: { fontSize: 13, color: COLORS.textMuted },
  infoValue: { fontSize: 14, fontWeight: '600', color: COLORS.text, maxWidth: '60%', textAlign: 'right' },

  deleteAccountBtn: { alignItems: 'center', paddingVertical: 10 },
  deleteAccountText: { fontSize: 13, fontWeight: '700', color: COLORS.textMuted, textDecorationLine: 'underline' },
});

export default CustomerProfileScreen;
