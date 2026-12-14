const mongoose = require("mongoose");
const Order = require("../models/orderSchema");
const User = require("../models/userModel");
const Product = require("../models/productSchema");
const Cart = require("../models/CartSchema");
const Coupon = require("../models/CouponSchema");
const razorpay = require("../config/razorpayConfig");
const Razorpay = require("razorpay"); // class itself, for the static validateWebhookSignature utility (B5)
const Wallet = require("../models/walletSchema");
const crypto = require("crypto");
const { HTTP_STATUS } = require("../constants/httpStatus");
const {
  priceCartForCheckout,
  toPaise,
  isZeroAmount,
  NO_PAYMENT_REQUIRED,
} = require("../utils/orderPricing");
const { generateOrderNumber } = require("../utils/orderNumber");
const {
  COMMON_MESSAGES,
  COUPON_MESSAGES,
  ORDER_MESSAGES,
  RETURN_MESSAGES,
  PAYMENT_MESSAGES,
  WALLET_MESSAGES,
} = require("../constants/messages");

const reserveStockForItems = async (products, session = null) => {
  const reservedItems = [];

  for (const item of products) {
    const updatedProduct = await Product.findOneAndUpdate(
      {
        _id: item.productId,
        variants: {
          $elemMatch: {
            _id: item.variantId,
            availableQuantity: { $gte: item.quantity },
          },
        },
      },
      {
        $inc: { "variants.$.availableQuantity": -item.quantity },
      },
      { session },
    );

    if (!updatedProduct) {
      if (!session) await releaseStockForItems(reservedItems);
      return ORDER_MESSAGES.insufficientStockForProduct(item.name);
    }

    reservedItems.push(item);
  }

  return null;
};

const releaseStockForItems = async (products, session = null) => {
  for (const item of products) {
    await Product.findOneAndUpdate(
      { _id: item.productId, "variants._id": item.variantId },
      { $inc: { "variants.$.availableQuantity": item.quantity } },
      { session },
    );
  }
};

const clearCheckedOutCart = async (userId, session) => {
  const clearedCart = await Cart.findOneAndUpdate(
    { userId, "items.0": { $exists: true } },
    { $set: { items: [] } },
    { session },
  );
  return Boolean(clearedCart);
};

const PAYMENT_CURRENCY = "INR";

const createRazorpayOrder = async (req, res) => {
  let session;
  try {
    const userId = req.user.id;
    const { orderId, couponCode, shippingAddress } = req.body;
    const notes = { userId: String(userId) };
    let rupees;
    let checkout = null;

    if (orderId !== undefined && orderId !== null) {
      const order = mongoose.Types.ObjectId.isValid(orderId)
        ? await Order.findOne({ _id: orderId, userId, paymentStatus: "Failed" })
        : null;
      if (!order) {
        return res.status(HTTP_STATUS.NOT_FOUND).json({
          success: false,
          error: ORDER_MESSAGES.NOT_FOUND,
        });
      }
      rupees = order.finalAmount;
      notes.orderId = String(order._id);
    } else {
      const priced = await priceCartForCheckout({ userId, couponCode });
      if (priced.error) {
        return res.status(HTTP_STATUS.BAD_REQUEST).json({
          success: false,
          error: priced.error,
        });
      }
      rupees = priced.finalAmount;
      if (shippingAddress) {
        // The order's id is chosen now so the Razorpay order can name it.
        checkout = { priced, orderId: new mongoose.Types.ObjectId() };
        notes.orderId = String(checkout.orderId);
      }
    }

    if (!Number.isFinite(rupees) || toPaise(rupees) <= 0) {
      return res.status(HTTP_STATUS.BAD_REQUEST).json({
        success: false,
        error:
          Number.isFinite(rupees) && isZeroAmount(rupees)
            ? PAYMENT_MESSAGES.NOT_REQUIRED
            : PAYMENT_MESSAGES.INVALID_AMOUNT,
      });
    }

    const options = {
      amount: toPaise(rupees), // Razorpay expects amount in paise
      currency: PAYMENT_CURRENCY,
      receipt: `receipt_${Date.now()}`,
      notes,
    };

    let orderData = null;
    if (checkout) {
      const { priced } = checkout;
      orderData = {
        _id: checkout.orderId,
        userId,
        products: priced.items,
        shippingAddress,
        paymentMethod: "RazorpayX",
        totalAmount: priced.totalAmount,
        coupon: priced.coupon,
        discountAmount: priced.discountAmount,
        finalAmount: priced.finalAmount,
        orderDate: new Date(),
        orderStatus: "Payment Failed",
        paymentStatus: "Failed",
      };
      // Reject an incomplete address before anything is created.
      try {
        await new Order(orderData).validate();
      } catch {
        return res.status(HTTP_STATUS.BAD_REQUEST).json({
          success: false,
          error: COMMON_MESSAGES.ALL_FIELDS_REQUIRED_WITH_PERIOD,
        });
      }
    }

    const order = await razorpay.orders.create(options);

    if (!checkout) {
      return res.status(HTTP_STATUS.OK).json({
        success: true,
        order,
      });
    }

    orderData.razorpay = { orderId: order.id };
    orderData.orderNumber = await generateOrderNumber(orderData.orderDate);
    const { orderNumber } = orderData;
    let businessError = null;
    session = await mongoose.startSession();
    try {
      await session.withTransaction(async () => {
        businessError = null;
        // A fresh document per attempt, in case the transaction is retried.
        await new Order(orderData).save({ session });

        if (!(await clearCheckedOutCart(userId, session))) {
          businessError = ORDER_MESSAGES.CART_ALREADY_CHECKED_OUT;
          throw new Error(businessError);
        }
      });
    } catch (error) {
      if (!businessError) throw error;
      return res.status(HTTP_STATUS.BAD_REQUEST).json({
        success: false,
        error: businessError,
      });
    }

    return res.status(HTTP_STATUS.OK).json({
      success: true,
      order,
      orderId: checkout.orderId,
      orderNumber,
    });
  } catch (error) {
    console.error("Razorpay order creation error:", error);
    res.status(HTTP_STATUS.INTERNAL_SERVER_ERROR).json({
      success: false,
      error: PAYMENT_MESSAGES.INITIALIZATION_FAILED,
    });
  } finally {
    if (session) await session.endSession();
  }
};

