const crypto         = require('crypto');
const mongoose       = require('mongoose');
const Order          = require('../models/Order');
const User           = require('../models/User');
const RiderLocation  = require('../models/RiderLocation');
const { calculateFare, haversineKm, fareSnapshot } = require('../utils/fareCalculator');
const { dispatchOrder, withdrawDispatch, registerDecline } = require('../utils/dispatch');
const { sendAddressChangePush, sendCancelPush } = require('../utils/push');
const { success, error } = require('../utils/apiResponse');
const { getOrCreateWallet } = require('../utils/wallet');
const { walletMinBalancePaise } = require('../utils/commission');
const { getRazorpay } = require('../utils/razorpay');
const { settleDelivery } = require('../utils/deliverOrder');
const { istStarts } = require('../utils/istTime');
const { otpLocked, otpFailed, otpPassed } = require('../utils/otpGuard');

const genOtp = () => Math.floor(1000 + Math.random() * 9000).toString();

// ── Multi-stop ──────────────────────────────────────────────────────────────
const MAX_STOPS = 3;
const isCoord = c => c && Number.isFinite(Number(c.lat)) && Number.isFinite(Number(c.lng)) &&
  Math.abs(Number(c.lat)) <= 90 && Math.abs(Number(c.lng)) <= 180;
const badRequest = msg => Object.assign(new Error(msg), { status: 400 });

// Customer ke bheje beech ke stops saaf karo. Galat ho to 400.
// withAddress=false: estimate sirf coordinates bhejta hai ([{lat,lng}] ya [{coordinates}]).
function parseStops(raw, { withAddress = true } = {}) {
  if (raw === undefined || raw === null) return [];
  if (!Array.isArray(raw)) throw badRequest('stops must be a list');
  if (raw.length > MAX_STOPS) throw badRequest(`You can add up to ${MAX_STOPS} stops`);
  return raw.map((s, i) => {
    const c = s?.coordinates ?? s;
    if (!isCoord(c)) throw badRequest(`Stop ${i + 1}: location is missing`);
    const coordinates = { lat: Number(c.lat), lng: Number(c.lng) };
    if (!withAddress) return coordinates;
    const address = String(s?.address || '').trim();
    if (!address) throw badRequest(`Stop ${i + 1}: address is missing`);
    return {
      address: address.slice(0, 300),
      coordinates,
      contactName:  String(s?.contactName || '').trim().slice(0, 80),
      contactPhone: String(s?.contactPhone || '').trim().slice(0, 20),
    };
  });
}

// Rider ko OTP kabhi na bhejo — OTP customer/receiver se lena hi handoff ka saboot hai
// (rider app OTP fields use nahi karta). Customer ko poora order milta hai.
function forViewer(order, user) {
  if (!order || user?.role !== 'rider') return order;
  const o = typeof order.toObject === 'function' ? order.toObject() : { ...order };
  delete o.pickupOtp;
  delete o.deliveryOtp;
  if (Array.isArray(o.stops)) o.stops = o.stops.map(({ otp, ...s }) => s);
  return o;
}

// Socket payload jo riders ko bheja jata hai (create + redispatch dono yahi use karte hain).
const buildOrderPayload = (order) => ({
  _id:          order._id.toString(),
  orderId:      order.orderId,
  pickup:       order.pickup,
  delivery:     order.delivery,
  fare:         order.fare,          // full object: { estimated, final, distance }
  riderEarning: order.riderEarning,
  parcel:       order.parcel,
  // Beech ke stops (OTP ke bina) — rider ko ring par hi pata chale kitne drop hain
  stops:        (order.stops || []).map(s => ({ address: s.address, coordinates: s.coordinates, status: s.status })),
  status:       order.status,
  createdAt:    order.createdAt,
  updatedAt:    order.updatedAt,
});

