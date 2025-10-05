import { IsString, IsNotEmpty, Matches, MinLength } from 'class-validator';

export class SendMessageDto {
  @IsString()
  @IsNotEmpty()
  @Matches(/^[\+]?[1-9][\d]{7,14}$/, {
    message: 'Mobile number must be a valid international format (7-15 digits)'
  })
  mobileNumber: string;

  @IsString()
  @IsNotEmpty()
  @MinLength(1, {
    message: 'Message cannot be empty'
  })
  message: string;
}
