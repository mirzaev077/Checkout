/*
Complete Stripe E-commerce Server
All endpoints included - No missing code

Installation:
npm i express stripe mongoose dotenv body-parser cors

Run:
node server.js
*/

require('dotenv').config();
const express = require('express');
const bodyParser = require('body-parser');
const cors = require('cors');
const mongoose = require('mongoose');
const Stripe = require('stripe');

const stripe = Stripe(process.env.STRIPE_SECRET_KEY);
const app = express();

// ==================== CORS CONFIGURATION ====================
const corsOptions = {
  origin: function (origin, callback) {
    if (!origin) return callback(null, true);
    const allowedOrigins = [
      'http://localhost:3000',
      'http://localhost:3001',
      'http://localhost:3002',
      'http://localhost:3003',
      process.env.FRONTEND_URL,
      process.env.API_URL
    ].filter(Boolean);
    if (allowedOrigins.includes(origin)) {
      callback(null, true);
    } else {
      callback(new Error('Not allowed by CORS'));
    }
  },
  credentials: true,
  optionsSuccessStatus: 200
};

app.use(cors(corsOptions));

// ==================== BODY PARSER ====================
app.use('/webhook', bodyParser.raw({ type: 'application/json' }));
app.use(bodyParser.json());

// ==================== MONGOOSE MODELS ====================
const { Schema } = mongoose;

const OrderSchema = new Schema({
  items: [{
    title: { type: String, required: true },
    price: { type: Number, required: true, min: 0 },
    quantity: { type: Number, required: true, min: 1, default: 1 }
  }],
  amount: { type: Number, required: true, min: 0 },
  currency: { type: String, default: 'usd' },
  status: {
    type: String,
    enum: ['created', 'pending', 'paid', 'refunded', 'partially_refunded', 'cancelled'],
    default: 'created'
  },
  customerEmail: { type: String, match: /.+\@.+\..+/ },
  stripePaymentIntentId: String,
  metadata: { type: Schema.Types.Mixed, default: {} },
  refunds: [{
    amount: { type: Number, required: true },
    currency: { type: String, required: true },
    stripeRefundId: { type: String, required: true },
    createdAt: { type: Date, default: Date.now }
  }],
  createdAt: { type: Date, default: Date.now },
  updatedAt: { type: Date, default: Date.now }
});

OrderSchema.pre('save', function (next) {
  this.updatedAt = new Date();
  next();
});

const CouponSchema = new Schema({
  code: { type: String, unique: true, required: true, uppercase: true },
  type: { type: String, enum: ['fixed', 'percent'], default: 'fixed' },
  value: { type: Number, required: true, min: 0 },
  active: { type: Boolean, default: true },
  usageLimit: { type: Number, default: 0, min: 0 },
  usedCount: { type: Number, default: 0, min: 0 },
  expiresAt: Date,
  metadata: { type: Schema.Types.Mixed, default: {} },
  createdAt: { type: Date, default: Date.now }
});

CouponSchema.pre('save', function (next) {
  if (this.type === 'percent' && this.value > 100) {
    return next(new Error('Percent coupon value cannot exceed 100'));
  }
  next();
});

const Order = mongoose.model('Order', OrderSchema);
const Coupon = mongoose.model('Coupon', CouponSchema);

// ==================== MONGODB CONNECTION ====================
async function connectDB() {
  const uri = process.env.MONGO_URI || 'mongodb://localhost:27017/stripe_ecom';
  await mongoose.connect(uri);
  console.log('✅ MongoDB connected');
}

connectDB().catch(err => {
  console.error('❌ MongoDB connection error:', err);
  process.exit(1);
});

process.on('SIGINT', async () => {
  console.log('Shutting down gracefully...');
  await mongoose.connection.close();
  process.exit(0);
});

// ==================== HELPER FUNCTIONS ====================
function clamp(n, min, max) {
  return Math.max(min, Math.min(max, n));
}

function isValidObjectId(id) {
  return mongoose.Types.ObjectId.isValid(id);
}