// POST /api/v1/orders/estimate
const estimateFare = async (req, res) => {
  try {
    const { pickup, delivery, parcel } = req.body;
    if (!pickup?.lat || !pickup?.lng || !delivery?.lat || !delivery?.lng) {
      return res.status(400).json(error('pickup and delivery coordinates required'));
    }
    const stops = parseStops(req.body.stops, { withAddress: false });
    // Admin panel ke live rate se — breakdown.lines customer app ki fare screen dikhati hai
    const result = await calculateFare({ pickup, delivery, stops, parcel });
    res.json(success('Fare estimated', result));
  } catch (err) {
    res.status(err.status || 500).json(error(err.message));
  }
};

// POST /api/v1/orders
const createOrder = async (req, res) => {
  try {
    const { pickup, delivery, parcel, paymentMethod } = req.body;
    if (!pickup || !delivery) return res.status(400).json(error('pickup and delivery required'));

    const method = paymentMethod === 'ONLINE' ? 'ONLINE' : 'COD';
    // Beech ke stops (max 3) — har stop ka apna OTP; rider inhe kram se deliver karega
    const stops = parseStops(req.body.stops).map(s => ({ ...s, otp: genOtp(), status: 'pending' }));
    // Fare + commission isi waqt ke rate par lock — baad me admin rate badle to is order par asar nahi
    const quote = await calculateFare({
      pickup: pickup.coordinates, delivery: delivery.coordinates, stops: stops.map(s => s.coordinates), parcel,
    });
    const { riderEarning } = quote;

    const order = await Order.create({
      customer: req.user._id,
      pickup,
      delivery,
      stops,
      parcel:   parcel || {},
      fare:     fareSnapshot(quote),
      status:   'pending',
      paymentMethod: method,
      pickupOtp:   genOtp(),
      deliveryOtp: genOtp(),
      timeline: [{ status: 'pending', note: 'Order placed' }],
      riderEarning,
    });

    // COD: turant dispatch. ONLINE: pehle payment (pay/order + pay/verify, ya
    // webhook) confirm honi chahiye — dispatch waha se trigger hota hai.
    if (method === 'COD') {
      dispatchOrder(req.io, req.onlineRiders, {
        orderId: order._id,
        pickup:  order.pickup.coordinates,
        payload: buildOrderPayload(order),
      });
    }

    res.status(201).json(success('Order placed', order));
  } catch (err) {
    res.status(err.status || 500).json(error(err.message));
  }
};

// POST /api/v1/orders/:id/pay/order — ONLINE order ke liye Razorpay order banao
const createOrderPaymentOrder = async (req, res) => {
  try {
    const order = await Order.findById(req.params.id);
    if (!order) return res.status(404).json(error('Order not found'));
    if (order.customer.toString() !== req.user._id.toString()) return res.status(403).json(error('Not your order'));
    if (order.paymentMethod !== 'ONLINE') return res.status(400).json(error('This order is not set up for online payment'));
    if (order.paymentStatus === 'paid') return res.status(400).json(error('Already paid'));

    const amountPaise = Math.round(order.fare.final * 100);
    const razorpay = getRazorpay();
    const rzpOrder = await razorpay.orders.create({
      amount:   amountPaise,
      currency: 'INR',
      receipt:  `order_${order.orderId}`,
      notes:    { purpose: 'ORDER_PAYMENT', orderId: order._id.toString() },
    });

    order.razorpayOrderId = rzpOrder.id;
    await order.save();

    res.json(success('Payment order created', {
      razorpayOrderId: rzpOrder.id,
      amount:   rzpOrder.amount,
      currency: rzpOrder.currency,
      keyId:    process.env.RAZORPAY_KEY_ID,
    }));
  } catch (err) {
    res.status(500).json(error(err.message));
  }
};

