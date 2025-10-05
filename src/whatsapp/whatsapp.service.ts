import { Injectable, Logger } from '@nestjs/common';
import makeWASocket, {
  useMultiFileAuthState,
  WASocket,
  DisconnectReason,
  fetchLatestBaileysVersion,
} from '@whiskeysockets/baileys';
import * as QRCode from 'qrcode';

type ConnStatus = 'open' | 'close' | 'connecting';

const createBaileysLogger = (logger: Logger) => ({
  level: 'info',
  trace: (message: string, ...args: any[]) => logger.debug(message, ...args),
  debug: (message: string, ...args: any[]) => logger.debug(message, ...args),
  info: (message: string, ...args: any[]) => logger.log(message, ...args),
  warn: (message: string, ...args: any[]) => logger.warn(message, ...args),
  error: (message: string, ...args: any[]) => logger.error(message, ...args),
  fatal: (message: string, ...args: any[]) => logger.error(message, ...args),
  child: () => createBaileysLogger(logger),
});

@Injectable()
export class WhatsAppService {
  private readonly logger = new Logger(WhatsAppService.name);

  private socket: WASocket | null = null;
  private isConnected = false;
  private qrCode: string | null = null;
  private connectionState: ConnStatus = 'close';
  private connectedNumber: string | null = null;
  private userTokens: Map<string, string> = new Map();

  private readonly authDir = 'auth_info_baileys';
  private saveCreds?: () => Promise<void>;

  async generateQR(): Promise<{ qr?: string; message: string }> {
    try {
      this.logger.log('Starting QR generation…');

      const fs = require('fs');
      if (!fs.existsSync(this.authDir)) {
        fs.mkdirSync(this.authDir, { recursive: true });
        this.logger.log('Created auth directory');
      }

      const { state, saveCreds } = await useMultiFileAuthState(this.authDir);
      this.saveCreds = saveCreds;

      await this.setupSocket(state);

      let attempts = 0;
      const maxAttempts = 20; // ~15s
      while (attempts < maxAttempts && !this.qrCode && !this.isConnected) {
        await new Promise((r) => setTimeout(r, 750));
        attempts++;
      }

      if (this.isConnected) {
        return { message: 'Already connected to WhatsApp on this session.' };
      }

      if (this.qrCode) {
        const qrImage = await QRCode.toDataURL(this.qrCode);
        return { qr: qrImage, message: 'Scan the QR code with your WhatsApp to connect' };
      }

      return { message: 'QR code not available yet. Please try again.' };
    } catch (error) {
      this.logger.error('Error generating QR code:', error);
      throw new Error('Failed to generate QR code');
    }
  }

  isWhatsAppConnected(): boolean {
    return this.isConnected && this.connectionState === 'open';
  }

  getConnectionStatus(): { connected: boolean; state: ConnStatus; connectedNumber?: string } {
    return {
      connected: this.isConnected,
      state: this.connectionState,
      connectedNumber: this.connectedNumber || undefined,
    };
  }

  getTokenForConnectedNumber(): {
    success: boolean;
    token?: string;
    number?: string;
    error?: string;
  } {
    if (!this.isConnected || !this.connectedNumber) {
      return { success: false, error: 'No WhatsApp number is currently connected' };
    }
    const token = this.userTokens.get(this.connectedNumber);
    if (!token) return { success: false, error: 'Token not found for connected number' };
    return { success: true, token, number: this.connectedNumber };
  }

  validateToken(token: string): { valid: boolean; number?: string } {
    for (const [number, userToken] of this.userTokens.entries()) {
      if (userToken === token) return { valid: true, number };
    }
    return { valid: false };
  }

  async sendMessage(
    mobileNumber: string,
    message: string,
    token: string
  ): Promise<{ success: boolean; messageId?: string; error?: string; sentFrom?: string }> {
    try {
      const tokenValidation = this.validateToken(token);
      if (!tokenValidation.valid) {
        return { success: false, error: 'Invalid token' };
      }

      const sentFromNumber = tokenValidation.number;

      if (!this.isWhatsAppConnected()) {
        return { success: false, error: 'WhatsApp is not connected. Please connect first.' };
      }
      if (!this.socket) {
        return { success: false, error: 'WhatsApp socket not initialized' };
      }

      const formattedNumber = this.formatMobileNumber(mobileNumber);
      const sentMessage = await this.socket.sendMessage(formattedNumber, { text: message });

      this.logger.log(`Message sent from ${sentFromNumber} to ${formattedNumber}: ${message}`);

      return {
        success: true,
        messageId: sentMessage?.key?.id || undefined,
        sentFrom: sentFromNumber,
      };
    } catch (error) {
      this.logger.error('Error sending message:', error);
      return { success: false, error: 'Failed to send message' };
    }
  }

  async disconnect(): Promise<void> {
    if (this.socket) {
      try {
        try {
          await this.socket.ws?.close();
        } catch { }
        try {

          await this.socket.end?.(undefined);
        } catch { }
      } catch (e) {
        this.logger.warn('Error during disconnect:', e);
      }
      this.socket = null;
      this.isConnected = false;
      this.connectionState = 'close';
      this.logger.log('WhatsApp disconnected');
    }
  }

