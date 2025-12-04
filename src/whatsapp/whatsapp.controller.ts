import {
  Controller,
  Get,
  Post,
  Body,
  Query,
  HttpException,
  HttpStatus,
  UsePipes,
  ValidationPipe,
  Res,
} from '@nestjs/common';
import type { Response } from 'express';
import { WhatsAppService } from './whatsapp.service';
import { SendMessageDto } from './dto';

interface GenerateQRResponse {
  success: boolean;
  qr?: string;
  message: string;
}

interface SendMessageResponse {
  success: boolean;
  messageId?: string;
  error?: string;
  sentFrom?: string;
}

interface ConnectionStatusResponse {
  success: boolean;
  connected: boolean;
  state: string;
  connectedNumber?: string;
  error?: string;
}

@Controller('whatsapp')
export class WhatsAppController {
  constructor(private readonly whatsappService: WhatsAppService) {}

  @Get('qr')
  async generateQR(
    @Query('type') type: string = 'json',
    @Res() res: Response
  ): Promise<GenerateQRResponse | void> {
    try {
      const result = await this.whatsappService.generateQR();

      // If a page/image was requested but QR isn't ready, show loading page for page type
      if ((type === 'image' || type === 'page') && !result.qr) {
        // For page type, show loading page that auto-refreshes
        if (type === 'page') {
          const html = `
            <!DOCTYPE html>
            <html lang="en">
            <head>
              <meta charset="UTF-8" />
              <meta name="viewport" content="width=device-width, initial-scale=1.0" />
              <meta http-equiv="refresh" content="3;url=/whatsapp/qr?type=page" />
              <title>WhatsApp QR Code - Loading</title>
              <style>
                body { font-family: Arial, sans-serif; display: flex; flex-direction: column; align-items: center; justify-content: center; min-height: 100vh; margin: 0; background: linear-gradient(135deg, #667eea 0%, #764ba2 100%); color: white; }
                .container { background: rgba(255,255,255,0.1); backdrop-filter: blur(10px); border-radius: 20px; padding: 40px; text-align: center; box-shadow: 0 8px 32px 0 rgba(31,38,135,0.37); border: 1px solid rgba(255,255,255,0.18); }
                h1 { margin-bottom: 20px; font-size: 2.0em; }
                .loader { border: 4px solid rgba(255,255,255,0.3); border-top: 4px solid white; border-radius: 50%; width: 50px; height: 50px; animation: spin 1s linear infinite; margin: 20px auto; }
                @keyframes spin { 0% { transform: rotate(0deg); } 100% { transform: rotate(360deg); } }
                .status { margin-top: 20px; padding: 10px; background: rgba(255,255,255,0.2); border-radius: 10px; font-weight: bold; }
                .refresh-btn { margin-top: 20px; padding: 12px 24px; background: #25D366; color: white; border: none; border-radius: 25px; font-size: 1.1em; cursor: pointer; transition: all .3s ease; }
                .refresh-btn:hover { background: #128C7E; transform: translateY(-2px); }
              </style>
            </head>
            <body>
              <div class="container">
                <h1>🔗 WhatsApp Connection</h1>
                <div class="loader"></div>
                <div class="status">${result.message}</div>
                <p>Please wait while we generate the QR code...</p>
                <p style="font-size: 0.9em; opacity: 0.8;">This page will automatically refresh in 3 seconds</p>
                <button class="refresh-btn" onclick="window.location.reload()">🔄 Refresh Now</button>
              </div>
            </body>
            </html>
          `;
          res.set({
            'Content-Type': 'text/html',
            'Cache-Control': 'no-cache, no-store, must-revalidate',
            'Pragma': 'no-cache',
            'Expires': '0',
          });
          res.send(html);
          return;
        }
        
        // For image type, return 503 with retry message
        throw new HttpException(
          { success: false, message: result.message || 'QR code not available. Please try again in a moment.' },
          HttpStatus.SERVICE_UNAVAILABLE
        );
      }

      switch (type) {
        case 'image': {
          const base64Data = result.qr!.replace(/^data:image\/png;base64,/, '');
          const imageBuffer = Buffer.from(base64Data, 'base64');

          res.set({
            'Content-Type': 'image/png',
            'Content-Length': imageBuffer.length.toString(),
            'Cache-Control': 'no-cache, no-store, must-revalidate',
            'Pragma': 'no-cache',
            'Expires': '0',
          });

          res.send(imageBuffer);
          return;
        }

        case 'page': {
          const html = `
            <!DOCTYPE html>
            <html lang="en">
            <head>
              <meta charset="UTF-8" />
              <meta name="viewport" content="width=device-width, initial-scale=1.0" />
              <title>WhatsApp QR Code</title>
              <style>
                body { font-family: Arial, sans-serif; display: flex; flex-direction: column; align-items: center; justify-content: center; min-height: 100vh; margin: 0; background: linear-gradient(135deg, #667eea 0%, #764ba2 100%); color: white; }
                .container { background: rgba(255,255,255,0.1); backdrop-filter: blur(10px); border-radius: 20px; padding: 40px; text-align: center; box-shadow: 0 8px 32px 0 rgba(31,38,135,0.37); border: 1px solid rgba(255,255,255,0.18); }
                h1 { margin-bottom: 20px; font-size: 2.0em; }
                .qr-container { background: white; padding: 20px; border-radius: 15px; margin: 20px 0; box-shadow: 0 4px 15px rgba(0,0,0,0.1); }
                .qr-code { max-width: 300px; height: auto; }
                .instructions { margin-top: 20px; font-size: 1.0em; line-height: 1.6; }
                .status { margin-top: 20px; padding: 10px; background: rgba(255,255,255,0.2); border-radius: 10px; font-weight: bold; }
                .refresh-btn { margin-top: 20px; padding: 12px 24px; background: #25D366; color: white; border: none; border-radius: 25px; font-size: 1.1em; cursor: pointer; transition: all .3s ease; }
                .refresh-btn:hover { background: #128C7E; transform: translateY(-2px); }
              </style>
            </head>
            <body>
              <div class="container">
                <h1>🔗 WhatsApp Connection</h1>
                <div class="qr-container">
                  <img src="${result.qr}" alt="WhatsApp QR Code" class="qr-code" />
                </div>
                <div class="instructions">
                  <p><strong>Scan this QR code with your WhatsApp to connect:</strong></p>
                  <p>1. Open WhatsApp on your phone</p>
                  <p>2. Go to Settings → Linked Devices</p>
                  <p>3. Tap "Link a Device"</p>
                  <p>4. Scan this QR code</p>
                </div>
                <div class="status">Status: ${result.message}</div>
                <button class="refresh-btn" onclick="window.location.reload()">🔄 Refresh QR Code</button>
              </div>
            </body>
            </html>
          `;

          res.set({
            'Content-Type': 'text/html',
            'Cache-Control': 'no-cache, no-store, must-revalidate',
            'Pragma': 'no-cache',
            'Expires': '0',
          });

          res.send(html);
          return;
        }

        default:
          return {
            success: true,
            ...(result.qr ? { qr: result.qr } : {}),
            message: result.message,
          };
      }
    } catch (error: any) {
      if (error instanceof HttpException) throw error;
      throw new HttpException(
        { success: false, message: 'Failed to generate QR code', error: String(error?.message ?? error) },
        HttpStatus.INTERNAL_SERVER_ERROR
      );
    }
  }