// POST /api/v1/orders/:id/pay/verify — client-side confirm ke baad dispatch trigger karo.
// Webhook (paymentController) authoritative path bhi yahi karta hai — dono
// paymentStatus check se idempotent hain (dispatch dobara nahi hoga).
const verifyOrderPayment = async (req, res) => {
  try {
    const { razorpay_order_id, razorpay_payment_id, razorpay_signature } = req.body;
    if (!razorpay_order_id || !razorpay_payment_id || !razorpay_signature) {
      return res.status(400).json(error('razorpay_order_id, razorpay_payment_id, razorpay_signature chahiye'));
    }

    const order = await Order.findById(req.params.id);
    if (!order) return res.status(404).json(error('Order not found'));
    if (order.customer.toString() !== req.user._id.toString()) return res.status(403).json(error('Not your order'));
    if (order.razorpayOrderId !== razorpay_order_id) return res.status(400).json(error('Order/payment mismatch'));

    const expected = crypto
      .createHmac('sha256', process.env.RAZORPAY_KEY_SECRET)
      .update(`${razorpay_order_id}|${razorpay_payment_id}`)
      .digest('hex');
    if (expected !== razorpay_signature) return res.status(400).json(error('Signature verification failed'));

    // Atomic — webhook aur yeh call ek saath aayein to dispatch sirf ek baar
    const paid = await Order.findOneAndUpdate(
      { _id: order._id, paymentStatus: { $ne: 'paid' } },
      {
        $set:  { paymentStatus: 'paid', razorpayPaymentId: razorpay_payment_id },
        $push: { timeline: { status: order.status, note: 'Payment received' } },
      },
      { returnDocument: 'after' }
    );
    if (paid && paid.status === 'pending') {
      dispatchOrder(req.io, req.onlineRiders, {
        orderId: paid._id,
        pickup:  paid.pickup.coordinates,
        payload: buildOrderPayload(paid),
      });
    }

    res.json(success('Payment verified', paid || await Order.findById(order._id)));
  } catch (err) {
    res.status(500).json(error(err.message));
  }
};

// GET /api/v1/orders  (customer: own orders | rider: assigned orders)
const getOrders = async (req, res) => {
  try {
    const query = req.user.role === 'customer'
      ? { customer: req.user._id }
      : { rider: req.user._id };
    const orders = await Order.find(query).sort({ createdAt: -1 }).limit(50)
      .populate('customer', 'name phone avatar')
      .populate('rider', 'name phone avatar vehicleType vehicleNumber rating');
    res.json(success('Orders fetched', orders.map(o => forViewer(o, req.user))));
  } catch (err) {
    res.status(500).json(error(err.message));
  }
};

// Order kaun dekh sakta hai: uska customer, assigned rider, ya (ring ke liye) koi bhi
// rider jab order abhi pending hai aur kisi ne liya nahi. Pehle koi bhi logged-in user
// kisi ka bhi order ID se padh leta tha — customer role ko OTP samet poora order milta tha.
const canView = (order, user) => {
  const uid = user._id.toString();
  const ref = v => (v?._id ?? v)?.toString();
  if (ref(order.customer) === uid || ref(order.rider) === uid) return true;
  return user.role === 'rider' && order.status === 'pending' && !order.rider;
};

// GET /api/v1/orders/:id
const getOrder = async (req, res) => {
  try {
    if (!mongoose.isValidObjectId(req.params.id)) return res.status(404).json(error('Order not found'));
    const order = await Order.findById(req.params.id)
      .populate('customer', 'name phone avatar')
      .populate('rider', 'name phone avatar vehicleType vehicleNumber rating');
    if (!order) return res.status(404).json(error('Order not found'));
    if (!canView(order, req.user)) {
      // Ring notification se aaya rider jiska order kisi aur ne le liya / cancel ho gaya —
      // app ko sirf status chahiye ("order gone" dikhane aur ring band karne ke liye).
      // Address, customer, OTP kuch nahi.
      if (req.user.role === 'rider') {
        return res.json(success('Order fetched', { _id: order._id, orderId: order.orderId, status: order.status }));
      }
      return res.status(404).json(error('Order not found'));
    }
    res.json(success('Order fetched', forViewer(order, req.user)));
  } catch (err) {
    res.status(500).json(error(err.message));
  }
};

