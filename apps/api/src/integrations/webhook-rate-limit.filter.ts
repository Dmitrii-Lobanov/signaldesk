import {
  Catch,
  type ArgumentsHost,
  type ExceptionFilter,
} from '@nestjs/common';

import type { Response } from 'express';

import { WebhookRateLimitException } from './webhook-rate-limit.service.js';

@Catch(WebhookRateLimitException)
export class WebhookRateLimitFilter implements ExceptionFilter<WebhookRateLimitException> {
  catch(exception: WebhookRateLimitException, host: ArgumentsHost): void {
    const response = host.switchToHttp().getResponse<Response>();

    response.setHeader('Retry-After', String(exception.retryAfterSeconds));

    response.status(429).json({
      statusCode: 429,
      message: exception.message,
      error: 'Too Many Requests',
    });
  }
}
