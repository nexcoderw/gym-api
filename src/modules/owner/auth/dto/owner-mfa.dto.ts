import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { Matches } from 'class-validator';

export class OwnerChallengeDto {
	@ApiProperty({ enum: ['mfa_required'] })
	status!: 'mfa_required';
	@ApiProperty({ minLength: 43, maxLength: 43 })
	challengeToken!: string;
	@ApiProperty({ format: 'date-time' })
	expiresAt!: string;
	@ApiPropertyOptional({
		description: 'Manual authenticator setup key shown only during enrollment.',
	})
	setupKey?: string;
}

export class OwnerMfaProofDto {
	@ApiProperty({ writeOnly: true, minLength: 43, maxLength: 43 })
	@Matches(/^[A-Za-z0-9_-]{43}$/u)
	challengeToken!: string;

	@ApiProperty({
		writeOnly: true,
		description: 'Six-digit authenticator code or a 32-character recovery code.',
	})
	@Matches(/^(?:[0-9]{6}|[a-f0-9]{32})$/u)
	code!: string;
}