// GET /api/v1/orders/pending  (rider sees today's open requests only — purane stale orders nahi)
const getPendingOrders = async (req, res) => {
  try {
    const todayStart = istStarts().today; // IST ka aaj (server UTC me hai)
    // ONLINE order jab tak paid na ho, kisi rider ki list me mat dikhao —
    // warna direct accept se bina-payment ke order le sakta hai.
    const orders = await Order.find({
      status: 'pending',
      rider: null,
      createdAt: { $gte: todayStart },
      $or: [{ paymentMethod: 'COD' }, { paymentStatus: 'paid' }],
    })
      .sort({ createdAt: -1 }).limit(20)
      .populate('customer', 'name phone avatar');
    res.json(success('Pending orders', orders.map(o => forViewer(o, req.user))));
  } catch (err) {
    res.status(500).json(error(err.message));
  }
};

// GET /api/v1/orders/:id/nearby-riders  — pickup ke 5km ke andar online riders (map ke liye)
const getNearbyRiders = async (req, res) => {
  try {
    const order = await Order.findById(req.params.id).select('pickup customer');
    if (!order || order.customer.toString() !== req.user._id.toString()) return res.status(404).json(error('Order not found'));

    const pickup = order.pickup?.coordinates;
    const riderIds = Array.from(req.onlineRiders?.keys() || []);
    if (!pickup || riderIds.length === 0) return res.json(success('Nearby riders', []));

    const locs = await RiderLocation.find({ rider: { $in: riderIds } }).lean();
    const nearby = locs
      .map((loc) => ({ lat: loc.lat, lng: loc.lng, km: haversineKm(pickup.lat, pickup.lng, loc.lat, loc.lng) }))
      .filter((r) => r.km <= 5)
      .map((r) => ({ lat: r.lat, lng: r.lng }));   // identity expose mat karo, sirf dots

    res.json(success('Nearby riders', nearby));
  } catch (err) {
    res.status(500).json(error(err.message));
  }
};

// POST /api/v1/orders/:id/redispatch  — "Order Again": pending order ko dobara dispatch karo
const redispatchOrder = async (req, res) => {
  try {
    const order = await Order.findById(req.params.id);
    if (!order) return res.status(404).json(error('Order not found'));
    if (order.customer.toString() !== req.user._id.toString()) return res.status(403).json(error('Not your order'));
    if (order.status !== 'pending') return res.status(400).json(error('Order is no longer pending'));
    // ONLINE order bina payment ke riders ko ring nahi hona chahiye (accept waise bhi block hai)
    if (order.paymentMethod === 'ONLINE' && order.paymentStatus !== 'paid') {
      return res.status(400).json(error('Complete the payment first'));
    }

    dispatchOrder(req.io, req.onlineRiders, {
      orderId: order._id,
      pickup:  order.pickup.coordinates,
      payload: buildOrderPayload(order),
    });

    res.json(success('Order re-dispatched', order));
  } catch (err) {
    res.status(500).json(error(err.message));
  }
};

// POST /api/v1/orders/:id/accept
const acceptOrder = async (req, res) => {
  try {
    const order = await Order.findById(req.params.id);
    if (!order) return res.status(404).json(error('Order not found'));
    if (order.status !== 'pending') return res.status(400).json(error('Order no longer available'));
    if (order.paymentMethod === 'ONLINE' && order.paymentStatus !== 'paid') {
      return res.status(400).json(error('Payment pending — customer ne abhi pay nahi kiya'));
    }

    // Ek waqt ek order — app ek hi active order dikhati hai; doosra accept
    // ho jaata to woh rider ki screen se gum ho jaata (customer intezaar karta).
    const busy = await Order.exists({
      rider: req.user._id,
      status: { $in: ['accepted', 'picked_up', 'in_transit'] },
    });
    if (busy) return res.status(400).json(error('Finish your current delivery before accepting a new order'));

    // COD order me pura cash rider ke paas jaata hai — commission baad me
    // wallet se debit hogi. Agar wallet already floor se neeche hai to naya
    // COD order accept nahi karne dena jab tak recharge na ho.
    if (order.paymentMethod === 'COD') {
      const wallet = await getOrCreateWallet(req.user._id);
      const floor  = walletMinBalancePaise();
      if (wallet.balance < floor) {
        return res.status(403).json(error(
          `Wallet balance ₹${(wallet.balance / 100).toFixed(2)} hai — COD orders lene ke liye pehle wallet recharge karein.`
        ));
      }
    }

    // Atomic: sirf tab jab order abhi bhi pending aur bina rider ho. Pehle findById +
    // save tha — do rider ek saath accept karein to dono ko "accepted" milta aur baad
    // wala pehle wale ko chupchap hata deta (dono pickup ke liye nikal padte).
    const claimed = await Order.findOneAndUpdate(
      { _id: order._id, status: 'pending', rider: null },
      {
        $set:  { rider: req.user._id, status: 'accepted' },
        $push: { timeline: { status: 'accepted', note: 'Rider accepted the order' } },
      },
      { returnDocument: 'after' }
    ).populate('rider', 'name phone avatar vehicleType vehicleNumber rating');
    if (!claimed) return res.status(400).json(error('Order no longer available'));
    // accept ho gaya — baaki tiers ko ring mat karo, aur jin riders ki ring
    // abhi baj rahi hai unki turant band karo.
    withdrawDispatch(order._id, 'taken', req.user._id);

    // OTP room me mat bhejo — rider bhi isi room me hota hai, aur OTP customer se lena hi
    // handoff ka saboot hai. Customer ke paas order fetch se OTP pehle se hai.
    req.io?.to(claimed._id.toString()).emit('order_update', { status: 'accepted', rider: claimed.rider });

    res.json(success('Order accepted', forViewer(claimed, req.user)));
  } catch (err) {
    res.status(500).json(error(err.message));
  }
};

