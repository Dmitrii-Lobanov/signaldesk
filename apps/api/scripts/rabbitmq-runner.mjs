import { setTimeout as sleep } from 'node:timers/promises';
import amqp from 'amqplib';

const MAX_BACKOFF_MS = 30_000;
const STABLE_CONNECTION_MS = 30_000;

export function getBackoffMs(failures, random = Math.random) {
  const base = Math.min(1000 * 2 ** Math.min(failures, 5), MAX_BACKOFF_MS);

  return Math.floor(base * (0.8 + random() * 0.2));
}

export async function runRabbitMQ({
  name,
  url,
  confirm = false,
  setup,
  execute,
}) {
  const watch = process.argv.includes('--watch');
  const controller = new AbortController();
  const { signal } = controller;

  let failures = 0;

  const stop = () => controller.abort();

  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);

  async function pause(ms) {
    try {
      await sleep(ms, undefined, { signal });
    } catch (error) {
      if (error.name !== 'AbortError') throw error;
    }
  }

  try {
    while (!signal.aborted) {
      let connection;
      let disconnected = false;
      let connectedAt;

      const markDisconnected = () => {
        disconnected = true;
      };

      try {
        connection = await amqp.connect(url, {
          timeout: 5000,
        });

        connection.on('error', markDisconnected);
        connection.once('close', markDisconnected);

        const channel = confirm
          ? await connection.createConfirmChannel()
          : await connection.createChannel();

        channel.on('error', markDisconnected);
        channel.once('close', markDisconnected);

        if (setup) {
          await setup(channel);
        }

        connectedAt = Date.now();

        if (watch) {
          console.log(`[${name}] Connected to RabbitMQ.`);
        }

        while (!signal.aborted) {
          if (disconnected) {
            throw new Error('RabbitMQ connection closed');
          }

          const processed = await execute(channel);

          if (!watch) {
            return;
          }

          if (Date.now() - connectedAt >= STABLE_CONNECTION_MS) {
            failures = 0;
          }

          if (!processed && !signal.aborted) {
            await pause(1000);
          }
        }
      } catch (error) {
        if (!watch) throw error;

        if (signal.aborted) break;

        console.error(`[${name}] Processing interrupted. Closing session.`);
      } finally {
        if (connection) {
          await connection.close().catch(() => {});
        }
      }

      if (signal.aborted) break;

      const delay = getBackoffMs(failures);
      failures = Math.min(failures + 1, 5);

      console.log(`[${name}] Reconnecting in ${delay} ms.`);

      await pause(delay);
    }
  } finally {
    process.off('SIGINT', stop);
    process.off('SIGTERM', stop);

    if (watch) {
      console.log(`[${name}] Stopped.`);
    }
  }
}
