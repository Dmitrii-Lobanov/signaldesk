import {
  Controller,
  HttpCode,
  HttpStatus,
  Param,
  ParseUUIDPipe,
  Post,
  Req,
  Res,
  UnauthorizedException,
  UnsupportedMediaTypeException,
  type RawBodyRequest,
  UseFilters,
  UseGuards,
} from '@nestjs/common';

import {
  ApiBody,
  ApiConflictResponse,
  ApiCreatedResponse,
  ApiHeader,
  ApiOkResponse,
  ApiOperation,
  ApiTags,
  ApiUnauthorizedResponse,
  ApiTooManyRequestsResponse,
} from '@nestjs/swagger';
import { AllowAnonymous } from '@thallesp/nestjs-better-auth';
import type { Request, Response } from 'express';
import { WebhookIngestionService } from './webhook-ingestion.service.js';
import type { WebhookAcceptanceResult } from './integration.types.js';
import { WebhookRateLimitGuard } from './webhook-rate-limit.guard.js';
import { WebhookRateLimitFilter } from './webhook-rate-limit.filter.js';

@ApiTags('Webhooks')
@Controller('webhooks/v1')
@UseGuards(WebhookRateLimitGuard)
@UseFilters(WebhookRateLimitFilter)
export class WebhookController {
  constructor(private readonly ingestion: WebhookIngestionService) {}

  @Post(':integrationId')
  @AllowAnonymous()
  @HttpCode(HttpStatus.CREATED)
  @ApiOperation({
    summary: 'Accept signed external feedback',
  })
  @ApiHeader({
    name: 'X-SignalDesk-Timestamp',
    required: true,
  })
  @ApiHeader({
    name: 'X-SignalDesk-Signature',
    required: true,
  })
  @ApiBody({
    schema: {
      type: 'object',
      required: ['eventId', 'type', 'occurredAt', 'data'],
      additionalProperties: false,
      properties: {
        eventId: {
          type: 'string',
          maxLength: 255,
        },
        type: {
          type: 'string',
          enum: ['feedback.created'],
        },
        occurredAt: {
          type: 'string',
          format: 'date-time',
        },
        data: {
          type: 'object',
          required: ['content'],
          additionalProperties: false,
          properties: {
            content: {
              type: 'string',
              maxLength: 5000,
            },
            externalId: {
              type: 'string',
              maxLength: 255,
            },
          },
        },
      },
    },
  })
  @ApiCreatedResponse({
    description: 'Webhook durably accepted',
  })
  @ApiOkResponse({
    description: 'Previously accepted delivery',
  })
  @ApiUnauthorizedResponse({
    description: 'Invalid webhook credentials',
  })
  @ApiConflictResponse({
    description: 'Event ID reused with a different payload',
  })
  @ApiTooManyRequestsResponse({
    description:
      'Webhook request limit reached. Retry after the number of seconds specified by Retry-After.',
  })
  async receive(
    @Param('integrationId', new ParseUUIDPipe())
    integrationId: string,
    @Req() request: RawBodyRequest<Request>,
    @Res({ passthrough: true }) response: Response,
  ): Promise<WebhookAcceptanceResult> {
    if (
      !request.is('application/json') ||
      (request.headers['content-encoding'] !== undefined &&
        request.headers['content-encoding'] !== 'identity')
    ) {
      throw new UnsupportedMediaTypeException(
        'Uncompressed application/json is required',
      );
    }

    const timestamp = request.headers['x-signaldesk-timestamp'];

    const signature = request.headers['x-signaldesk-signature'];

    if (
      typeof timestamp !== 'string' ||
      typeof signature !== 'string' ||
      !Buffer.isBuffer(request.rawBody) ||
      request.rawBody.length === 0
    ) {
      throw new UnauthorizedException('Invalid webhook credentials');
    }

    const result = await this.ingestion.accept({
      integrationId,
      timestamp,
      signature,
      rawBody: request.rawBody,
      payload: request.body as unknown,
    });

    response.status(result.duplicate ? HttpStatus.OK : HttpStatus.CREATED);

    return result;
  }
}
