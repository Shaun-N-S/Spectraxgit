import { useRef, useState } from 'react';
import PropTypes from 'prop-types';
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
  DialogClose,
} from "@/components/ui/dialog";
import { Package, Truck, CreditCard, Calendar, Tag } from 'lucide-react';
import { Button } from '@/components/ui/button';
import axiosInstance from '@/axios/userAxios';
import { toast } from 'react-hot-toast';
import { formatCurrency, getOrderNumber } from '@/lib/utils';
import { ShoppingBag } from 'lucide-react';
import { downloadInvoice } from '../CheckoutPage/InvoiceDownload';


const RAZORPAY_KEY_ID = import.meta.env.VITE_RAZORPAY_KEY_ID || '';


const loadRazorpay = () => {
  return new Promise((resolve) => {
    const script = document.createElement('script');
    script.src = 'https://checkout.razorpay.com/v1/checkout.js';
    script.onload = () => resolve(true);
    script.onerror = () => resolve(false);
    document.body.appendChild(script);
  });
};


const ReturnDialog = ({ isOpen, onClose, onSubmit }) => {
  const [reason, setReason] = useState('');
  const [description, setDescription] = useState('');

  const handleSubmit = (e) => {
    e.preventDefault();
    onSubmit(reason, description);
    onClose();
  };

  return (
    <Dialog open={isOpen} onOpenChange={onClose}>
      <DialogContent className="bg-gray-800 text-white">
        <DialogHeader>
          <DialogTitle>Return Order</DialogTitle>
        </DialogHeader>
        <form onSubmit={handleSubmit} className="space-y-4">
          <div>
            <label className="block text-sm font-medium mb-1">Return Reason</label>
            <select 
              value={reason}
              onChange={(e) => setReason(e.target.value)}
              className="w-full p-2 bg-gray-700 rounded-md"
              required
            >
              <option value="">Select a reason</option>
              <option value="Wrong Item">Wrong Item</option>
              <option value="Defective Product">Defective Product</option>
              <option value="Size/Fit Issue">Size/Fit Issue</option>
              <option value="Not as Described">Not as Described</option>
              <option value="Other">Other</option>
            </select>
          </div>
          <div>
            <label className="block text-sm font-medium mb-1">Description</label>
            <textarea
              value={description}
              onChange={(e) => setDescription(e.target.value)}
              className="w-full p-2 bg-gray-700 rounded-md"
              rows="3"
              required
              placeholder="Please provide more details about your return reason..."
            />
          </div>
          <div className="flex justify-end gap-3">
            {/* <Button variant="outline" onClick={onClose}>
              Cancel
            </Button> */}
            <Button type="submit">
              Submit Return
            </Button>
          </div>
        </form>
      </DialogContent>
    </Dialog>
  );
};


ReturnDialog.propTypes = {
  isOpen: PropTypes.bool.isRequired,
  onClose: PropTypes.func.isRequired,
  onSubmit: PropTypes.func.isRequired,
};

// Asks the customer to confirm before an order is cancelled. While the
// cancellation is being processed the dialog cannot be dismissed and its
// confirm button is disabled, so it cannot be submitted twice.
const CancelOrderDialog = ({ isOpen, orderNumber, isCancelling, onClose, onConfirm }) => (
  <Dialog
    open={isOpen}
    onOpenChange={(open) => {
      if (!open && !isCancelling) onClose();
    }}
  >
    <DialogContent className="bg-gray-800 text-white">
      <DialogHeader>
        <DialogTitle>Cancel order {orderNumber}?</DialogTitle>
      </DialogHeader>
      <div className="space-y-2 text-gray-300">
        <p>Are you sure you want to cancel this order? This cannot be undone.</p>
        <p className="text-sm text-gray-400">
          Any amount you have already paid will be refunded to your wallet.
        </p>
      </div>
      <div className="flex justify-end gap-3 pt-2">
        <Button
          variant="outline"
          className="text-black"
          onClick={onClose}
          disabled={isCancelling}
        >
          Go Back
        </Button>
        <Button
          variant="destructive"
          onClick={onConfirm}
          disabled={isCancelling}
        >
          {isCancelling ? 'Cancelling...' : 'Yes, Cancel Order'}
        </Button>
      </div>
    </DialogContent>
  </Dialog>
);

CancelOrderDialog.propTypes = {
  isOpen: PropTypes.bool.isRequired,
  orderNumber: PropTypes.string,
  isCancelling: PropTypes.bool.isRequired,
  onClose: PropTypes.func.isRequired,
  onConfirm: PropTypes.func.isRequired,
};

// Statuses a customer may cancel from. The server enforces the same rule and
// is the authority; this only decides whether the button is shown.
const CUSTOMER_CANCELLABLE_STATUSES = ['Processing', 'Confirmed', 'Payment Failed'];

