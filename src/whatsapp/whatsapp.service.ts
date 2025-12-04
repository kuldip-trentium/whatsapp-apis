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
  private msgRetryCounterCache = {
    cache: new Map<string, any>(),
    get<T>(key: string): T | undefined { return this.cache.get(key) as T; },
    set<T>(key: string, value: T) { this.cache.set(key, value); },
    del(key: string) { this.cache.delete(key); },
    flushAll() { this.cache.clear(); },
  };

  private readonly authDir = 'auth_info_baileys';
  private saveCreds?: () => Promise<void>;

  async generateQR(): Promise<{ qr?: string; message: string }> {
    try {
      // If already connected, return early
      if (this.isConnected && this.connectionState === 'open') {
        return { message: 'Already connected to WhatsApp on this session.' };
      }

      // If QR already exists and socket is active, return it immediately
      if (this.qrCode && this.socket) {
        try {
          const qrImage = await QRCode.toDataURL(this.qrCode);
          this.logger.log('Returning existing QR code');
          return { qr: qrImage, message: 'Scan the QR code with your WhatsApp to connect' };
        } catch (error) {
          this.logger.warn('Error converting existing QR to image:', error);
        }
      }

      this.logger.log('Starting QR generation…');

      const fs = require('fs');
      if (!fs.existsSync(this.authDir)) {
        fs.mkdirSync(this.authDir, { recursive: true });
        this.logger.log('Created auth directory');
      }

      // Only create new socket if we don't have one or if connection is closed
      // CRITICAL: Don't recreate socket if it's in 'connecting' state - this breaks the connection!
      if (!this.socket) {
        // No socket exists, create a new one
        this.logger.log('Creating new socket...');
        const { state, saveCreds } = await useMultiFileAuthState(this.authDir);
        this.saveCreds = saveCreds;
        await this.setupSocket(state);
      } else if (this.connectionState === 'connecting') {
        // Socket is connecting - DO NOT recreate it, just wait
        this.logger.log('⚠️ Socket is connecting, waiting for connection to complete...');
        return { message: 'Connection in progress. Please wait...' };
      } else if (this.connectionState === 'close' && !this.qrCode && !this.isConnected) {
        // Socket exists but connection is closed and no QR - recreate it
        this.logger.log('Cleaning up closed socket before creating new one');
        try {
          this.socket.ev.removeAllListeners('connection.update');
          this.socket.ev.removeAllListeners('creds.update');
          if (this.socket.ws) {
            this.socket.ws.close();
          }
          await this.socket.end?.(undefined);
        } catch (e) {
          this.logger.warn('Error cleaning up socket:', e);
        }
        this.socket = null;

        const { state, saveCreds } = await useMultiFileAuthState(this.authDir);
        this.saveCreds = saveCreds;
        await this.setupSocket(state);
      } else {
        // Socket exists and is in a valid state, use it
        this.logger.log(`Socket exists with state: ${this.connectionState}`);
      }

      // Wait for QR code with longer timeout
      let attempts = 0;
      const maxAttempts = 40; // ~30s - increased wait time
      this.logger.log(`Waiting for QR code (max ${maxAttempts} attempts, ~${Math.round(maxAttempts * 0.75)}s)...`);

      while (attempts < maxAttempts && !this.qrCode && !this.isConnected) {
        await new Promise((r) => setTimeout(r, 750));
        attempts++;

        // Log progress every 10 attempts
        if (attempts % 10 === 0) {
          this.logger.log(`Still waiting for QR code... (${attempts}/${maxAttempts})`);
        }
      }

      if (this.isConnected) {
        return { message: 'Already connected to WhatsApp on this session.' };
      }

      if (this.qrCode) {
        const qrImage = await QRCode.toDataURL(this.qrCode);
        this.logger.log('QR code generated successfully');
        return { qr: qrImage, message: 'Scan the QR code with your WhatsApp to connect' };
      }

      this.logger.warn('QR code not generated after waiting');
      return { message: 'QR code not available yet. Please try again in a moment.' };
    } catch (error) {
      this.logger.error('Error generating QR code:', error);
      throw new Error(`Failed to generate QR code: ${error instanceof Error ? error.message : String(error)}`);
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
      // Use standard browser user agent - this is critical for WhatsApp acceptance
      browser: ['Chrome', 'Windows', '10.0.0'],
      connectTimeoutMs: 90_000, // Increased timeout for connection after QR scan
      keepAliveIntervalMs: 10_000, // More frequent keep-alive
      retryRequestDelayMs: 1000,
      markOnlineOnConnect: true, // Mark online to help with connection
      defaultQueryTimeoutMs: 60_000, // Increased query timeout
      generateHighQualityLinkPreview: false,
      syncFullHistory: false, // Don't sync full history on connect
      fireInitQueries: true, // CRITICAL: Enable init queries for proper connection
      shouldIgnoreJid: () => false,
      shouldSyncHistoryMessage: () => false, // Don't sync history messages
      getMessage: async () => ({ conversation: 'Hello' }),
      // Add these options to help with connection stability
      qrTimeout: 60_000, // QR code timeout
      emitOwnEvents: false, // Don't emit own events to prevent loops
      msgRetryCounterCache: this.msgRetryCounterCache,
    });

    // Set up connection update handler
    this.socket.ev.on('connection.update', (update) => {
      this.handleConnectionUpdate(update);
    });

    // Set up credentials update handler - CRITICAL for saving auth state
    if (this.saveCreds) {
      this.socket.ev.on('creds.update', async () => {
        try {
          await this.saveCreds?.();
          this.logger.log('Credentials saved on update');
        } catch (error) {
          this.logger.error('Error saving credentials:', error);
        }
      });
    }
  }

  private async handleConnectionUpdate(update: any) {
    const { connection, lastDisconnect, qr, isNewLogin, receivedPendingNotifications } = update;

    // Handle QR code generation - this happens first
    if (qr) {
      this.qrCode = qr;
      this.logger.log('📱 QR Code generated - please scan with WhatsApp');
      // Don't clear connection state when QR is generated
      return;
    }

    // Handle connecting state - this happens after QR scan
    if (connection === 'connecting') {
      // Only update state if not already connecting to avoid multiple saves
      if (this.connectionState !== 'connecting') {
        this.connectionState = 'connecting';
        this.logger.log('🔄 Connecting to WhatsApp… (QR scanned, establishing connection)');
        this.logger.log(`isNewLogin: ${isNewLogin}, receivedPendingNotifications: ${receivedPendingNotifications}`);

        // CRITICAL: Save credentials immediately when connecting starts
        // This ensures auth state is saved during the pairing process
        if (this.saveCreds) {
          try {
            await this.saveCreds();
            this.logger.log('💾 Credentials saved during connection (pairing)');
          } catch (error) {
            this.logger.error('❌ Error saving credentials during connection:', error);
          }
        }
      }
      // Don't return - let it continue to check for 'open' state
    }

    // Handle open state - connection successful
    if (connection === 'open') {
      // Only process if not already connected
      if (!this.isConnected) {
        this.isConnected = true;
        this.connectionState = 'open';
        this.qrCode = null; // Clear QR only after successful connection

        this.logger.log('✅ Connection state: OPEN');
        this.logger.log(`isNewLogin: ${isNewLogin}, receivedPendingNotifications: ${receivedPendingNotifications}`);

        // Wait a moment for user data to be available
        await new Promise((resolve) => setTimeout(resolve, 500));

        const user = this.socket?.user;
        if (user?.id) {
          const base = user.id.split('@')[0].split(':')[0];
          this.connectedNumber = this.normalizeToStore(base);
          const token = this.generateToken(this.connectedNumber);
          this.userTokens.set(this.connectedNumber, token);
          this.logger.log(`✅ WhatsApp connected successfully: ${this.connectedNumber}`);
          this.logger.log(`🔑 Token generated: ${token}`);

          // CRITICAL: Save credentials immediately after successful connection
          if (this.saveCreds) {
            try {
              await this.saveCreds();
              this.logger.log('💾 Credentials saved successfully after connection');
            } catch (error) {
              this.logger.error('❌ Error saving credentials after connection:', error);
            }
          }
        } else {
          this.logger.warn('⚠️ Connection opened but user ID not available yet, waiting...');
          // Wait a bit longer and try to get user info
          setTimeout(async () => {
            const user = this.socket?.user;
            if (user?.id) {
              const base = user.id.split('@')[0].split(':')[0];
              this.connectedNumber = this.normalizeToStore(base);
              const token = this.generateToken(this.connectedNumber);
              this.userTokens.set(this.connectedNumber, token);
              this.logger.log(`✅ WhatsApp connected: ${this.connectedNumber} (delayed)`);
              
              if (this.saveCreds) {
                try {
                  await this.saveCreds();
                  this.logger.log('💾 Credentials saved (delayed)');
                } catch (error) {
                  this.logger.error('❌ Error saving credentials (delayed):', error);
                }
              }
            } else {
              this.logger.error('❌ User ID still not available after delay');
            }
          }, 2000);
        }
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

      const shouldReconnect = lastDisconnect?.error?.shouldReconnect ?? false;

      this.logger.warn(`Connection closed. Code: ${code}, Should reconnect: ${shouldReconnect}`);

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
          if (shouldReconnect) {
            this.logger.log('Attempting to reconnect...');
            setTimeout(() => {
              void this.restartSocketPreservingAuth();
            }, 2000);
          }
          break;

        case DisconnectReason.timedOut: // 408
          this.logger.warn('Connection timed out. Attempting to reconnect...');
          if (shouldReconnect) {
            setTimeout(() => {
              void this.restartSocketPreservingAuth();
            }, 3000);
          }
          break;

        case DisconnectReason.badSession: // 500
          this.logger.error('Bad session detected. Clearing auth state.');
          void this.clearAuthState();
          break;

        default:
          this.logger.warn(`Connection closed (${code ?? 'unknown'}). Keeping creds.`);
          if (shouldReconnect && code !== DisconnectReason.loggedOut) {
            this.logger.log('Attempting to reconnect...');
            setTimeout(() => {
              void this.restartSocketPreservingAuth();
            }, 2000);
          }
          break;
      }
    }
  }

  private async restartSocketPreservingAuth() {
    try {
      this.logger.log('Restarting socket while preserving auth state...');

      if (this.socket) {
        try {
          // Remove event listeners first
          this.socket.ev.removeAllListeners('connection.update');
          this.socket.ev.removeAllListeners('creds.update');

          // Close WebSocket
          if (this.socket.ws) {
            try {
              this.socket.ws.close();
            } catch (e) {
              this.logger.debug('Error closing WebSocket:', e);
            }
          }

          // End socket
          try {
            await this.socket.end?.(undefined);
          } catch (e) {
            this.logger.debug('Error ending socket:', e);
          }
        } catch (e) {
          this.logger.warn('Error during socket cleanup:', e);
        }
        this.socket = null;
      }

      // Wait a bit before reconnecting
      await new Promise((resolve) => setTimeout(resolve, 1000));

      const { state, saveCreds } = await useMultiFileAuthState(this.authDir);
      this.saveCreds = saveCreds;
      await this.setupSocket(state);

      this.logger.log('Socket restarted successfully');
    } catch (e) {
      this.logger.error('Failed to restart socket:', e);
      this.connectionState = 'close';
      this.isConnected = false;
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
