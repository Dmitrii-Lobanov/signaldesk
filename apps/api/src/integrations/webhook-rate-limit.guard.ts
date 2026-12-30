import { Injectable, type CanActivate } from '@nestjs/common';

import { WebhookRateLimitService } from './webhook-rate-limit.service.js';

@Injectable()
export class WebhookRateLimitGuard implements CanActivate {
  constructor(private readonly rateLimit: WebhookRateLimitService) {}

  canActivate(): boolean {
    this.rateLimit.assertGlobalCapacity();

    return true;
  }
}
