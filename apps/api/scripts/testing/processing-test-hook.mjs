import { registerHooks } from 'node:module';
import { readFileSync } from 'node:fs';

const database = new URL(process.env.DATABASE_URL);
const broker = new URL(process.env.RABBITMQ_URL);

if (
  database.hostname !== '127.0.0.1' ||
  database.port !== '5548' ||
  database.pathname !== '/signaldesk_processing_test' ||
  broker.hostname !== '127.0.0.1' ||
  broker.port !== '5674'
) {
  throw new Error(
    'Processing test hooks require isolated reliability infrastructure',
  );
}

const mode = process.env.PROCESSING_TEST_MODE;

if (
  ![
    'terminal-failure',
    'pause-before-result',
    'pause-before-invalid-ack',
  ].includes(mode)
) {
  throw new Error('Unsupported processing test mode');
}

function replaceExactlyOnce(source, marker, replacement) {
  const count = source.split(marker).length - 1;

  if (count !== 1) {
    throw new Error(`Expected one worker checkpoint, found ${count}`);
  }

  return source.replace(marker, replacement);
}

registerHooks({
  load(url, context, nextLoad) {
    if (!url.endsWith('/process-feedback-once.mjs')) {
      return nextLoad(url, context);
    }

    let source = readFileSync(new URL(url), 'utf8');

    if (mode === 'pause-before-invalid-ack') {
      const invalidJob = [
        'if (!job) {',
        "    throw new InvalidProcessingMessage('INVALID_EVENT');",
        '  }',
      ].join('\n');

      source = replaceExactlyOnce(
        source,
        invalidJob,
        `
    if (!job) {
      console.log('[test] REJECTED_JOB_IDENTITY');
      throw new InvalidProcessingMessage('INVALID_EVENT');
    }
  `,
      );

      const acknowledgement = 'channel.ack(message);';

      source = replaceExactlyOnce(
        source,
        acknowledgement,
        `
      if (outcome.includes('quarantine')) {
        console.log('[test] READY_BEFORE_INVALID_ACK');

        await new Promise((resolve) => {
          process.stdin.resume();

          process.stdin.once('data', () => {
            process.stdin.pause();
            resolve();
          });
        });

        console.log('[test] CONTINUING_INVALID_ACK');
      }

      ${acknowledgement}
    `,
      );

      return {
        format: 'module',
        source,
        shortCircuit: true,
      };
    }

    if (mode === 'terminal-failure') {
      const calculation =
        'result = JSON.stringify(normalizeFeedback(claim.feedback.content));';

      source = replaceExactlyOnce(
        source,
        calculation,
        `
          if (claim.feedback.content.startsWith('A11 ')) {
            throw new RetryableProcessingError();
          }

          ${calculation}
        `,
      );
    }

    const checkpoint = [
      'outcome = await transaction(pool, (client) =>',
      '      completeProcessingJob(client, event, claim, result, status),',
    ].join('\n');

    source = replaceExactlyOnce(
      source,
      checkpoint,
      `
        if (
          (
            process.env.PROCESSING_TEST_MODE === 'terminal-failure' &&
            claim.feedback.content.startsWith('A11 ') &&
            event.data.attempt === 5
          ) ||
          (
            process.env.PROCESSING_TEST_MODE === 'pause-before-result' &&
            claim.feedback.content.startsWith('SHUTDOWN ')
          )
        ) {
          console.log('[test] READY_BEFORE_RESULT');

          await new Promise((resolve) => {
            process.stdin.resume();

            process.stdin.once('data', () => {
              process.stdin.pause();
              resolve();
            });
          });

          console.log('[test] CONTINUING_RESULT');
        }

        ${checkpoint}
      `,
    );

    return {
      format: 'module',
      source,
      shortCircuit: true,
    };
  },
});
