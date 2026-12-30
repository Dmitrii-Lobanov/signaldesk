import {
  Body,
  Controller,
  Get,
  Header,
  HttpCode,
  HttpStatus,
  Param,
  ParseUUIDPipe,
  Post,
  Query,
  UseGuards,
} from '@nestjs/common';

import {
  ApiBadRequestResponse,
  ApiConflictResponse,
  ApiCreatedResponse,
  ApiForbiddenResponse,
  ApiNotFoundResponse,
  ApiOkResponse,
  ApiOperation,
  ApiServiceUnavailableResponse,
  ApiTags,
  ApiUnauthorizedResponse,
} from '@nestjs/swagger';

import { Session, type UserSession } from '@thallesp/nestjs-better-auth';

import { FeedbackRateLimitGuard } from '../operations/feedback-rate-limit.guard.js';

import { CreateIntegrationDto } from './dto/create-integration.dto.js';
import { ListIntegrationsDto } from './dto/list-integrations.dto.js';

import { IntegrationManagementService } from './integration-management.service.js';

@ApiTags('Integrations')
@ApiUnauthorizedResponse({
  description: 'Sign-in required',
})
@ApiForbiddenResponse({
  description: 'Integration access denied',
})
@ApiBadRequestResponse({
  description: 'Invalid request',
})
@UseGuards(FeedbackRateLimitGuard)
@Controller('workspaces/:workspaceId/integrations')
export class IntegrationManagementController {
  constructor(private readonly management: IntegrationManagementService) {}

  @Get()
  @ApiOperation({
    summary: 'List workspace integrations',
  })
  @ApiOkResponse({
    description: 'Sanitized integration metadata',
  })
  list(
    @Param('workspaceId', new ParseUUIDPipe())
    workspaceId: string,
    @Session() session: UserSession,
    @Query() query: ListIntegrationsDto,
  ) {
    return this.management.list(workspaceId, session.user.id, query);
  }

  @Post()
  @Header('Cache-Control', 'no-store')
  @ApiOperation({
    summary: 'Create a webhook integration',
  })
  @ApiCreatedResponse({
    description: 'Integration created. The signing secret is shown once.',
  })
  @ApiServiceUnavailableResponse({
    description: 'Credential issuance unavailable',
  })
  create(
    @Param('workspaceId', new ParseUUIDPipe())
    workspaceId: string,
    @Session() session: UserSession,
    @Body() input: CreateIntegrationDto,
  ) {
    return this.management.create(workspaceId, session.user.id, input);
  }

  @Post(':integrationId/disable')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({
    summary: 'Disable a webhook integration',
  })
  @ApiOkResponse({
    description: 'Integration disabled',
  })
  @ApiNotFoundResponse({
    description: 'Integration not found',
  })
  disable(
    @Param('workspaceId', new ParseUUIDPipe())
    workspaceId: string,
    @Param('integrationId', new ParseUUIDPipe())
    integrationId: string,
    @Session() session: UserSession,
  ) {
    return this.management.disable(workspaceId, integrationId, session.user.id);
  }

  @Post(':integrationId/rotate')
  @HttpCode(HttpStatus.OK)
  @Header('Cache-Control', 'no-store')
  @ApiOperation({
    summary: 'Rotate a webhook signing credential',
  })
  @ApiOkResponse({
    description: 'Credential rotated. The new signing secret is shown once.',
  })
  @ApiNotFoundResponse({
    description: 'Integration not found',
  })
  @ApiConflictResponse({
    description: 'Integration is disabled',
  })
  @ApiServiceUnavailableResponse({
    description: 'Credential issuance unavailable',
  })
  rotate(
    @Param('workspaceId', new ParseUUIDPipe())
    workspaceId: string,
    @Param('integrationId', new ParseUUIDPipe())
    integrationId: string,
    @Session() session: UserSession,
  ) {
    return this.management.rotate(workspaceId, integrationId, session.user.id);
  }

  @Get(':integrationId/deliveries')
  @ApiOperation({
    summary: 'List accepted webhook deliveries',
  })
  @ApiOkResponse({
    description: 'Sanitized webhook delivery history',
  })
  @ApiNotFoundResponse({
    description: 'Integration not found',
  })
  deliveries(
    @Param('workspaceId', new ParseUUIDPipe())
    workspaceId: string,
    @Param('integrationId', new ParseUUIDPipe())
    integrationId: string,
    @Session() session: UserSession,
    @Query() query: ListIntegrationsDto,
  ) {
    return this.management.deliveries(
      workspaceId,
      integrationId,
      session.user.id,
      query,
    );
  }
}