const confirmRazorpayPayment = async ({
  razorpayOrderId,
  razorpayPaymentId,
  razorpaySignature,
  expectedPaise,
  userId,
  orderId = null,
}) => {
  const ids = [razorpayOrderId, razorpayPaymentId, razorpaySignature];
  if (!ids.every((value) => typeof value === "string" && value.length > 0)) {
    return PAYMENT_MESSAGES.NOT_VERIFIED;
  }
  const expectedSignature = crypto
    .createHmac("sha256", process.env.RAZORPAY_KEY_SECRET)
    .update(`${razorpayOrderId}|${razorpayPaymentId}`)
    .digest("hex");
  if (
    expectedSignature.length !== razorpaySignature.length ||
    !crypto.timingSafeEqual(
      Buffer.from(expectedSignature),
      Buffer.from(razorpaySignature),
    )
  ) {
    return PAYMENT_MESSAGES.NOT_VERIFIED;
  }

  const razorpayOrder = await razorpay.orders.fetch(razorpayOrderId);
  if (
    !razorpayOrder ||
    razorpayOrder.currency !== PAYMENT_CURRENCY ||
    Number(razorpayOrder.amount) !== expectedPaise
  ) {
    return PAYMENT_MESSAGES.AMOUNT_MISMATCH;
  }
  if (String(razorpayOrder.notes?.userId) !== String(userId)) {
    return PAYMENT_MESSAGES.NOT_VERIFIED;
  }
  if (orderId && String(razorpayOrder.notes?.orderId) !== String(orderId)) {
    return PAYMENT_MESSAGES.NOT_VERIFIED;
  }

  const alreadyUsed = await Order.findOne({
    "razorpay.orderId": razorpayOrderId,
    paymentStatus: "Completed",
    ...(orderId ? { _id: { $ne: orderId } } : {}),
  });
  if (alreadyUsed) {
    return PAYMENT_MESSAGES.ALREADY_USED;
  }
  return null;
};

const verifyRazorpayPayment = async (req, res) => {
  try {
    const { razorpay_order_id, razorpay_payment_id, razorpay_signature } =
      req.body;
    const fields = [razorpay_order_id, razorpay_payment_id, razorpay_signature];
    if (
      !fields.every((value) => typeof value === "string" && value.length > 0)
    ) {
      return res.status(HTTP_STATUS.BAD_REQUEST).json({
        success: false,
        error: PAYMENT_MESSAGES.VERIFICATION_FAILED,
      });
    }

    const expectedSignature = crypto
      .createHmac("sha256", process.env.RAZORPAY_KEY_SECRET)
      .update(`${razorpay_order_id}|${razorpay_payment_id}`)
      .digest("hex");
    const isAuthentic =
      expectedSignature.length === razorpay_signature.length &&
      crypto.timingSafeEqual(
        Buffer.from(expectedSignature),
        Buffer.from(razorpay_signature),
      );

    if (!isAuthentic) {
      return res.status(HTTP_STATUS.BAD_REQUEST).json({
        success: false,
        error: PAYMENT_MESSAGES.VERIFICATION_FAILED,
      });
    }

    res.status(HTTP_STATUS.OK).json({
      success: true,
      message: PAYMENT_MESSAGES.VERIFIED,
    });
  } catch (error) {
    console.error("Payment verification error:", error);
    res.status(HTTP_STATUS.INTERNAL_SERVER_ERROR).json({
      success: false,
      error: PAYMENT_MESSAGES.VERIFICATION_FAILED,
    });
  }
};