  async clearAuthState(): Promise<void> {
    try {
      const fs = require('fs');
      await this.disconnect();

      if (fs.existsSync(this.authDir)) {
        fs.rmSync(this.authDir, { recursive: true, force: true });
        this.logger.log('Auth state cleared');
      }

      fs.mkdirSync(this.authDir, { recursive: true });
      this.logger.log('Auth directory recreated');

      this.isConnected = false;
      this.connectionState = 'close';
      this.connectedNumber = null;
      this.userTokens.clear();
      this.qrCode = null;

      this.logger.log('All state cleared, ready for fresh connection');
    } catch (error) {
      this.logger.error('Error clearing auth state:', error);
    }
  }


  private async setupSocket(state: any) {
    const { version } = await fetchLatestBaileysVersion(); // prevent 515 due to version mismatch

    this.socket = makeWASocket({
      version,
      auth: state,
      printQRInTerminal: false,
      logger: createBaileysLogger(this.logger),
      browser: ['Chrome', 'Linux', '120.0.0.0'],
      connectTimeoutMs: 25_000,
      keepAliveIntervalMs: 15_000,
      retryRequestDelayMs: 800,
      markOnlineOnConnect: false,
      defaultQueryTimeoutMs: 20_000,
      generateHighQualityLinkPreview: false,
      syncFullHistory: false,
      fireInitQueries: false,
      shouldIgnoreJid: () => false,
      shouldSyncHistoryMessage: () => false,
      getMessage: async () => ({ conversation: 'Hello' }),
    });

    this.socket.ev.on('connection.update', (update) => this.handleConnectionUpdate(update));
    if (this.saveCreds) {
      this.socket.ev.on('creds.update', this.saveCreds);
    }
  }

  private handleConnectionUpdate(update: any) {
    const { connection, lastDisconnect, qr } = update;

    if (qr) {
      this.qrCode = qr;
      this.logger.log('QR Code generated - please scan with WhatsApp');
    }

    if (connection === 'connecting') {
      this.connectionState = 'connecting';
      this.logger.log('Connecting to WhatsApp…');
      return;
    }

    if (connection === 'open') {
      this.isConnected = true;
      this.connectionState = 'open';
      this.qrCode = null;

      const user = this.socket?.user;
      if (user?.id) {
        const base = user.id.split('@')[0].split(':')[0];
        this.connectedNumber = this.normalizeToStore(base);
        const token = this.generateToken(this.connectedNumber);
        this.userTokens.set(this.connectedNumber, token);
        this.logger.log(`WhatsApp connected: ${this.connectedNumber}`);
        this.logger.log(`Token generated: ${token}`);
      }
      return;
    }

    if (connection === 'close') {
      this.isConnected = false;
      this.connectionState = 'close';

      const code =
        (lastDisconnect?.error?.output?.statusCode ??
          lastDisconnect?.error?.statusCode ??
          lastDisconnect?.error?.code) as number | undefined;

      switch (code) {
        case DisconnectReason.loggedOut: // 401
          this.logger.error('Logged out (401). Clearing auth and requiring fresh pairing.');
          void this.clearAuthState();
          break;

        case DisconnectReason.restartRequired: // 515
          this.logger.warn('Restart requested by server (515). Restarting socket without clearing auth…');
          void this.restartSocketPreservingAuth();
          break;

        case DisconnectReason.connectionClosed: // sometimes 428
          this.logger.warn('Connection closed by server. Will keep creds and allow retry.');
          break;

        default:
          this.logger.warn(`Connection closed (${code ?? 'unknown'}). Keeping creds.`);
          break;
      }
    }
  }

  private async restartSocketPreservingAuth() {
    try {
      if (this.socket) {
        try {
          await this.socket.ws?.close();
        } catch { }
        try {
          await this.socket.end?.(undefined);
        } catch { }
      }
      const { state } = await useMultiFileAuthState(this.authDir);
      await this.setupSocket(state);
    } catch (e) {
      this.logger.error('Failed to restart socket:', e);
    }
  }


  private normalizeToStore(num: string): string {
    const digits = String(num).replace(/\D/g, '');
    if (digits.length === 10) return `91${digits}`;
    if (digits.length === 11 && digits.startsWith('0')) {
      return `91${digits.slice(1)}`;
    }
    return digits;
  }

  public normalizeForCompare(num: string): string {
    const base = String(num).split(':')[0];
    return this.normalizeToStore(base);
  }

  private formatMobileNumber(mobileNumber: string): string {
    const msisdn = this.normalizeToStore(mobileNumber);
    if (msisdn.length < 11) throw new Error('Invalid mobile number format');
    return `${msisdn}@s.whatsapp.net`;
  }

  private generateToken(number: string): string {
    const timestamp = Date.now();
    const random = Math.random().toString(36).substring(2);
    return `${number}-${timestamp}-${random}`;
  }
}