  @Get('status')
  async getConnectionStatus(
    @Query('mobileNumber') mobileNumber: string
  ): Promise<ConnectionStatusResponse> {
    try {
      if (!mobileNumber) {
        throw new HttpException(
          { success: false, error: 'Mobile number is required' },
          HttpStatus.BAD_REQUEST
        );
      }

      const status = this.whatsappService.getConnectionStatus();
      const input = this.whatsappService.normalizeForCompare(mobileNumber);

      if (status.connectedNumber && status.connectedNumber !== input) {
        return {
          success: false,
          connected: false,
          state: 'close',
          error: 'Mobile number not authorized or not connected',
        };
      }

      return {
        success: true,
        connected: status.connected,
        state: status.state,
        connectedNumber: status.connectedNumber,
      };
    } catch (error: any) {
      if (error instanceof HttpException) throw error;

      throw new HttpException(
        { success: false, message: 'Failed to get connection status', error: String(error?.message ?? error) },
        HttpStatus.INTERNAL_SERVER_ERROR
      );
    }
  }

  @Get('token')
  async getToken(
    @Query('mobileNumber') mobileNumber: string
  ): Promise<{ success: boolean; token?: string; number?: string; error?: string }> {
    try {
      // Validate mobile number parameter
      if (!mobileNumber) {
        throw new HttpException(
          { success: false, error: 'Mobile number is required' },
          HttpStatus.BAD_REQUEST
        );
      }

      const result = this.whatsappService.getTokenForConnectedNumber();
      const input = this.whatsappService.normalizeForCompare(mobileNumber);

      if (result.success && result.number && result.number !== input) {
        return { success: false, error: 'Mobile number not authorized or not connected' };
      }

      return result;
    } catch (error: any) {
      if (error instanceof HttpException) throw error;

      throw new HttpException(
        { success: false, error: 'Failed to get token', details: String(error?.message ?? error) },
        HttpStatus.INTERNAL_SERVER_ERROR
      );
    }
  }