const handleRazorpayWebhook = async (req, res) => {
  const signature = req.headers["x-razorpay-signature"];
  const rawBody = req.body; // Buffer, from express.raw() on this route only

  if (!signature || !process.env.RAZORPAY_WEBHOOK_SECRET) {
    // No signature header, or the server isn't configured with a
    // webhook secret — never process, never leak why to the caller.
    return res.status(HTTP_STATUS.BAD_REQUEST).json({ status: "invalid" });
  }

  let event;
  try {
    const body = rawBody.toString();
    const isAuthentic = Razorpay.validateWebhookSignature(
      body,
      signature,
      process.env.RAZORPAY_WEBHOOK_SECRET,
    );
    if (!isAuthentic) {
      console.error("Razorpay webhook: signature verification failed");
      return res
        .status(HTTP_STATUS.BAD_REQUEST)
        .json({ status: "invalid signature" });
    }
    event = JSON.parse(body);
  } catch (error) {
    console.error("Razorpay webhook: unreadable request:", error.message);
    return res.status(HTTP_STATUS.BAD_REQUEST).json({ status: "invalid" });
  }

  try {
    await processRazorpayEvent(event);
    return res.status(HTTP_STATUS.OK).json({ status: "ok" });
  } catch (error) {
    console.error(
      "Razorpay webhook processing error (will be retried):",
      error.message,
    );
    return res
      .status(HTTP_STATUS.INTERNAL_SERVER_ERROR)
      .json({ status: "error" });
  }
};

// Handles a verified webhook event. Throws on failures worth retrying.
const processRazorpayEvent = async (event) => {
  if (event?.event !== "payment.captured") return;

  const payment = event.payload?.payment?.entity;
  if (!payment?.order_id || !payment?.id) return;

  const razorpayOrder = await razorpay.orders.fetch(payment.order_id);
  const orderId = razorpayOrder?.notes?.orderId;
  const order =
    orderId && mongoose.Types.ObjectId.isValid(orderId)
      ? await Order.findById(orderId)
      : null;
  const expectedPaise = order ? toPaise(order.finalAmount) : null;

  if (
    order &&
    String(razorpayOrder.notes?.userId) === String(order.userId) &&
    payment.currency === PAYMENT_CURRENCY &&
    Number(payment.amount) === expectedPaise &&
    Number(razorpayOrder.amount) === expectedPaise
  ) {
    const outcome = await completeFailedOrderPayment(order, {
      orderId: payment.order_id,
      paymentId: payment.id,
    });
    console.log(
      `Razorpay webhook: payment ${payment.id} for order ${order._id}: ${outcome}.`,
    );
    return;
  }

  console.log(
    `Razorpay webhook: payment ${payment.id} (order ${payment.order_id}) is not for an awaiting-payment order; nothing updated.`,
  );
};

const placeOrder = async (req, res) => {
  let session;
  let newOrder = null;
  let businessError = null;

  try {
    session = await mongoose.startSession();

    const userId = req.user.id;

    const {
      shippingAddress,
      paymentMethod,
      couponCode,
      razorpayOrderId,
      razorpayPaymentId,
      razorpaySignature,
      status,
    } = req.body;

    if (!shippingAddress || !paymentMethod) {
      return res
        .status(HTTP_STATUS.BAD_REQUEST)
        .json({ message: COMMON_MESSAGES.ALL_FIELDS_REQUIRED_WITH_PERIOD });
    }
    if (
      !["Cash on Delivery", "RazorpayX", NO_PAYMENT_REQUIRED].includes(
        paymentMethod,
      )
    ) {
      return res
        .status(HTTP_STATUS.BAD_REQUEST)
        .json({ message: ORDER_MESSAGES.INVALID_PAYMENT_METHOD });
    }

    const isPaymentFailedOrder = status === "Payment Failed";
    if (isPaymentFailedOrder && paymentMethod !== "RazorpayX") {
      return res
        .status(HTTP_STATUS.BAD_REQUEST)
        .json({ message: ORDER_MESSAGES.INVALID_PAYMENT_METHOD });
    }

    const priced = await priceCartForCheckout({ userId, couponCode });
    if (priced.error) {
      return res
        .status(HTTP_STATUS.BAD_REQUEST)
        .json({ message: priced.error });
    }

    const isFreeOrder = isZeroAmount(priced.finalAmount);
    if (isFreeOrder && paymentMethod === "RazorpayX") {
      return res
        .status(HTTP_STATUS.BAD_REQUEST)
        .json({ message: PAYMENT_MESSAGES.NOT_REQUIRED });
    }
    if (!isFreeOrder && paymentMethod === NO_PAYMENT_REQUIRED) {
      return res
        .status(HTTP_STATUS.BAD_REQUEST)
        .json({ message: PAYMENT_MESSAGES.REQUIRED });
    }

    // The COD limit is about collecting cash, so it does not apply when
    // nothing is collected.
    if (
      !isFreeOrder &&
      paymentMethod === "Cash on Delivery" &&
      !priced.codAllowed
    ) {
      return res
        .status(HTTP_STATUS.BAD_REQUEST)
        .json({ message: ORDER_MESSAGES.COD_NOT_AVAILABLE });
    }

    // An online order is only marked paid after the payment is confirmed here.
    if (paymentMethod === "RazorpayX" && !isPaymentFailedOrder) {
      const paymentError = await confirmRazorpayPayment({
        razorpayOrderId,
        razorpayPaymentId,
        razorpaySignature,
        expectedPaise: toPaise(priced.finalAmount),
        userId,
      });
      if (paymentError) {
        return res
          .status(HTTP_STATUS.BAD_REQUEST)
          .json({ message: paymentError });
      }
    }

    const orderDate = new Date();
    const orderNumber = await generateOrderNumber(orderDate);

    await session.withTransaction(async () => {
      if (!isPaymentFailedOrder) {
        const stockError = await reserveStockForItems(priced.items, session);
        if (stockError) {
          businessError = stockError;
          throw new Error(stockError);
        }
      }

      const orderData = {
        orderNumber,
        userId,
        products: priced.items,
        shippingAddress,
        // Nothing payable means nothing to collect: the order is settled.
        paymentMethod: isFreeOrder ? NO_PAYMENT_REQUIRED : paymentMethod,
        totalAmount: priced.totalAmount,
        coupon: priced.coupon,
        discountAmount: priced.discountAmount,
        finalAmount: priced.finalAmount,
        orderDate,
        orderStatus: isPaymentFailedOrder ? "Payment Failed" : "Processing",
        paymentStatus: isPaymentFailedOrder
          ? "Failed"
          : isFreeOrder || paymentMethod === "RazorpayX"
            ? "Completed"
            : "Pending",
      };

      if (paymentMethod === "RazorpayX" && razorpayOrderId) {
        orderData.razorpay = isPaymentFailedOrder
          ? { orderId: razorpayOrderId }
          : {
              orderId: razorpayOrderId,
              paymentId: razorpayPaymentId,
              signature: razorpaySignature,
            };
      }

      newOrder = new Order(orderData);
      await newOrder.save({ session });

      // Clear the cart for successful orders (stock was reserved above).
      if (
        !isPaymentFailedOrder &&
        !(await clearCheckedOutCart(userId, session))
      ) {
        businessError = ORDER_MESSAGES.CART_ALREADY_CHECKED_OUT;
        throw new Error(businessError);
      }
    });

    return res.status(HTTP_STATUS.CREATED).json({
      message: isPaymentFailedOrder
        ? ORDER_MESSAGES.CREATED_WITH_PAYMENT_FAILURE
        : ORDER_MESSAGES.PLACED,
      order: newOrder,
    });
  } catch (error) {
    if (businessError) {
      return res
        .status(HTTP_STATUS.BAD_REQUEST)
        .json({ message: businessError });
    }
    console.error("Error placing order:", error);
    return res.status(HTTP_STATUS.INTERNAL_SERVER_ERROR).json({
      message: ORDER_MESSAGES.PLACE_FAILED,
      error: error.message,
    });
  } finally {
    if (session) {
      await session.endSession();
    }
  }
};

