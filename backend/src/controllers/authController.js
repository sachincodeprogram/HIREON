const { auth } = require('../config/firebase');
const User         = require('../models/User');
const Order         = require('../models/Order');
const Wallet        = require('../models/Wallet');
const RiderLocation = require('../models/RiderLocation');
const { decodeAuthToken } = require('../middleware/auth');
const { applyReferralOnSignup, identityOf } = require('../utils/referral');
const { success, error } = require('../utils/apiResponse');

// POST /api/v1/auth/register
// Body: { name, phone, role, vehicleType?, vehicleNumber?, referralCode?, referralChannel? }
// Header: Authorization: Bearer <Firebase ID Token> (dev mode me `dev:<phone>` bhi)
const register = async (req, res) => {
  try {
    const token = req.headers.authorization?.split(' ')[1];
    const identity = await decodeAuthToken(token);
    const { uid: firebaseUid, email, picture } = identity;

    const existing = await User.findOne({ firebaseUid });
    if (existing) return res.json(success('Already registered', existing));

    const { name, phone, role, vehicleType, vehicleNumber, referralCode, referralChannel } = req.body;
    if (!name || !role) return res.status(400).json(error('name and role are required'));
    if (!['customer', 'rider'].includes(role)) return res.status(400).json(error('Invalid role'));

    const user = await User.create({
      firebaseUid,
      email,
      name:         name.trim(),
      phone:        phone || '',
      avatar:       picture,
      role,
      vehicleType:  role === 'rider' ? (vehicleType || '') : '',
      vehicleNumber: role === 'rider' ? (vehicleNumber || '') : '',
    });

    // Refer & Earn — kabhi throw nahi karta, referral me gadbad se signup fail nahi hota.
    // Pehchaan sirf token ke verified phone/email se — body ka phone koi bhi likh sakta hai.
    if (referralCode) {
      const result = await applyReferralOnSignup({
        user,
        code:     referralCode,
        channel:  referralChannel,
        identity: identityOf(identity),
      });
      if (!result.applied) console.log(`[referral] not applied user=${user._id} reason=${result.reason}`);
    }

    res.status(201).json(success('Registration successful', user));
  } catch (err) {
    res.status(500).json(error(err.message));
  }
};

// GET /api/v1/auth/me
const getMe = async (req, res) => {
  res.json(success('Profile fetched', req.user));
};

// PUT /api/v1/auth/profile
const updateProfile = async (req, res) => {
  try {
    const allowed = ['name', 'phone', 'avatar', 'vehicleType', 'vehicleNumber'];
    const updates = {};
    allowed.forEach(k => { if (req.body[k] !== undefined) updates[k] = req.body[k]; });
    const updated = await User.findByIdAndUpdate(req.user._id, updates, { new: true });
    res.json(success('Profile updated', updated));
  } catch (err) {
    res.status(500).json(error(err.message));
  }
};

// DELETE /api/v1/auth/account
// Permanently deletes the user's PII per the /delete-account policy. Payment/
// transaction records (Wallet, WalletTransaction, Order fare/razorpay fields)
// are intentionally kept — retained for 90 days per Indian financial/tax
// record-keeping requirements, as disclosed on the public delete-account page.
const deleteAccount = async (req, res) => {
  try {
    const user = req.user;

    const activeOrder = await Order.findOne({
      $or: [{ customer: user._id }, { rider: user._id }],
      status: { $in: ['pending', 'accepted', 'picked_up', 'in_transit'] },
    });
    if (activeOrder) {
      return res.status(400).json(error('Cannot delete account while an order is in progress. Please complete or cancel it first.'));
    }

    if (user.role === 'rider') {
      const wallet = await Wallet.findOne({ rider: user._id });
      if (wallet && wallet.balance !== 0) {
        return res.status(400).json(error('Please settle your wallet balance before deleting your account. Contact support to arrange a payout/settlement.'));
      }
    }

    try {
      await auth().deleteUser(user.firebaseUid);
    } catch (err) {
      // dev:<phone> bypass accounts and already-removed Firebase users are expected here
      if (err.code !== 'auth/user-not-found') {
        console.error('[deleteAccount] Firebase user delete failed:', err.message);
      }
    }

    await RiderLocation.deleteOne({ rider: user._id });

    user.name          = 'Deleted User';
    user.email         = '';
    user.phone         = '';
    user.avatar        = '';
    user.fcmToken       = '';
    user.vehicleType    = '';
    user.vehicleNumber  = '';
    user.isOnline       = false;
    user.firebaseUid    = `deleted_${user._id}`;
    user.deletedAt      = new Date();
    await user.save();

    res.json(success('Account deleted', null));
  } catch (err) {
    res.status(500).json(error(err.message));
  }
};

// POST /api/v1/auth/fcm-token — kisi bhi role ka device push token.
// Ek FCM token = ek phone. Ek hi phone par rider se logout karke customer se
// login karo to purana token rider ke account par hi pada rehta tha — nateeja:
// customer ke phone par naye order ki ring bajti thi. Isliye token jis user ne
// abhi register kiya SIRF usi ke paas rahe: baaki sab accounts se hata do.
const setFcmToken = async (req, res) => {
  try {
    const { fcmToken } = req.body;
    if (!fcmToken || typeof fcmToken !== 'string') return res.status(400).json(error('fcmToken required'));
    await User.updateMany({ fcmToken, _id: { $ne: req.user._id } }, { $set: { fcmToken: '' } });
    await User.updateOne({ _id: req.user._id }, { $set: { fcmToken } });
    res.json(success('FCM token saved'));
  } catch (err) {
    res.status(500).json(error(err.message));
  }
};

// POST /api/v1/auth/logout — is device par ab koi push nahi: token hatao, aur
// rider ho to duty OFF (logout ke baad bhi isOnline=true rehta tha, dispatch
// use "online" maan ke order bhejta rehta tha).
const logout = async (req, res) => {
  try {
    const updates = { fcmToken: '' };
    if (req.user.role === 'rider') updates.isOnline = false;
    await User.updateOne({ _id: req.user._id }, { $set: updates });
    res.json(success('Logged out', null));
  } catch (err) {
    res.status(500).json(error(err.message));
  }
};

module.exports = { register, getMe, updateProfile, deleteAccount, setFcmToken, logout };