async function calculateDiscountedAmount(originalAmount, coupon) {
  if (!coupon) return originalAmount;
  if (!coupon.active) throw new Error('Coupon is not active');
  if (coupon.expiresAt && coupon.expiresAt < new Date()) throw new Error('Coupon has expired');
  if (coupon.usageLimit > 0 && coupon.usedCount >= coupon.usageLimit) {
    throw new Error('Coupon usage limit has been reached');
  }

  let newAmount = originalAmount;
  if (coupon.type === 'fixed') {
    newAmount = originalAmount - coupon.value;
  } else if (coupon.type === 'percent') {
    const discount = clamp(coupon.value, 0, 100) / 100;
    newAmount = Math.round(originalAmount * (1 - discount));
  }

  return Math.max(0, newAmount);
}

const validateOrderId = (req, res, next) => {
  const { id, orderId } = { ...req.params, ...req.body };
  const targetId = id || orderId;

  if (!targetId) {
    return res.status(400).json({ error: 'Order ID is required' });
  }

  if (!isValidObjectId(targetId)) {
    return res.status(400).json({ error: 'Invalid order ID format' });
  }

  next();
};

// ==================== ROUTES ====================

// Health check
app.get('/', (req, res) => res.json({
  status: 'ok',
  message: 'Stripe ecom server running',
  timestamp: new Date().toISOString()
}));