  @Post('send')
  @UsePipes(new ValidationPipe({ transform: true, whitelist: true }))
  async sendMessage(
    @Query('token') token: string,
    @Body() sendMessageDto: SendMessageDto
  ): Promise<SendMessageResponse> {
    try {
      if (!token) {
        throw new HttpException(
          { success: false, error: 'Token is required' },
          HttpStatus.BAD_REQUEST
        );
      }

      const result = await this.whatsappService.sendMessage(
        sendMessageDto.mobileNumber,
        sendMessageDto.message,
        token
      );

      if (!result.success) {
        throw new HttpException({ success: false, error: result.error }, HttpStatus.BAD_REQUEST);
      }

      return result;
    } catch (error: any) {
      if (error instanceof HttpException) throw error;

      const msg = String(error?.message ?? error);
      if (/Invalid mobile number/.test(msg)) {
        throw new HttpException(
          { success: false, error: 'Invalid mobile number format' },
          HttpStatus.BAD_REQUEST
        );
      }

      throw new HttpException(
        { success: false, error: 'Failed to send message', details: msg },
        HttpStatus.INTERNAL_SERVER_ERROR
      );
    }
  }

  @Post('disconnect')
  async disconnect(
    @Query('mobileNumber') mobileNumber: string
  ): Promise<{ success: boolean; message: string; error?: string }> {
    try {
      if (!mobileNumber) {
        throw new HttpException(
          { success: false, error: 'Mobile number is required' },
          HttpStatus.BAD_REQUEST
        );
      }

      const status = this.whatsappService.getConnectionStatus();
      const input = this.whatsappService.normalizeForCompare(mobileNumber);

      if (status.connectedNumber && status.connectedNumber !== input) {
        return {
          success: false,
          message: 'Mobile number not authorized or not connected',
          error: 'Mobile number not authorized or not connected',
        };
      }

      await this.whatsappService.disconnect();
      return { success: true, message: 'WhatsApp disconnected successfully' };
    } catch (error: any) {
      if (error instanceof HttpException) throw error;

      throw new HttpException(
        { success: false, message: 'Failed to disconnect WhatsApp', error: String(error?.message ?? error) },
        HttpStatus.INTERNAL_SERVER_ERROR
      );
    }
  }

  @Post('clear-auth')
  async clearAuthState(): Promise<{ success: boolean; message: string; error?: string }> {
    try {
      await this.whatsappService.clearAuthState();
      return {
        success: true,
        message: 'Auth state cleared successfully. Please generate a new QR code.',
      };
    } catch (error: any) {
      if (error instanceof HttpException) throw error;

      throw new HttpException(
        { success: false, message: 'Failed to clear auth state', error: String(error?.message ?? error) },
        HttpStatus.INTERNAL_SERVER_ERROR
      );
    }
  }

  @Post('restart')
  async restartConnection(): Promise<{ success: boolean; message: string; error?: string }> {
    try {
      await this.whatsappService.clearAuthState();
      await new Promise((resolve) => setTimeout(resolve, 1000));
      return {
        success: true,
        message: 'Connection restarted. Please generate a new QR code.',
      };
    } catch (error: any) {
      if (error instanceof HttpException) throw error;

      throw new HttpException(
        { success: false, message: 'Failed to restart connection', error: String(error?.message ?? error) },
        HttpStatus.INTERNAL_SERVER_ERROR
      );
    }
  }
}