const placeWalletOrder = async (req, res) => {
  let session;
  let newOrder = null;
  let businessError = null;

  try {
    session = await mongoose.startSession();

    const userId = req.user.id;
    // Priced from the cart on the server; body products/totals are ignored.
    const { shippingAddress, couponCode } = req.body;

    if (!shippingAddress) {
      return res
        .status(HTTP_STATUS.BAD_REQUEST)
        .json({ message: COMMON_MESSAGES.ALL_FIELDS_REQUIRED_WITH_PERIOD });
    }

    const priced = await priceCartForCheckout({ userId, couponCode });
    if (priced.error) {
      return res
        .status(HTTP_STATUS.BAD_REQUEST)
        .json({ message: priced.error });
    }
    const { finalAmount } = priced;
    // A ₹0 order is placed without touching the wallet: no debit and no
    // zero-value wallet transaction.
    const isFreeOrder = isZeroAmount(finalAmount);

    const orderDate = new Date();
    const orderNumber = await generateOrderNumber(orderDate);

    await session.withTransaction(async () => {
      const stockError = await reserveStockForItems(priced.items, session);
      if (stockError) {
        businessError = stockError;
        throw new Error(stockError);
      }

      if (!isFreeOrder) {
        const updatedWallet = await Wallet.findOneAndUpdate(
          { userId, balance: { $gte: finalAmount } },
          {
            $inc: { balance: -finalAmount },
            $push: {
              transactions: {
                transaction_id: new mongoose.Types.ObjectId().toString(),
                type: "wallet",
                amount: finalAmount,
                description: "Order payment using wallet",
                status: "completed",
              },
            },
          },
          { new: true, session },
        );

        if (!updatedWallet) {
          businessError = WALLET_MESSAGES.INSUFFICIENT_BALANCE;
          throw new Error(businessError);
        }
      }

      // Create order
      const orderData = {
        orderNumber,
        userId,
        products: priced.items,
        shippingAddress,
        paymentMethod: isFreeOrder ? NO_PAYMENT_REQUIRED : "Wallet",
        totalAmount: priced.totalAmount,
        coupon: priced.coupon,
        discountAmount: priced.discountAmount,
        finalAmount,
        orderDate,
        orderStatus: "Processing",
        paymentStatus: "Completed",
      };

      newOrder = new Order(orderData);
      await newOrder.save({ session });

      // Clear cart; a cart that was already checked out cannot be paid twice
      if (!(await clearCheckedOutCart(userId, session))) {
        businessError = ORDER_MESSAGES.CART_ALREADY_CHECKED_OUT;
        throw new Error(businessError);
      }
    });

    return res.status(HTTP_STATUS.CREATED).json({
      message: isFreeOrder
        ? ORDER_MESSAGES.PLACED
        : ORDER_MESSAGES.PLACED_WITH_WALLET,
      orderId: newOrder._id,
      orderNumber: newOrder.orderNumber,
    });
  } catch (error) {
    if (businessError) {
      return res
        .status(HTTP_STATUS.BAD_REQUEST)
        .json({ message: businessError });
    }
    console.error("Error placing order with wallet payment:", error);
    return res
      .status(HTTP_STATUS.INTERNAL_SERVER_ERROR)
      .json({ message: ORDER_MESSAGES.PLACE_FAILED, error: error.message });
  } finally {
    if (session) {
      await session.endSession();
    }
  }
};