// ==================== PROCESS PAYMENT ====================
app.post('/process-payment', validateOrderId, async (req, res) => {
  try {
    const { orderId, customerEmail, billingDetails, paymentMethod, cardDetails } = req.body;

    console.log('💳 Processing payment for order:', orderId);

    const order = await Order.findById(orderId);
    if (!order) {
      return res.status(404).json({ error: 'Order not found' });
    }

    if (order.status === 'paid') {
      return res.json({
        success: true,
        orderId: order._id,
        status: order.status,
        amount: order.amount,
        currency: order.currency,
        message: 'Order already paid'
      });
    }

    if (order.status === 'refunded' || order.status === 'cancelled') {
      return res.status(400).json({ error: 'Cannot process payment for refunded or cancelled order' });
    }

    if (!order.stripePaymentIntentId) {
      return res.status(400).json({ error: 'No payment intent found for this order' });
    }

    let stripePaymentMethodId;
    
    if (paymentMethod === 'card' && cardDetails) {
      try {
        if (!cardDetails.number || !cardDetails.expMonth || !cardDetails.expYear || !cardDetails.cvc) {
          return res.status(400).json({ error: 'Complete card details required' });
        }

        const paymentMethodObj = await stripe.paymentMethods.create({
          type: 'card',
          card: {
            number: cardDetails.number,
            exp_month: parseInt(cardDetails.expMonth),
            exp_year: parseInt('20' + cardDetails.expYear),
            cvc: cardDetails.cvc,
          },
          billing_details: {
            name: `${billingDetails?.firstName || ''} ${billingDetails?.lastName || ''}`.trim(),
            email: customerEmail,
            address: billingDetails ? {
              line1: billingDetails.address,
              city: billingDetails.city,
              postal_code: billingDetails.zipCode,
            } : undefined
          }
        });

        stripePaymentMethodId = paymentMethodObj.id;
        console.log('✅ Payment method created:', stripePaymentMethodId);

      } catch (stripeError) {
        console.error('❌ Payment method creation error:', stripeError);
        return res.status(400).json({ 
          error: 'Invalid card details', 
          details: stripeError.message 
        });
      }
    }

    let paymentIntent;
    try {
      paymentIntent = await stripe.paymentIntents.retrieve(order.stripePaymentIntentId);

      if (paymentIntent.status === 'succeeded') {
        order.status = 'paid';
        order.customerEmail = customerEmail || order.customerEmail;
        if (billingDetails) {
          order.metadata = order.metadata || {};
          order.metadata.billingDetails = billingDetails;
        }
        await order.save();

        return res.json({
          success: true,
          orderId: order._id,
          status: order.status,
          amount: order.amount,
          currency: order.currency,
          paymentIntentId: paymentIntent.id,
          message: 'Order already paid'
        });
      }

      if (stripePaymentMethodId) {
        paymentIntent = await stripe.paymentIntents.update(
          order.stripePaymentIntentId,
          { payment_method: stripePaymentMethodId }
        );

        paymentIntent = await stripe.paymentIntents.confirm(
          order.stripePaymentIntentId,
          { 
            payment_method: stripePaymentMethodId,
            return_url: process.env.FRONTEND_URL || 'http://localhost:3000/success'
          }
        );

        console.log('✅ PaymentIntent confirmed:', paymentIntent.id, 'Status:', paymentIntent.status);
      } else {
        if (paymentIntent.payment_method) {
          paymentIntent = await stripe.paymentIntents.confirm(order.stripePaymentIntentId);
        } else {
          return res.status(400).json({ 
            error: 'No payment method available. Please provide card details.' 
          });
        }
      }

    } catch (stripeError) {
      console.error('❌ Stripe PaymentIntent error:', stripeError);
      
      if (stripeError.code === 'card_declined') {
        return res.status(400).json({ error: 'Card declined. Please try another card.' });
      }
      if (stripeError.code === 'insufficient_funds') {
        return res.status(400).json({ error: 'Insufficient funds on card.' });
      }
      if (stripeError.code === 'incorrect_cvc') {
        return res.status(400).json({ error: 'Incorrect CVC code.' });
      }
      if (stripeError.code === 'expired_card') {
        return res.status(400).json({ error: 'Card has expired.' });
      }
      
      return res.status(400).json({ 
        error: 'Payment processing failed', 
        details: stripeError.message 
      });
    }

    if (paymentIntent.status === 'succeeded') {
      order.status = 'paid';
      order.customerEmail = customerEmail || order.customerEmail;
      
      if (billingDetails) {
        order.metadata = order.metadata || {};
        order.metadata.billingDetails = billingDetails;
        order.metadata.paidAt = new Date();
      }

      await order.save();

      console.log(`✅ Order ${orderId} successfully paid`);

      return res.json({
        success: true,
        orderId: order._id,
        status: order.status,
        amount: order.amount,
        currency: order.currency,
        paymentIntentId: paymentIntent.id,
        paymentStatus: paymentIntent.status
      });

    } else if (paymentIntent.status === 'requires_payment_method') {
      return res.status(400).json({ 
        error: 'Payment method failed. Please try again with different card.',
        paymentIntentStatus: paymentIntent.status
      });

    } else if (paymentIntent.status === 'requires_action') {
      return res.json({
        success: false,
        requiresAction: true,
        clientSecret: paymentIntent.client_secret,
        paymentIntentId: paymentIntent.id,
        nextActionType: paymentIntent.next_action?.type,
        message: 'Additional authentication required (3D Secure)'
      });

    } else if (paymentIntent.status === 'processing') {
      return res.json({
        success: false,
        processing: true,
        orderId: order._id,
        paymentIntentId: paymentIntent.id,
        message: 'Payment is being processed. Please wait.'
      });

    } else {
      return res.status(400).json({ 
        error: 'Payment not completed',
        paymentIntentStatus: paymentIntent.status
      });
    }

  } catch (err) {
    console.error('❌ Process payment error:', err);
    
    if (err.type === 'StripeCardError' || err.type === 'StripeInvalidRequestError') {
      return res.status(400).json({ error: err.message });
    }
    
    if (err.name === 'ValidationError') {
      return res.status(400).json({ error: err.message });
    }
    
    return res.status(500).json({ error: 'Internal server error' });
  }
});

// ==================== CREATE ORDER ====================
// Ushbu kodi server.js faylingizga qo'shing
// Health check endpointidan keyin, "/process-payment" endpointidan oldin qo'shing

