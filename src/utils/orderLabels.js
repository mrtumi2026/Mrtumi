'use strict';
// Customer-facing names for stored order codes. Unknown codes are shown as stored.
const STATUS = {
  pending: ['অপেক্ষমাণ', 'Pending'], confirmed: ['নিশ্চিত', 'Confirmed'], processing: ['প্রক্রিয়াধীন', 'Processing'],
  order_placed: ['অর্ডার জমা হয়েছে', 'Order placed'], vendor_accepted: ['বিক্রেতা গ্রহণ করেছেন', 'Accepted by seller'],
  packed: ['প্যাক করা হয়েছে', 'Packed'], ready_for_pickup: ['পিকআপের জন্য প্রস্তুত', 'Ready for pickup'],
  shipped: ['পাঠানো হয়েছে', 'Shipped'], in_transit: ['পথে আছে', 'In transit'], delivered: ['ডেলিভারি সম্পন্ন', 'Delivered'],
  failed_delivery: ['ডেলিভারি ব্যর্থ', 'Delivery failed'],
  cancelled: ['বাতিল', 'Cancelled'], return_requested: ['রিটার্ন অনুরোধ', 'Return requested'], returned: ['ফেরত হয়েছে', 'Returned'],
  requested: ['অনুরোধ জমা হয়েছে', 'Requested'], accepted: ['গৃহীত', 'Accepted'], approved: ['অনুমোদিত', 'Approved'],
  rejected: ['প্রত্যাখ্যাত', 'Rejected'], escalated: ['পর্যালোচনায়', 'Under review'], inspected: ['পরিদর্শিত', 'Inspected'],
  completed: ['সম্পন্ন', 'Completed'], processing_refund: ['রিফান্ড প্রক্রিয়াধীন', 'Refund processing'],
  succeeded: ['সম্পন্ন', 'Succeeded'], failed: ['ব্যর্থ', 'Failed'],
};
const PAYMENT_METHOD = {
  cod: ['ক্যাশ অন ডেলিভারি', 'Cash on delivery'], bkash_manual: ['বিকাশ সেন্ড মানি', 'bKash Send Money'],
  nagad_manual: ['নগদ সেন্ড মানি', 'Nagad Send Money'], rocket_manual: ['রকেট সেন্ড মানি', 'Rocket Send Money'],
  bangla_qr_manual: ['বাংলা QR', 'Bangla QR'],
  wallet: ['ওয়ালেট', 'Wallet'],
};
const PAYMENT_STATUS = {
  unpaid: ['অপরিশোধিত', 'Unpaid'], pending_verification: ['যাচাইয়ের অপেক্ষায়', 'Awaiting verification'],
  partially_paid: ['আংশিক পরিশোধিত', 'Partly paid'], paid: ['পরিশোধিত', 'Paid'],
  rejected: ['পেমেন্ট গ্রহণ হয়নি', 'Payment not accepted'], refunded: ['ফেরত দেওয়া হয়েছে', 'Refunded'],
};
function pick(table, value, english) {
  const pair = table[String(value || '').toLowerCase()];
  return pair ? pair[english ? 1 : 0] : String(value || '—');
}
module.exports = {
  orderStatusLabel: (value, english) => pick(STATUS, value, english),
  paymentMethodLabel: (value, english) => pick(PAYMENT_METHOD, value, english),
  paymentStatusLabel: (value, english) => pick(PAYMENT_STATUS, value, english),
};