const fetchOrders = async (req, res) => {
  try {
    const userId = req.user.id;
    console.log("User ID:", userId);

    // Check if user exists
    const user = await User.findById(userId);
    if (!user) {
      return res
        .status(HTTP_STATUS.NOT_FOUND)
        .json({ message: COMMON_MESSAGES.USER_NOT_FOUND_WITH_PERIOD });
    }

    // Fetch orders for the user
    const orderDetails = await Order.find({ userId }).sort({ orderDate: -1 });

    return res.status(HTTP_STATUS.OK).json({
      message: ORDER_MESSAGES.USER_ORDERS_FETCHED,
      orderDetails,
    });
  } catch (error) {
    console.error("Error in fetching order:", error);
    return res
      .status(HTTP_STATUS.INTERNAL_SERVER_ERROR)
      .json({ message: ORDER_MESSAGES.USER_ORDERS_FETCH_FAILED });
  }
};

const orderById = async (req, res) => {
  try {
    const { id } = req.params;
    const userId = req.user.id;

    if (!id) {
      return res
        .status(HTTP_STATUS.BAD_REQUEST)
        .json({ message: ORDER_MESSAGES.ID_REQUIRED });
    }

    const orderDetails = await Order.findOne({ _id: id, userId });

    if (!orderDetails) {
      return res
        .status(HTTP_STATUS.NOT_FOUND)
        .json({ message: ORDER_MESSAGES.NOT_FOUND_WITH_PERIOD });
    }

    return res.status(HTTP_STATUS.OK).json({
      message: ORDER_MESSAGES.DETAILS_FETCHED,
      orderDetails,
    });
  } catch (error) {
    console.error("Error fetching order by ID:", error);
    return res.status(HTTP_STATUS.INTERNAL_SERVER_ERROR).json({
      message: ORDER_MESSAGES.DETAILS_FETCH_FAILED,
      error: error.message,
    });
  }
};

const RETURN_REASONS = [
  "Wrong Item",
  "Defective Product",
  "Size/Fit Issue",
  "Not as Described",
  "Other",
];

const ADMIN_TRANSITIONS = {
  Processing: ["Confirmed", "Shipped", "Delivered", "Cancelled"],
  Confirmed: ["Shipped", "Delivered", "Cancelled"],
  Shipped: ["Delivered"],
  Delivered: ["Returned"],
  "Payment Failed": ["Cancelled"],
  Cancelled: [],
  Returned: [],
};

// Orders a customer (or admin) may still cancel.
const CANCELLABLE_STATUSES = ["Processing", "Confirmed", "Payment Failed"];

const walletSummary = (wallet) =>
  wallet
    ? {
        currentBalance: wallet.balance,
        lastTransaction: wallet.transactions[wallet.transactions.length - 1],
      }
    : undefined;

const returnOrderStatusUpdate = async (req, res) => {
  try {
    const { id } = req.params;
    const userId = req.user.id;
    const { status, returnReason, returnDescription } = req.body;

    // Basic validation
    if (!status) {
      return res
        .status(HTTP_STATUS.BAD_REQUEST)
        .json({ message: ORDER_MESSAGES.STATUS_REQUIRED });
    }

    // Find order and verify ownership
    const orderDetails = mongoose.Types.ObjectId.isValid(id)
      ? await Order.findOne({ _id: id, userId })
      : null;
    if (!orderDetails) {
      return res
        .status(HTTP_STATUS.NOT_FOUND)
        .json({ message: ORDER_MESSAGES.NOT_FOUND });
    }

    // Validate return request
    if (status !== "Returned") {
      return res
        .status(HTTP_STATUS.BAD_REQUEST)
        .json({ message: RETURN_MESSAGES.INVALID_STATUS });
    }

    if (!returnReason || !returnDescription) {
      return res.status(HTTP_STATUS.BAD_REQUEST).json({
        message: RETURN_MESSAGES.REASON_AND_DESCRIPTION_REQUIRED,
      });
    }

    if (
      !RETURN_REASONS.includes(returnReason) ||
      typeof returnDescription !== "string"
    ) {
      return res
        .status(HTTP_STATUS.BAD_REQUEST)
        .json({ message: RETURN_MESSAGES.INVALID_REASON });
    }

    // Validate order status
    if (orderDetails.orderStatus !== "Delivered") {
      return res.status(HTTP_STATUS.BAD_REQUEST).json({
        message: RETURN_MESSAGES.ONLY_DELIVERED_RETURNABLE,
      });
    }

    const { before, after, wallet } = await reverseOrder({
      filter: { _id: orderDetails._id, userId, orderStatus: "Delivered" },
      set: {
        orderStatus: "Returned",
        returnDetails: {
          reason: returnReason,
          description: returnDescription,
          returnDate: new Date(),
        },
      },
      restoreStock: () => false,
      refund: (order) => order.paymentStatus === "Completed",
      runValidators: true,
    });
    if (!before) {
      return res.status(HTTP_STATUS.BAD_REQUEST).json({
        message: RETURN_MESSAGES.ONLY_DELIVERED_RETURNABLE,
      });
    }

    return res.status(HTTP_STATUS.OK).json({
      message: RETURN_MESSAGES.PROCESSED,
      order: after,
      ...(wallet ? { wallet: walletSummary(wallet) } : {}),
    });
  } catch (error) {
    console.error("Error processing return:", error);
    return res.status(HTTP_STATUS.INTERNAL_SERVER_ERROR).json({
      message: RETURN_MESSAGES.PROCESS_FAILED,
      error: error.message,
    });
  }
};