app.post('/create-order', async (req, res) => {
  try {
    const { items, customerEmail } = req.body;

    // Ma'lumot tekshiruvi
    if (!items || !Array.isArray(items) || items.length === 0) {
      return res.status(400).json({ 
        error: 'Items qatorligi talab qilinadi' 
      });
    }

    if (!customerEmail || typeof customerEmail !== 'string') {
      return res.status(400).json({ 
        error: 'Mijoz emaili talab qilinadi' 
      });
    }

    // Email validatsiya
    const emailRegex = /.+\@.+\..+/;
    if (!emailRegex.test(customerEmail)) {
      return res.status(400).json({ 
        error: 'To\'g\'ri email address kiriting' 
      });
    }

    // Har bir item'ni tekshirish
    for (let item of items) {
      if (!item.title || !item.price || !item.quantity) {
        return res.status(400).json({ 
          error: 'Har bir mahsulotda title, price va quantity bo\'lishi kerak' 
        });
      }

      if (typeof item.price !== 'number' || item.price < 0) {
        return res.status(400).json({ 
          error: 'Narx musbat raqam bo\'lishi kerak' 
        });
      }

      if (typeof item.quantity !== 'number' || item.quantity < 1) {
        return res.status(400).json({ 
          error: 'Miqdor 1 dan kam bo\'lishi mumkin emas' 
        });
      }
    }

    // Jami narxni hisoblash
    const totalAmount = items.reduce((sum, item) => {
      return sum + (item.price * item.quantity);
    }, 0);

    console.log('Jami narx:', totalAmount);

    if (totalAmount <= 0) {
      return res.status(400).json({ 
        error: 'Buyurtma narxi 0 dan katta bo\'lishi kerak' 
      });
    }

    // Stripe PaymentIntent yaratish
    const paymentIntent = await stripe.paymentIntents.create({
      amount: Math.round(totalAmount * 100), // Centlarga o'tkazish
      currency: 'usd',
      metadata: {
        customerEmail: customerEmail,
        itemCount: items.length
      }
    });

    console.log('PaymentIntent yaratildi:', paymentIntent.id);

    // MongoDB'da Order yaratish
    const order = new Order({
      items: items.map(item => ({
        title: item.title,
        price: item.price,
        quantity: item.quantity
      })),
      amount: Math.round(totalAmount * 100), // Centlarda saqlash
      currency: 'usd',
      customerEmail: customerEmail,
      stripePaymentIntentId: paymentIntent.id,
      status: 'created'
    });

    await order.save();

    console.log('Order yaratildi:', order._id);
    console.log('Status:', order.status);

    return res.json({
      success: true,
      orderId: order._id,
      clientSecret: paymentIntent.client_secret,
      paymentIntentId: paymentIntent.id,
      amount: order.amount,
      currency: order.currency,
      message: 'Order muvaffaqiyatli yaratildi'
    });

  } catch (err) {
    console.error('Create order xatosi:', err);

    if (err.name === 'ValidationError') {
      return res.status(400).json({ 
        error: 'Validatsiya xatosi: ' + err.message 
      });
    }

    if (err.type === 'StripeInvalidRequestError') {
      return res.status(400).json({ 
        error: 'Stripe xatosi: ' + err.message 
      });
    }

    return res.status(500).json({ 
      error: 'Ichki server xatosi',
      details: process.env.NODE_ENV === 'development' ? err.message : undefined
    });
  }
});

// ==================== TEST PAYMENT ====================
app.post('/test-mark-paid', validateOrderId, async (req, res) => {
  try {
    const { orderId, customerEmail, billingDetails } = req.body;
    
    console.log('🧪 TEST MODE: Processing payment for order:', orderId);
    
    const order = await Order.findById(orderId);
    if (!order) {
      return res.status(404).json({ error: 'Order not found' });
    }

    if (order.status === 'paid') {
      return res.json({
        success: true,
        orderId: order._id,
        status: order.status,
        amount: order.amount,
        currency: order.currency,
        message: 'Order already paid',
        testMode: true
      });
    }

    order.status = 'paid';
    order.customerEmail = customerEmail || order.customerEmail;
    
    if (billingDetails) {
      order.metadata = order.metadata || {};
      order.metadata.billingDetails = billingDetails;
      order.metadata.paidAt = new Date();
      order.metadata.testPayment = true;
    }

    await order.save();

    console.log(`✅ Order ${orderId} marked as paid (TEST MODE)`);

    return res.json({
      success: true,
      orderId: order._id,
      status: order.status,
      amount: order.amount,
      currency: order.currency,
      message: '✅ Payment successful (TEST MODE)',
      testMode: true
    });

  } catch (err) {
    console.error('❌ Test payment error:', err);
    return res.status(500).json({ 
      error: 'Internal server error', 
      details: err.message 
    });
  }
});