// POST /api/v1/orders/:id/decline — rider ne ring thukra di. Order assign
// nahi hota tha to bhi yeh zaroori hai: dispatch ko batata hai taaki sab
// notified riders ke mana karne par agli tier 90s ka wait kiye BINA fire ho.
const declineOrder = async (req, res) => {
  try {
    const order = await Order.findById(req.params.id).select('status');
    if (!order) return res.status(404).json(error('Order not found'));
    // Pending nahi (kisi ne le liya / cancel) — decline ka ab koi matlab
    // nahi, par rider ke liye yeh error nahi hai.
    if (order.status === 'pending') registerDecline(order._id, req.user._id).catch(() => {});
    res.json(success('Order declined'));
  } catch (err) {
    res.status(500).json(error(err.message));
  }
};

// POST /api/v1/orders/:id/pickup  — rider confirms pickup with OTP
const confirmPickup = async (req, res) => {
  try {
    const { otp } = req.body;
    const order = await Order.findById(req.params.id);
    if (!order) return res.status(404).json(error('Order not found'));
    if (order.rider?.toString() !== req.user._id.toString()) return res.status(403).json(error('Not your order'));
    const pickLock = otpLocked(order._id, 'pickup');
    if (pickLock) return res.status(429).json(error(pickLock));
    if (order.pickupOtp !== String(otp ?? '')) { otpFailed(order._id, 'pickup'); return res.status(400).json(error('Invalid OTP')); }
    otpPassed(order._id, 'pickup');
    if (order.status === 'cancelled') return res.status(400).json(error('Order was cancelled'));

    // Idempotent + atomic: sirf 'accepted' se 'picked_up'. Retry/duplicate request
    // (ya delivery ke baad aayi purani pickup request) status ko peeche nahi le jaati —
    // pehle delivered order wapas picked_up ho kar dobara deliver ho sakta tha.
    const updated = await Order.findOneAndUpdate(
      { _id: order._id, status: 'accepted' },
      { $set: { status: 'picked_up' }, $push: { timeline: { status: 'picked_up', note: 'Parcel picked up' } } },
      { returnDocument: 'after' }
    );
    if (!updated) {
      const current = await Order.findById(order._id);
      if (['picked_up', 'in_transit', 'delivered'].includes(current?.status)) {
        return res.json(success('Pickup already confirmed', forViewer(current, req.user)));
      }
      return res.status(400).json(error('Order cannot be picked up at this stage'));
    }

    // deliveryOtp room me nahi (rider bhi room me hai) — customer ke paas pehle se hai
    req.io?.to(updated._id.toString()).emit('order_update', { status: 'picked_up' });
    res.json(success('Pickup confirmed', forViewer(updated, req.user)));
  } catch (err) {
    res.status(500).json(error(err.message));
  }
};