const orderStatusUpdate = async (req, res) => {
  try {
    const { id } = req.params;
    const { status } = req.body;

    if (!status) {
      return res
        .status(HTTP_STATUS.BAD_REQUEST)
        .json({ message: ORDER_MESSAGES.STATUS_REQUIRED });
    }

    const orderDetails = mongoose.Types.ObjectId.isValid(id)
      ? await Order.findById(id)
      : null;

    if (!orderDetails) {
      return res
        .status(HTTP_STATUS.NOT_FOUND)
        .json({ message: ORDER_MESSAGES.NOT_FOUND });
    }

    const isAdminCaller = req.user?.isAdmin === true;
    if (!isAdminCaller && orderDetails.userId.toString() !== req.user.id) {
      return res
        .status(HTTP_STATUS.NOT_FOUND)
        .json({ message: ORDER_MESSAGES.NOT_FOUND });
    }

    if (!isAdminCaller) {
      if (status === "Processing") {
        return retryOrderPayment(req, res, orderDetails);
      }
      if (status !== "Cancelled") {
        return res
          .status(HTTP_STATUS.FORBIDDEN)
          .json({ message: ORDER_MESSAGES.STATUS_CHANGE_NOT_ALLOWED });
      }
    }

    if (
      ![
        "Processing",
        "Confirmed",
        "Shipped",
        "Delivered",
        "Cancelled",
        "Returned",
      ].includes(status)
    ) {
      return res
        .status(HTTP_STATUS.BAD_REQUEST)
        .json({ message: ORDER_MESSAGES.INVALID_STATUS });
    }

    if (
      isAdminCaller &&
      !(ADMIN_TRANSITIONS[orderDetails.orderStatus] || []).includes(status)
    ) {
      return res.status(HTTP_STATUS.BAD_REQUEST).json({
        message: ORDER_MESSAGES.invalidTransition(
          orderDetails.orderStatus,
          status,
        ),
      });
    }

    if (status === "Cancelled") {
      const { before, after, wallet } = await reverseOrder({
        filter: {
          _id: orderDetails._id,
          orderStatus: { $in: CANCELLABLE_STATUSES },
        },
        set: { orderStatus: "Cancelled" },
        // A payment-failed order never reserved any stock.
        restoreStock: (order) => order.orderStatus !== "Payment Failed",
        // Refund anything already paid (online or wallet) to the wallet.
        refund: (order) =>
          ["RazorpayX", "Wallet"].includes(order.paymentMethod) &&
          order.paymentStatus === "Completed",
      });
      if (!before) {
        const current = await Order.findById(orderDetails._id);
        return res.status(HTTP_STATUS.BAD_REQUEST).json({
          message: ORDER_MESSAGES.cannotCancelWithStatus(current?.orderStatus),
        });
      }

      return res.status(HTTP_STATUS.OK).json({
        message: ORDER_MESSAGES.STATUS_UPDATED,
        updateOrder: after,
        ...(wallet ? { wallet: walletSummary(wallet) } : {}),
      });
    }

    if (status === "Returned") {
      const { before, after, wallet } = await reverseOrder({
        filter: { _id: orderDetails._id, orderStatus: "Delivered" },
        set: {
          orderStatus: "Returned",
          returnDetails: {
            reason: orderDetails.returnDetails?.reason || "Other",
            description:
              orderDetails.returnDetails?.description ||
              "Marked as returned by admin",
            returnDate: orderDetails.returnDetails?.returnDate || new Date(),
          },
        },
        restoreStock: () => true,
        refund: (order) => order.paymentStatus === "Completed",
      });
      if (!before) {
        return res.status(HTTP_STATUS.BAD_REQUEST).json({
          message: RETURN_MESSAGES.ONLY_DELIVERED_RETURNABLE,
        });
      }

      return res.status(HTTP_STATUS.OK).json({
        message: ORDER_MESSAGES.STATUS_UPDATED,
        updateOrder: after,
        ...(wallet ? { wallet: walletSummary(wallet) } : {}),
      });
    }

    const updates = { orderStatus: status };
    if (status === "Delivered") {
      updates.paymentStatus = "Completed";
    }
    const updateOrder = await Order.findOneAndUpdate(
      { _id: orderDetails._id, orderStatus: orderDetails.orderStatus },
      { $set: updates },
      { new: true },
    );
    if (!updateOrder) {
      return res.status(HTTP_STATUS.CONFLICT).json({
        message: ORDER_MESSAGES.invalidTransition(
          orderDetails.orderStatus,
          status,
        ),
      });
    }

    return res.status(HTTP_STATUS.OK).json({
      message: ORDER_MESSAGES.STATUS_UPDATED,
      updateOrder: updateOrder,
    });
  } catch (error) {
    console.error("Error:", error);
    return res
      .status(HTTP_STATUS.INTERNAL_SERVER_ERROR)
      .json({ message: ORDER_MESSAGES.STATUS_UPDATE_FAILED });
  }
};