// ==================== GET ORDER ====================
app.get('/orders/:id', validateOrderId, async (req, res) => {
  try {
    const { id } = req.params;
    const order = await Order.findById(id).lean();

    if (!order) {
      return res.status(404).json({ error: 'Order not found' });
    }

    let paymentIntent = null;
    if (order.stripePaymentIntentId) {
      try {
        paymentIntent = await stripe.paymentIntents.retrieve(order.stripePaymentIntentId);

        if (paymentIntent.status === 'succeeded' && order.status === 'pending') {
          await Order.findByIdAndUpdate(id, { status: 'paid' });
          order.status = 'paid';
        }
      } catch (stripeError) {
        console.warn('⚠️ Failed to retrieve PaymentIntent:', stripeError.message);
      }
    }

    return res.json({
      order,
      paymentIntent: paymentIntent ? {
        id: paymentIntent.id,
        status: paymentIntent.status,
        amount: paymentIntent.amount,
        currency: paymentIntent.currency
      } : null
    });
  } catch (err) {
    console.error('❌ Get order error:', err);
    return res.status(500).json({ error: 'Internal server error' });
  }
});

// ==================== APPLY COUPON ====================
app.post('/apply-coupon', validateOrderId, async (req, res) => {
  try {
    const { orderId, couponCode } = req.body;

    if (!couponCode || typeof couponCode !== 'string' || !couponCode.trim()) {
      return res.status(400).json({ error: 'Valid coupon code is required' });
    }

    const order = await Order.findById(orderId);
    if (!order) {
      return res.status(404).json({ error: 'Order not found' });
    }

    if (order.status === 'paid') {
      return res.status(400).json({ error: 'Cannot apply coupon to paid order' });
    }

    if (order.status === 'refunded' || order.status === 'cancelled') {
      return res.status(400).json({ error: 'Cannot apply coupon to refunded or cancelled order' });
    }

    if (order.metadata?.appliedCoupon) {
      return res.status(400).json({ error: 'Coupon already applied to this order' });
    }

    const coupon = await Coupon.findOne({ code: couponCode.trim().toUpperCase() });
    if (!coupon) {
      return res.status(404).json({ error: 'Coupon not found' });
    }

    const oldAmount = order.amount;
    const newAmount = await calculateDiscountedAmount(oldAmount, coupon);

    const session = await mongoose.startSession();
    session.startTransaction();

    try {
      await Coupon.findByIdAndUpdate(coupon._id, {
        $inc: { usedCount: 1 }
      }, { session });

      order.amount = newAmount;
      order.metadata = order.metadata || {};
      order.metadata.appliedCoupon = {
        code: coupon.code,
        type: coupon.type,
        value: coupon.value,
        originalAmount: oldAmount,
        discount: oldAmount - newAmount
      };
      await order.save({ session });

      if (order.stripePaymentIntentId && newAmount > 0) {
        try {
          await stripe.paymentIntents.update(order.stripePaymentIntentId, {
            amount: newAmount
          });
        } catch (stripeErr) {
          console.warn('⚠️ Failed to update PaymentIntent amount:', stripeErr.message);
        }
      }

      await session.commitTransaction();

      return res.json({
        orderId: order._id,
        oldAmount,
        newAmount,
        discount: oldAmount - newAmount,
        currency: order.currency,
        appliedCoupon: coupon.code
      });
    } catch (error) {
      await session.abortTransaction();
      throw error;
    } finally {
      session.endSession();
    }
  } catch (err) {
    console.error('❌ Apply coupon error:', err);
    if (err.message.includes('Coupon')) {
      return res.status(400).json({ error: err.message });
    }
    return res.status(500).json({ error: 'Internal server error' });
  }
});