// POST /api/v1/orders/:id/deliver  — rider confirms delivery with OTP
const confirmDelivery = async (req, res) => {
  try {
    const { otp } = req.body;
    const found = await Order.findById(req.params.id);
    if (!found) return res.status(404).json(error('Order not found'));
    if (found.rider?.toString() !== req.user._id.toString()) return res.status(403).json(error('Not your order'));
    const dropLock = otpLocked(found._id, 'delivery');
    if (dropLock) return res.status(429).json(error(dropLock));
    if (found.deliveryOtp !== String(otp ?? '')) { otpFailed(found._id, 'delivery'); return res.status(400).json(error('Invalid OTP')); }
    otpPassed(found._id, 'delivery');
    if (found.status === 'cancelled') return res.status(400).json(error('Order was cancelled'));
    // Multi-stop: final drop tabhi jab saare beech ke stops deliver ho chuke hon
    const pendingStop = (found.stops || []).findIndex(s => s.status !== 'delivered');
    if (found.status !== 'delivered' && pendingStop !== -1) {
      return res.status(400).json(error(`Deliver stop ${pendingStop + 1} first`));
    }

    // Status, rider stats, wallet settlement, referral aur socket emit — sab
    // utils/deliverOrder.js me (admin ka "Mark Delivered" bhi wahi use karta hai).
    const { order } = await settleDelivery({ found, io: req.io });
    if (!order) return res.status(400).json(error('Order cannot be delivered at this stage'));

    res.json(success('Delivery confirmed', forViewer(order, req.user)));
  } catch (err) {
    res.status(500).json(error(err.message));
  }
};

// POST /api/v1/orders/:id/stops/:index/deliver  — rider ek beech ka stop OTP se deliver karta hai.
// Stops kram se hi: pehla pending stop hi deliver ho sakta hai. Idempotent (retry par wahi order).
const deliverStop = async (req, res) => {
  try {
    const index = parseInt(req.params.index, 10);
    const otp = String(req.body?.otp || '');
    const order = await Order.findById(req.params.id);
    if (!order) return res.status(404).json(error('Order not found'));
    if (order.rider?.toString() !== req.user._id.toString()) return res.status(403).json(error('Not your order'));
    const stop = order.stops?.[index];
    if (!stop) return res.status(404).json(error('Stop not found'));
    if (stop.status === 'delivered') return res.json(success('Stop already delivered', forViewer(order, req.user)));
    if (!['picked_up', 'in_transit'].includes(order.status)) return res.status(400).json(error('Pick up the parcel first'));
    const firstPending = order.stops.findIndex(s => s.status !== 'delivered');
    if (firstPending !== index) return res.status(400).json(error(`Deliver stop ${firstPending + 1} first`));
    const stopLock = otpLocked(order._id, `stop${index}`);
    if (stopLock) return res.status(429).json(error(stopLock));
    if (stop.otp !== otp) { otpFailed(order._id, `stop${index}`); return res.status(400).json(error('Invalid OTP')); }
    otpPassed(order._id, `stop${index}`);

    // Atomic: sirf tab jab ye stop abhi bhi pending ho (double-tap par ek hi baar)
    const updated = await Order.findOneAndUpdate(
      { _id: order._id, [`stops.${index}.status`]: 'pending' },
      {
        $set: { [`stops.${index}.status`]: 'delivered', [`stops.${index}.deliveredAt`]: new Date() },
        $push: { timeline: { status: order.status, note: `Stop ${index + 1} delivered` } },
      },
      { returnDocument: 'after' }
    );
    const result = updated || await Order.findById(order._id);
    // OTP room me mat bhejo (rider bhi room me hai) — customer app ye dekh kar order dobara laata hai
    req.io?.to(order._id.toString()).emit('order_update', { status: result.status, stopsUpdated: true });
    res.json(success(`Stop ${index + 1} delivered`, forViewer(result, req.user)));
  } catch (err) {
    res.status(500).json(error(err.message));
  }
};