const OrderDetailsBox = ({ order, open, onOpenChange, onStatusUpdate }) => {
  // Hooks must run on every render, before the early return below.
  const [isReturnDialogOpen, setIsReturnDialogOpen] = useState(false);
  const [isCancelDialogOpen, setIsCancelDialogOpen] = useState(false);
  const [isCancelling, setIsCancelling] = useState(false);
  // Blocks a second request even before the disabled state has re-rendered.
  const cancelInFlight = useRef(false);
  if (!order) return null;





  console.log("Order details from the orderDetails box.....",order)


  
  // Runs only after the customer confirms in CancelOrderDialog.
  const handleCancelOrder = async () => {
    if (cancelInFlight.current) return;
    if (!CUSTOMER_CANCELLABLE_STATUSES.includes(order.orderStatus)) {
      toast.error(`Orders that are ${order.orderStatus.toLowerCase()} cannot be cancelled`);
      setIsCancelDialogOpen(false);
      return;
    }

    cancelInFlight.current = true;
    setIsCancelling(true);
    try {
      const response = await axiosInstance.post(
        `/order/status/${order._id}`,
        { status: 'Cancelled' }
      );

      if (response.data.wallet) {
        const refundAmount = response.data.wallet.lastTransaction.amount;
        toast.success(`Order cancelled and ${formatCurrency(refundAmount)} refunded to wallet`);
      } else {
        toast.success('Order cancelled successfully');
      }
      const updatedOrder = response.data.updateOrder;
      onStatusUpdate(order._id, updatedOrder?.orderStatus || 'Cancelled', updatedOrder);
      setIsCancelDialogOpen(false);
      onOpenChange(false);
    } catch (error) {
      console.error("Error in cancelling order:", error);
      toast.error(error.response?.data?.message || 'Failed to cancel order');
      setIsCancelDialogOpen(false);
    } finally {
      cancelInFlight.current = false;
      setIsCancelling(false);
    }
  };
  

  // Reloads this order from the server and updates it in the order list.
  const refreshOrder = async () => {
    try {
      const { data } = await axiosInstance.get(`/fetch/order-details/${order._id}`);
      const latest = data?.orderDetails;
      if (latest) onStatusUpdate(order._id, latest.orderStatus, latest);
    } catch (error) {
      console.error("Error refreshing order:", error);
    }
  };

  const handleRetryPayment = async (order) => {
    if (order.orderStatus !== 'Payment Failed') {
      toast.error('Payment retry is only allowed for failed payments');
      return;
    }

    
  
    try {
      const res = await loadRazorpay();
      if (!res) {
        toast.error("Failed to load Razorpay SDK.");
        return;
      }
  
      // Create a new Razorpay order
      // The server takes the amount from this order
      const retryResponse = await axiosInstance.post("/create-razorpay-order", {
        orderId: order._id,
        amount: order.finalAmount,
        currency: "INR",
      });
  
      const options = {
        key: RAZORPAY_KEY_ID,
        amount: retryResponse.data.order.amount,
        currency: "INR",
        name: "SpectraX",
        description: "Retry Payment",
        order_id: retryResponse.data.order.id,
        handler: async (response) => {
          try {
            // Verify payment
            await axiosInstance.post("/verify-payment", {
              razorpay_payment_id: response.razorpay_payment_id,
              razorpay_order_id: response.razorpay_order_id,
              razorpay_signature: response.razorpay_signature,
              orderId: order._id // Add original order ID
            });
  
            // Complete the order. The server confirms the payment and moves the
            // order to Processing (order status) / Completed (payment status).
            const { data } = await axiosInstance.post(`/order/status/${order._id}`, {
              status: "Processing",
              razorpayOrderId: response.razorpay_order_id,
              razorpayPaymentId: response.razorpay_payment_id,
              razorpaySignature: response.razorpay_signature,
            });

            const updatedOrder = data.updateOrder;
            toast.success("Payment successful. Your order is now being processed.");
            onStatusUpdate(order._id, updatedOrder?.orderStatus || 'Processing', updatedOrder);
            onOpenChange(false);
          } catch (error) {
            console.error("Error verifying payment:", error);
            toast.error(error.response?.data?.message || "Payment verification failed. Please try again.");
            // 409: the payment was received but could not complete the order
            // (e.g. an item sold out) and was refunded to the wallet. Show the
            // order as the server now has it.
            if (error.response?.status === 409) {
              await refreshOrder();
              onOpenChange(false);
            }
          }
        },
        prefill: {
          name: order.customerName,
          email: order.customerEmail,
        },
        theme: {
          color: "#0033A0",
        },
      };
  
      const paymentObject = new window.Razorpay(options);
      paymentObject.open();
    } catch (error) {
      console.error("Retry payment error:", error);
      toast.error(error.response?.data?.message || "Failed to process payment. Please try again.");
    }
  };
  

  
  const handleReturnOrder = async (reason, description) => {
    if (order.orderStatus !== 'Delivered') {
      toast.error('Only delivered orders can be returned');
      return;
    }

    try {
      const response = await axiosInstance.post(
        `/order/return/${order._id}`,
        { 
          status: 'Returned',
          returnReason: reason,
          returnDescription: description
        }
      );

      if (response.data.wallet) {
        const refundAmount = response.data.wallet.lastTransaction.amount;
        toast.success(`Return processed and ${formatCurrency(refundAmount)} refunded to wallet`);
      } else {
        toast.success('Return processed successfully');
      }
      onStatusUpdate(order._id, 'Returned');
      onOpenChange(false);
    } catch (error) {
      console.error("Error in returning order:", error);
      toast.error(error.response?.data?.message || 'Failed to process return');
    }
  };

  const handleReturnClick = () => {
    setIsReturnDialogOpen(true);
  };

  const handleInvoiceDownload = () => {
    if (order) {
      // Create a properly formatted order object for the invoice
      const formattedOrder = {
        _id: order._id,
        orderNumber: order.orderNumber,
        paymentMethod: order.paymentMethod,
        paymentStatus: order.paymentStatus,
        orderDate: order.orderDate,
        createdAt: order.createdAt,
        products: order.products.map(product => ({
          name: product.name,
          quantity: product.quantity,
          price: product.price,
          variant: product.variant
        })),
        shippingAddress: order.shippingAddress,
        totalAmount: order.totalAmount,
        finalAmount: order.finalAmount,
        coupon: order.coupon,
        deliveryCharge: 0 // Since it's not in your data, defaulting to 0
      };
      
      downloadInvoice(formattedOrder);
    }
  };

  // Calculate the subtotal
  const subtotal = order.totalAmount || 0;
  
  // Calculate the discount amount if coupon exists
  const discountAmount = order.coupon?.discountAmount || 0;
  
  // Calculate   amount
  const finalAmount = order.finalAmount || order.totalAmount || 0;

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="bg-gray-800 text-white max-w-2xl max-h-[90vh] overflow-hidden flex flex-col">
        <DialogHeader className="relative">
          <DialogClose className="absolute right-4 top-4" />
          <DialogTitle className="text-2xl font-bold">
            <div className="flex items-center space-x-2">
              <Package className="w-6 h-6" />
              <span>Order Details</span>
            </div>
          </DialogTitle>
          <p className="text-gray-300 mt-2 font-mono">{getOrderNumber(order)}</p>
          <div className="flex items-center space-x-2 text-gray-400 mt-2">
            <Calendar className="w-4 h-4" />
            <span>Order placed on {new Date(order.orderDate).toLocaleDateString()}</span>
          </div>
        </DialogHeader>

        <div className="mt-6 space-y-6 overflow-y-auto flex-1 pr-2">
          {/* Products Section */}
          <div className="bg-gray-700 rounded-lg p-4">
            <h3 className="text-lg font-semibold mb-4 flex items-center gap-2">
              <Package className="w-5 h-5" />
              Products
            </h3>
            <div className="grid gap-4">
              {order.products.map((product, index) => (
                <div 
                  key={index}
                  className="bg-gray-600 p-4 rounded-lg flex justify-between items-center"
                >
                  <div className="flex-1">
                  <div>
                    <h4 className="font-medium text-white">{product.name || 'Product Name'}</h4>
                  </div>
                    <p className="text-sm text-gray-300 mt-1">
                      Quantity: {product.quantity || 1}
                    </p>
                    <p className="text-sm text-gray-300">
                      Price: {formatCurrency(product.price)}
                    </p>
                  </div>
                </div>
              ))}
            </div>
          </div>

          {/* Coupon Section */}
          {order.coupon && (
            <div className="bg-gray-700 rounded-lg p-4">
              <h3 className="text-lg font-semibold mb-4 flex items-center gap-2">
                <Tag className="w-5 h-5" />
                Applied Coupon
              </h3>
              <div className="space-y-2">
                <p className="text-gray-300">Coupon Code: {order.coupon.code}</p>
                <p className="text-gray-300">Discount Amount: {formatCurrency(order.coupon.discountAmount)}</p>
              </div>
            </div>
          )}
          <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
            {/* Shipping Details */}
            <div className="bg-gray-700 rounded-lg p-4">
              <h3 className="text-lg font-semibold mb-4 flex items-center gap-2">
                <Truck className="w-5 h-5" />
                Shipping Details
              </h3>
              <div className="space-y-2 text-gray-300">
                <p>{order.shippingAddress?.address}</p>
                <p>{order.shippingAddress?.city}, {order.shippingAddress?.state}</p>
                <p>{order.shippingAddress?.pinCode}</p>
                <p>{order.shippingAddress?.country}</p>
              </div>
            </div>

            {/* Payment Details */}
            <div className="bg-gray-700 rounded-lg p-4">
              <h3 className="text-lg font-semibold mb-4 flex items-center gap-2">
                <CreditCard className="w-5 h-5" />
                Payment Details
              </h3>
              <div className="space-y-3">
                <div className="flex justify-between items-center">
                  <span className="text-gray-300">Status</span>
                  <span className={`font-medium ${
                    order.orderStatus === 'Processing' ? 'text-yellow-500' :
                    order.orderStatus === 'Shipped' ? 'text-blue-500' :
                    order.orderStatus === 'Delivered' ? 'text-green-500' :
                    order.orderStatus === 'Cancelled' ? 'text-red-500' : 
                    'text-gray-500'
                  }`}>
                    {order.orderStatus}
                  </span>
                </div>
                <div className="flex justify-between items-center">
                  <span className="text-gray-300">Payment Method</span>
                  <span className="font-medium">{order.paymentMethod}</span>
                </div>
                <div className="flex justify-between items-center">
                  <span className="text-gray-300">Subtotal</span>
                  <span className="font-medium">{formatCurrency(subtotal)}</span>
                </div>
                {order.coupon && (
                  <div className="flex justify-between items-center">
                    <span className="text-gray-300">Discount</span>
                    <span className="font-medium text-green-500">
                      -{formatCurrency(discountAmount)}
                    </span>
                  </div>
                )}
                <div className="flex justify-between items-center pt-2 border-t border-gray-600">
                  <span className="text-gray-300">Final Amount</span>
                  <span className="font-medium text-lg">{formatCurrency(finalAmount)}</span>
                </div>
              </div>
            </div>
          </div>
        </div>

        <div className="flex justify-center gap-4 pt-6">
  {order.orderStatus !== "Cancelled" && order.orderStatus !== "Returned" && (
    <>
      {order.orderStatus === "Payment Failed" && (
        <Button
          variant="default"
          className="w-40"
          onClick={() => handleRetryPayment(order)}
        >
          Retry Payment
        </Button>
      )}
      {CUSTOMER_CANCELLABLE_STATUSES.includes(order.orderStatus) && (
        <Button
          variant="destructive"
          className="w-40"
          onClick={() => setIsCancelDialogOpen(true)}
          disabled={isCancelling}
        >
          Cancel Order
        </Button>
      )}
      {order.orderStatus === "Delivered" && (
        <Button
          variant="destructive"
          className="w-40"
          onClick={handleReturnClick}
        >
          Return Order
        </Button>
      )}
    </>
  )}
  <Button 
    variant="outline" 
    className="flex items-center text-black hover:bg-gray-400" 
    onClick={handleInvoiceDownload}
  >
    <ShoppingBag className="mr-2 h-4 w-4 text-black hover:bg-gray-400"/>
    Invoice Download
  </Button>
</div>

<ReturnDialog
  isOpen={isReturnDialogOpen}
  onClose={() => setIsReturnDialogOpen(false)}
  onSubmit={handleReturnOrder}
/>

<CancelOrderDialog
  isOpen={isCancelDialogOpen}
  orderNumber={getOrderNumber(order)}
  isCancelling={isCancelling}
  onClose={() => setIsCancelDialogOpen(false)}
  onConfirm={handleCancelOrder}
/>

      </DialogContent>
    </Dialog>
  );
};