// ==================== REFUND ====================
app.post('/refund', validateOrderId, async (req, res) => {
  try {
    const { orderId, amount } = req.body;

    const order = await Order.findById(orderId);
    if (!order) {
      return res.status(404).json({ error: 'Order not found' });
    }

    if (!order.stripePaymentIntentId) {
      return res.status(400).json({ error: 'No Stripe payment linked to this order' });
    }

    if (order.status !== 'paid' && order.status !== 'partially_refunded') {
      return res.status(400).json({ error: 'Order must be paid to process refund' });
    }

    const paymentIntent = await stripe.paymentIntents.retrieve(order.stripePaymentIntentId);
    if (!paymentIntent?.charges?.data?.length) {
      return res.status(400).json({ error: 'No charge found to refund' });
    }

    const charge = paymentIntent.charges.data[0];
    if (charge.status !== 'succeeded') {
      return res.status(400).json({ error: 'Charge not successful, cannot refund' });
    }

    const totalRefunded = (order.refunds || []).reduce((sum, r) => sum + r.amount, 0);
    const availableToRefund = order.amount - totalRefunded;

    if (availableToRefund <= 0) {
      return res.status(400).json({ error: 'Order is already fully refunded' });
    }

    let refundAmount;
    if (amount) {
      if (!Number.isInteger(amount) || amount <= 0) {
        return res.status(400).json({ error: 'Refund amount must be a positive integer (cents)' });
      }
      if (amount > availableToRefund) {
        return res.status(400).json({
          error: `Cannot refund ${amount} cents. Only ${availableToRefund} cents available for refund.`
        });
      }
      refundAmount = amount;
    } else {
      refundAmount = availableToRefund;
    }

    const refund = await stripe.refunds.create({
      charge: charge.id,
      amount: refundAmount,
      metadata: { orderId: order._id.toString() }
    });

    order.refunds = order.refunds || [];
    order.refunds.push({
      amount: refund.amount,
      currency: refund.currency,
      stripeRefundId: refund.id,
      createdAt: new Date()
    });

    const newTotalRefunded = totalRefunded + refund.amount;
    if (newTotalRefunded >= order.amount) {
      order.status = 'refunded';
    } else {
      order.status = 'partially_refunded';
    }

    await order.save();

    return res.json({
      success: true,
      refund: {
        id: refund.id,
        amount: refund.amount,
        currency: refund.currency,
        status: refund.status
      },
      orderId: order._id,
      orderStatus: order.status,
      totalRefunded: newTotalRefunded,
      remainingAmount: order.amount - newTotalRefunded
    });
  } catch (err) {
    console.error('❌ Refund error:', err);
    if (err.type === 'StripeCardError' || err.type === 'StripeInvalidRequestError') {
      return res.status(400).json({ error: err.message });
    }
    return res.status(500).json({ error: 'Internal server error' });
  }
});

// ==================== CREATE COUPON ====================
app.post('/admin/create-coupon', async (req, res) => {
  try {
    const { code, type = 'fixed', value, usageLimit = 0, expiresAt } = req.body;

    if (!code || typeof code !== 'string' || !code.trim()) {
      return res.status(400).json({ error: 'Valid coupon code is required' });
    }

    if (!value || value <= 0) {
      return res.status(400).json({ error: 'Coupon value must be greater than 0' });
    }

    if (type === 'percent' && value > 100) {
      return res.status(400).json({ error: 'Percent coupon value cannot exceed 100' });
    }

    if (usageLimit && (!Number.isInteger(usageLimit) || usageLimit < 0)) {
      return res.status(400).json({ error: 'Usage limit must be a non-negative integer' });
    }

    const couponData = {
      code: code.trim().toUpperCase(),
      type,
      value: Number(value),
      usageLimit: Number(usageLimit),
      expiresAt: expiresAt ? new Date(expiresAt) : null
    };

    const coupon = new Coupon(couponData);
    await coupon.save();

    return res.json({
      coupon: {
        id: coupon._id,
        code: coupon.code,
        type: coupon.type,
        value: coupon.value,
        usageLimit: coupon.usageLimit,
        expiresAt: coupon.expiresAt,
        active: coupon.active
      }
    });
  } catch (err) {
    console.error('❌ Create coupon error:', err);
    if (err.code === 11000) {
      return res.status(400).json({ error: 'Coupon code already exists' });
    }
    if (err.name === 'ValidationError') {
      return res.status(400).json({ error: err.message });
    }
    return res.status(500).json({ error: 'Internal server error' });
  }
});