// PATCH /api/v1/orders/:id/delivery-address — customer deliver hone tak delivery
// address badal sakta hai. Fare nayi pickup→delivery doori ke hisaab se recalc
// hota hai (doori badhi to paise +, ghati to -) aur rider ko room me live update milta hai.
const updateDeliveryAddress = async (req, res) => {
  try {
    const { address, coordinates, contactName, contactPhone } = req.body;
    if (!address || !coordinates?.lat || !coordinates?.lng) {
      return res.status(400).json(error('address and coordinates required'));
    }

    const order = await Order.findById(req.params.id);
    if (!order) return res.status(404).json(error('Order not found'));
    if (order.customer.toString() !== req.user._id.toString()) return res.status(403).json(error('Not your order'));
    if (!['pending', 'accepted', 'picked_up', 'in_transit'].includes(order.status)) {
      return res.status(400).json(error('Delivery address can no longer be changed'));
    }
    // ONLINE paid order: customer purana fare de chuka — naya fare lagta to rider ko us
    // paise ka credit milta jo kabhi aaya hi nahi (ya customer ka paisa kam pad jaata).
    if (order.paymentMethod === 'ONLINE' && order.paymentStatus === 'paid') {
      return res.status(400).json(error('This order is already paid online, so the address cannot be changed. Please contact support.'));
    }
    if (!isCoord(coordinates)) return res.status(400).json(error('Invalid coordinates'));

    const oldFare = order.fare.estimated;
    order.delivery.address     = address;
    order.delivery.coordinates = coordinates;
    if (contactName  !== undefined) order.delivery.contactName  = contactName;
    if (contactPhone !== undefined) order.delivery.contactPhone = contactPhone;

    // Naya address = naya quote, aaj ke rate se (commission snapshot bhi naya)
    const quote = await calculateFare({
      pickup: order.pickup.coordinates,
      delivery: coordinates,
      stops: (order.stops || []).map(s => s.coordinates),
      parcel: order.parcel,
    });
    const { estimated } = quote;
    order.fare           = fareSnapshot(quote);
    order.riderEarning   = quote.riderEarning;

    const diff = estimated - oldFare;
    order.timeline.push({
      status: order.status,
      note: `Delivery address updated — fare ₹${oldFare} → ₹${estimated}` +
            (diff !== 0 ? ` (${diff > 0 ? '+' : ''}₹${diff})` : ''),
    });
    await order.save();

    // Order room me sabko (rider + customer) naya address/fare turant bhejo.
    req.io?.to(order._id.toString()).emit('order_update', {
      status:        order.status,
      delivery:      order.delivery,
      fare:          order.fare,
      riderEarning:  order.riderEarning,
      addressChanged: true,
    });

    // Rider ka socket toota/background ho to bhi naya address pahunche — FCM push.
    if (order.rider) {
      User.findById(order.rider).select('fcmToken').then(rider => {
        if (!rider?.fcmToken) return;
        sendAddressChangePush(rider.fcmToken, order).then(result => {
          if (result === 'invalid-token') {
            User.updateOne({ _id: order.rider }, { fcmToken: '' }).catch(() => {});
          }
        }).catch(() => {});
      }).catch(() => {});
    }

    res.json(success('Delivery address updated', order));
  } catch (err) {
    res.status(500).json(error(err.message));
  }
};

