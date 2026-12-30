import { ApiProperty } from '@nestjs/swagger';
import { Transform } from 'class-transformer';
import { IsString, Length, Matches } from 'class-validator';

export class CreateIntegrationDto {
  @ApiProperty({
    example: 'Customer support platform',
    minLength: 1,
    maxLength: 120,
  })
  @Transform(({ value }: { value: unknown }) =>
    typeof value === 'string' ? value.trim() : value,
  )
  @IsString()
  @Length(1, 120)
  @Matches(/\S/, {
    message: 'Integration name cannot be empty',
  })
  name!: string;
}