// ==================== STRIPE WEBHOOK ====================
app.post('/webhook', async (req, res) => {
  const sig = req.headers['stripe-signature'];
  const endpointSecret = process.env.STRIPE_WEBHOOK_SECRET;

  if (!endpointSecret) {
    console.warn('⚠️ Webhook secret not configured');
    return res.status(400).send('Webhook secret not configured');
  }

  let event;
  try {
    event = stripe.webhooks.constructEvent(req.body, sig, endpointSecret);
  } catch (err) {
    console.error('❌ Webhook signature verification failed:', err.message);
    return res.status(400).send(`Webhook Error: ${err.message}`);
  }

  try {
    switch (event.type) {
      case 'payment_intent.succeeded': {
        const paymentIntent = event.data.object;
        const orderId = paymentIntent.metadata?.orderId;

        if (orderId && isValidObjectId(orderId)) {
          const updated = await Order.findByIdAndUpdate(
            orderId,
            { status: 'paid' },
            { new: true }
          );
          if (updated) {
            console.log(`✅ Order ${orderId} marked as paid via webhook`);
          } else {
            console.warn(`⚠️ Order ${orderId} not found for payment_intent.succeeded`);
          }
        }
        break;
      }

      case 'payment_intent.payment_failed': {
        const paymentIntent = event.data.object;
        const orderId = paymentIntent.metadata?.orderId;

        if (orderId && isValidObjectId(orderId)) {
          await Order.findByIdAndUpdate(orderId, { status: 'cancelled' });
          console.log(`❌ Order ${orderId} marked as cancelled due to payment failure`);
        }
        break;
      }

      case 'charge.refunded': {
        const charge = event.data.object;
        const paymentIntentId = charge.payment_intent;

        if (paymentIntentId) {
          const order = await Order.findOne({ stripePaymentIntentId: paymentIntentId });

          if (order) {
            const refunds = charge.refunds?.data || [];
            let hasNewRefunds = false;

            for (const refund of refunds) {
              const exists = (order.refunds || []).some(r => r.stripeRefundId === refund.id);
              if (!exists) {
                order.refunds = order.refunds || [];
                order.refunds.push({
                  amount: refund.amount,
                  currency: refund.currency,
                  stripeRefundId: refund.id,
                  createdAt: new Date(refund.created * 1000)
                });
                hasNewRefunds = true;
              }
            }

            if (hasNewRefunds) {
              const totalRefunded = order.refunds.reduce((sum, r) => sum + r.amount, 0);
              order.status = totalRefunded >= order.amount ? 'refunded' : 'partially_refunded';
              await order.save();
              console.log(`✅ Order ${order._id} refund status updated: ${order.status}`);
            }
          }
        }
        break;
      }

      default:
        console.log(`ℹ️ Unhandled webhook event: ${event.type}`);
    }
  } catch (err) {
    console.error('❌ Webhook processing error:', err.message);
  }

  res.json({ received: true });
});

// ==================== 404 HANDLER ====================
app.use('*', (req, res) => {
  res.status(404).json({ error: 'Endpoint not found' });
});

// ==================== GLOBAL ERROR HANDLER ====================
app.use((err, req, res, next) => {
  console.error('❌ Unhandled error:', err);
  res.status(500).json({ error: 'Internal server error' });
});

// ==================== START SERVER ====================
const PORT = process.env.PORT || 5006;
app.listen(PORT, () => {
  console.log(`\n${'='.repeat(60)}`);
  console.log(`🚀 Server running on port ${PORT}`);
  console.log(`📍 Environment: ${process.env.NODE_ENV || 'development'}`);
  console.log(`💚 Health Check: http://localhost:${PORT}/`);
  console.log(`${'='.repeat(60)}\n`);
  console.log('📋 Available Endpoints:');
  console.log('  GET    /                    - Health check');
  console.log('  POST   /orders              - Create new order');
  console.log('  GET    /orders/:id          - Get order details');
  console.log('  POST   /process-payment     - Process payment (Real Stripe)');
  console.log('  POST   /test-mark-paid      - Test payment (No Stripe)');
  console.log('  POST   /apply-coupon        - Apply coupon to order');
  console.log('  POST   /refund              - Refund order');
  console.log('  POST   /admin/create-coupon - Create new coupon');
  console.log('  POST   /webhook             - Stripe webhook');
  console.log(`${'='.repeat(60)}\n`);
});

module.exports = app;