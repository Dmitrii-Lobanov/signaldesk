import { ApiProperty } from '@nestjs/swagger';
import { IsUUID } from 'class-validator';

export class ReplayProcessingDto {
  @ApiProperty({
    format: 'uuid',
    description: 'Quarantined failure to replay',
  })
  @IsUUID('4')
  failureId!: string;

  @ApiProperty({
    format: 'uuid',
    description: 'Reuse this key when retrying the same replay request',
  })
  @IsUUID('4')
  requestKey!: string;
}

export class ReplayProcessingResponseDto {
  @ApiProperty({ format: 'uuid' })
  jobId!: string;

  @ApiProperty({ format: 'uuid' })
  failureId!: string;
}
