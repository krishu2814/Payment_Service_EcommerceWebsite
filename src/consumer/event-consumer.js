const { getChannel } = require("../config/rabbitmq");

const EXCHANGE_NAME = process.env.EXCHANGE_NAME || "ecommerce_events";
const DLX_EXCHANGE = process.env.DLX_EXCHANGE_NAME || "ecommerce_dlx";
const DEFAULT_MAX_RETRIES = 3;

const startConsumer = async (
  queueName,
  routingKey,
  handler,
  maxRetries = DEFAULT_MAX_RETRIES,
) => {
  const channel = getChannel();
  const dlqName = `${queueName}_dlq`;
  const dlqRoutingKey = `${queueName}.dead`;

  await channel.assertExchange(EXCHANGE_NAME, "topic", { durable: true });
  await channel.assertExchange(DLX_EXCHANGE, "topic", { durable: true });

  await channel.assertQueue(dlqName, { durable: true });
  await channel.bindQueue(dlqName, DLX_EXCHANGE, dlqRoutingKey);

  await channel.assertQueue(queueName, {
    durable: true,
    arguments: {
      "x-dead-letter-exchange": DLX_EXCHANGE,
      "x-dead-letter-routing-key": dlqRoutingKey,
    },
  });

  for (let i = 1; i <= maxRetries; i++) {
    const delayMs = Math.pow(2, i - 1) * 1000;
    const retryQueueName = `${queueName}_retry_${delayMs}ms`;
    await channel.assertQueue(retryQueueName, {
      durable: true,
      arguments: {
        "x-message-ttl": delayMs,
        "x-dead-letter-exchange": EXCHANGE_NAME,
        "x-dead-letter-routing-key": routingKey,
      },
    });
  }

  await channel.bindQueue(queueName, EXCHANGE_NAME, routingKey);
  await channel.prefetch(1);

  console.log(
    `[Payment Consumer] Listening on ${queueName} (${routingKey}) [DLQ: ${dlqName}, Max Retries: ${maxRetries}]`,
  );

  await channel.consume(
    queueName,
    async (message) => {
      if (!message) return;

      const headers = message.properties.headers || {};
      const retryCount = Number(headers["x-retry-count"] || 0);

      let data = {};
      try {
        data = JSON.parse(message.content.toString());
      } catch (e) {
        data = {};
      }

      const correlationId =
        message.properties.correlationId ||
        headers["x-correlation-id"] ||
        data?.correlationId ||
        "corr_unknown";

      data.correlationId = data.correlationId || correlationId;

      try {
        await handler(data, message);
        channel.ack(message);
        console.log(`[${correlationId}] [Payment Consumer] Successfully processed ${routingKey} on ${queueName}`);
      } catch (error) {
        console.error(
          `[${correlationId}] [Payment Consumer Error] Error processing ${routingKey} on ${queueName}: ${error.message}`,
        );

        if (retryCount < maxRetries) {
          const nextRetry = retryCount + 1;
          const delayMs = Math.pow(2, nextRetry - 1) * 1000;
          const retryQueueName = `${queueName}_retry_${delayMs}ms`;

          try {
            channel.sendToQueue(retryQueueName, message.content, {
              persistent: true,
              contentType: "application/json",
              correlationId,
              headers: {
                ...headers,
                "x-correlation-id": correlationId,
                "x-retry-count": nextRetry,
                "x-original-queue": queueName,
                "x-error-message": error.message,
                "x-retry-timestamp": new Date().toISOString(),
              },
            });
            channel.ack(message);
          } catch (retryErr) {
            routeToDLQ(channel, message, queueName, dlqRoutingKey, error, retryCount, correlationId);
            channel.ack(message);
          }
        } else {
          routeToDLQ(channel, message, queueName, dlqRoutingKey, error, retryCount, correlationId);
          channel.ack(message);
        }
      }
    },
    { noAck: false },
  );
};

function routeToDLQ(channel, message, queueName, dlqRoutingKey, error, retryCount, correlationId) {
  const headers = message.properties.headers || {};
  channel.publish(DLX_EXCHANGE, dlqRoutingKey, message.content, {
    persistent: true,
    contentType: "application/json",
    correlationId,
    headers: {
      ...headers,
      "x-correlation-id": correlationId,
      "x-retry-count": retryCount,
      "x-original-queue": queueName,
      "x-error-message": error.message,
      "x-error-stack": error.stack || "",
      "x-dead-lettered-at": new Date().toISOString(),
    },
  });
}

module.exports = { startConsumer };