// POST /api/v1/orders/:id/rate — delivery ke baad customer rider ko 1-5 star
// deta hai (ek hi baar). Rating rider ke aggregate (rating/ratingCount) me
// jaati hai aur rider ko order room me live update milta hai.
const rateOrder = async (req, res) => {
  try {
    const rating = Math.round(Number(req.body.rating));
    const review = (req.body.review || '').toString().slice(0, 300);
    if (!rating || rating < 1 || rating > 5) {
      return res.status(400).json(error('rating 1 se 5 ke beech chahiye'));
    }

    const order = await Order.findById(req.params.id);
    if (!order) return res.status(404).json(error('Order not found'));
    if (order.customer.toString() !== req.user._id.toString()) return res.status(403).json(error('Not your order'));
    if (order.status !== 'delivered') return res.status(400).json(error('Delivery ke baad hi rating de sakte hain'));
    if (order.rating) return res.status(400).json(error('Is order ko rating pehle hi di ja chuki hai'));

    order.rating = rating;
    order.review = review;
    order.timeline.push({ status: 'delivered', note: `Customer ne ${rating}★ rating di` });
    await order.save();

    // Rider ka running average update karo
    if (order.rider) {
      const rider = await User.findById(order.rider);
      if (rider) {
        const count  = rider.ratingCount || 0;
        const newAvg = ((rider.rating || 5) * count + rating) / (count + 1);
        rider.rating      = Math.round(newAvg * 10) / 10;
        rider.ratingCount = count + 1;
        await rider.save();
      }
    }

    req.io?.to(order._id.toString()).emit('order_update', { status: 'delivered', rating });
    res.json(success('Rating saved', order));
  } catch (err) {
    res.status(500).json(error(err.message));
  }
};

// POST /api/v1/orders/:id/cancel
const cancelOrder = async (req, res) => {
  try {
    const order = await Order.findById(req.params.id);
    if (!order) return res.status(404).json(error('Order not found'));

    // Sirf order ka customer, assigned rider ya admin hi cancel kar sakta hai —
    // pehle koi bhi logged-in user kisi ka bhi order cancel kar sakta tha.
    const uid = req.user._id.toString();
    const isOwner = order.customer.toString() === uid || order.rider?.toString() === uid;
    if (!isOwner && req.user.role !== 'admin') {
      return res.status(403).json(error('Not your order'));
    }

    const cancellableStatuses = ['pending', 'accepted'];
    if (!cancellableStatuses.includes(order.status)) {
      return res.status(400).json(error('Cannot cancel at this stage'));
    }

    // Body ke bina cancel (empty POST) par req.body undefined hota hai — 500 mat do.
    const note = String(req.body?.note || '').slice(0, 300);
    // Atomic: sirf tab jab order ABHI bhi pending/accepted ho. Pehle load + save
    // tha — customer ke cancel aur rider ke pickup-OTP ek saath aate to save()
    // picked_up order ko 'cancelled' bana deta (parcel rider ke haath me), ya
    // usi pal accept hua order customer ki taraf se cancel hokar rider ko atka deta.
    const cancelled = await Order.findOneAndUpdate(
      { _id: order._id, status: { $in: cancellableStatuses } },
      {
        $set:  { status: 'cancelled', cancelledBy: req.user.role, cancellationNote: note },
        $push: { timeline: { status: 'cancelled', note: note || 'Order cancelled' } },
      },
      { returnDocument: 'after' }
    );
    if (!cancelled) return res.status(400).json(error('Cannot cancel at this stage'));
    // cancel ho gaya — dispatch roko aur jin riders ki ring baj rahi hai band karo
    withdrawDispatch(cancelled._id, 'cancelled');

    req.io?.to(cancelled._id.toString()).emit('order_update', { status: 'cancelled' });

    // Assigned rider ko FCM push bhi — app band/background ho to socket event
    // nahi milta. Rider ne khud cancel kiya ho to push ki zaroorat nahi.
    // Fire-and-forget: push fail ho to bhi cancel response par asar nahi.
    if (cancelled.rider && req.user.role !== 'rider') {
      User.findById(cancelled.rider).select('fcmToken').then(rider => {
        if (!rider?.fcmToken) return;
        sendCancelPush(rider.fcmToken, cancelled).then(result => {
          if (result === 'invalid-token') {
            User.updateOne({ _id: cancelled.rider }, { fcmToken: '' }).catch(() => {});
          }
        }).catch(() => {});
      }).catch(() => {});
    }

    res.json(success('Order cancelled', cancelled));
  } catch (err) {
    res.status(500).json(error(err.message));
  }
};

module.exports = { estimateFare, createOrder, createOrderPaymentOrder, verifyOrderPayment, getOrders, getOrder, getPendingOrders, getNearbyRiders, redispatchOrder, acceptOrder, declineOrder, confirmPickup, confirmDelivery, deliverStop, updateDeliveryAddress, rateOrder, cancelOrder, buildOrderPayload };