const runInTransaction = async (work) => {
  const session = await mongoose.startSession();
  try {
    let result;
    await session.withTransaction(async () => {
      result = await work(session);
    });
    return result;
  } finally {
    await session.endSession();
  }
};

const reverseOrder = async ({
  filter,
  set,
  restoreStock,
  refund,
  runValidators = false,
}) => {
  const current = await Order.findOne(filter).lean();
  if (!current) return { before: null };
  if (refund(current) && toPaise(current.finalAmount) > 0) {
    await ensureWallet(current.userId);
  }

  return runInTransaction(async (session) => {
    const before = await Order.findOneAndUpdate(
      filter,
      { $set: set },
      { new: false, runValidators, session },
    );
    if (!before) return { before: null };

    if (restoreStock(before)) {
      await releaseStockForItems(before.products, session);
    }
    let wallet = null;
    if (refund(before)) {
      ({ wallet } = await processRefund(before, session));
    }
    const after = await Order.findById(before._id).session(session);
    return { before, after, wallet };
  });
};

const completeFailedOrderPayment = async (order, payment) => {
  const unpaid = {
    _id: order._id,
    paymentStatus: "Failed",
    orderStatus: "Payment Failed",
  };

  let stockError = null;
  try {
    const completed = await runInTransaction(async (session) => {
      stockError = null;
      const paid = await Order.findOneAndUpdate(
        unpaid,
        {
          $set: {
            paymentStatus: "Completed",
            orderStatus: "Processing",
            razorpay: payment,
          },
        },
        { session, new: true },
      );
      if (!paid) return false; // already settled
      stockError = await reserveStockForItems(paid.products, session);
      if (stockError) throw new Error(stockError);
      return true;
    });
    if (completed) return "completed";
  } catch (error) {
    if (!stockError) throw error;
  }

  if (stockError) {
    // Paid, but the items are gone: cancel and refund to the wallet, once.
    await ensureWallet(order.userId);
    const refunded = await runInTransaction(async (session) => {
      const cancelled = await Order.findOneAndUpdate(
        unpaid,
        {
          $set: {
            paymentStatus: "Completed",
            orderStatus: "Cancelled",
            razorpay: payment,
          },
        },
        { session, new: true },
      );
      if (!cancelled) return false;
      await processRefund(cancelled, session);
      return true;
    });
    if (refunded) return "refunded";
  }

  // The order was settled by someone else meanwhile.
  const current = await Order.findById(order._id).lean();
  if (current?.razorpay?.paymentId === payment.paymentId) {
    return current.orderStatus === "Cancelled" ? "refunded" : "already";
  }
  await refundUnattachedPayment({
    userId: order.userId,
    amount: order.finalAmount,
    paymentId: payment.paymentId,
  });
  return "unattached";
};

const retryOrderPayment = async (req, res, order) => {
  const { razorpayOrderId, razorpayPaymentId, razorpaySignature } = req.body;
  const awaitingPayment =
    order.orderStatus === "Payment Failed" && order.paymentStatus === "Failed";
  if (!awaitingPayment && !razorpayPaymentId) {
    return res
      .status(HTTP_STATUS.BAD_REQUEST)
      .json({ message: ORDER_MESSAGES.RETRY_NOT_ALLOWED });
  }
  const paymentError = await confirmRazorpayPayment({
    razorpayOrderId,
    razorpayPaymentId,
    razorpaySignature,
    expectedPaise: toPaise(order.finalAmount),
    userId: order.userId,
    orderId: order._id,
  });
  if (paymentError) {
    return res.status(HTTP_STATUS.BAD_REQUEST).json({ message: paymentError });
  }

  const outcome = await completeFailedOrderPayment(order, {
    orderId: razorpayOrderId,
    paymentId: razorpayPaymentId,
    signature: razorpaySignature,
  });
  if (outcome === "refunded") {
    return res
      .status(HTTP_STATUS.CONFLICT)
      .json({ message: PAYMENT_MESSAGES.RETRY_OUT_OF_STOCK_REFUNDED });
  }
  if (outcome === "unattached") {
    return res
      .status(HTTP_STATUS.CONFLICT)
      .json({ message: PAYMENT_MESSAGES.NOT_AWAITING_PAYMENT_REFUNDED });
  }

  return res.status(HTTP_STATUS.OK).json({
    message: ORDER_MESSAGES.STATUS_UPDATED,
    updateOrder: await Order.findById(order._id),
  });
};

