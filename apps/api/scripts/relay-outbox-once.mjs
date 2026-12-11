import { setTimeout as sleep } from 'node:timers/promises';
import { randomUUID } from 'node:crypto';
import amqp from 'amqplib';
import pg from 'pg';

const { DATABASE_URL, RABBITMQ_URL } = process.env;
if (!DATABASE_URL || !RABBITMQ_URL) {
  throw new Error('DATABASE_URL and RABBITMQ_URL are required');
}

const pool = new pg.Pool({
  connectionString: DATABASE_URL,
  connectionTimeoutMillis: 5000,
  statement_timeout: 10000,
});

async function claimOne() {
  const result = await pool.query(
    `WITH due AS (
       SELECT event_id
       FROM processing_outbox
       WHERE published_at IS NULL
         AND available_at <= now()
         AND (lease_expires_at IS NULL OR lease_expires_at <= now())
       ORDER BY available_at, event_id
       LIMIT 1
       FOR UPDATE SKIP LOCKED
     )
     UPDATE processing_outbox AS o
     SET lease_token = $1,
         lease_expires_at = now() + interval '30 seconds'
     FROM due
     WHERE o.event_id = due.event_id
     RETURNING o.event_id, o.lease_token, o.exchange_name,
               o.routing_key, o.envelope`,
    [randomUUID()],
  );
  return result.rows[0];
}

async function declareTopology(channel) {
  const bindings = [
    [
      'signaldesk.processing',
      'feedback.processing.requested.v1',
      'signaldesk.feedback.processing.v1',
    ],
    [
      'signaldesk.failures',
      'feedback.processing.failed.v1',
      'signaldesk.feedback.processing.dlq.v1',
    ],
  ];

  for (const [exchange, routingKey, queue] of bindings) {
    await channel.assertExchange(exchange, 'direct', { durable: true });
    await channel.assertQueue(queue, {
      durable: true,
      arguments: { 'x-queue-type': 'classic' },
    });
    await channel.bindQueue(queue, exchange, routingKey);
  }
}

async function publishOne(channel, event) {
  let returned = false;
  function onReturn(message) {
    if (message.properties.messageId === event.event_id) returned = true;
  }

  channel.on('return', onReturn);
  let timer;
  try {
    await new Promise((resolve, reject) => {
      timer = setTimeout(
        () => reject(new Error('Publisher confirm timed out')),
        10000,
      );
      channel.publish(
        event.exchange_name,
        event.routing_key,
        Buffer.from(JSON.stringify(event.envelope)),
        {
          contentType: 'application/json',
          messageId: event.event_id,
          persistent: true,
          mandatory: true,
        },
        (error) => {
          if (error) reject(error);
          else resolve();
        },
      );
    });

    if (returned) throw new Error(`Unroutable outbox event ${event.event_id}`);
  } finally {
    clearTimeout(timer);
    channel.off('return', onReturn);
  }
}

async function relayOne(channel) {
  const event = await claimOne();
  if (!event) return false;

  await publishOne(channel, event);

  const result = await pool.query(
    `UPDATE processing_outbox
     SET published_at = now(), lease_token = NULL, lease_expires_at = NULL
     WHERE event_id = $1 AND lease_token = $2
       AND lease_expires_at > now() AND published_at IS NULL`,
    [event.event_id, event.lease_token],
  );

  if (result.rowCount !== 1) {
    throw new Error(`Lease expired or changed for event ${event.event_id}`);
  }

  console.log(`Published outbox event ${event.event_id}`);
  return true;
}

async function run() {
  const watch = process.argv.includes('--watch');
  let stopping = false;
  let brokerClosed = false;
  const stop = () => {
    stopping = true;
  };

  const connection = await amqp.connect(RABBITMQ_URL, { timeout: 5000 });
  connection.on('error', () => console.error('RabbitMQ connection error'));

  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);

  try {
    const channel = await connection.createConfirmChannel();
    channel.on('error', () => console.error('RabbitMQ channel error'));
    channel.once('close', () => {
      brokerClosed = true;
    });
    await declareTopology(channel);

    if (watch) console.log('Watching for due outbox events.');

    while (!stopping) {
      if (brokerClosed) throw new Error('RabbitMQ relay channel closed');

      const published = await relayOne(channel);
      if (published) {
        if (!watch) break;
        continue;
      }

      if (!watch) {
        console.log('No due outbox events.');
        break;
      }

      if (!stopping) await sleep(1000);
    }
  } finally {
    try {
      await connection.close();
    } finally {
      process.off('SIGINT', stop);
      process.off('SIGTERM', stop);
    }
  }
}

try {
  await run();
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
} finally {
  await pool.end();
}
