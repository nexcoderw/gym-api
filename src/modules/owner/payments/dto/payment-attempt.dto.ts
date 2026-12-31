import { ApiProperty } from '@nestjs/swagger';
import { IsUUID } from 'class-validator';

import { PaymentResponseDto } from './payment-response.dto.js';

export class PaymentAttemptDto {
	@ApiProperty({ format: 'uuid', description: 'The original registration Idempotency-Key.' })
	@IsUUID()
	idempotencyKey!: string;
}

export class PaymentAttemptResponseDto {
	@ApiProperty({
		type: PaymentResponseDto,
		nullable: true,
		description: 'Null means no committed receipt is visible yet. An attempt may still be running.',
	})
	payment!: PaymentResponseDto | null;
}