const ensureWallet = async (userId) => {
  try {
    await Wallet.updateOne(
      { userId },
      { $setOnInsert: { _id: userId, balance: 0, transactions: [] } },
      { upsert: true },
    );
  } catch (error) {
    if (error.code !== 11000) throw error;
  }
};

const creditWalletOnce = async ({
  userId,
  amount,
  description,
  session = null,
}) => {
  if (!(toPaise(amount) > 0)) {
    return { wallet: null, refunded: false };
  }
  if (!session) await ensureWallet(userId);

  const credited = await Wallet.findOneAndUpdate(
    {
      userId,
      transactions: { $not: { $elemMatch: { description } } },
    },
    {
      $inc: { balance: amount },
      $push: {
        transactions: {
          transaction_id: new mongoose.Types.ObjectId().toString(),
          type: "refund",
          amount,
          description,
          status: "completed",
          date: new Date(),
        },
      },
    },
    { new: true, session },
  );

  const wallet =
    credited || (await Wallet.findOne({ userId }).session(session));
  if (!wallet) {
    throw new Error(`Wallet not found for user ${userId}; refund not applied.`);
  }
  return { wallet, refunded: Boolean(credited) };
};

const processRefund = (order, session = null) =>
  creditWalletOnce({
    userId: order.userId,
    amount: order.finalAmount,
    description: `Refund for order ${order._id}`,
    session,
  });

const refundUnattachedPayment = ({ userId, amount, paymentId }) =>
  creditWalletOnce({
    userId,
    amount,
    description: `Refund for Razorpay payment ${paymentId}`,
  });

const getallorders = async (req, res) => {
  try {
    const page = Math.max(parseInt(req.query.page) || 1, 1);
    const limit = Math.min(Math.max(parseInt(req.query.limit) || 20, 1), 100);
    const skip = (page - 1) * limit;

    const [orders, total] = await Promise.all([
      Order.find()
        .sort({ createdAt: -1, _id: -1 })
        .skip(skip)
        .limit(limit)
        .populate("userId", "firstName lastName email phone"),
      Order.countDocuments(),
    ]);

    if (!orders) {
      return res
        .status(HTTP_STATUS.NOT_FOUND)
        .json({ message: ORDER_MESSAGES.LIST_NOT_FOUND });
    }

    return res.status(HTTP_STATUS.OK).json({
      message: ORDER_MESSAGES.LIST_FOUND,
      orders,
      total,
      page,
      totalPages: Math.ceil(total / limit),
    });
  } catch (error) {
    console.log("Error in getting all orders . ", error);
    return res.status(HTTP_STATUS.INTERNAL_SERVER_ERROR).json({
      message: COMMON_MESSAGES.INTERNAL_SERVER_ERROR_WITH_SPACED_PERIOD,
    });
  }
};

const refundOrders = async (req, res) => {
  try {
    const { orderId } = req.params;
    const userId = req.user.id;

    const order = mongoose.Types.ObjectId.isValid(orderId)
      ? await Order.findOne({ _id: orderId, userId })
      : null;
    if (!order) {
      return res
        .status(HTTP_STATUS.NOT_FOUND)
        .json({ message: ORDER_MESSAGES.NOT_FOUND });
    }

    // Check if order is eligible for refund
    if (
      order.paymentMethod !== "RazorpayX" ||
      order.paymentStatus !== "Completed"
    ) {
      return res.status(HTTP_STATUS.BAD_REQUEST).json({
        message: RETURN_MESSAGES.NOT_REFUND_ELIGIBLE,
      });
    }

    // Check if order status is cancelled
    if (order.orderStatus !== "Cancelled") {
      return res.status(HTTP_STATUS.BAD_REQUEST).json({
        message: RETURN_MESSAGES.ONLY_CANCELLED_REFUNDABLE,
      });
    }

    const { wallet, refunded } = await processRefund(order);
    if (!refunded) {
      return res
        .status(HTTP_STATUS.BAD_REQUEST)
        .json({ message: RETURN_MESSAGES.ALREADY_REFUNDED });
    }

    return res.status(HTTP_STATUS.OK).json({
      message: RETURN_MESSAGES.REFUND_PROCESSED,
      wallet: {
        balance: wallet.balance,
        lastTransaction: wallet.transactions[wallet.transactions.length - 1],
      },
    });
  } catch (error) {
    console.error("Error in refunding order:", error);
    return res.status(HTTP_STATUS.INTERNAL_SERVER_ERROR).json({
      message: RETURN_MESSAGES.REFUND_REQUEST_FAILED,
    });
  }
};

module.exports = {
  placeOrder,
  fetchOrders,
  orderById,
  orderStatusUpdate,
  getallorders,
  createRazorpayOrder,
  verifyRazorpayPayment,
  refundOrders,
  returnOrderStatusUpdate,
  placeWalletOrder,
  handleRazorpayWebhook,
};