OrderDetailsBox.propTypes = {
  // null until the customer selects an order (the component renders nothing)
  order: PropTypes.shape({
    _id: PropTypes.string,
    orderNumber: PropTypes.string,
    orderStatus: PropTypes.string,
    orderDate: PropTypes.string,
    createdAt: PropTypes.string,
    paymentMethod: PropTypes.string,
    paymentStatus: PropTypes.string,
    totalAmount: PropTypes.number,
    finalAmount: PropTypes.number,
    customerName: PropTypes.string,
    customerEmail: PropTypes.string,
    products: PropTypes.arrayOf(
      PropTypes.shape({
        name: PropTypes.string,
        quantity: PropTypes.number,
        price: PropTypes.number,
        variant: PropTypes.object,
      })
    ),
    shippingAddress: PropTypes.shape({
      address: PropTypes.string,
      city: PropTypes.string,
      state: PropTypes.string,
      country: PropTypes.string,
      pinCode: PropTypes.oneOfType([PropTypes.number, PropTypes.string]),
    }),
    coupon: PropTypes.shape({
      code: PropTypes.string,
      discountAmount: PropTypes.number,
    }),
  }),
  open: PropTypes.bool.isRequired,
  onOpenChange: PropTypes.func.isRequired,
  onStatusUpdate: PropTypes.func.isRequired,
};

export default OrderDetailsBox;