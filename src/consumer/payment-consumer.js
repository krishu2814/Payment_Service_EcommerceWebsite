const { startConsumer } = require("./event-consumer");
const PaymentRepository = require("../repository/payment-repository");

const paymentRepository = new PaymentRepository();

const handleRefundProcessed = async (data, repo = paymentRepository) => {
  if (!data?.orderId) {
    throw new Error("Invalid REFUND_PROCESSED event: orderId is required");
  }

  const payment = await repo.getPaymentByOrderId(data.orderId);
  if (!payment) {
    console.warn(`[Payment Service] Payment not found for REFUND_PROCESSED order ${data.orderId}`);
    return null;
  }

  const refundKey = String(data.returnId || data.refundTransactionId || "");
  const processedIds = Array.isArray(payment.processedRefundIds)
    ? payment.processedRefundIds
    : [];
  if (refundKey && processedIds.includes(refundKey)) {
    console.log(`[Payment Service] Duplicate REFUND_PROCESSED ignored for order ${data.orderId} (${refundKey})`);
    return payment;
  }

  const delta = Number(data.refundAmount || 0);
  const nextRefundedAmount = Math.round(((Number(payment.refundedAmount) || 0) + delta) * 100) / 100;
  const isFullRefund = nextRefundedAmount >= Number(payment.amount || 0);

  return await repo.updatePayment(payment._id, {
    refundedAmount: nextRefundedAmount,
    refundTransactionId: data.refundTransactionId || payment.refundTransactionId,
    refundedAt: new Date(),
    status: isFullRefund ? "REFUNDED" : payment.status,
    processedRefundIds: refundKey ? [...processedIds, refundKey] : processedIds,
  });
};

const initPaymentConsumers = async () => {
  await startConsumer(
    "payment_refund_processed_queue",
    "REFUND_PROCESSED",
    async (data) => {
      await handleRefundProcessed(data);
    },
  );
};

module.exports = initPaymentConsumers;
module.exports.handleRefundProcessed = handleRefundProcessed;
